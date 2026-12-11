import { logger } from '../logger.js';
import type { ErrorKind } from '../model-routing.js';

/** Tokens and cost as OpenCode counts them; its token counts do not overlap. */
export interface Usage {
  /** Prompt tokens neither read from nor written to the cache. */
  input: number;
  /** Completion tokens, reasoning excluded. */
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  /** USD; 0 for a model OpenCode has no price for. */
  cost: number;
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** A session's usage from its tokens and cost fields; a missing field counts as 0. */
export function readUsage(session: any): Usage {
  const tokens = session?.tokens;
  return {
    input: count(tokens?.input),
    output: count(tokens?.output),
    reasoning: count(tokens?.reasoning),
    cacheRead: count(tokens?.cache?.read),
    cacheWrite: count(tokens?.cache?.write),
    cost: count(session?.cost),
  };
}

export const addUsage = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  reasoning: a.reasoning + b.reasoning,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cost: a.cost + b.cost,
});

/** What was used between two readings of a session's totals; undefined when either is unknown. */
export function usedSince(after: Usage | undefined, before: Usage | undefined): Usage | undefined {
  if (!after || !before) return undefined;
  const less = (key: keyof Usage) => Math.max(0, after[key] - before[key]);
  return {
    input: less('input'),
    output: less('output'),
    reasoning: less('reasoning'),
    cacheRead: less('cacheRead'),
    cacheWrite: less('cacheWrite'),
    cost: less('cost'),
  };
}

/** "provider.internal: control plan is unavailable" for structured errors, JSON otherwise. */
function describeError(error: any): string {
  if (!error) return 'unknown error';
  if (error.type || error.message) return [error.type, error.message].filter(Boolean).join(': ');
  return JSON.stringify(error);
}

/** provider.* types by their last segment; any other provider failure counts as a server error. */
const PROVIDER_KINDS = new Map<string, ErrorKind>([
  ['auth', 'auth'],
  ['quota', 'quota'],
  ['timeout', 'timeout'],
  ['transport', 'transport'],
  ['connect', 'transport'],
]);

/**
 * Errors OpenCode did not map to a provider.* type, by their text. The first match wins, so
 * "do request failed: HTTP 502" is a server error rather than a transport one.
 */
const UPSTREAM_TEXT: Array<[ErrorKind, RegExp]> = [
  ['quota', /HTTP 429|status(?:Code)?\D{0,3}429|rate.?limit|quota/i],
  ['server', /HTTP 5\d\d|status(?:Code)?\D{0,3}5\d\d|overloaded/i],
  ['timeout', /ETIMEDOUT|timed out|request timeout/i],
  ['transport', /do request failed|fetch failed|ECONNRESET|ECONNREFUSED|socket hang up/i],
];

/**
 * What a failed idle outcome means. Upstream failures (the gateway or its model) may pass on another
 * gateway; the rest (auth, a rejected permission, a bad request) would fail again.
 */
export function classifyIdleError(error: any): { message: string; kind: ErrorKind; upstream: boolean } {
  const message = `OpenCode 执行失败: ${describeError(error).slice(0, 500)}`;
  const type = String(error?.type ?? '');
  if (type.startsWith('provider.')) {
    // The first segment after "provider.": provider.auth.expired still counts as auth.
    const suffix = type.slice('provider.'.length).split('.')[0];
    // "limit" covers rate-limit, free-limit, budget-limit and model-budget-limit; a context limit is not quota.
    const kind = PROVIDER_KINDS.get(suffix) ?? (suffix.includes('limit') && !suffix.includes('context') ? 'quota' : 'server');
    return { message, kind, upstream: kind !== 'auth' };
  }
  // A rejection's message can be the user's own feedback, which says nothing about the model.
  if (type.startsWith('permission.')) return { message, kind: 'unknown', upstream: false };

  const text = typeof error === 'string' ? error : JSON.stringify(error ?? null);
  const match = UPSTREAM_TEXT.find(([, pattern]) => pattern.test(text));
  if (match) return { message, kind: match[0], upstream: true };
  const kind = /HTTP 4\d\d|invalid|unsupported|not found/i.test(text) ? 'bad_request' : 'unknown';
  return { message, kind, upstream: false };
}

/** Log a best-effort usage read failure and return undefined. */
export function logUsageFailure(sessionId: string, err: unknown): undefined {
  logger.warn('Failed to read session usage', { sessionId, error: String(err) });
  return undefined;
}
