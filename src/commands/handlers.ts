import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMemory, memoryConnection, type MemoryCheck } from '../agentmemory.js';
import { BOTS_PATH, defaultBot, detectBot, loadBots, type Bot } from '../bots.js';
import { loadConfig, saveConfig, type PermissionMode } from '../config.js';
import { DATA_DIR } from '../constants.js';
import { logger } from '../logger.js';
import { breaker, checkFallback, type FallbackCheck } from '../model-routing.js';
import {
  clip,
  formatElapsed,
  formatTime,
  joinRunningTask,
  ORCHESTRATOR_AGENT,
  ORCHESTRATOR_READ_AGENT,
  STATUS_LABEL,
  taskStatusLabel,
  taskWarnTokens,
} from '../orchestrator.js';
import {
  BRIDGE_PLUGIN,
  eventStreamState,
  formatModelRef,
  lastAssistantText,
  listAgents,
  listChildSessions,
  listModels,
  listPlugins,
  listSessions,
  openCodeInfo,
  resolveModelRef,
} from '../opencode/client.js';
import type { EventStreamState } from '../opencode/events.js';
import type { PermissionBroker } from '../permission.js';
import {
  addProject,
  detectProject,
  isRealPathInside,
  loadProjects,
  PROJECTS_PATH,
  removeProject,
  resolveProjectDir,
  stripProjectPrefix,
} from '../projects.js';
import { formatSchedule, nextRunText, parseSchedule, type Schedule } from '../routines.js';
import { extractSessionHints, formatSessionList, querySessions } from '../session-lens.js';
import { STATE_DB_PATH, type RoutineRow, type StateDb, type TaskProject, type TaskRow } from '../tasks/db.js';
import type { TaskQueue } from '../tasks/queue.js';

export interface CommandContext {
  accountId: string;
  db: StateDb;
  queue: TaskQueue;
  broker: PermissionBroker;
}

type Handler = (args: string, ctx: CommandContext) => string | Promise<string>;

const DEFAULT_TASKS = 5;
const MAX_TASKS = 20;
const MAX_LS_ENTRIES = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often the daemon looks for due routines, so a routine runs up to this late. */
export const ROUTINE_TICK_MS = 30_000;
/**
 * One word of up to 24 characters, Chinese included, lowercased first: a phone keyboard capitalizes the first letter.
 * A name that starts with "@" is a bot, so the name was left out.
 */
const ROUTINE_NAME = /^[^@]\S{0,23}$/u;
const ROUTINE_ADD_USAGE = '用法：/routine add <名称> <dailyHH:MM|everyNm> <内容>';
const ROUTINE_USAGE = `${ROUTINE_ADD_USAGE}\n/routine rm|on|off|run <名称>：删除、启用、停用、立即运行`;
const SCHEDULE_FORMS = 'daily09:00（每天，北京时间）、every30m（每 N 分钟，N ≥ 5）、every2h（每 N 小时，N ≤ 24）';
const CANCEL_USAGE = '用法：/cancel <任务编号>，如 /cancel 3；运行中的任务用 /stop';
const STEER_USAGE = '用法：/steer [#任务编号] <修正内容>，如 /steer #3 先别改测试；只有一个任务在运行时可省略编号';
const PROJECTS_USAGE = '用法：/projects 查看；/projects add <id> [目录]；/projects rm <id|别名>';
const SESSION_USAGE = '用法：/session <会话 id 或标题>';
/** /session lists this many of the sessions a title matches. */
const SESSION_MATCHES = 5;
/** /session returns this much of a session's text; notifier.reply splits it into messages. */
const MAX_SESSION_CHARS = 20_000;

/** The agents config/agents installs: tasks run on the orchestrators, which delegate to the other two. */
const REQUIRED_AGENTS = [ORCHESTRATOR_AGENT, ORCHESTRATOR_READ_AGENT, 'wechat-general', 'wechat-explore'];
/** What install-agents.sh prints after a change: OpenCode only sees new agents once reloaded. */
const AGENTS_FIX = [
  '   修复: scripts/install-agents.sh --apply，再 reload：',
  `   (set -a; . ${join(DATA_DIR, 'env')}; set +a; opencode reload --server "\${OPENCODE_URL:-http://127.0.0.1:4096}")`,
].join('\n');
/** How long /doctor and /session wait for OpenCode, past the ~5 s it holds a request while its plugins load. */
const OPENCODE_TIMEOUT_MS = 8000;
/** /doctor flags a message token older than this: iLink may have expired it. */
const TOKEN_STALE_MS = 12 * 60 * 60 * 1000;
/** OpenCode's own database: /doctor reads its size, never its contents. */
const OPENCODE_DB_PATH = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
/** Why memory is off: agentmemory.ts finds neither a secret nor an explicit URL. */
const MEMORY_OFF = '没有 AGENTMEMORY_SECRET、~/.agentmemory/secret 或 AGENTMEMORY_URL';

const HELP_TEXT = `可用命令：

任务：
  /status           查看当前状态（含 24 小时统计与 token 用量、熔断、待补发通知和消息令牌更新时间）
  /tasks [数量]     查看最近的任务（默认 5 个，含各任务的 token 用量，用量高的标 ⚠️）
  /session <id|标题>  直接读出这台 OpenCode 上某个会话的最后一条助手回复，不新建任务
  /sessions [关键词]  极速检索本机 OpenCode 与 Antigravity 最近会话（毫秒级，不经 LLM）
  /steer [#编号] <内容>  给运行中的任务发修正，它在下一个步骤采纳，不新建任务
  /cancel <编号>    取消一个排队中的任务
  /stop             停止所有正在运行的任务
  /stop all         同时取消所有排队的任务
  /panic            紧急停止：停止并取消所有任务，权限切到 plan，停用所有定时任务

定时任务（北京时间）：
  /routine          查看定时任务
  /routine add <名称> <时间> <内容>  时间如 daily09:00、every30m、every2h
  /routine rm|on|off|run <名称>  删除、启用、停用、立即运行

工作目录与项目：
  /cwd [路径]       查看或切换工作目录
  /ls               显示工作目录内容
  /projects         查看项目列表
  /projects add <id> [目录]  添加项目（目录相对基础目录，默认与 id 同名）
  /projects rm <id|别名>  移除项目（目录本身不受影响）

Bot：
  /bots             查看 bot 列表（id、别名、回复前缀、模型、默认 bot）

模型与权限：
  /model [模型]     查看或切换模型，覆盖所有 bot（/model default 恢复各 bot 自己的 model，未设则用默认）
  /models           查看可用模型
  /permission [模式] 查看或设置权限模式

其他：
  /doctor           自检：OpenCode 与 agent、桥接插件、事件流、消息令牌、待补发、数据库、记忆、备用模型、熔断和定时任务
  /help             显示帮助
  /version          查看版本

直接发送文字或图片即可。有运行中、排队中或 24 小时内结束的任务时，先由快速模型判断这条消息是接着其中一个任务（排队中就并入，运行中就交给它在下一个步骤采纳，已结束就在它的会话里接着做）、停止某个任务，还是新任务；新任务按空闲槽位并行执行（默认 3 个，另留一个给续接任务）。只读 bot（如 @research）只读不改，要改文件请发给其他 bot（如 @eng）。
以 @bot 别名开头指定由哪个 bot 回复，@all 交给默认 bot 统筹，不指定时由默认 bot 回复（发送 /bots 查看）。
以 @别名 开头或提到项目别名，任务就在该项目目录运行；可同时指定 bot 和项目，顺序不限，如 @research @miaoda 看下发布流程。
以 @bot、@项目、@base 或“新话题：”开头的消息总是新任务，不经判断；@base 开头则在工作目录运行。
定时任务到点创建普通任务，内容可以带 @bot 和 @项目；它的上一个任务还没结束就跳过这次，bot 停机期间错过的只补一次。结果发不出去时，会在你下一条消息后补发。`;

const PERMISSION_MODES: Record<PermissionMode, string> = {
  default: '需要审批的操作发到微信，回复 y/n',
  acceptEdits: '自动批准文件编辑，其他需审批',
  plan: '拒绝所有需要审批的操作',
  auto: '自动批准所有需要审批的操作（危险模式）',
};

function workspaceOf(db: StateDb, accountId: string): string {
  return db.getUser(accountId)?.workspace || loadConfig().workingDirectory;
}

/** The input as the user sent it: the stored text has its "@bot" and "@alias" stripped. */
const taskInput = (t: TaskRow, max: number, defaultBotId: string): string =>
  `${t.bot_id && t.bot_id !== defaultBotId ? `@${t.bot_id} ` : ''}${t.project_id ? `@${t.project_id} ` : ''}${clip(t.input, max)}`;

/** The project of the latest task; a follow-up such as "继续" soon after it stays there. */
function lastProject(db: StateDb, accountId: string): string {
  const [last] = db.recentTasks(accountId, 1);
  return last ? `${last.project_id ?? '工作目录'}（#${last.seq}）` : '无';
}

/** The bot of the latest task; rows from before bots went to the default bot. */
function lastBot(db: StateDb, accountId: string, defaultBotId: string): string {
  const [last] = db.recentTasks(accountId, 1);
  return last ? `${last.bot_id ?? defaultBotId}（#${last.seq}）` : '无';
}

/** Where the tasks' memories come from; /doctor checks that the engine answers. */
function memorySource(): string {
  const connection = memoryConnection();
  return connection ? `agentmemory（${connection.url}）` : `未启用（${MEMORY_OFF}）`;
}

/** Tasks that finished in the last 24 hours by outcome, and the latest failure among them. */
function dayHealth(db: StateDb, accountId: string, now: number): { failed: number; text: string } {
  const since = now - DAY_MS;
  const { done, failed, interrupted } = db.statusCountsSince(accountId, since);
  const text = `24小时: 完成 ${done}，失败 ${failed}，中断 ${interrupted}`;
  const last = db.lastFailure(accountId, since);
  if (!last) return { failed, text };
  // formatTime ends in "HH:mm".
  return { failed, text: `${text}（最近失败 ${formatTime(last.finished_at!).slice(-5)} 任务 #${last.seq}：${clip(last.error ?? '', 60)}）` };
}

/** The outbox backlog: how many notices, the oldest's age, the most retries; null when it is empty. */
function outboxBacklog(db: StateDb, accountId: string, now: number): string | null {
  const pending = db.pendingNotices(accountId);
  if (!pending.length) return null;
  const retries = Math.max(...pending.map((n) => n.attempts));
  return `${pending.length} 条（最久 ${formatElapsed(pending[0].created_at, now)}，重试 ${retries} 次）`;
}

/** A gateway as breaker.snapshot() reports it. */
interface Gateway {
  provider: string;
  openUntil: number;
}

/** The gateways whose breaker is still open, with the minutes left. */
function openBreakers(gateways: Gateway[], now: number): string {
  const open = gateways
    .filter((g) => g.openUntil > now)
    .map((g) => `${g.provider}（剩 ${Math.ceil((g.openUntil - now) / 60_000)} 分钟）`);
  return open.join('，') || '无';
}

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/** "↑1.2M ↓3.4k": the prompt tokens, cache included, and the completion tokens, reasoning included. */
function formatTokens(input: number, output: number): string {
  const count = (n: number) => COMPACT.format(n).replace('K', 'k');
  return `↑${count(input)} ↓${count(output)}`;
}

/** "$0.42", or "<$0.01" under a cent. */
const formatCost = (usd: number): string => (usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`);

/**
 * Shared by /status and --status. The breakers live in the bot's memory: /status passes breaker.snapshot(),
 * and --status, a process of its own, has none to pass.
 */
export function formatStatus(db: StateDb, accountId: string, gateways?: Gateway[]): string {
  const config = loadConfig();
  const user = db.getUser(accountId);
  const counts = db.statusCounts(accountId);
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const bots = loadBots();
  const primary = defaultBot(bots);
  const now = Date.now();
  const running = db
    .runningTasks(accountId)
    .map((t) => `#${t.seq} ${taskInput(t, 30, primary.id)}（已运行 ${formatElapsed(t.started_at ?? t.created_at, now)}）`);
  const day = db.usageSince(accountId, now - DAY_MS);
  const lines = [
    `📂 工作目录: ${user?.workspace || config.workingDirectory}`,
    `📁 最近项目: ${lastProject(db, accountId)}`,
    `🎭 默认 bot: ${primary.id}（${primary.name}）`,
    `💬 最近 bot: ${lastBot(db, accountId, primary.id)}`,
    `🤖 模型: ${user?.model ? `${user.model}（覆盖各 bot）` : '各 bot 自己的 model（/bots 查看）'}`,
    `🔒 权限模式: ${config.permissionMode ?? 'default'}`,
    `▶️ 运行中: ${running.join('；') || '无'}`,
    `⏳ 排队: ${counts.queued} 个`,
    `📊 累计: ${total} 个任务（完成 ${counts.done}，失败 ${counts.failed}，中断 ${counts.interrupted}）`,
    `🧠 记忆: ${memorySource()}`,
    `🩺 ${dayHealth(db, accountId, now).text}`,
    `📊 24h tokens: ${formatTokens(day.input, day.output)}${day.cost > 0 ? `（${formatCost(day.cost)}）` : ''}`,
    `🧯 熔断: ${gateways ? openBreakers(gateways, now) : '仅 bot 进程内可见，在微信发送 /status 查看'}`,
  ];
  const backlog = outboxBacklog(db, accountId, now);
  if (backlog) lines.push(`📮 待补发: ${backlog}`);
  // The token's age only: the token itself is a credential.
  lines.push(`🔑 消息令牌: ${user?.context_token_at ? `${formatElapsed(user.context_token_at, now)}前` : '无'}`);
  return lines.join('\n');
}

/** What /doctor learns outside state.db. The handler gathers it, so tests can pass their own. */
export interface DoctorProbe {
  /** openCodeInfo(): GET /api/info. */
  server: PromiseSettledResult<{ version?: string }>;
  /** listAgents(): GET /api/agent. */
  agents: PromiseSettledResult<Array<{ id: string }>>;
  /** listPlugins(): GET /api/plugin. */
  plugins: PromiseSettledResult<Array<{ id: string; active: boolean; error?: string }>>;
  /** breaker.snapshot(): the breakers live in the daemon's memory. */
  gateways: Gateway[];
  /** checkFallback(): OPENCODE_FALLBACK_MODEL against GET /api/model. */
  fallback: FallbackCheck;
  /** checkMemory(): whether the agentmemory engine answers. */
  memory: MemoryCheck;
  /** eventStreamState(): undefined when this process does not follow GET /api/event. */
  events: EventStreamState | undefined;
  /** How long the daemon has been up. */
  uptimeMs: number;
}

type Check = ['✅' | '⚠️' | '❌', string];

/** 7708422144 → "7.2 GB", in units of 1024 as du -h counts. */
function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unit = 0;
  for (; size >= 1024 && unit < units.length - 1; unit++) size /= 1024;
  return unit ? `${size.toFixed(1)} ${units[unit]}` : `${size} B`;
}

/** Why a request to OpenCode failed, in a few words: fetch puts the reason in err.cause. */
function requestError(err: unknown): string {
  if (!(err instanceof Error)) return clip(String(err), 80);
  if (err.name === 'TimeoutError') return `${OPENCODE_TIMEOUT_MS / 1000} 秒无响应`;
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return clip(code ? `${err.message} (${code})` : err.message, 80);
}

/** The fallback line: an unset one is a choice worth a look, a configured one the server lacks is broken. */
function fallbackCheck(fallback: FallbackCheck): Check {
  if (fallback.state === 'ok') return ['✅', `备用模型: ${fallback.model}`];
  if (fallback.state === 'unset') return ['⚠️', '备用模型: 未设置 OPENCODE_FALLBACK_MODEL（上游失败不会重试）'];
  return ['❌', `备用模型: ${fallback.configured} ${fallback.reason}，上游失败不会重试（在 ${join(DATA_DIR, 'env')} 更新 OPENCODE_FALLBACK_MODEL）`];
}

/** The memory line: off is worth a look, an engine that does not answer is broken. */
function memoryCheck(memory: MemoryCheck): Check {
  if (memory.state === 'ok') return ['✅', `记忆: agentmemory 已连接（${memory.count} 条）`];
  if (memory.state === 'off') return ['⚠️', `记忆: 未启用（${MEMORY_OFF}），任务不带记忆`];
  return ['❌', `记忆: ${memory.url} 无法使用（${memory.reason}），任务暂不读写记忆`];
}

/** What readSession shows, and whether it found any assistant text. */
export interface SessionRead {
  text: string;
  found: boolean;
}

/** Text cut at MAX_SESSION_CHARS, saying how long it was. */
const cutSession = (text: string): string =>
  text.length <= MAX_SESSION_CHARS ? text : `${text.slice(0, MAX_SESSION_CHARS)}\n\n（已截断，原文 ${text.length} 字）`;

/**
 * A session on this OpenCode server, by id or by the one title that contains the query: its last assistant text,
 * and with children each of its subagent sessions' title and last assistant text, cut at MAX_SESSION_CHARS in all.
 * /session shows the session alone; `--session`, which the orchestrators' subagents run to recall what an earlier
 * task did (the recall by id of DeepSeek's Super-agent design), shows the children too. Never throws.
 */
export async function readSession(
  query: string,
  { children = false, signal }: { children?: boolean; signal?: AbortSignal } = {},
): Promise<SessionRead> {
  try {
    let id = query;
    if (!query.startsWith('ses_')) {
      const matches = await listSessions(query, undefined, signal);
      if (!matches.length) return { text: `没有标题包含「${query}」的会话`, found: false };
      if (matches.length > 1) {
        const more = matches.length > SESSION_MATCHES ? [`… 还有 ${matches.length - SESSION_MATCHES} 个`] : [];
        const text = [
          `有 ${matches.length} 个会话的标题包含「${query}」，请用 /session <id> 指定：`,
          ...matches.slice(0, SESSION_MATCHES).map((s) => `${s.id}  ${clip(s.title, 40)}`),
          ...more,
        ].join('\n');
        return { text, found: false };
      }
      id = matches[0].id;
    }
    const text = await lastAssistantText(id, signal);
    if (!children) return text ? { text: cutSession(text), found: true } : { text: '会话里没有可返回的助手文本', found: false };
    const parts = [`${id} 的最后回复：\n${text || '（没有助手文本）'}`];
    let found = Boolean(text);
    const subagents = await listChildSessions(id);
    if (subagents.length) parts.push(`子会话 ${subagents.length} 个：`);
    for (const child of subagents) {
      const childText = await lastAssistantText(child.id, signal).catch((err: unknown) => `（读不到：${requestError(err)}）`);
      found ||= Boolean(childText);
      parts.push(`── ${child.id} ${clip(child.title, 60)}\n${childText || '（没有助手文本）'}`);
    }
    return { text: cutSession(parts.join('\n\n')), found };
  } catch (err) {
    logger.warn('Session read failed', { error: requestError(err) });
    return { text: `⚠️ 读不到这个会话：${requestError(err)}\n它可能不在这台 OpenCode 上；M1/M3 的会话要在它们自己的机器上读`, found: false };
  }
}

/**
 * /doctor: one line per thing the daemon depends on, ✅ fine, ⚠️ worth a look, ❌ broken, then how many need
 * attention. The token shows by its age only.
 */
export function formatDoctor(db: StateDb, accountId: string, probe: DoctorProbe, now: number = Date.now()): string {
  const { server, agents, plugins, gateways, uptimeMs } = probe;
  const checks: Check[] = [
    server.status === 'fulfilled'
      ? ['✅', `OpenCode: 已连接${server.value.version ? `（v${server.value.version}）` : ''}`]
      : ['❌', `OpenCode: 无法连接（${requestError(server.reason)}）`],
  ];
  if (agents.status === 'rejected') checks.push(['❌', `Agent: 无法获取（${requestError(agents.reason)}）`]);
  else {
    const ids = new Set(agents.value.map((a) => a.id));
    const missing = REQUIRED_AGENTS.filter((id) => !ids.has(id));
    checks.push(missing.length ? ['❌', `Agent: 缺少 ${missing.join('、')}\n${AGENTS_FIX}`] : ['✅', `Agent: ${REQUIRED_AGENTS.length} 个已就绪`]);
  }
  // Without the bridge's tools an orchestrator has no way to answer: every task fails.
  if (plugins.status === 'rejected') checks.push(['❌', `插件: 无法获取（${requestError(plugins.reason)}）`]);
  else {
    const bridge = plugins.value.find((p) => p.id === BRIDGE_PLUGIN);
    checks.push(
      bridge?.active
        ? ['✅', `插件: ${BRIDGE_PLUGIN} 已加载`]
        : ['❌', `插件: ${BRIDGE_PLUGIN} ${bridge ? `加载失败（${clip(bridge.error ?? '', 120)}）` : '未加载'}，任务给不出回复\n${AGENTS_FIX}`],
    );
  }
  const { events } = probe;
  checks.push(
    events?.connected
      ? ['✅', '事件流: 已连接']
      : ['⚠️', `事件流: ${events ? `已断开 ${formatElapsed(events.since, now)}` : '未启用'}（进展只靠轮询判断，长时间推理可能被误判为无进展）`],
  );
  const tokenAt = db.getUser(accountId)?.context_token_at;
  checks.push(
    !tokenAt
      ? ['❌', '消息令牌: 无（结果会等你的下一条消息再发）']
      : now - tokenAt > TOKEN_STALE_MS
        ? ['⚠️', `消息令牌: ${formatElapsed(tokenAt, now)}前（超过 12 小时，可能已失效）`]
        : ['✅', `消息令牌: ${formatElapsed(tokenAt, now)}前`],
  );
  const backlog = outboxBacklog(db, accountId, now);
  checks.push(backlog ? ['⚠️', `待补发: ${backlog}`] : ['✅', '待补发: 无']);
  const stateDb = statSync(STATE_DB_PATH, { throwIfNoEntry: false });
  checks.push(stateDb ? ['✅', `state.db: ${formatSize(stateDb.size)}`] : ['❌', `state.db: 未找到 ${STATE_DB_PATH}`]);
  const openCodeDb = statSync(OPENCODE_DB_PATH, { throwIfNoEntry: false });
  if (openCodeDb) checks.push(['✅', `opencode.db: ${formatSize(openCodeDb.size)}（OpenCode 的会话库）`]);
  checks.push(memoryCheck(probe.memory));
  checks.push(fallbackCheck(probe.fallback));
  checks.push([gateways.some((g) => g.openUntil > now) ? '⚠️' : '✅', `熔断: ${openBreakers(gateways, now)}`]);
  const day = dayHealth(db, accountId, now);
  checks.push([day.failed ? '⚠️' : '✅', day.text]);
  const routines = db.routines(accountId);
  const enabled = routines.filter((r) => r.enabled).sort((a, b) => a.next_run_at - b.next_run_at);
  const nextRun = enabled.length ? `，下次 ${nextRunText(enabled[0].next_run_at)}（${enabled[0].name}）` : '';
  checks.push(['✅', `定时任务: ${routines.length ? `${routines.length} 个，启用 ${enabled.length} 个${nextRun}` : '无'}`]);
  checks.push(['✅', `运行时长: ${formatElapsed(now - uptimeMs, now)}`]);
  const issues = checks.filter(([mark]) => mark !== '✅').length;
  return ['🩺 自检：', ...checks.map(([mark, text]) => `${mark} ${text}`), `总体: ${issues ? `有 ${issues} 项需要注意` : '正常'}`].join('\n');
}

/**
 * Shared by /tasks and --tasks. Newest first, each with what it used. A task whose prompt tokens reached
 * taskWarnTokens() is flagged ⚠️.
 */
export function formatTasks(db: StateDb, accountId: string, limit: number): string {
  const tasks = db.recentTasks(accountId, limit);
  if (!tasks.length) return '暂无任务';
  const defaultBotId = defaultBot(loadBots()).id;
  const threshold = taskWarnTokens();
  return tasks
    .map((t) => {
      const head = `#${t.seq} ${formatTime(t.created_at)} [${taskStatusLabel(t)}] ${taskInput(t, 40, defaultBotId)}`;
      const used =
        t.tokens_in || t.tokens_out
          ? `  ${formatTokens(t.tokens_in ?? 0, t.tokens_out ?? 0)}${t.cost_usd ? ` ${formatCost(t.cost_usd)}` : ''}`
          : '';
      const high = (t.tokens_in ?? 0) >= threshold ? '  ⚠️' : '';
      const lines = [head + used + high];
      const detail = t.summary || t.error;
      if (detail) lines.push(`    ${clip(detail, 80)}`);
      return lines.join('\n');
    })
    .join('\n');
}

export function parseTaskLimit(args: string): number {
  const n = Number.parseInt(args, 10);
  return n > 0 ? Math.min(n, MAX_TASKS) : DEFAULT_TASKS;
}

/** One routine as /routine shows it: name, on or off, schedule and next run, then its input as the user wrote it. */
function describeRoutine(r: RoutineRow, defaultBotId: string): string {
  const when = r.enabled ? `${formatSchedule(r.schedule)}（下次 ${nextRunText(r.next_run_at)}）` : formatSchedule(r.schedule);
  const input = `@${r.bot_id ?? defaultBotId} ${r.project_id ? `@${r.project_id} ` : ''}${clip(r.prompt, 30)}`;
  return `${r.name} [${r.enabled ? '启用' : '停用'}] ${when} ${input}`;
}

/**
 * The routine's project as the registry has it now, so a project that moved runs at its new path. One that was
 * unregistered, or whose directory is gone, runs where a message without a project would. The row stays as it was.
 */
function routineProject(routine: RoutineRow, bots: Bot[]): TaskProject | undefined {
  if (!routine.project_id) return undefined;
  const base = loadConfig().workingDirectory;
  const project = loadProjects(base, PROJECTS_PATH, bots).find((p) => p.id === routine.project_id);
  if (project) return { id: project.id, dir: resolveProjectDir(base, project) };
  logger.warn('Routine project missing', { routineId: routine.id, name: routine.name, projectId: routine.project_id });
  return undefined;
}

/**
 * Queue the routine's task the way its message would have been: its bot and project. The
 * routine then counts as run at now. Shared by the scheduler and /routine run.
 */
function queueRoutine(db: StateDb, routine: RoutineRow, schedule: Schedule, now: number): { task: TaskRow; nextRunAt: number } {
  const bots = loadBots();
  const project = routineProject(routine, bots);
  const { task } = db.createTask(routine.account_id, routine.prompt, null, project, routine.bot_id ?? undefined, routine.id);
  const nextRunAt = schedule.nextRunAt(now, routine.next_run_at);
  db.markRoutineRun(routine.id, nextRunAt, now);
  // Not the prompt: it is the user's, like a message.
  logger.info('Routine queued', { routineId: routine.id, name: routine.name, taskId: task.id, seq: task.seq });
  return { task, nextRunAt };
}

/**
 * The scheduler, which the daemon runs every ROUTINE_TICK_MS: queue a task for each of the account's due
 * routines, unless the routine's last task is still queued or running. Either way the routine moves on to its
 * next slot, so neither a long task nor a stopped bot piles runs up. Never throws; returns the tasks it queued.
 */
export function tickRoutines(db: StateDb, accountId: string, kick: () => void, now: number = Date.now()): TaskRow[] {
  const queued: TaskRow[] = [];
  try {
    // The queue runs the daemon's account only. One bad routine must not hold up the rest.
    for (const routine of db.dueRoutines(now).filter((r) => r.account_id === accountId)) {
      const fields = { routineId: routine.id, name: routine.name };
      try {
        const schedule = parseSchedule(routine.schedule);
        if (!schedule) {
          // Only a hand edit stores one /routine add rejects; due on every tick, it would never run.
          db.setRoutineEnabled(routine.id, false);
          logger.warn('Routine disabled: unknown schedule', { ...fields, schedule: routine.schedule });
          continue;
        }
        if (db.hasOpenRoutineTask(routine.id)) {
          db.markRoutineRun(routine.id, schedule.nextRunAt(now, routine.next_run_at), routine.last_run_at);
          logger.info('Routine skipped: its last task is still open', fields);
          continue;
        }
        queued.push(queueRoutine(db, routine, schedule, now).task);
        kick();
      } catch (err) {
        logger.warn('Routine skipped after an error', { ...fields, error: String(err) });
      }
    }
  } catch (err) {
    logger.warn('Routine tick failed', { error: String(err) });
  }
  return queued;
}

/** The first word and the rest, both trimmed; the rest keeps its line breaks. */
function splitWord(text: string): [string, string] {
  const [, word, rest] = /^(\S*)\s*([\s\S]*)$/.exec(text.trim())!;
  return [word, rest];
}

/** /routine add <name> <schedule> <prompt>. The prompt is routed like a message, and its tasks are always new work. */
function createRoutine(db: StateDb, accountId: string, args: string, now: number): string {
  const [word, tail] = splitWord(args);
  const [when, text] = splitWord(tail);
  const name = word.toLowerCase();
  if (!name || !when || !text) return `⚠️ ${ROUTINE_ADD_USAGE}`;
  if (!ROUTINE_NAME.test(name)) return '⚠️ 名称最多 24 个字符，不能以 @ 开头';
  const schedule = parseSchedule(when);
  if (!schedule) return `⚠️ 无法识别的时间：${when}\n可用：${SCHEDULE_FORMS}`;
  const bots = loadBots();
  const defaultBotId = defaultBot(bots).id;
  const first = detectBot(text, bots);
  // As with a message, a prompt that no "@bot" opened may name its bot after "@project".
  const opened = first.botId !== defaultBotId || first.input !== text;
  const base = loadConfig().workingDirectory;
  const project = detectProject(first.input, loadProjects(base, PROJECTS_PATH, bots));
  const rest = project ? stripProjectPrefix(first.input, project) : first.input;
  const { botId, input } = opened ? { botId: first.botId, input: rest } : detectBot(rest, bots);
  const added = db.addRoutine(accountId, {
    name,
    prompt: input,
    schedule: schedule.spec,
    nextRunAt: schedule.nextRunAt(now),
    botId,
    project: project ? { id: project.id, dir: resolveProjectDir(base, project) } : undefined,
  });
  if (!added) return `⚠️ 已有名为 ${name} 的定时任务：先 /routine rm ${name}，或换个名称`;
  return `✅ 已添加定时任务 ${describeRoutine(added, defaultBotId)}\n💡 结果发不出去时会进入待发队列，在你下一条消息后补发`;
}

const version: Handler = () => {
  try {
    const pkg = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'package.json');
    return `wechat-opencode-bot v${JSON.parse(readFileSync(pkg, 'utf-8')).version}`;
  } catch {
    return 'wechat-opencode-bot (version unknown)';
  }
};

/**
 * Stop one task, as a message the task router reads as "stop #N" asks: a queued task is cancelled as /cancel does,
 * a running one stopped alone, unlike /stop. As there, the row is finished first, so its runner stays quiet, and the
 * reply is the user's notice; then its permission asks are denied, so its runner waits on none, and its run aborted.
 */
export function stopOneTask({ accountId, db, queue, broker }: CommandContext, seq: number): string {
  if (db.cancelQueuedTask(accountId, seq, '用户取消')) return `🗑 已取消任务 #${seq}`;
  const task = db.taskBySeq(accountId, seq);
  if (!task) return `⚠️ 没有任务 #${seq}，发送 /tasks 查看`;
  if (task.status === 'running' && db.finishTask(task.id, 'interrupted', { error: '用户停止', notified: true })) {
    broker.rejectTask(accountId, task.id);
    queue.stopTask(accountId, task.id);
    logger.info('Task stopped on its own', { taskId: task.id, seq });
    return `⏹ 已停止任务 #${seq}`;
  }
  return `任务 #${seq} 已经结束（${STATUS_LABEL[db.getTask(task.id)?.status ?? task.status]}）`;
}

export const handlers: Record<string, Handler> = {
  help: () => HELP_TEXT,

  status: (_args, { accountId, db }) => formatStatus(db, accountId, breaker.snapshot()),

  async doctor(_args, { accountId, db }) {
    // Bounded: messages are handled one at a time, so a hung OpenCode would hold up every later one.
    const signal = AbortSignal.timeout(OPENCODE_TIMEOUT_MS);
    const [[server, agents, plugins], fallback, memory] = await Promise.all([
      Promise.allSettled([openCodeInfo(signal), listAgents(signal), listPlugins(signal)]),
      checkFallback(signal),
      checkMemory(signal),
    ]);
    return formatDoctor(db, accountId, {
      server,
      agents,
      plugins,
      fallback,
      memory,
      events: eventStreamState(),
      gateways: breaker.snapshot(),
      uptimeMs: process.uptime() * 1000,
    });
  },

  tasks: (args, { accountId, db }) => formatTasks(db, accountId, parseTaskLimit(args)),

  /**
   * A session's last assistant text, read straight from this OpenCode server, so the user does not need a task to
   * dig it out. The text goes back as it is, cut at MAX_SESSION_CHARS.
   */
  async session(args) {
    if (!args) return SESSION_USAGE;
    // Bounded, as /doctor is; the title search pages the session list.
    return (await readSession(args, { signal: AbortSignal.timeout(OPENCODE_TIMEOUT_MS) })).text;
  },

  /** Millisecond local session listing/search across OpenCode and Antigravity, without touching any LLM. */
  sessions(args) {
    const query = args.trim();
    if (!query) return formatSessionList(querySessions({ limit: 8, includeDetail: 0 }));
    const hints = extractSessionHints(query);
    const result = querySessions({
      source: hints.source,
      keywords: hints.keywords.length ? hints.keywords : [query],
      modelHint: hints.modelHint,
      limit: 8,
      includeDetail: 0,
    });
    return formatSessionList(result, query);
  },

  /**
   * A correction for a running task: it goes into the task's session, which takes it in at its next step (see
   * joinRunningTask). The task stays one task, and its answer is still its one reply.
   */
  async steer(args, { accountId, db }) {
    const [, seq, text] = /^(?:[#＃](\d+)\s*)?([\s\S]*)$/.exec(args)!;
    if (!text) return STEER_USAGE;
    const running = db.runningTasks(accountId);
    if (!running.length) return '没有运行中的任务';
    if (!seq && running.length > 1) {
      const defaultBotId = defaultBot(loadBots()).id;
      const tasks = running.map((t) => `#${t.seq} ${t.bot_id ?? defaultBotId}：${clip(t.input, 20)}`);
      return ['有多个任务在运行，请用 /steer #编号 <内容> 指定：', ...tasks].join('\n');
    }
    const task = seq ? running.find((t) => t.seq === Number(seq)) : running[0];
    if (!task) return `⚠️ 任务 #${seq} 没有在运行，发送 /status 查看`;
    // Its answer is final once it has closed; the correction is the user's to send again, as a message.
    if (!joinRunningTask(task.id, text)) return `⚠️ 任务 #${task.seq} 已经在给出回复，修正没有发出；等它回复后再发消息`;
    db.appendTaskInput(task.id, text, ['running']);
    logger.info('Steer handed to the task', { taskId: task.id, seq: task.seq });
    return `🎯 已把修正交给任务 #${task.seq}，运行中会在下一个步骤采纳`;
  },

  /** One queued task never starts; the reply is its notice, as with /stop. A running one is /stop's. */
  cancel(args, { accountId, db }) {
    const seq = Number(/^[#＃]?(\d+)$/.exec(args)?.[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) return CANCEL_USAGE;
    if (db.cancelQueuedTask(accountId, seq, '用户取消')) return `🗑 已取消任务 #${seq}`;
    const task = db.taskBySeq(accountId, seq);
    if (!task) return `⚠️ 没有任务 #${seq}，发送 /tasks 查看`;
    if (task.status === 'running') return `⚠️ 任务 #${seq} 正在运行，用 /stop 停止`;
    return `任务 #${seq} 已经结束（${STATUS_LABEL[task.status]}）`;
  },

  stop(args, { accountId, db, queue, broker }) {
    const all = args.toLowerCase() === 'all';
    const lines: string[] = [];
    // Finish the rows first: the runners then see their tasks already finished and stay quiet.
    // This reply is the user's notice, so the outbox skips the tasks.
    const stopped = db
      .runningTasks(accountId)
      .filter((t) => db.finishTask(t.id, 'interrupted', { error: '用户停止', notified: true }));
    if (stopped.length) {
      broker.rejectPending(accountId);
      queue.stop(accountId);
      lines.push(`⏹ 已停止：任务 ${stopped.map((t) => `#${t.seq}`).join('、')}`);
    }
    if (all) {
      const cancelled = db.cancelQueued(accountId, '用户取消');
      if (cancelled) lines.push(`🗑 已取消 ${cancelled} 个排队任务`);
    }
    if (lines.length) return lines.join('\n');
    return all ? '没有运行中或排队的任务' : '没有运行中的任务';
  },

  /** The kill switch: /stop all, every ask denied, plan mode and every routine off, in one command. */
  panic(_args, { accountId, db, queue, broker }) {
    const error = '用户 panic';
    // As /stop: the rows first, so the runners stay quiet, and this reply is the user's notice.
    const stopped = db.runningTasks(accountId).filter((t) => db.finishTask(t.id, 'interrupted', { error, notified: true }));
    broker.rejectPending(accountId);
    queue.stop(accountId);
    const cancelled = db.cancelQueued(accountId, error);
    saveConfig({ ...loadConfig(), permissionMode: 'plan' });
    const routines = db.disableAllRoutines(accountId);
    logger.warn('Panic', { stopped: stopped.length, cancelled, routines });
    return `🛑 已 panic：停止 ${stopped.length} 个任务、取消 ${cancelled} 个排队、权限切到 plan、停用 ${routines} 个定时任务。恢复：/permission default；/routine on <名称>`;
  },

  routine(args, { accountId, db, queue }) {
    const [word, rest] = splitWord(args);
    const action = word.toLowerCase() || 'list';
    const now = Date.now();
    if (action === 'add') return createRoutine(db, accountId, rest, now);
    if (action === 'list') {
      const routines = db.routines(accountId);
      if (!routines.length) return `还没有定时任务。${ROUTINE_ADD_USAGE}`;
      const defaultBotId = defaultBot(loadBots()).id;
      return ['⏰ 定时任务（北京时间）：', ...routines.map((r) => `- ${describeRoutine(r, defaultBotId)}`)].join('\n');
    }
    const name = splitWord(rest)[0].toLowerCase();
    if (!name || !['rm', 'on', 'off', 'run'].includes(action)) return ROUTINE_USAGE;
    const found = db.routine(accountId, name);
    if (!found) return `⚠️ 没有名为 ${name} 的定时任务，发送 /routine 查看`;
    if (action === 'rm') {
      db.removeRoutine(found.id);
      return `🗑 已删除定时任务 ${name}${db.hasOpenRoutineTask(found.id) ? '；它已创建的任务照常运行' : ''}`;
    }
    if (action === 'off') {
      db.setRoutineEnabled(found.id, false);
      return `⏸ 已停用定时任务 ${name}`;
    }
    const schedule = parseSchedule(found.schedule);
    if (!schedule) return `⚠️ 定时任务 ${name} 的时间无法识别：${found.schedule}，请删除后重新添加`;
    if (action === 'on') {
      const next = schedule.nextRunAt(now);
      db.setRoutineEnabled(found.id, true, next);
      return `✅ 已启用定时任务 ${name}，下次 ${nextRunText(next)}`;
    }
    // run: one task at a time, as on schedule.
    if (db.hasOpenRoutineTask(found.id)) return `⏳ 定时任务 ${name} 的上一个任务还在排队或运行，这次不再创建`;
    const { task, nextRunAt } = queueRoutine(db, found, schedule, now);
    const ahead = db.countAhead(accountId, task.id);
    queue.kick(accountId);
    const waiting = ahead ? `（前面还有 ${ahead} 个任务）` : '';
    return `▶️ 定时任务 ${name} 已创建任务 #${task.seq}${waiting}${found.enabled ? `，下次 ${nextRunText(nextRunAt)}` : ''}`;
  },

  cwd(args, { accountId, db }) {
    const base = loadConfig().workingDirectory;
    const current = workspaceOf(db, accountId);
    if (!args) return `当前工作目录: ${current}\n用法: /cwd <路径>`;
    const target = resolve(current, args);
    if (!statSync(target, { throwIfNoEntry: false })?.isDirectory()) return `⚠️ 目录不存在: ${target}`;
    if (!isRealPathInside(base, target)) return `⚠️ 目标目录超出允许范围\n允许范围: ${base}\n目标目录: ${target}`;
    db.setWorkspace(accountId, target);
    return `✅ 工作目录已切换为: ${target}`;
  },
  ls(_args, { accountId, db }) {
    const dir = workspaceOf(db, accountId);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return `⚠️ 无法读取目录: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!entries.length) return `${dir}\n(空目录)`;
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const lines = entries.slice(0, MAX_LS_ENTRIES).map((e) => `${e.isDirectory() ? '📁' : '📄'} ${e.name}`);
    if (entries.length > MAX_LS_ENTRIES) lines.push(`… 还有 ${entries.length - MAX_LS_ENTRIES} 项`);
    return `${dir}\n${lines.join('\n')}`;
  },

  projects(args, { accountId, db }) {
    const base = loadConfig().workingDirectory;
    const [word, rest] = splitWord(args);
    const action = word.toLowerCase() || 'list';
    if ((action === 'add' || action === 'rm') && rest) {
      try {
        if (action === 'add') {
          const [id, dir] = splitWord(rest);
          const project = addProject(base, PROJECTS_PATH, id, dir || undefined);
          return `✅ 已添加项目 ${project.id}: ${project.dir}，以 @${project.id} 开头的消息就在该目录运行`;
        }
        const removed = removeProject(base, PROJECTS_PATH, rest);
        // routineProject sends their tasks where a message without a project runs; the routines stay as they are.
        const routines = db.routines(accountId).filter((r) => r.project_id === removed.id);
        const note = routines.length ? `；定时任务 ${routines.map((r) => r.name).join('、')} 之后在工作目录运行` : '';
        return `🗑 已移除项目 ${removed.id}（目录本身不受影响）${note}`;
      } catch (err) {
        return `⚠️ ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    if (action !== 'list') return PROJECTS_USAGE;
    const projects = loadProjects(base);
    const lines = projects.length
      ? ['📁 项目（以 @别名 开头指定项目）：', ...projects.map((p) => `- ${p.id}: ${p.dir}（${p.aliases.join(', ')}）`)]
      : ['⚠️ 没有可用的项目'];
    lines.push('', `📌 上个任务: ${lastProject(db, accountId)}`, `📂 基础目录: ${base}`, `📝 配置: ${PROJECTS_PATH}`);
    return lines.join('\n');
  },

  bots() {
    const bots = loadBots();
    const lines = ['🎭 Bot（以 @别名 开头指定由谁回复）：'];
    for (const bot of bots) {
      const notes = [
        bot.default ? '默认' : '',
        bot.prefix ? `回复前缀「${bot.prefix}」` : '无回复前缀',
        `model=${bot.model ?? '默认'}`,
      ].filter(Boolean);
      lines.push(`- ${bot.id}: ${bot.name}（${bot.aliases.join(', ') || '无别名'}）${notes.join('，')}`);
    }
    lines.push(
      `- all: @all 或 @everyone 交给 ${defaultBot(bots).name}，按需调用各专家，只回复一次`,
      '',
      '🤖 /model 设置的模型优先于各 bot 的 model；都没设时用默认模型',
      `📝 配置: ${BOTS_PATH}`,
    );
    return lines.join('\n');
  },

  async model(args, { accountId, db }) {
    if (!args) {
      const current = db.getUser(accountId)?.model;
      const scope = current ? `${current}（覆盖所有 bot）` : '默认（各 bot 用自己的 model，发送 /bots 查看）';
      return `🤖 当前模型: ${scope}\n用法: /model <provider/model>，/model default 恢复默认\n发送 /models 查看可用模型`;
    }
    if (/^(default|reset)$/i.test(args)) {
      db.setModel(accountId, null);
      return '✅ 已恢复默认：各 bot 用自己的 model，未设则用默认模型';
    }
    const ref = await resolveModelRef(args);
    if (!ref) return `⚠️ 未找到模型: ${args}\n发送 /models 查看可用模型`;
    const model = formatModelRef(ref);
    db.setModel(accountId, model);
    return `✅ 模型已切换为: ${model}\n从下一个任务开始生效`;
  },

  async models(_args, { accountId, db }) {
    let models;
    try {
      models = await listModels();
    } catch (err) {
      return `⚠️ 获取模型列表失败: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!models.length) return '⚠️ 未找到可用的模型提供商';
    const byProvider = new Map<string, string[]>();
    for (const m of models) byProvider.set(m.providerID, [...(byProvider.get(m.providerID) ?? []), m.id]);
    const lines = ['📋 可用模型（使用 /model <provider/model> 切换）：'];
    for (const [provider, ids] of byProvider) lines.push('', `【${provider}】`, ...ids.map((id) => `  - ${id}`));
    lines.push('', `当前模型: ${db.getUser(accountId)?.model || '默认'}`, '💡 示例: /model oneapi/DeepSeek-V4.1-Flash');
    return lines.join('\n');
  },
  permission(args) {
    const config = loadConfig();
    const modes = Object.keys(PERMISSION_MODES) as PermissionMode[];
    if (!args) {
      return [
        `🔒 当前权限模式: ${config.permissionMode ?? 'default'}`,
        '',
        '可用模式:',
        ...modes.map((m) => `  ${m} — ${PERMISSION_MODES[m]}`),
        '',
        '用法: /permission <模式>',
      ].join('\n');
    }
    const mode = modes.find((m) => m.toLowerCase() === args.toLowerCase());
    if (!mode) return `未知模式: ${args}\n可用: ${modes.join(', ')}`;
    saveConfig({ ...config, permissionMode: mode });
    const warning = mode === 'auto' ? '\n\n⚠️ 已开启危险模式：所有需要审批的操作将自动批准，无需手动确认。' : '';
    return `✅ 权限模式已切换为: ${mode}\n${PERMISSION_MODES[mode]}${warning}`;
  },

  version,
  v: version,
};
