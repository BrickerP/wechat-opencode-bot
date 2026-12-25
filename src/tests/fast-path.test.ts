// Tests for the 100x fast-path stack: direct-llm failover, session-lens SQLite probes,
// L0/L1 fast-path classification/escalation/race-safety, deterministic 0ms router short-circuit,
// turn-runner early-exit on completed wechat_report, per-model circuit breaker isolation,
// and the /sessions command.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, beforeEach, test } from 'node:test';
import type { CommandContext } from '../commands/handlers.js';
import type { TaskRow } from '../tasks/db.js';

const tmp = mkdtempSync(join(tmpdir(), 'owb-fast-path-'));
process.env.HOME = tmp;
process.env.OWB_DATA_DIR = join(tmp, 'data');
process.env.OPENCODE_SERVER_PASSWORD = '';
process.env.OPENCODE_FIRST_RESPONSE_TIMEOUT_MS = '4000';
process.env.OPENCODE_STALL_TIMEOUT_MS = '4000';
process.env.OWB_PROGRESS_ENABLED = 'false';

mkdirSync(join(tmp, '.wechat-opencode-bot'), { recursive: true });
writeFileSync(join(tmp, '.wechat-opencode-bot', 'config.env'), `workingDirectory=${tmp}\npermissionMode=auto\n`);

// ── Seed isolated local SQLite DBs for session-lens ──────────────────────

const ocDbPath = join(tmp, 'opencode.db');
const agyRoot = join(tmp, 'agy');
const agyCliRoot = join(tmp, 'agy-cli');
mkdirSync(join(agyRoot, 'brain', 'conv-luggage'), { recursive: true });
mkdirSync(agyCliRoot, { recursive: true });
writeFileSync(
  join(agyRoot, 'brain', 'conv-luggage', 'summary.md'),
  '# 行程要点\n航班已确认，托运行李额为 23kg×2。\n',
);

{
  const oc = new DatabaseSync(ocDbPath);
  oc.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT,
      directory TEXT,
      model TEXT,
      time_updated INTEGER,
      time_busy INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      seq INTEGER,
      type TEXT,
      time_created INTEGER,
      data TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT,
      session_id TEXT,
      ordinal INTEGER,
      type TEXT,
      call_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
  `);
  const now = Date.now();
  oc.prepare(
    'INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('ses_opus_1', null, '分析核心策略回测', '/tmp/work', 'oneapi/claude-opus-5-5', now - 10_000, now - 5_000, now - 20_000, 'succeeded');
  oc.prepare(
    'INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('ses_child_1', 'ses_opus_1', '子任务', '/tmp/work', 'oneapi/DeepSeek-V4.1-Flash', now - 8_000, 0, now - 7_000, 'succeeded');
  oc.prepare(
    'INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)',
  ).run('m1', 'ses_opus_1', 1, 'user', now - 15_000, JSON.stringify({ text: '帮我看下回测和夏普比率' }));
  oc.prepare(
    'INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)',
  ).run('m2', 'ses_opus_1', 2, 'assistant', now - 10_000, JSON.stringify({}));
  oc.prepare(
    'INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('m2', 'ses_opus_1', 0, 'tool', 'c1', now - 12_000, now - 11_000, JSON.stringify({
    type: 'tool',
    name: 'shell',
    state: { status: 'completed', output: 'backtest sharpe=2.18 max_dd=6.4% stage=walk_forward' },
  }));
  oc.prepare(
    'INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('m2', 'ses_opus_1', 1, 'text', null, now - 10_000, now - 10_000, JSON.stringify({
    type: 'text',
    text: '当前正在执行 walk_forward 验证，第一阶段夏普比率 2.18，最大回撤 6.4%。',
  }));
  oc.close();

  const agy = new DatabaseSync(join(agyRoot, 'conversation_summaries.db'));
  agy.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      status TEXT,
      workspace_uris TEXT
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id, chunk_index, title, user_body, agent_body);
  `);
  agy.prepare(
    'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('conv-luggage', '欧洲出差行程与行李清单', '航班与托运行李确认', 14, '2026-12-25T10:00:00Z', 'CASCADE_RUN_STATUS_IDLE', 'file:///tmp/work');
  agy.prepare(
    'INSERT INTO conversations_fts VALUES (?, ?, ?, ?, ?)',
  ).run('conv-luggage', 0, '欧洲出差行程与行李清单', '帮我确认一下托运行李规定', '经济舱可免费托运两件 23kg 行李，随身一件 7kg。');
  agy.close();
}

process.env.OWB_OPENCODE_DB = ocDbPath;
process.env.OWB_ANTIGRAVITY_HOME = agyRoot;
process.env.OWB_ANTIGRAVITY_CLI_HOME = agyCliRoot;

// ── Fake unified HTTP server (Direct LLM + OpenCode + AgentMemory) ───────

interface DirectReq {
  auth?: string;
  body: any;
}
type DirectHandler = (req: DirectReq) => { status: number; body: unknown; delayMs?: number };

const directReqs: DirectReq[] = [];
const directQueue: DirectHandler[] = [];
const memoryWrites: Array<{ path: string; body: any }> = [];
const ocSessions: Array<{ id: string; model?: any; messages: any[]; interrupted: boolean; inbox: any[] }> = [];
const ocPrompts: Array<{ session: string; text: string; model?: any }> = [];
let ocNextScript: ((s: (typeof ocSessions)[number]) => void) | undefined;
let ocIds = 0;

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const json = (status: number, body: unknown) =>
      void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

    if (url.pathname === '/v1/chat/completions') {
      const parsed = JSON.parse(raw);
      const entry: DirectReq = { auth: req.headers.authorization, body: parsed };
      directReqs.push(entry);
      const handler: DirectHandler = directQueue.shift() ?? (() => ({
        status: 200,
        body: {
          choices: [{ message: { content: '默认直连回答' } }],
          usage: { prompt_tokens: 120, completion_tokens: 24 },
        },
      }));
      const out = handler(entry);
      const finish = () => json(out.status, out.body);
      if (out.delayMs) setTimeout(finish, out.delayMs).unref();
      else finish();
      return;
    }

    if (url.pathname === '/agentmemory/memories') return json(200, { memories: [] });
    if (url.pathname.startsWith('/agentmemory/')) {
      memoryWrites.push({ path: url.pathname, body: JSON.parse(raw) });
      return json(201, { success: true });
    }

    if (url.pathname === '/api/model') {
      return json(200, {
        data: [
          { id: 'DeepSeek-V4.1-Flash-1214', providerID: 'oneapi', variants: ['low', 'medium', 'high', 'max'] },
          { id: 'Kimi K3.1 Pro', providerID: 'oneapi', variants: ['low', 'high', 'max'] },
        ],
      });
    }

    if (url.pathname === '/api/session') {
      if (req.method === 'GET') return json(200, { data: [] });
      const { model } = JSON.parse(raw);
      const s = { id: `ses_fake_${++ocIds}`, model, messages: [] as any[], interrupted: false, inbox: [] as any[] };
      ocSessions.push(s);
      return json(200, { data: { id: s.id } });
    }

    const [, , , sid, action] = url.pathname.split('/');
    const session = ocSessions.find((s) => s.id === sid);
    if (!session) return json(404, { error: 'not found' });
    if (action === undefined) return json(200, { data: { id: session.id, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } });
    if (action === 'permission') return json(200, { data: [] });
    if (action === 'inbox') return json(200, { data: session.inbox });
    if (action === 'model') {
      session.model = JSON.parse(raw).model;
      return void res.writeHead(204).end();
    }
    if (action === 'interrupt') {
      session.interrupted = true;
      return void res.writeHead(204).end();
    }
    if (action === 'message') {
      return json(200, { data: [...session.messages].reverse() });
    }
    if (action === 'prompt') {
      const { text, delivery } = JSON.parse(raw);
      const userMsg = { id: `msg_${++ocIds}`, type: 'user', time: { created: Date.now() } };
      if (delivery === 'steer') {
        session.inbox.push({ id: userMsg.id, type: 'user', payload: { text } });
        return json(200, { data: { id: userMsg.id, time: userMsg.time } });
      }
      ocPrompts.push({ session: session.id, text, model: session.model });
      session.messages.push(userMsg);
      const script = ocNextScript;
      ocNextScript = undefined;
      if (script) {
        script(session);
      } else {
        const now = Date.now();
        session.messages.push(
          {
            id: `msg_${++ocIds}`,
            type: 'assistant',
            time: { created: now, streamed: now, completed: now },
            content: [{ type: 'tool', id: `call_${++ocIds}`, name: 'wechat_report', state: { status: 'completed', input: { status: 'done', reply: 'L2回答', summary: 'L2回答' } } }],
          },
          { id: `msg_${++ocIds}`, type: 'idle', outcome: 'succeeded', time: { created: now + 1 } },
        );
      }
      return json(200, { data: { id: userMsg.id, time: userMsg.time } });
    }
    res.writeHead(404).end();
  });
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const basePort = (server.address() as AddressInfo).port;
const baseOrigin = `http://127.0.0.1:${basePort}`;

process.env.OPENCODE_URL = baseOrigin;
process.env.AGENTMEMORY_URL = baseOrigin;
process.env.AGENTMEMORY_SECRET = 'test-am-secret';
process.env.OWB_DIRECT_LLM_URL = `${baseOrigin}/v1`;
process.env.OWB_DIRECT_LLM_KEY = 'primary-key';
process.env.OWB_DIRECT_LLM_SHARED_KEYS = 'shared-key';
process.env.OPENCODE_DEFAULT_MODEL = 'oneapi/DeepSeek-V4.1-Flash-1214#medium';
process.env.OPENCODE_FALLBACK_MODEL = 'oneapi/Kimi K3.1 Pro#high';
process.env.OWB_FAST_PATH = 'true';

const { bareModelId, directChat, resetDirectLlmState } = await import('../direct-llm.js');
const { extractSessionHints, formatSessionList, querySessions } = await import('../session-lens.js');
const { classifyFastPath } = await import('../fast-path.js');
const { breakerKey, resetModelRouting } = await import('../model-routing.js');
const { composePrompt, joinRunningTask, runTask, SESSION_READER } = await import('../orchestrator.js');
const { openCodeQuery } = await import('../opencode/turn-runner.js');
const { shortCircuitRoute } = await import('../task-router.js');
const { routeCommand } = await import('../commands/router.js');
const { openStateDb } = await import('../tasks/db.js');

const db = openStateDb(join(tmp, 'state.db'));

beforeEach(() => {
  directReqs.length = 0;
  directQueue.length = 0;
  memoryWrites.length = 0;
  ocSessions.length = 0;
  ocPrompts.length = 0;
  ocNextScript = undefined;
  resetDirectLlmState();
  resetModelRouting();
  process.env.OWB_DIRECT_LLM_URL = `${baseOrigin}/v1`;
  process.env.OWB_DIRECT_LLM_KEY = 'primary-key';
  process.env.OWB_DIRECT_LLM_SHARED_KEYS = 'shared-key';
  process.env.OPENCODE_FALLBACK_MODEL = 'oneapi/Kimi K3.1 Pro#high';
  process.env.OWB_FAST_PATH = 'true';
  process.env.OWB_REMOTE_HOSTS = 'm1,m3';
  delete process.env.OWB_BREAKER_THRESHOLD;
});

after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(tmp, { recursive: true, force: true });
});

// ── direct-llm ───────────────────────────────────────────────────────────

test('directChat rotates shared key for DeepSeek, fails over to primary key on 401, and falls back to secondary model on 502', async () => {
  assert.equal(bareModelId('oneapi/DeepSeek-V4.1-Flash-1214#medium'), 'DeepSeek-V4.1-Flash-1214');
  assert.equal(bareModelId('oneapi/Kimi K3.1 Pro#high'), 'Kimi K3.1 Pro');

  directQueue.push(
    () => ({ status: 401, body: { error: 'bad shared key' } }),
    () => ({ status: 502, body: { error: 'upstream 502' } }),
    () => ({
      status: 200,
      body: {
        choices: [{ message: { content: 'fallback ok' } }],
        usage: {
          prompt_tokens: 200,
          completion_tokens: 80,
          prompt_tokens_details: { cached_tokens: 50 },
          completion_tokens_details: { reasoning_tokens: 30 },
        },
      },
    }),
  );

  const res = await directChat({
    user: 'hello',
    model: 'DeepSeek-V4.1-Flash-1214',
    fallbackModel: 'Kimi K3.1 Pro',
    effort: 'none',
    maxTokens: 512,
  });

  assert.equal(res.text, 'fallback ok');
  assert.equal(res.usedFallback, true);
  assert.equal(res.model, 'Kimi K3.1 Pro');
  assert.deepEqual(res.usage, { input: 150, output: 50, reasoning: 30, cacheRead: 50, cacheWrite: 0, cost: 0 });
  assert.equal(directReqs.length, 3);
  assert.equal(directReqs[0].auth, 'Bearer shared-key');
  assert.equal(directReqs[1].auth, 'Bearer primary-key');
  assert.equal(directReqs[2].auth, 'Bearer primary-key');
  assert.equal(directReqs[2].body.model, 'Kimi K3.1 Pro');
  assert.equal(directReqs[2].body.reasoning_effort, 'low', 'fallback converts effort=none to low');
  assert.ok(directReqs[2].body.max_tokens >= 4096, 'fallback raises max_tokens for reasoning budget');
});

// ── session-lens & /sessions ─────────────────────────────────────────────

test('session-lens extracts hints and queries OpenCode (text+tool) and Antigravity (FTS+brain) in milliseconds', async () => {
  const ocHints = extractSessionHints('看一下我本地的 opencode 的 opus session 回测进度');
  assert.equal(ocHints.source, 'opencode');
  assert.equal(ocHints.modelHint?.toLowerCase(), 'opus');
  assert.ok(ocHints.keywords.some((k) => k.includes('回测')));

  const ocRes = querySessions({
    source: ocHints.source,
    keywords: ocHints.keywords,
    modelHint: ocHints.modelHint,
    includeDetail: 2,
  });
  assert.equal(ocRes.sessions.length, 1);
  assert.equal(ocRes.sessions[0].id, 'ses_opus_1');
  assert.equal(ocRes.sessions[0].state, 'running');
  assert.equal(ocRes.sessions[0].children, 1);
  assert.match(ocRes.sessions[0].tail ?? '', /2\.18/);

  // Tool output search inside session_part
  const toolRes = querySessions({ source: 'opencode', keywords: ['walk_forward', '回测'], includeDetail: 1 });
  assert.match(toolRes.sessions[0].matchedText ?? '', /sharpe=2\.18/);

  // Antigravity FTS + brain artifact
  const agyRes = querySessions({ source: 'antigravity', keywords: ['托运行李'], includeDetail: 1 });
  assert.equal(agyRes.sessions.length, 1);
  assert.equal(agyRes.sessions[0].id, 'conv-luggage');
  assert.match(agyRes.sessions[0].tail ?? '', /23kg/);

  const formatted = formatSessionList(querySessions({ limit: 5, includeDetail: 0 }));
  assert.match(formatted, /\[OC\] 分析核心策略回测/);
  assert.match(formatted, /\[AGY\] 欧洲出差行程与行李清单/);

  // /sessions slash command
  const ctx = { accountId: 'cmd', db } as CommandContext;
  const cmdOut = await routeCommand('/sessions opus', ctx);
  assert.match(cmdOut, /ses_opus_1/);
});

// ── fast-path classifier, execution, memory, escalation & concurrency ────

test('classifyFastPath routes session/chat cleanly and enforces L2 bypass gates', () => {
  const base = { hasImage: false, hasContinuation: false, isReadOnly: false };
  assert.equal(classifyFastPath({ ...base, input: '看看本地最近有哪些 session' }), 'session_list');
  assert.equal(classifyFastPath({ ...base, input: '看一下我本地的 opencode 的 opus session 进度' }), 'session_qa');
  assert.equal(classifyFastPath({ ...base, input: '你好，记住我喜欢喝美式咖啡' }), 'chat');

  // Strict L2 bypasses
  assert.equal(classifyFastPath({ ...base, input: '帮我修复一下这个 bug 并开 PR' }), null);
  assert.equal(classifyFastPath({ ...base, input: '去 M1 上看一下 opencode session' }), null);
  assert.equal(classifyFastPath({ ...base, input: '通过 ssh 连远端机器查下状态' }), null);
  assert.equal(classifyFastPath({ ...base, input: '看下今天的报错日志' }), null);
  assert.equal(classifyFastPath({ ...base, input: '你好', hasImage: true }), null);
  assert.equal(classifyFastPath({ ...base, input: '你好', hasContinuation: true }), null);
  assert.equal(classifyFastPath({ ...base, input: '你好', botId: 'eng' }), null);
  assert.equal(classifyFastPath({ ...base, input: '你好', projectId: 'medo' }), null);
  assert.equal(classifyFastPath({ ...base, input: '你好', explicitModel: 'oneapi/Kimi K3.1 Pro' }), null);
});

test('runTask serves L0 session_list and L1 chat+memory without creating an OpenCode session, and escalates on [[ESCALATE_L2]]', async () => {
  // 1) L0 session_list (0 LLM calls, 0 OpenCode sessions)
  const { task: tList } = db.createTask('fp', '看看本地最近有哪些 session');
  const claimedList = db.claimNextTask('fp', tList.id)!;
  const delivered: TaskRow[] = [];
  await runTask(db, claimedList, { deliver: async (t) => void delivered.push(t) }, new AbortController().signal);
  assert.equal(delivered.length, 1);
  assert.equal(ocSessions.length, 0, 'no OpenCode session created for L0');
  assert.equal(directReqs.length, 0, 'no LLM call for L0');
  assert.match(delivered[0].result ?? '', /分析核心策略回测/);

  // 2) L1 chat with [[MEMORY: ...]]
  directQueue.push(() => ({
    status: 200,
    body: {
      choices: [{ message: { content: '好的，已经记住了。\n[[MEMORY: 用户偏好美式咖啡，2026-12-25]]' } }],
      usage: { prompt_tokens: 90, completion_tokens: 30 },
    },
  }));
  const { task: tChat } = db.createTask('fp', '记住我喜欢喝美式咖啡');
  const claimedChat = db.claimNextTask('fp', tChat.id)!;
  await runTask(db, claimedChat, { deliver: async (t) => void delivered.push(t) }, new AbortController().signal);
  assert.equal(ocSessions.length, 0);
  assert.equal(delivered[1].result, '好的，已经记住了。');
  assert.equal(memoryWrites.length, 1);
  assert.equal(memoryWrites[0].body.content, '用户偏好美式咖啡，2026-12-25');

  // 3) Model outputs [[ESCALATE_L2]] -> transparent escalation to OpenCode L2
  directQueue.push(() => ({
    status: 200,
    body: {
      choices: [{ message: { content: '[[ESCALATE_L2]]' } }],
      usage: { prompt_tokens: 100, completion_tokens: 5 },
    },
  }));
  const { task: tEsc } = db.createTask('fp', '你觉得这个方案怎么样');
  const claimedEsc = db.claimNextTask('fp', tEsc.id)!;
  await runTask(db, claimedEsc, { deliver: async (t) => void delivered.push(t) }, new AbortController().signal);
  assert.equal(ocSessions.length, 1, 'escalated cleanly to OpenCode L2');
  assert.equal(delivered[2].result, 'L2回答');
});

test('a follow-up arriving during L1 fast-path escalates to L2 instead of dropping the follow-up', async () => {
  directQueue.push(() => ({
    status: 200,
    delayMs: 120,
    body: {
      choices: [{ message: { content: '本来要快速回复' } }],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    },
  }));
  const { task } = db.createTask('fp-race', '帮我解释下什么是幂等性');
  const claimed = db.claimNextTask('fp-race', task.id)!;
  const delivered: TaskRow[] = [];
  const running = runTask(db, claimed, { deliver: async (t) => void delivered.push(t) }, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(joinRunningTask(claimed.id, '顺便结合项目里的支付接口说明'), true);
  db.appendTaskInput(claimed.id, '顺便结合项目里的支付接口说明', ['running']);
  await running;
  assert.equal(ocSessions.length, 1, 'escalated to L2 so follow-up is not lost');
  assert.match(ocPrompts[0].text, /顺便结合项目里的支付接口说明/);
  assert.equal(delivered[0].result, 'L2回答');
});

// ── composePrompt static-first <context> & session-lens ──────────────────

test('composePrompt places static tool paths (including session-lens) before dynamic time/task lines', () => {
  const { task } = db.createTask('ctx', '测试上下文');
  const prompt = composePrompt(db, task, tmp, { paths: [], carried: false });
  const ctxBlock = /<context>\n([\s\S]*?)\n<\/context>/.exec(prompt)?.[1] ?? '';
  const lines = ctxBlock.split('\n');
  assert.equal(lines[0], `workspace: ${tmp}`);
  const lensIdx = lines.indexOf(`session-lens: node ${SESSION_READER} --sessions`);
  const timeIdx = lines.findIndex((l) => l.startsWith('time: '));
  assert.ok(lensIdx > 0, `expected session-lens line in:\n${ctxBlock}`);
  assert.ok(lensIdx < timeIdx, 'static session-lens line must precede dynamic time line for KV cache reuse');
});

// ── deterministic 0ms shortCircuitRoute ──────────────────────────────────

test('shortCircuitRoute handles zero-LLM fast routing without misattaching greetings or active tasks', () => {
  const now = Date.now();
  const makeRow = (over: Partial<TaskRow>): TaskRow => ({
    id: 't1',
    seq: 1,
    account_id: 'a',
    input: '查下会话',
    status: 'done',
    session_id: 'ses_1',
    created_at: now - 60_000,
    started_at: now - 60_000,
    finished_at: now - 30_000,
    result: null,
    summary: null,
    error: null,
    notified: 1,
    message_id: null,
    project_id: null,
    project_dir: null,
    bot_id: 'chief',
    routine_id: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    files: null,
    outcome: null,
    worktree_dir: null,
    workspace_peer: null,
    ...over,
  });

  assert.deepEqual(shortCircuitRoute('任何消息', [], now), { action: 'new' });
  assert.equal(shortCircuitRoute('M1', [makeRow({ status: 'running', finished_at: null })], now), undefined, 'active task always asks LLM');
  assert.deepEqual(shortCircuitRoute('M1', [makeRow({ outcome: 'needs_input' })], now), {
    action: 'attach',
    task: makeRow({ outcome: 'needs_input' }),
  });
  assert.equal(shortCircuitRoute('你好', [makeRow({ outcome: 'needs_input' })], now), undefined, 'greeting does not falsely attach');
  assert.deepEqual(shortCircuitRoute('继续', [makeRow({})], now), { action: 'attach', task: makeRow({}) });

  const stale = makeRow({ finished_at: now - 45 * 60_000 });
  assert.deepEqual(shortCircuitRoute('帮我看一下这个项目的整体架构和核心依赖关系', [stale], now), { action: 'new' });
  assert.equal(shortCircuitRoute('继续排查刚才提到的那个连接超时问题到底出在哪里', [stale], now), undefined, 'follow-up prefix asks LLM');
});

// ── turn-runner early-exit on completed wechat_report ────────────────────

test('openCodeQuery exits immediately on completed wechat_report before idle and interrupts trailing empty turn', async () => {
  ocNextScript = (s) => {
    const now = Date.now();
    // Completed wechat_report with NO idle message yet (simulates OpenCode starting a wasted trailing LLM turn)
    s.messages.push({
      id: `msg_${++ocIds}`,
      type: 'assistant',
      time: { created: now, streamed: now, completed: now },
      content: [
        {
          type: 'tool',
          id: `call_${++ocIds}`,
          name: 'wechat_report',
          state: { status: 'completed', input: { status: 'done', reply: '早退成功', summary: '早退成功' } },
        },
      ],
    });
  };
  const started = Date.now();
  const res = await openCodeQuery({ prompt: 'hi', cwd: tmp });
  const elapsed = Date.now() - started;
  assert.equal(res.error, undefined);
  assert.equal(res.report?.reply, '早退成功');
  assert.ok(elapsed < 1000, `expected early exit in <1s, took ${elapsed}ms`);
  // Interrupt is fire-and-forget; give event loop a tick to deliver the HTTP call.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ocSessions[0].interrupted, true, 'trailing empty turn was interrupted');
});

// ── per-model circuit breaker isolation on shared provider ───────────────

test('breakerKey isolates primary and fallback models on the same provider while preserving cross-provider keys', async () => {
  assert.equal(breakerKey('oneapi/DeepSeek-V4.1-Flash-1214#medium', 'oneapi/Kimi K3.1 Pro#high'), 'oneapi/DeepSeek-V4.1-Flash-1214');
  assert.equal(breakerKey('oneapi/Kimi K3.1 Pro#high', 'oneapi/Kimi K3.1 Pro#high'), 'oneapi');
  assert.equal(breakerKey('oneapi/DeepSeek-V4.1-Flash', 'oneapi-chat-gpt/gpt-6-astra'), 'oneapi');

  // Same-provider E2E: primary fails -> breaker opens on oneapi/DeepSeek-V4.1-Flash-1214 -> fallback succeeds -> next task skips straight to Kimi!
  process.env.OWB_FAST_PATH = 'false';
  process.env.OWB_BREAKER_THRESHOLD = '1';
  let callIdx = 0;
  ocNextScript = (s) => {
    callIdx++;
    const now = Date.now();
    s.messages.push({
      id: `msg_${++ocIds}`,
      type: 'idle',
      outcome: 'failed',
      error: { type: 'provider.quota', message: 'quota' },
      time: { created: now },
    });
  };

  const { task: t1 } = db.createTask('brk', '排查报错日志');
  const c1 = db.claimNextTask('brk', t1.id)!;
  await runTask(db, c1, { deliver: async () => {} }, new AbortController().signal);
  assert.equal(callIdx, 1);
  assert.equal(db.getTask(t1.id)?.status, 'done');

  // Second task should start immediately on Kimi K3.1 Pro because DeepSeek breaker was NOT cleared by Kimi's success!
  ocSessions.length = 0;
  const { task: t2 } = db.createTask('brk', '再查一下报错日志');
  const c2 = db.claimNextTask('brk', t2.id)!;
  await runTask(db, c2, { deliver: async () => {} }, new AbortController().signal);
  assert.equal(ocSessions.length, 1);
  assert.deepEqual(ocSessions[0].model, { providerID: 'oneapi', id: 'Kimi K3.1 Pro', variant: 'high' });
});
