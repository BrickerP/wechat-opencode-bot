// Direct OpenAI-compatible chat client for L0/L1 fast-path and low-latency routing.
// Bypasses OpenCode's full session/skill/MCP stack when OWB_DIRECT_LLM_URL is configured.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from './logger.js';
import type { Usage } from './opencode/usage.js';

export type DirectEffort = 'none' | 'low' | 'medium' | 'high' | 'max';

export interface DirectChatOptions {
  system?: string;
  user: string;
  /** Model ID without provider prefix, e.g. "DeepSeek-V4.1-Flash-1214". Defaults to configured direct model. */
  model?: string;
  /** Fallback model ID on upstream 429/5xx/timeout/network failure. */
  fallbackModel?: string;
  effort?: DirectEffort;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface DirectChatResult {
  text: string;
  model: string;
  usedFallback: boolean;
  ttftMs: number;
  totalMs: number;
  usage: Usage;
}

const KEY_COOLDOWN_MS = 10 * 60_000;
const disabledKeys = new Map<string, number>();

/** Strip "provider/" prefix and "#variant" suffix from a canonical OpenCode model ref. */
export function bareModelId(ref: string | undefined): string | undefined {
  const raw = ref?.trim();
  if (!raw) return undefined;
  const noVariant = raw.includes('#') ? raw.slice(0, raw.indexOf('#')) : raw;
  const slash = noVariant.indexOf('/');
  const id = slash >= 0 ? noVariant.slice(slash + 1) : noVariant;
  return id.trim() || undefined;
}

/** Read a KEY=VALUE line from an env file if present. */
function readEnvFileKey(file: string, name: string): string | undefined {
  try {
    const text = readFileSync(file, 'utf-8');
    const match = text.match(new RegExp(`^\\s*(?:export\\s+)?${name}=["']?([^"'\\s]+)`, 'm'));
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** Resolve direct API base URL (without trailing slash), or undefined when direct LLM is disabled. */
export function directLlmUrl(): string | undefined {
  const url = process.env.OWB_DIRECT_LLM_URL?.trim();
  return url ? url.replace(/\/+$/, '') : undefined;
}

/**
 * Resolve API keys for direct calls: primary key first, plus optional shared secondary keys
 * (used for DeepSeek models, matching oneapi-key-split semantics with automatic fallback to primary on 401/403).
 */
function resolveKeys(): { primary?: string; shared: string[] } {
  const envFile = process.env.OWB_DIRECT_ENV_FILE?.trim() || join(homedir(), '.config', 'opencode', '.env.oneapi');
  const read = (name: string) => process.env[name]?.trim() || readEnvFileKey(envFile, name);
  const primary = process.env.OWB_DIRECT_LLM_KEY?.trim() || read('ONEAPI_TOKEN');
  const explicitShared = (process.env.OWB_DIRECT_LLM_SHARED_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const shared = explicitShared.length
    ? explicitShared
    : [read('ONEAPI_TOKEN_2'), read('ONEAPI_TOKEN_3')].filter((k): k is string => Boolean(k));
  return { primary, shared };
}

/** Pick an API key for the given model, respecting 401/403 cooldowns. */
function pickKey(model: string, exclude?: string): string | undefined {
  const { primary, shared } = resolveKeys();
  const now = Date.now();
  if (/deepseek/i.test(model) && shared.length) {
    const candidates = shared.filter((k) => k !== exclude && now >= (disabledKeys.get(k) ?? 0));
    if (candidates.length) return candidates[Math.floor(Math.random() * candidates.length)];
  }
  if (primary && primary !== exclude) return primary;
  return shared.find((k) => k !== exclude && now >= (disabledKeys.get(k) ?? 0));
}

export function directLlmEnabled(): boolean {
  if (process.env.OWB_DIRECT_LLM === 'false') return false;
  return Boolean(directLlmUrl() && resolveKeys().primary);
}

export function directDefaultModel(): string | undefined {
  return process.env.OWB_DIRECT_LLM_MODEL?.trim() || bareModelId(process.env.OPENCODE_DEFAULT_MODEL);
}

export function directFallbackModel(): string | undefined {
  return process.env.OWB_DIRECT_LLM_FALLBACK_MODEL?.trim() || bareModelId(process.env.OPENCODE_FALLBACK_MODEL);
}

export function directRouterModel(): string | undefined {
  return process.env.OWB_DIRECT_ROUTER_MODEL?.trim() || bareModelId(process.env.OPENCODE_ROUTER_MODEL) || directDefaultModel();
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function requestOnce(
  baseUrl: string,
  apiKey: string,
  model: string,
  options: DirectChatOptions,
): Promise<{ status: number; bodyText?: string; result?: Omit<DirectChatResult, 'usedFallback'> }> {
  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (options.system) messages.push({ role: 'system', content: options.system });
  messages.push({ role: 'user', content: options.user });

  const payload: Record<string, unknown> = {
    model,
    messages,
    stream: false,
    max_tokens: options.maxTokens ?? 2048,
  };
  if (options.effort !== undefined) payload.reasoning_effort = options.effort;
  if (options.temperature !== undefined) payload.temperature = options.temperature;

  const startedAt = Date.now();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: options.signal,
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    return { status: res.status, bodyText: bodyText.slice(0, 300) };
  }

  const data = (await res.json()) as any;
  const totalMs = Date.now() - startedAt;
  const text = String(data?.choices?.[0]?.message?.content ?? '').trim();
  const u = data?.usage ?? {};
  const promptDetails = u.prompt_tokens_details ?? {};
  const completionDetails = u.completion_tokens_details ?? {};
  const cacheRead = Number(promptDetails.cached_tokens) || 0;
  const cacheWrite = Number(promptDetails.cache_write_tokens) || 0;
  const promptTotal = Number(u.prompt_tokens) || 0;
  const reasoning = Number(completionDetails.reasoning_tokens) || 0;
  const completionTotal = Number(u.completion_tokens) || 0;
  const usage: Usage = {
    input: Math.max(0, promptTotal - cacheRead - cacheWrite),
    output: Math.max(0, completionTotal - reasoning),
    reasoning,
    cacheRead,
    cacheWrite,
    cost: 0,
  };
  return {
    status: 200,
    result: { text, model, ttftMs: totalMs, totalMs, usage },
  };
}

/**
 * Call an OpenAI-compatible chat endpoint directly with key failover (401/403 -> primary key)
 * and optional model fallback (429/5xx/network -> fallbackModel).
 */
export async function directChat(options: DirectChatOptions): Promise<DirectChatResult> {
  const baseUrl = directLlmUrl();
  if (!baseUrl) throw new Error('OWB_DIRECT_LLM_URL is not configured');
  const primaryModel = options.model || directDefaultModel();
  if (!primaryModel) throw new Error('Direct LLM model is not configured');

  const attemptModel = async (model: string, isFallback: boolean): Promise<DirectChatResult> => {
    const key = pickKey(model);
    if (!key) throw new Error('No direct LLM API key available');
    // Reasoning models on fallback need generous max_tokens (includes reasoning) and never accept effort='none' universally.
    const opts: DirectChatOptions = isFallback
      ? {
          ...options,
          effort: options.effort === 'none' ? 'low' : options.effort,
          maxTokens: Math.max(options.maxTokens ?? 2048, 4096),
          temperature: undefined,
        }
      : options;
    let res = await requestOnce(baseUrl, key, model, opts);
    if ((res.status === 401 || res.status === 403)) {
      disabledKeys.set(key, Date.now() + KEY_COOLDOWN_MS);
      const retryKey = pickKey(model, key);
      if (retryKey) {
        logger.warn('Direct LLM key rejected; retrying with primary key', { model, status: res.status });
        res = await requestOnce(baseUrl, retryKey, model, opts);
      }
    }
    if (res.status !== 200 || !res.result) {
      const err = new Error(`Direct LLM HTTP ${res.status}: ${res.bodyText ?? ''}`.trim()) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    if (!res.result.text) {
      const err = new Error(`Direct LLM returned empty content (${model})`) as Error & { status?: number };
      err.status = 502;
      throw err;
    }
    return { ...res.result, usedFallback: isFallback };
  };

  try {
    return await attemptModel(primaryModel, false);
  } catch (err) {
    if (options.signal?.aborted) throw err;
    const status = (err as { status?: number })?.status;
    const retryable = status === undefined || isRetryableStatus(status);
    const fb = options.fallbackModel ?? directFallbackModel();
    if (!retryable || !fb || fb === primaryModel) throw err;
    logger.warn('Direct LLM primary failed; retrying with fallback model', {
      primaryModel,
      fallbackModel: fb,
      error: err instanceof Error ? err.message : String(err),
    });
    return await attemptModel(fb, true);
  }
}

/** Tests only: clear disabled key cooldowns. */
export function resetDirectLlmState(): void {
  disabledKeys.clear();
}
