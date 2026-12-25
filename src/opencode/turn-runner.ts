import { logger } from '../logger.js';
import type { ErrorKind } from '../model-routing.js';
import {
  api,
  completedCalls,
  createSession,
  eventStreamState,
  interruptSession,
  lastReport,
  listChildSessions,
  listPendingPermissions,
  replyPermission,
  REPLY_TOOL,
  REPORT_TOOL,
  sendTurn,
  SessionGone,
  sessionTotals,
  sessionUsage,
  steerSession,
  switchModel,
  syncRoleModels,
  takeInbox,
  type Admission,
  type PermissionDecision,
  type PermissionRequest,
  type Report,
  type RoleModels,
} from './client.js';
import { lastActivityAt, lastOutputAt, onWakeEvent } from './events.js';
import { classifyIdleError, usedSince, ZERO_USAGE, type Usage } from './usage.js';

export interface QueryOptions {
  /** Role-based default subagent models for this attempt. null clears a previous turn's role override. */
  roleModels?: RoleModels;
  prompt: string;
  cwd: string;
  /** OpenCode agent that owns the new session. */
  agent?: string;
  /**
   * "provider/model" or "provider/model#variant"; omitted means the agent's own model for a new session, and the
   * model it already has for a continued one.
   */
  model?: string;
  /**
   * Continue this session instead of creating one: prompt is its next turn, after a switch to model when the
   * session runs another. A session OpenCode no longer has ends the query with gone set, before anything ran.
   */
  sessionId?: string;
  title?: string;
  /** Local files (images) attached to the prompt. */
  files?: string[];
  /** Aborting interrupts the session; the result then has interrupted=true. */
  signal?: AbortSignal;
  onPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /** Called once the session exists, before the prompt is sent. */
  onSession?: (sessionId: string) => void;
  /**
   * More input for the same work that arrives while the query runs (follow-ups, /steer): take() hands over what came
   * since the last call, which a running turn takes in at its next step and an answered one gets as a turn of its own;
   * close() ends the query once nothing is waiting, true when it did, and must refuse more input from then on.
   */
  followUps?: FollowUps;
  /**
   * Called while the turn runs, at most once per poll: how long it has run, how many subagent sessions exist and
   * which tools are running in the session and in them (each name once, at most PROGRESS_TOOLS).
   */
  onProgress?: (update: { elapsedMs: number; children: number; idleMs: number; tools: string[] }) => void;
  /**
   * Called once per completed wechat_reply call of the root session, with its text: what the orchestrator tells the
   * user while it works. Never for subagent sessions or once the signal aborts; a callback that throws or rejects is
   * only logged.
   */
  onReply?: (update: { id: string; text: string }) => void | Promise<void>;
  /** The prompt of one more turn when the last one ended without a wechat_report call; without it, such a turn fails. */
  reportNudge?: string;
}

/** See QueryOptions.followUps. Both calls are synchronous, so nothing can come in between a check and a close. */
export interface FollowUps {
  take(): string[];
  close(): boolean;
  /** Optional wake callback when new input arrives while a turn is sleeping between polls. */
  onPush?(wake: () => void): () => void;
}

export interface QueryResult {
  /** The last turn's report; set exactly when the query did not fail. */
  report?: Report;
  sessionId: string;
  error?: string;
  interrupted?: boolean;
  /** The upstream model failed or went silent; another attempt may succeed. */
  upstream?: boolean;
  /** Set when OpenCode or a watchdog ended the turn, not for local failures such as an unreachable server. */
  errorKind?: ErrorKind;
  /** The session to continue is gone from OpenCode; nothing ran. */
  gone?: boolean;
  /** What this query's turns used in the session and its subagent sessions; undefined when OpenCode could not say. */
  usage?: Usage;
}

const TURN_TIMEOUT_MS = 30 * 60 * 1000;
/** The model must show its first output (any content part) this soon after the prompt is admitted. */
const FIRST_RESPONSE_TIMEOUT_MS = Number(process.env.OPENCODE_FIRST_RESPONSE_TIMEOUT_MS) || 120_000;
/** Once it has answered, something in the session tree must change at least this often. */
const STALL_TIMEOUT_MS = Number(process.env.OPENCODE_STALL_TIMEOUT_MS) || 180_000;
/** Fallback poll interval without SSE (and while disconnected). */
const FALLBACK_POLL_MS = 1500;
/** Low-frequency safety poll when the SSE event stream is connected and wakes turns on state changes. */
const CONNECTED_POLL_MS = 5000;
/** Running tool names a progress update carries at most. */
const PROGRESS_TOOLS = 5;

/** The turn was stopped (abort signal, /stop, or an interrupted idle outcome). */
export class TurnInterrupted extends Error {
  constructor(message = '任务已停止') {
    super(message);
    this.name = 'TurnInterrupted';
  }
}

/** OpenCode ended the turn with a failure, or a watchdog ended it. */
export class TurnFailed extends Error {
  readonly errorKind: ErrorKind;

  constructor(message: string, errorKind: ErrorKind = 'unknown') {
    super(message);
    this.name = 'TurnFailed';
    this.errorKind = errorKind;
  }
}

/** The upstream model failed or stopped making progress; another attempt may succeed. */
export class UpstreamError extends TurnFailed {
  constructor(message: string, errorKind: ErrorKind = 'server') {
    super(message, errorKind);
    this.name = 'UpstreamError';
  }
}

/** A watchdog gave up on a silent upstream model. */
export class TurnTimeout extends UpstreamError {
  constructor(message: string) {
    super(message, 'timeout');
    this.name = 'TurnTimeout';
  }
}

/** Names of the tool calls that are still executing. */
function runningTools(messages: any[]): string[] {
  return messages.flatMap((m) =>
    (Array.isArray(m?.content) ? m.content : [])
      .filter((part: any) => part?.type === 'tool' && part.state?.status === 'running')
      .map((part: any) => String(part.name)),
  );
}

/**
 * What moves while a model works: new messages and parts, their timestamps and tool states.
 * Part text only shows up once the part has finished streaming.
 */
function progressSignature(messages: any[]): string {
  return JSON.stringify(
    messages.map((m) => [
      m?.id,
      m?.time,
      (Array.isArray(m?.content) ? m.content : []).map((part: any) => [part?.type, part?.state?.status, part?.time, part?.text?.length]),
    ]),
  );
}

/** Oldest first, including every automatic resume since this prompt. A long turn must not lose an outstanding
 * handoff off the back of the first page. A cursor already encodes the order. */
async function turnMessages(sessionId: string, { since, id }: Admission, signal?: AbortSignal): Promise<any[]> {
  const newestFirst: any[] = [];
  let cursor: string | undefined;
  do {
    const query = cursor ? `cursor=${encodeURIComponent(cursor)}` : 'order=desc';
    const page = await api<{ data: any[]; cursor?: { next?: string } }>(
      `/api/session/${sessionId}/message?limit=100&${query}`,
      { signal },
    );
    for (const m of page.data) {
      if ((m.time?.created ?? 0) < since) return id ? [] : newestFirst.reverse();
      newestFirst.push(m);
      if (id && m.id === id) return newestFirst.reverse();
    }
    cursor = page.cursor?.next;
  } while (cursor);
  // An admitted input can still be queued. Do not accept an idle from the preceding turn in the same millisecond.
  return id ? [] : newestFirst.reverse();
}

/** Project the server's handoffs and receipts in transcript order. A completed subagent *tool call* with
 * metadata.status=running only means the handoff succeeded. A foreground call on 2.2.1 has no pending receipt. */
function backgroundWork(messages: any[]) {
  const receipts = new Map<string, number | undefined>(); // undefined: waiting for this child's next terminal result
  let answerFrom = 0;
  for (const [i, m] of messages.entries()) {
    if (m.type === 'assistant') {
      for (const part of m.content ?? []) {
        const meta = part.state?.metadata;
        if (part.type === 'tool' && part.name === 'subagent' && part.state?.status === 'completed' && meta?.status === 'running') {
          if (typeof meta.sessionID !== 'string' || !meta.sessionID) throw new Error('OpenCode 后台子任务缺少会话 ID');
          receipts.set(meta.sessionID, undefined); // re-arms an existing child on a follow-up, too
        }
      }
    } else if (m.type === 'synthetic' && m.metadata?.source === 'subagent' && receipts.has(m.metadata.childID)) {
      // In 2.3/2.4 metadata.state describes this *period*. The server-generated opening tag says 'running'
      // if the child still owns background work. Never interpret the child's prose or a user-supplied tag.
      const partial = /^<(?:subagent|background-result kind="subagent") sessionID="[^"]+" state="running"(?:\s|>)/.test(m.text ?? '');
      const terminal = ['completed', 'error', 'cancelled'].includes(m.metadata.state) && !partial;
      receipts.set(m.metadata.childID, terminal ? m.time.created : undefined);
      answerFrom = i + 1; // even a plausible report from before the last receipt is stale
    } else if (m.type === 'idle' && i < messages.length - 1) {
      answerFrom = i + 1;
    }
  }
  return { receipts, answerFrom };
}

/**
 * Hands onReply each completed wechat_reply call of the root session once, oldest first, by its call id. Checked
 * when the callback is due, not when it is queued: an abort in between drops the note.
 */
function announceReplies(sessionId: string, assistants: any[], announced: Set<string>, options: QueryOptions): void {
  for (const { id, input } of completedCalls(assistants, REPLY_TOOL)) {
    const text = typeof input?.text === 'string' ? input.text.trim() : '';
    if (!id || announced.has(id) || !text) continue;
    announced.add(id);
    Promise.resolve()
      .then(() => (options.signal?.aborted ? undefined : options.onReply?.({ id, text })))
      .catch((err) => logger.debug('Reply callback failed', { sessionId, callId: id, error: String(err) }));
  }
}

/**
 * Wait until the next poll is due, a relevant SSE wake event arrives, a follow-up is pushed, or signal aborts.
 * When SSE is connected we sleep up to CONNECTED_POLL_MS (bounded by the remaining watchdog window so tight
 * timeouts are still noticed promptly); without SSE we keep the shorter FALLBACK_POLL_MS interval.
 */
function waitForNextPoll(
  ms: number,
  watched: () => Set<string>,
  followUps: FollowUps | undefined,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      unsubEvent();
      unsubFollowUp?.();
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const unsubEvent = onWakeEvent((sid) => {
      if (sid === undefined || watched().has(sid)) finish();
    });
    const unsubFollowUp = followUps?.onPush?.(finish);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Watch a turn until it goes idle, answering permission requests on the way and handing over the orchestrator's
 * wechat_reply notes (announceReplies). Two watchdogs give up on a silent upstream model: no first output within
 * FIRST_RESPONSE_TIMEOUT_MS, or no sign of progress in the session or its subagent sessions for STALL_TIMEOUT_MS.
 * When the SSE event stream is connected, WAKE_EVENTS wake this loop immediately and the fallback sleep widens to
 * CONNECTED_POLL_MS; otherwise it polls every FALLBACK_POLL_MS.
 * Background handoffs may give the parent several idle/resume rounds. Only a report after the final result counts;
 * undefined after that round, and only then, lets openCodeQuery ask for a missing report.
 */
/**
 * Whether the root session has already delivered a completed wechat_report after every real work tool call
 * and with no tools still executing: OpenCode would otherwise run one extra trailing LLM round just to turn
 * the tool acknowledgment into an empty idle step.
 */
function readyReportBeforeIdle(messages: any[]): Report | undefined {
  let latest: Report | undefined;
  let lastReportIdx = -1;
  let lastWorkIdx = -1;
  let partIdx = 0;
  for (const m of messages) {
    if (m?.type !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      partIdx++;
      if (part?.type !== 'tool') continue;
      const status = part.state?.status;
      if (status === 'running' || status === 'pending') return undefined;
      if (part.name === REPORT_TOOL && status === 'completed') {
        const rep = lastReport([{ content: [part] }]);
        if (rep) {
          latest = rep;
          lastReportIdx = partIdx;
        }
      } else if (part.name !== REPLY_TOOL) {
        lastWorkIdx = partIdx;
      }
    }
  }
  return latest && lastReportIdx > lastWorkIdx ? latest : undefined;
}

interface WaitResult {
  report?: Report;
  /** True when wechat_report completed before OpenCode reached idle; caller interrupts the trailing empty turn. */
  earlyExit?: boolean;
}

async function waitForTurn(sessionId: string, admission: Admission, options: QueryOptions, held: string[]): Promise<WaitResult> {
  const startedAt = Date.now();
  const deadline = startedAt + TURN_TIMEOUT_MS;
  const handledPermissions = new Set<string>();
  const announced = new Set<string>();
  const watchedIds = new Set<string>([sessionId]);
  let progress = '';
  let progressAt = startedAt;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new TurnInterrupted();

    const incoming = options.followUps?.take() ?? [];
    if (incoming.length) {
      try {
        await steerSession(sessionId, incoming.join('\n\n'), options.signal);
        logger.info('Follow-up steered into the running turn', { sessionId, inputs: incoming.length });
      } catch (err) {
        held.push(...incoming);
        logger.warn('Follow-up steer failed; it gets the next turn', { sessionId, error: String(err) });
      }
    }

    const turn = await turnMessages(sessionId, admission, options.signal);
    const { receipts, answerFrom } = backgroundWork(turn);
    const assistants = turn.filter((m) => m.type === 'assistant');
    if (options.onReply) announceReplies(sessionId, assistants, announced, options);

    // An earlier turn's child can be reused. Keep its permissions and its watchdog live across parent idles.
    const children = (await listChildSessions(sessionId).catch(() => [])).filter(
      (child) => (child.created ?? admission.since) >= admission.since || receipts.has(child.id),
    );
    const childIds = [...new Set([...children.map((c) => c.id), ...receipts.keys()])];
    watchedIds.clear();
    watchedIds.add(sessionId);
    for (const id of childIds) watchedIds.add(id);

    const pending = (await Promise.all([sessionId, ...childIds].map(listPendingPermissions))).flat();
    for (const request of pending) {
      if (handledPermissions.has(request.id)) continue;
      handledPermissions.add(request.id);

      let decision: PermissionDecision = 'reject';
      if (options.onPermission) {
        try {
          decision = await options.onPermission(request);
        } catch (err) {
          logger.warn('Permission handler failed, rejecting', { error: String(err), requestId: request.id });
        }
      }

      try {
        await replyPermission(request.sessionId, request.id, decision);
        logger.info('Permission replied', {
          requestId: request.id,
          sessionId: request.sessionId,
          action: request.action,
          decision,
        });
      } catch (err) {
        logger.warn('Failed to reply permission', {
          requestId: request.id,
          sessionId: request.sessionId,
          error: String(err),
        });
      }
    }

    // A session waiting on the user is not a silent model, however long the answer takes.
    if (pending.length) progressAt = Date.now();

    if (options.signal?.aborted) throw new TurnInterrupted();
    const waitingChildren =
      [...receipts.values()].includes(undefined) ||
      children.some((child) => {
        const receipt = receipts.get(child.id);
        return receipt !== undefined && ((child.busy ?? 0) > (child.idle ?? 0) || (child.idle ?? 0) > receipt);
      });
    const idle = turn.at(-1);
    if (idle?.type === 'idle') {
      if (idle.outcome === 'failed') {
        const { message, kind, upstream } = classifyIdleError(idle.error);
        throw upstream ? new UpstreamError(message, kind) : new TurnFailed(message, kind);
      }
      if (idle.outcome === 'interrupted') {
        throw new TurnInterrupted('OpenCode 执行被中断');
      }
      if (!waitingChildren) return { report: lastReport(turn.slice(answerFrom).filter((m) => m.type === 'assistant')) };
    } else if (!waitingChildren && !pending.length) {
      // Early-exit: wechat_report already succeeded after all work finished; skip OpenCode's trailing empty LLM turn.
      const early = readyReportBeforeIdle(turn.slice(answerFrom));
      if (early) {
        logger.info('Early exit after completed wechat_report', { sessionId, status: early.status });
        return { report: early, earlyExit: true };
      }
    }

    const childMessages = (
      await Promise.all(
        childIds.map((id) =>
          api<{ data: any[] }>(`/api/session/${id}/message?limit=5&order=desc`).then((o) => o.data || [], () => []),
        ),
      )
    ).flat();
    // A running tool is local work (a build, a long command), not a silent model. The root's subagent calls
    // are judged by their child sessions; a child's own subagent call runs in a session not watched here.
    const tools = [...runningTools(turn).filter((name) => name !== 'subagent'), ...runningTools(childMessages)];
    const working = tools.length > 0;
    const signature = progressSignature([...turn, ...childMessages]);
    const now = Date.now();
    if (working || signature !== progress) {
      progress = signature;
      progressAt = now;
    }
    // The event stream shows reasoning, text and tool input while they stream; a snapshot only once they are done.
    const streamedAt = lastActivityAt([sessionId, ...childIds]);
    if (streamedAt !== undefined && streamedAt > progressAt) progressAt = streamedAt;
    const responded =
      turn.some((m) => m?.type === 'assistant' && (m.content?.length || m.time?.streamed)) ||
      (lastOutputAt([sessionId]) ?? 0) >= startedAt;
    if (!responded && now - startedAt > FIRST_RESPONSE_TIMEOUT_MS) {
      throw new TurnTimeout(`上游模型 ${FIRST_RESPONSE_TIMEOUT_MS / 1000} 秒无响应`);
    }
    if (responded && now - progressAt > STALL_TIMEOUT_MS) {
      throw new TurnTimeout(`上游模型 ${STALL_TIMEOUT_MS / 1000} 秒无进展`);
    }
    try {
      options.onProgress?.({
        elapsedMs: now - startedAt,
        children: childIds.length,
        idleMs: now - progressAt,
        tools: [...new Set(tools)].slice(0, PROGRESS_TOOLS),
      });
    } catch (err) {
      logger.debug('Progress callback failed', { sessionId, error: String(err) });
    }

    const baseSleep = eventStreamState()?.connected ? CONNECTED_POLL_MS : FALLBACK_POLL_MS;
    const budgetMs = responded ? Math.max(200, STALL_TIMEOUT_MS - (now - progressAt)) : Math.max(200, FIRST_RESPONSE_TIMEOUT_MS - (now - startedAt));
    const sleepMs = Math.min(baseSleep, budgetMs);
    await waitForNextPoll(sleepMs, () => watchedIds, options.followUps, options.signal);
  }

  throw new Error('OpenCode 执行超时（30 分钟）');
}

/**
 * Run one piece of work: a turn in a new session, or the next turn of options.sessionId, after a switch to
 * options.model when given. Input for the same work that came while it ran and that no turn took in (follow-ups the
 * turn had answered by, a steer that came after its last step) then gets a turn of its own, until close() finds
 * nothing waiting; the answer is the last turn's report. A last turn without one gets one more turn, with
 * options.reportNudge, to give it; still none, and the query fails. usage counts these turns only: a continued
 * session's totals from before are subtracted.
 */
export async function openCodeQuery(options: QueryOptions): Promise<QueryResult> {
  const { prompt, cwd, agent, model, title, files, signal } = options;
  const continued = options.sessionId;
  logger.info('Starting OpenCode query', { cwd, agent, model, continued, promptLength: prompt.length, files: files?.length ?? 0 });

  let sessionId = continued ?? '';
  // A new session starts from nothing; a continued one's totals so far are read before its turn.
  let before: Usage | undefined = ZERO_USAGE;
  // Whether OpenCode took a turn: a session gone after that is an error like any other, not a reason to start afresh.
  let admitted = false;
  // Follow-ups whose steer failed, for the next turn.
  const held: string[] = [];
  /** text as the session's next turn, and the answer to it. */
  const turn = async (text: string, turnFiles?: string[]): Promise<WaitResult> => {
    const admission = await sendTurn(sessionId, text, turnFiles);
    admitted = true;
    return waitForTurn(sessionId, admission, options, held);
  };
  try {
    if (continued) {
      // Best effort, as usage is: only a session that is gone stops the query here.
      before = await sessionTotals(continued).catch((err: unknown) => {
        if (err instanceof SessionGone) throw err;
        logger.warn('Failed to read session usage', { sessionId: continued, error: String(err) });
        return undefined;
      });
      if (model) await switchModel(continued, model);
      // The server and daemon may have different environments. Bind role selection to this particular turn,
      // including a retry or a newly set /model on a session that used a role override before.
      await syncRoleModels(continued, options.roleModels);
    } else {
      sessionId = await createSession(title || '微信任务', cwd, agent, model, options.roleModels);
    }
    options.onSession?.(sessionId);
    if (signal?.aborted) throw new TurnInterrupted();

    let waitResult = await turn(prompt, files);
    let report = waitResult.report;
    let needsInterrupt = Boolean(waitResult.earlyExit);
    for (;;) {
      // Synchronous from take() to close(), once the inbox has been read: nothing can come in between.
      const waiting = [...held.splice(0), ...(await takeInbox(sessionId)), ...(options.followUps?.take() ?? [])];
      if (waiting.length) {
        if (needsInterrupt) {
          await interruptSession(sessionId).catch(() => {});
          needsInterrupt = false;
        }
        logger.info('Another turn for input the last one did not take in', { sessionId, inputs: waiting.length });
        waitResult = await turn(waiting.join('\n\n'));
        report = waitResult.report;
        needsInterrupt = Boolean(waitResult.earlyExit);
        continue;
      }
      if (!options.followUps || options.followUps.close()) break;
    }
    if (!report && options.reportNudge) {
      logger.warn('Turn ended without a report; asking for it', { sessionId });
      waitResult = await turn(options.reportNudge);
      report = waitResult.report;
      needsInterrupt = Boolean(waitResult.earlyExit);
    }
    if (!report) throw new TurnFailed('OpenCode 执行结束，但模型没有给出最终回复');
    // Abort OpenCode's useless trailing empty turn asynchronously so delivery is never delayed.
    if (needsInterrupt) void interruptSession(sessionId).catch(() => {});
    logger.info('OpenCode query completed', { sessionId, status: report.status, replyLength: report.reply.length, earlyExit: needsInterrupt });
    return { report, sessionId, usage: usedSince(await sessionUsage(sessionId), before) };
  } catch (err) {
    if (err instanceof SessionGone && !admitted) {
      logger.warn('Session to continue is gone', { sessionId });
      return { sessionId, error: err.message, gone: true };
    }
    const interrupted = err instanceof TurnInterrupted || signal?.aborted === true;
    const upstream = err instanceof UpstreamError;
    // Errors from the local OpenCode server itself (unreachable, HTTP errors) have no kind and are never upstream.
    const errorKind = err instanceof TurnFailed ? err.errorKind : undefined;
    const error = interrupted && !(err instanceof TurnInterrupted) ? '任务已停止' : err instanceof Error ? err.message : String(err);
    // Timeouts, aborts and transport errors can leave the session executing on the server; an idle one is a no-op.
    if (sessionId) await interruptSession(sessionId);
    // Read once the interrupt is in, so the stopped sessions are counted as they ended.
    const usage = sessionId ? usedSince(await sessionUsage(sessionId), before) : undefined;
    if (interrupted) logger.info('OpenCode query interrupted', { sessionId });
    else logger.error('OpenCode query failed', { sessionId, error, upstream, errorKind });
    return { sessionId, error, interrupted, upstream, errorKind, usage };
  }
}
