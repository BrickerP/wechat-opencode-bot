import { execSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { logger } from '../logger.js';
import { createEventStream, type EventStream, type EventStreamState } from './events.js';
import { addUsage, logUsageFailure, readUsage, type Usage } from './usage.js';

export interface PermissionRequest {
  id: string;
  /** The session that asked: the orchestrator or one of its subagent sessions. */
  sessionId: string;
  action: string;
  resources: string[];
  message?: string;
}

export type PermissionDecision = 'once' | 'always' | 'reject';

/** The tools the WeChat orchestrators end a turn and talk to the user with: plugin/wechat-bridge.js adds them. */
export const REPORT_TOOL = 'wechat_report';
export const REPLY_TOOL = 'wechat_reply';

/** How the orchestrator says its turn ended; needs_input when its reply asks the user something. */
export const REPORT_STATUSES = ['done', 'needs_input', 'blocked', 'failed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** A turn's wechat_report call: the answer for the user and what the task records. */
export interface Report {
  status: ReportStatus;
  reply: string;
  summary: string;
  /** Facts for agentmemory, "[mem_x] text" to replace that memory (agentmemory.ts). */
  memory: string[];
  /** Paths to send after the reply, as given and not yet checked (checkTaskFiles in orchestrator.ts). */
  files: string[];
}

export interface ProviderModel {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  variants: string[];
}

export type ModelRef = { providerID: string; id: string; variant?: string };

/** Role-based default subagent models attached to a root session's metadata for plugin/wechat-bridge.js. */
export interface RoleModels {
  general?: string | null;
  explore?: string | null;
}

export interface ChildSessionInfo {
  id: string;
  title: string;
  agent?: string;
  created?: number;
  busy?: number;
  idle?: number;
  usage: Usage;
}

export type Admission = { since: number; id?: string };

const OPENCODE_URL = (process.env.OPENCODE_URL || 'http://127.0.0.1:4096').replace(/\/+$/, '');
const OPENCODE_PORT = Number(process.env.OPENCODE_PORT || 4096);
const OPENCODE_PASSWORD = process.env.OPENCODE_SERVER_PASSWORD || '';
const DESKTOP_OPENCODE_BIN = '/Applications/OpenCode.app/Contents/Resources/opencode-cli';

/** The id of plugin/wechat-bridge.js, which adds REPORT_TOOL and REPLY_TOOL. */
export const BRIDGE_PLUGIN = 'wechat-bridge';

/** OpenCode's 404 for a session that does not exist, as opposed to a route it does not have. */
const SESSION_NOT_FOUND = /-> HTTP 404: .*"SessionNotFoundError"/;

/** The session to continue no longer exists on the server. */
export class SessionGone extends Error {
  constructor(sessionId: string) {
    super(`会话 ${sessionId} 已不存在`);
    this.name = 'SessionGone';
  }
}

/** For a .catch: a request about a session that is gone throws SessionGone, any other failure itself. */
export function rethrowGone(err: unknown): never {
  const match = SESSION_NOT_FOUND.exec(String(err));
  if (match) throw new SessionGone(/sessionID":"([^"]+)"/.exec(String(err))?.[1] ?? '');
  throw err;
}

function authHeaders(): Record<string, string> {
  if (!OPENCODE_PASSWORD) return {};
  const token = Buffer.from(`opencode:${OPENCODE_PASSWORD}`).toString('base64');
  return { Authorization: `Basic ${token}` };
}

let events: EventStream | undefined;

/**
 * Follow the server's event stream, which shows a turn's progress while it streams (see events.ts). The daemon and
 * --simulate start it; the short commands do not, and a turn without it is judged from polling alone.
 */
export function startEventStream(): void {
  events ??= createEventStream(`${OPENCODE_URL}/api/event`, authHeaders());
}

/** Close the event stream, so a short-lived process can exit. */
export function stopEventStream(): void {
  events?.stop();
  events = undefined;
}

/** The stream's state for /doctor; undefined when this process does not follow it. */
export const eventStreamState = (): EventStreamState | undefined => events?.state();

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...authHeaders(),
    ...((init.headers as Record<string, string>) || {}),
  };
  if (init.body) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${OPENCODE_URL}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${init.method || 'GET'} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  if (res.status === 204) return undefined as T;
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return (await res.text()) as unknown as T;
  }
  return (await res.json()) as T;
}

function resolveOpenCodeBin(): string | undefined {
  if (existsSync(DESKTOP_OPENCODE_BIN)) return DESKTOP_OPENCODE_BIN;
  try {
    execSync(process.platform === 'win32' ? 'where opencode' : 'which opencode', { stdio: 'ignore' });
    return 'opencode';
  } catch {
    return undefined;
  }
}

async function waitForService(maxAttempts: number = 120): Promise<boolean> {
  for (let i = 0; i < maxAttempts; i++) {
    if (await pingOpenCode()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

function startOpenCodeService(bin: string, cwd?: string): void {
  logger.info('Starting OpenCode service', { bin, port: OPENCODE_PORT, password: Boolean(OPENCODE_PASSWORD) });
  console.log(`正在启动 OpenCode 服务 (端口: ${OPENCODE_PORT})...`);

  try {
    const child = spawn(
      bin,
      ['serve', '--hostname', '127.0.0.1', '--port', String(OPENCODE_PORT)],
      {
        cwd: cwd || process.cwd(),
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, OPENCODE_SERVER_PASSWORD: OPENCODE_PASSWORD || undefined },
      },
    );
    child.unref();
  } catch (e) {
    logger.warn('Start command failed', { error: String(e) });
  }
}

/** GET /api/info; throws if the server cannot be reached. version is undefined if it reports none. */
export async function openCodeInfo(signal?: AbortSignal): Promise<{ version?: string }> {
  const info = await api<{ version?: unknown }>('/api/info', { signal });
  return { version: typeof info?.version === 'string' ? info.version : undefined };
}

export async function pingOpenCode(): Promise<boolean> {
  try {
    await openCodeInfo();
    return true;
  } catch {
    return false;
  }
}

/** The agents the server has loaded, hidden ones included. A session names its agent by id. */
export async function listAgents(signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
  const out = await api<{ data: any[] }>('/api/agent', { signal });
  return (out.data || []).map((a) => ({ id: String(a.id), name: a.name || a.id }));
}

/** The server plugins OpenCode has loaded, each active or with the error it failed with. */
export async function listPlugins(signal?: AbortSignal): Promise<Array<{ id: string; active: boolean; error?: string }>> {
  const out = await api<{ data: any[] }>('/api/plugin', { signal });
  return (out.data || []).map((p) => ({
    id: String(p.id ?? ''),
    active: p.state?.status === 'active',
    error: typeof p.state?.error === 'string' ? p.state.error : undefined,
  }));
}

export async function initOpenCode(cwd?: string): Promise<void> {
  if (await pingOpenCode()) {
    logger.info('OpenCode client connected', { url: OPENCODE_URL });
    return;
  }
  logger.warn('Failed to connect to OpenCode, checking installation');

  const bin = resolveOpenCodeBin();
  if (!bin) {
    throw new Error('OpenCode 未安装。请先安装 OpenCode 2：\nnpm install -g @opencode/cli');
  }

  console.log('OpenCode 已安装，但服务未启动');
  startOpenCodeService(bin, cwd);

  console.log('等待 OpenCode 服务启动...');
  if (!(await waitForService())) {
    throw new Error(
      `OpenCode 服务启动失败或超时。\n` +
        `请手动启动: OPENCODE_SERVER_PASSWORD=... opencode serve --hostname 127.0.0.1 --port ${OPENCODE_PORT}`,
    );
  }

  console.log('✅ OpenCode 服务已启动');
  logger.info('OpenCode service started successfully');
}

export function parseModelRef(model: string): ModelRef | undefined {
  const value = model.trim();
  if (!value) return undefined;

  let body = value;
  let variant: string | undefined;
  const hash = body.indexOf('#');
  if (hash !== -1) {
    variant = body.slice(hash + 1) || undefined;
    body = body.slice(0, hash);
  }

  const slash = body.indexOf('/');
  if (slash === -1) return undefined;
  const providerID = body.slice(0, slash);
  const id = body.slice(slash + 1);
  if (!providerID || !id) return undefined;
  return { providerID, id, variant };
}

export async function listModels(signal?: AbortSignal): Promise<ProviderModel[]> {
  const out = await api<{ data: any[] }>('/api/model', { signal });
  return (out.data || []).map((m) => ({
    id: m.id,
    modelID: m.modelID || m.id,
    providerID: m.providerID,
    name: m.name || m.id,
    variants: Array.isArray(m.variants)
      ? m.variants.map((v: any) => String(v?.id ?? v))
      : m.variants && typeof m.variants === 'object'
        ? Object.keys(m.variants)
        : [],
  }));
}

/** One stateless model call, with no session and no tools: the text of the answer. Throws on an empty one. */
export async function generateText(prompt: string, model: string, signal?: AbortSignal, directory?: string): Promise<string> {
  const ref = parseModelRef(model);
  if (!ref) throw new Error(`无效的模型: ${model}`);
  const payload: Record<string, unknown> = { prompt, model: ref };
  if (directory) payload.location = { directory };
  const out = await api<{ data?: { text?: unknown } }>('/api/experimental/generate/text', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
  const answer = out?.data?.text;
  const text = typeof answer === 'string' ? answer.trim() : '';
  if (!text) throw new Error('模型没有给出回答');
  return text;
}

/**
 * A model ("provider/model[#variant]" or a bare model id) as one of the given server models, or undefined. A
 * variant must be one the model lists, when it lists any.
 */
export function findModelRef(models: ProviderModel[], model: string): ModelRef | undefined {
  const ref = parseModelRef(model);
  const bare = model.trim();
  const hit = ref
    ? models.find((m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id))
    : models.find((m) => m.id === bare || m.modelID === bare);
  if (!hit) return undefined;
  if (ref?.variant && hit.variants.length && !hit.variants.includes(ref.variant)) return undefined;
  return { providerID: hit.providerID, id: hit.id, variant: ref?.variant };
}

/** Validate a user-supplied model ("provider/model[#variant]" or a bare model id) against the server's model list. */
export async function resolveModelRef(model: string): Promise<ModelRef | undefined> {
  return findModelRef(await listModels(), model);
}

export function formatModelRef(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ''}`;
}

async function projectAt(directory: string): Promise<string> {
  const params = new URLSearchParams({ 'location[directory]': directory });
  const { project } = await api<{ project: { id: string } }>(`/api/location?${params}`, { signal: AbortSignal.timeout(15_000) });
  if (!project?.id) throw new Error(`OpenCode has no project at ${directory}`);
  return project.id;
}

export async function createWorktree(project: string, name: string): Promise<string> {
  const projectID = await projectAt(project);
  const { directory } = await api<{ directory: string }>('/api/worktree', {
    method: 'POST',
    body: JSON.stringify({ projectID, name, from: project }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!directory || !directory.startsWith('/') || directory === project) throw new Error('Invalid worktree directory');
  return directory;
}

export async function removeWorktree(project: string, directory: string): Promise<void> {
  const projectID = await projectAt(project);
  await api('/api/worktree', {
    method: 'DELETE',
    body: JSON.stringify({ projectID, directory, force: false }),
    signal: AbortSignal.timeout(60_000),
  });
}

function roleMetadata(roles?: RoleModels): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  if (roles?.general !== undefined) metadata.wechatGeneralModel = roles.general;
  if (roles?.explore !== undefined) metadata.wechatExploreModel = roles.explore;
  return metadata;
}

export async function createSession(
  title: string,
  cwd: string,
  agent?: string,
  model?: string,
  roles?: RoleModels,
): Promise<string> {
  const body: Record<string, unknown> = { title, location: { directory: cwd } };
  const metadata = roleMetadata(roles);
  const nonNull = Object.fromEntries(Object.entries(metadata).filter(([, v]) => Boolean(v)));
  if (Object.keys(nonNull).length) body.metadata = nonNull;
  if (agent) body.agent = agent;
  if (model) {
    // A model comes from /model or a bot's bots.json entry; both store provider/model[#variant], so a
    // malformed one is a bug in the caller rather than something to guess around.
    const ref = parseModelRef(model);
    if (!ref) throw new Error(`无效的模型: ${model}`);
    body.model = ref;
  }

  const out = await api<{ data: { id: string } }>('/api/session', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  logger.info('Session created', { sessionId: out.data.id, agent, model });
  return out.data.id;
}

/** Sync role-based subagent model overrides into an existing session's metadata when they changed. */
export async function syncRoleModels(sessionId: string, roles?: RoleModels): Promise<void> {
  const updates = roleMetadata(roles);
  if (!Object.keys(updates).length) return;
  const path = `/api/session/${encodeURIComponent(sessionId)}`;
  const { data } = await api<{ data: { metadata?: Record<string, unknown> } }>(path).catch(rethrowGone);
  const current = data.metadata ?? {};
  const changed = Object.entries(updates).some(([key, value]) => (current[key] ?? null) !== (value ?? null));
  if (!changed) return;
  await api(path, {
    method: 'PATCH',
    body: JSON.stringify({ metadata: { ...current, ...updates } }),
  }).catch(rethrowGone);
}

/** The model the session's later turns run on. */
export async function switchModel(sessionId: string, model: string): Promise<void> {
  const ref = parseModelRef(model);
  if (!ref) throw new Error(`无效的模型: ${model}`);
  await api(`/api/session/${encodeURIComponent(sessionId)}/model`, {
    method: 'POST',
    body: JSON.stringify({ model: ref }),
  }).catch(rethrowGone);
  logger.info('Session model switched', { sessionId, model });
}

/** Sessions spawned by the subagent tool carry parentID. created is when OpenCode created the session. */
export async function listChildSessions(parentId: string): Promise<ChildSessionInfo[]> {
  const params = new URLSearchParams({ parentID: parentId, limit: '50' });
  const out = await api<{ data: any[] }>(`/api/session?${params.toString()}`);
  return (out.data || []).map((s) => ({
    id: s.id,
    title: s.title || s.id,
    agent: s.agent,
    created: typeof s.time?.created === 'number' ? s.time.created : undefined,
    busy: s.time?.busy,
    idle: s.time?.idle,
    usage: readUsage(s),
  }));
}

/**
 * Sessions on this server whose title contains query, case-insensitively, as the list pages give them. The list
 * is read 100 sessions a page through its cursor, at most limit sessions in all; no messages are fetched.
 */
export async function listSessions(
  query: string,
  limit = 500,
  signal?: AbortSignal,
): Promise<Array<{ id: string; title: string; time?: number }>> {
  const needle = query.toLowerCase();
  const found: Array<{ id: string; title: string; time?: number }> = [];
  let cursor: string | undefined;
  for (let seen = 0; seen < limit; ) {
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    const out = await api<{ data: any[]; cursor?: { next?: string } }>(`/api/session?${params.toString()}`, { signal });
    const page = (out.data || []).slice(0, limit - seen);
    seen += page.length;
    for (const s of page) {
      if (!String(s.title ?? '').toLowerCase().includes(needle)) continue;
      const time = s.time?.updated ?? s.time?.created;
      found.push({ id: s.id, title: s.title || s.id, time: typeof time === 'number' ? time : undefined });
    }
    cursor = out.cursor?.next;
    if (!cursor || !page.length) break;
  }
  return found;
}

/** The completed calls of one tool in messages, in their order, with the input each was called with. */
export function completedCalls(messages: any[], name: string): Array<{ id: string; input: any }> {
  return messages.flatMap((m) =>
    (Array.isArray(m?.content) ? m.content : [])
      .filter((part: any) => part?.type === 'tool' && part.name === name && part.state?.status === 'completed')
      .map((part: any) => ({ id: String(part.id ?? ''), input: part.state?.input ?? {} })),
  );
}

/** The non-empty strings of a list the model gave, trimmed; [] for anything else. */
const textList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : [];

/** A wechat_report call's input as a report; undefined without a reply, which is the one field the user sees. */
function readReport(input: any): Report | undefined {
  const reply = typeof input?.reply === 'string' ? input.reply.trim() : '';
  if (!reply) return undefined;
  return {
    status: REPORT_STATUSES.find((status) => status === input.status) ?? 'done',
    reply,
    summary: typeof input.summary === 'string' ? input.summary.trim() : '',
    memory: textList(input.memory),
    files: textList(input.files),
  };
}

/** The report of the newest completed wechat_report call in messages, oldest first; undefined when there is none. */
export const lastReport = (messages: any[]): Report | undefined =>
  completedCalls(messages, REPORT_TOOL).map((call) => readReport(call.input)).filter((report) => report !== undefined).at(-1);

function extractAssistantText(message: any): string {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((part: any) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())
    .map((part: any) => part.text)
    .join('\n')
    .trim();
}

/**
 * What the session last answered: the reply of its newest wechat_report call, as an orchestrator's turn ends with,
 * else the text of its newest assistant message that has any, as a subagent's does; "" when there is neither.
 */
export async function lastAssistantText(sessionId: string, signal?: AbortSignal): Promise<string> {
  const out = await api<{ data: any[] }>(`/api/session/${encodeURIComponent(sessionId)}/message?limit=100&order=desc`, { signal });
  let text = '';
  for (const message of (out.data || []).filter((m) => m?.type === 'assistant')) {
    const report = lastReport([message]);
    if (report) return report.reply;
    text ||= extractAssistantText(message);
  }
  return text;
}

/**
 * What a session and its subagent sessions used over all their turns. OpenCode counts a session's own model calls
 * only, and the orchestrator's subagents start none of their own, so the root and its children are the whole tree.
 * Throws when OpenCode cannot say; SessionGone when it no longer has the session.
 */
export async function sessionTotals(sessionId: string): Promise<Usage> {
  const [root, children] = await Promise.all([
    api<{ data: any }>(`/api/session/${encodeURIComponent(sessionId)}`).catch(rethrowGone),
    listChildSessions(sessionId),
  ]);
  return [readUsage(root?.data), ...children.map((child) => child.usage)].reduce(addUsage);
}

/** sessionTotals, best effort: undefined when OpenCode cannot say. */
export async function sessionUsage(sessionId: string): Promise<Usage | undefined> {
  try {
    return await sessionTotals(sessionId);
  } catch (err) {
    return logUsageFailure(sessionId, err);
  }
}

/** Best effort: stop the session and the subagent sessions it spawned. Idle sessions are a no-op. */
export async function interruptSession(sessionId: string): Promise<void> {
  const ids = [sessionId];
  try {
    ids.push(...(await listChildSessions(sessionId)).map((child) => child.id));
  } catch (err) {
    logger.warn('Failed to list child sessions', { sessionId, error: String(err) });
  }
  await Promise.all(
    ids.map((id) =>
      api(`/api/session/${id}/interrupt`, { method: 'POST' }).catch((err) =>
        logger.warn('Failed to interrupt session', { sessionId: id, error: String(err) }),
      ),
    ),
  );
}

/** Sends text as the session's next turn; resolves with the time OpenCode admitted it. */
export async function sendTurn(sessionId: string, text: string, files?: string[]): Promise<Admission> {
  const body: Record<string, unknown> = { text, delivery: 'queue' };
  if (files?.length) body.files = files.map((p) => ({ uri: pathToFileURL(p).href, name: basename(p) }));
  const admitted = await api<{ data: { id?: string; time?: { created?: number } } }>(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
    method: 'POST',
    body: JSON.stringify(body),
  }).catch(rethrowGone);
  return { id: admitted?.data?.id, since: admitted?.data?.time?.created ?? Date.now() };
}

/**
 * More input for a session's running turn, which takes it in at its next step, not after the whole turn, so the
 * waitForTurn already watching the session still gets the answer. resume: false keeps it from starting a turn of its
 * own when the turn has just ended: it then waits in the session's inbox, where takeInbox finds it.
 */
export async function steerSession(sessionId: string, text: string, signal?: AbortSignal): Promise<void> {
  await api(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
    method: 'POST',
    body: JSON.stringify({ text, delivery: 'steer', resume: false }),
    signal,
  });
}

/**
 * The text of every user input waiting in the session's inbox, oldest first, taken out of it: input steered in
 * after the turn's last step, which no turn took in. Only this process steers into its sessions, and it reads the
 * inbox only between turns, so nothing else takes the items. Best effort: [] when OpenCode cannot say.
 */
export async function takeInbox(sessionId: string): Promise<string[]> {
  const path = `/api/session/${encodeURIComponent(sessionId)}/inbox`;
  try {
    const waiting = (await api<{ data?: any[] }>(path))?.data || [];
    const texts: string[] = [];
    for (const item of waiting) {
      const text = item?.type === 'user' && typeof item.payload?.text === 'string' ? item.payload.text.trim() : '';
      if (!text) continue;
      await api(`${path}/${encodeURIComponent(String(item.id))}`, { method: 'DELETE' });
      texts.push(text);
    }
    return texts;
  } catch (err) {
    logger.warn('Failed to read the session inbox', { sessionId, error: String(err) });
    return [];
  }
}

/** Delete a session; OpenCode deletes its child sessions with it. One that is already gone counts as deleted. */
export async function deleteSession(sessionId: string): Promise<void> {
  try {
    await api(`/api/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  } catch (err) {
    if (!SESSION_NOT_FOUND.test(String(err))) throw err;
  }
}

export async function listPendingPermissions(sessionId: string): Promise<PermissionRequest[]> {
  try {
    const out = await api<{ data: any[] }>(`/api/session/${sessionId}/permission`);
    return (out.data || []).map((p) => ({
      id: p.id,
      sessionId,
      action: p.action,
      resources: Array.isArray(p.resources) ? p.resources : [],
      message: p.message,
    }));
  } catch (err) {
    logger.warn('Failed to list pending permissions', { error: String(err) });
    return [];
  }
}

export async function replyPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void> {
  await api(`/api/session/${sessionId}/permission/${requestId}/reply`, {
    method: 'POST',
    body: JSON.stringify({ decision }),
  });
}
