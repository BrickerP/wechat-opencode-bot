import { findModelRef, formatModelRef, listModels, type ProviderModel, type RoleModels } from './opencode/client.js';

/** Why a turn failed. Only upstream kinds (the gateway or its model) are worth a model on another gateway. */
export type ErrorKind = 'auth' | 'quota' | 'timeout' | 'transport' | 'server' | 'bad_request' | 'unknown';

/**
 * The model routing assumes when neither the chat's /model nor the bot's model is set. Such sessions are
 * still created without a model, so the orchestrator agent's own model applies; this only tells routing its gateway.
 */
export const DEFAULT_MODEL = process.env.OPENCODE_DEFAULT_MODEL || 'oneapi/DeepSeek-V4.1-Flash';

/** A stateless classification doesn't need the orchestrator's reasoning budget. Keep custom models/variants intact. */
export const ROUTER_MODEL =
  process.env.OPENCODE_ROUTER_MODEL?.trim() ||
  (DEFAULT_MODEL === 'oneapi/DeepSeek-V4.1-Flash' ? `${DEFAULT_MODEL}#low` : DEFAULT_MODEL);

/**
 * Role-based subagent models for one attempt, written to session metadata for plugin/wechat-bridge.js.
 * On ordinary attempts, OPENCODE_GENERAL_MODEL selects the writer model for wechat-general and
 * OPENCODE_EXPLORE_MODEL (defaulting to DEFAULT_MODEL) pins wechat-explore to the read-only model.
 * An explicit chat/bot model or fallback attempt clears both so the whole session tree follows it.
 */
export function roleModels(attemptOverride?: string): RoleModels {
  if (attemptOverride) return { general: null, explore: null };
  return {
    general: process.env.OPENCODE_GENERAL_MODEL?.trim() || null,
    explore: process.env.OPENCODE_EXPLORE_MODEL?.trim() || DEFAULT_MODEL,
  };
}

const MAX_COOLDOWN_MS = 60 * 60 * 1000;

/** The gateway, i.e. the OpenCode provider, of "provider/model[#variant]". */
export const providerOf = (model: string): string => model.trim().split('/', 1)[0];

/** Canonical "provider/model" without "#variant", used for per-model breaker isolation when fallback shares a provider. */
export function modelKey(model: string): string {
  const raw = model.trim();
  const hash = raw.indexOf('#');
  return hash === -1 ? raw : raw.slice(0, hash);
}

/**
 * Breaker key for a model: provider-scoped across different gateways, or model-scoped ("provider/model")
 * when primary and fallback live on the same provider so a fallback success does not reset the broken primary.
 */
export function breakerKey(model: string, fallback?: string): string {
  const provider = providerOf(model);
  if (fallback && providerOf(fallback) === provider && modelKey(fallback) !== modelKey(model)) {
    return modelKey(model);
  }
  return provider;
}

/**
 * The model the owner chose for the one retry after an upstream failure: OPENCODE_FALLBACK_MODEL, even on the
 * primary's gateway. Read on every call. Undefined when unset or blank: upstream failures are then not retried.
 */
export function configuredFallback(): string | undefined {
  return process.env.OPENCODE_FALLBACK_MODEL?.trim() || undefined;
}

/** Whether the configured fallback can be used now, and if not, why. */
export type FallbackCheck =
  | { state: 'unset' }
  | { state: 'ok'; model: string }
  | { state: 'missing'; configured: string; reason: string };

/**
 * The configured fallback against the server's model list (or the error listing it failed with). A listed model
 * comes back in its canonical "provider/model[#variant]" form, as /model stores it.
 */
export function decideFallback(configured: string | undefined, models: ProviderModel[] | Error): FallbackCheck {
  if (!configured) return { state: 'unset' };
  if (models instanceof Error) return { state: 'missing', configured, reason: `无法读取 OpenCode 的模型列表（${models.message.slice(0, 80)}）` };
  if (!models.length) return { state: 'missing', configured, reason: 'OpenCode 模型列表为空（服务可能仍在初始化）' };
  const ref = findModelRef(models, configured);
  return ref ? { state: 'ok', model: formatModelRef(ref) } : { state: 'missing', configured, reason: '不在 OpenCode 的模型列表里' };
}

/**
 * The fallback as it stands now: models get removed from the server while the bot runs (on 2026-11-22 a retry
 * went to one that was gone), so this asks the server each time a fallback is about to be used. Never throws.
 */
export async function checkFallback(signal?: AbortSignal): Promise<FallbackCheck> {
  const configured = configuredFallback();
  if (!configured) return { state: 'unset' };
  const models = await listModels(signal).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
  return decideFallback(configured, models);
}

/**
 * checkFallback at startup, while the server may still be reloading providers/plugins right after a restart or
 * `opencode reload` (returning 503, an empty list, or a partial provider set before custom providers finish loading).
 * Retries any non-ok/non-unset result until about waitMs have passed. Never throws.
 */
export async function checkFallbackAtStartup(
  waitMs = 30_000,
  pauseMs = 2_000,
  probe: () => Promise<FallbackCheck> = () => checkFallback(),
): Promise<FallbackCheck> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const check = await probe();
    if (check.state !== 'missing' || Date.now() + pauseMs > deadline) return check;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
}

// ── circuit breaker ──────────────────────────────────────────────────────

interface GatewayState {
  /** Upstream failures since the gateway last answered. */
  failures: number;
  /** New tasks skip the gateway until then; 0 while it has not opened. */
  openUntil: number;
  cooldownMs: number;
}

const gateways = new Map<string, GatewayState>();

// Read on every call, like OPENCODE_FALLBACK_MODEL, so tests can change them between tasks.
const threshold = (): number => Number(process.env.OWB_BREAKER_THRESHOLD) || 3;
const cooldown = (): number => Number(process.env.OWB_BREAKER_COOLDOWN_MS) || 10 * 60 * 1000;

/**
 * Per-gateway circuit breaker, in memory only. threshold() upstream failures in a row open it for cooldown().
 * After that it is half-open: tasks try the gateway again, a success closes it, and another failure opens
 * it again for twice as long, up to MAX_COOLDOWN_MS.
 */
export const breaker = {
  /** Failures in a row that open a gateway's breaker. */
  get threshold(): number {
    return threshold();
  },

  isOpen: (provider: string, now: number = Date.now()): boolean => now < (gateways.get(provider)?.openUntil ?? 0),

  recordSuccess(provider: string): void {
    gateways.delete(provider);
  },

  /** True only when this failure opens a closed breaker. */
  recordFailure(provider: string, now: number = Date.now()): boolean {
    const state = gateways.get(provider) ?? { failures: 0, openUntil: 0, cooldownMs: 0 };
    gateways.set(provider, state);
    state.failures++;
    if (state.openUntil) {
      // A failed probe, or a task that was already on the gateway when the breaker opened.
      state.cooldownMs = Math.min(state.cooldownMs * 2, MAX_COOLDOWN_MS);
      state.openUntil = now + state.cooldownMs;
      return false;
    }
    if (state.failures < threshold()) return false;
    state.cooldownMs = cooldown();
    state.openUntil = now + state.cooldownMs;
    return true;
  },

  snapshot: (): Array<{ provider: string } & GatewayState> =>
    [...gateways].map(([provider, state]) => ({ provider, ...state })),
};

/** Tests only: forget every gateway's state. */
export function resetModelRouting(): void {
  gateways.clear();
}
