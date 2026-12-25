// Must stay first: opencode/client.ts reads OPENCODE_SERVER_PASSWORD when it loads.
import './env.js';
import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { searchMemories, type Memory } from './agentmemory.js';
import { formatStatus, formatTasks, parseTaskLimit, readSession, ROUTINE_TICK_MS, tickRoutines, type CommandContext } from './commands/handlers.js';
import { isCommand, routeCommand } from './commands/router.js';
import { loadConfig, saveConfig } from './config.js';
import { DATA_DIR } from './constants.js';
import { backupStateDb } from './backup.js';
import { acquireDaemonLock, lockHolder, releaseDaemonLock } from './lifecycle.js';
import { logger } from './logger.js';
import { checkFallbackAtStartup } from './model-routing.js';
import { createNotifier, runNotify } from './notify.js';
import { formatQueueAck, IMAGE_ONLY_INPUT, runTask, saveAttachment } from './orchestrator.js';
import { initOpenCode, interruptSession, startEventStream } from './opencode/client.js';
import { createPermissionBroker } from './permission.js';
import { routeMessage } from './projects.js';
import { PRUNE_INTERVAL_MS, pruneSessions } from './retention.js';
import { extractSessionHints, formatSessionList, querySessions } from './session-lens.js';
import { runSimulate, SIMULATE_ACCOUNT } from './simulate.js';
import { placeMessage } from './task-router.js';
import { openStateDb } from './tasks/db.js';
import { createTaskQueue } from './tasks/queue.js';
import { loadLatestAccount } from './wechat/accounts.js';
import { WeChatApi } from './wechat/api.js';
import { displayQrInTerminal, startQrLogin, waitForQrScan } from './wechat/login.js';
import { asrUrl, downloadImage, extractFirstImageUrl, extractText, extractVoiceText } from './wechat/media.js';
import { createMonitor } from './wechat/monitor.js';
import { createSender } from './wechat/send.js';
import { MessageItemType, MessageType, type WeixinMessage } from './wechat/types.js';

/** Replies that answer a pending permission request. */
const ANSWERS = new Map<string, boolean>([
  ['y', true], ['yes', true], ['ok', true], ['是', true], ['允许', true], ['同意', true],
  ['n', false], ['no', false], ['否', false], ['拒绝', false],
]);

/** Rewritten every HEARTBEAT_MS while the daemon runs; scripts/watchdog.sh restarts a bot whose heartbeat is 5 minutes old. */
const HEARTBEAT_FILE = join(DATA_DIR, 'heartbeat');
const HEARTBEAT_MS = 30_000;

function promptUser(question: string, defaultValue?: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const display = defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `;
    rl.question(display, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

/**
 * Says at startup whether an upstream failure will be retried, and on what. The daemon starts either way; tasks
 * check the fallback again before they use it.
 */
async function reportFallback(): Promise<void> {
  const check = await checkFallbackAtStartup();
  if (check.state === 'ok') {
    console.log(`备用模型: ${check.model}`);
    logger.info('Fallback model listed', { model: check.model });
  } else if (check.state === 'unset') {
    console.log('备用模型: 未设置 OPENCODE_FALLBACK_MODEL，上游失败不会重试');
    logger.info('No fallback model: upstream failures are not retried');
  } else {
    console.warn(`⚠️ 备用模型 ${check.configured} ${check.reason}，上游失败不会重试；请更新 OPENCODE_FALLBACK_MODEL`);
    logger.warn('Fallback model unavailable', { model: check.configured, reason: check.reason });
  }
}

async function runSetup(): Promise<void> {
  mkdirSync(DATA_DIR, { recursive: true });

  console.log('正在设置...\n');

  while (true) {
    const { qrcodeUrl, qrcodeId } = await startQrLogin();

    console.log('请用微信扫描下方二维码：\n');
    await displayQrInTerminal(qrcodeUrl);

    console.log('等待扫码绑定...');

    try {
      await waitForQrScan(qrcodeId);
      console.log('✅ 绑定成功!');
      break;
    } catch (err: any) {
      if (err.message?.includes('expired')) {
        console.log('⚠️ 二维码已过期，正在刷新...\n');
        continue;
      }
      throw err;
    }
  }

  const workingDir = await promptUser('请输入工作目录', process.cwd());
  const config = loadConfig();
  config.workingDirectory = workingDir;
  saveConfig(config);

  console.log('\n前台运行: node dist/main.js --daemon；常驻运行见 docs/DEPLOY.md');
}

async function runDaemon(): Promise<void> {
  // Before OpenCode, the database and the queue: a second bot must not touch any of them.
  const holder = acquireDaemonLock(fileURLToPath(import.meta.url));
  if (holder) {
    console.log(`wechat-opencode-bot already running (pid ${holder.pid})`);
    return;
  }
  // Every way out releases the lock. A signal's default action skips 'exit' handlers, so signals exit here.
  process.on('exit', releaseDaemonLock);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      logger.info('Shutting down', { signal });
      process.exit(0);
    });
  }

  const config = loadConfig();
  console.log(`工作目录: ${config.workingDirectory}`);
  console.log(`进程目录: ${process.cwd()}`);
  console.log(`wechat-opencode-bot 已启动 (PID: ${process.pid})`);
  const account = loadLatestAccount();

  if (!account) {
    console.error('未找到账号，请先运行 node dist/main.js setup');
    process.exit(1);
  }

  console.log('正在连接 OpenCode 服务...');
  try {
    await initOpenCode(config.workingDirectory);
    console.log('✅ OpenCode 服务已连接');
  } catch (err) {
    console.error('\n' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
  await reportFallback();
  // Progress shows on the event stream while a model streams; the daemon follows it for as long as it runs.
  startEventStream();

  const { accountId } = account;
  const allowedIds = (process.env.WECHAT_ALLOWED_IDS || account.userId || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const db = openStateDb();
  try {
    const backup = backupStateDb();
    if (backup) logger.info('State backup created', { file: backup });
  } catch (err) {
    logger.warn('State backup failed', { error: String(err) });
  }
  // Sessions of long-finished tasks go through the OpenCode API. A run never throws and does not hold up startup.
  void pruneSessions(db);
  setInterval(() => void pruneSessions(db), PRUNE_INTERVAL_MS).unref();
  const api = new WeChatApi(account.botToken, account.baseUrl);
  const notifier = createNotifier(db, api, createSender(api, accountId));
  const broker = createPermissionBroker(
    (ask) => void notifier.reply(accountId, `⏰ ${ask.label ? `${ask.label}的` : ''}权限请求超时，已自动拒绝。`),
  );
  const prefetchedMemories = new Map<string, Promise<Memory[]>>();
  const queue = createTaskQueue(
    db,
    (task, signal) => {
      const pre = prefetchedMemories.get(task.id);
      prefetchedMemories.delete(task.id);
      return runTask(db, task, notifier.taskIO(task, broker), signal, pre);
    },
    (id) => void notifier.flush(id),
  );
  const ctx: CommandContext = { accountId, db, queue, broker };

  // No task survives a restart: stop its session. Queued tasks still run unless they waited too long.
  for (const task of db.interruptRunningTasks('bot 重启')) {
    if (task.session_id) await interruptSession(task.session_id);
  }
  for (const task of db.expireStaleQueued(accountId)) logger.warn('Queued task expired', { taskId: task.id, seq: task.seq });
  // The outbox reports what the user has not seen: the tasks above, results finished right before
  // a crash, and notices whose send failed.
  void notifier.flush(accountId);
  queue.start(accountId);
  // Only the daemon runs routines: --simulate, --status and --notify never queue their tasks. A tick never throws.
  const tickRoutine = () => tickRoutines(db, accountId, () => queue.kick(accountId));
  tickRoutine();
  setInterval(tickRoutine, ROUTINE_TICK_MS).unref();

  async function handleMessage(msg: WeixinMessage): Promise<void> {
    if (msg.message_type !== MessageType.USER || !msg.from_user_id || !msg.item_list) return;
    if (!allowedIds.includes(msg.from_user_id)) {
      logger.warn('Ignoring message from unauthorized WeChat user');
      return;
    }
    // Results and notices can only go out on the latest token, so every inbound message refreshes it.
    if (msg.context_token) db.saveContextToken(accountId, msg.from_user_id, msg.context_token);
    else db.ensureUser(accountId, msg.from_user_id);
    await notifier.flush(accountId);

    const typed = msg.item_list.map(extractText).filter(Boolean).join('\n').trim();
    const imageItem = extractFirstImageUrl(msg.item_list);
    const voiceItem = msg.item_list.find((item) => item.type === MessageItemType.VOICE);
    const voiceText = voiceItem ? await extractVoiceText(voiceItem) : null;
    if (voiceItem && !voiceText && !typed && !imageItem) {
      await notifier.reply(
        accountId,
        asrUrl()
          ? '🎤 收到语音，但没能转成文字，请重发或改发文字。'
          : '🎤 收到语音，但没能转成文字。可在 ~/.wechat-opencode-bot/env 配置 OWB_ASR_URL / OWB_ASR_MODEL 后重试。',
      );
      return;
    }
    // A transcription counts as typed text: a spoken "同意" answers a permission request, a spoken command runs.
    const text = [typed, voiceText].filter(Boolean).join('\n').trim();

    const answer = imageItem ? undefined : ANSWERS.get(text.toLowerCase());
    if (answer !== undefined) {
      // A timeout is answered before the next ask: a late y/n must not approve the next task's request.
      if (broker.isTimedOut(accountId)) {
        broker.clearTimedOut(accountId);
        const waiting = broker.getPending(accountId);
        await notifier.reply(
          accountId,
          waiting
            ? `⏰ 上一个权限请求已超时；现在待回复的是${waiting.label ? ` ${waiting.label}` : '另一个请求'}，请再回复一次 y/n。`
            : '⏰ 权限请求已超时并自动拒绝。',
        );
        return;
      }
      // y/n answers the oldest ask; with multiple tasks asking that may not be the latest shown, so the reply names its task.
      const ask = broker.getPending(accountId);
      if (broker.resolvePermission(accountId, answer)) {
        await notifier.reply(accountId, `${answer ? '✅ 已允许' : '❌ 已拒绝'}${ask?.label ? `：${ask.label}` : ''}`);
        return;
      }
    }

    if (isCommand(text)) {
      await notifier.reply(accountId, await routeCommand(text, ctx));
      return;
    }
    if (!text && !imageItem) {
      await notifier.reply(accountId, '暂不支持此类型消息，请发送文字、图片或语音');
      return;
    }
    // Download before the task exists: the runner must never pick up a task whose image is still missing.
    const image = imageItem
      ? await downloadImage(imageItem).catch((err) => {
          logger.warn('Image download failed', { error: String(err) });
          return null;
        })
      : null;
    if (imageItem && !image) {
      await notifier.reply(accountId, '⚠️ 图片下载失败，请重新发送');
      return;
    }
    const routed = routeMessage(text);
    // Marked after routing, which reads "@bot", "@project" and "新话题" at the start of the text.
    const body = voiceText ? `[语音] ${routed.input}` : routed.input;
    const input = image ? (body ? `${IMAGE_ONLY_INPUT} ${body}` : IMAGE_ONLY_INPUT) : body;
    // Overlap agentmemory recall with task routing so new tasks skip a sequential round-trip.
    const memPrefetch = input && input !== IMAGE_ONLY_INPUT ? searchMemories(input).catch(() => []) : undefined;
    // A message may belong to an open task: merged into it, handed to it, or a task that continues it (task-router.ts).
    const placed = await placeMessage(ctx, { input, image: Boolean(image), routed });
    if ('reply' in placed) {
      await notifier.reply(accountId, placed.reply);
      return;
    }
    const { project, botId, continues } = placed.task;
    const messageId = msg.message_id ? String(msg.message_id) : null;
    const { task, created } = db.createTask(accountId, input, messageId, project, botId, undefined, continues);
    if (!created) {
      logger.debug('Duplicate message ignored', { messageId, taskId: task.id, seq: task.seq });
      return;
    }
    if (memPrefetch) {
      if (prefetchedMemories.size >= 32) {
        const oldest = prefetchedMemories.keys().next().value;
        if (oldest) prefetchedMemories.delete(oldest);
      }
      prefetchedMemories.set(task.id, memPrefetch);
    }
    if (image) saveAttachment(task.id, image);
    const ahead = db.countAhead(accountId, task.id);
    logger.info('Task queued', {
      taskId: task.id,
      seq: task.seq,
      project: task.project_id,
      bot: task.bot_id,
      continues: task.session_id ?? undefined,
      inputLength: input.length,
      image: Boolean(image),
      voice: Boolean(voiceText),
      ahead,
    });
    queue.kick(accountId);
    if (ahead > 0) {
      // The ETA is a nicety: without it the ack still goes out.
      let durations: number[] = [];
      try {
        durations = db.recentDurations(accountId);
      } catch (err) {
        logger.warn('Queue ETA unavailable', { error: String(err) });
      }
      await notifier.reply(accountId, formatQueueAck(task.seq, ahead, durations));
    }
  }

  // The monitor does not await onMessage; chaining keeps inbound messages in arrival order.
  // Tasks run in the queue, so a y/n answer is handled while a task waits for it.
  let inbound: Promise<void> = Promise.resolve();
  const monitor = createMonitor(api, {
    onMessage: (msg) => {
      inbound = inbound
        .then(() => handleMessage(msg))
        .catch((err) => logger.error('Error processing message', { error: err instanceof Error ? err.message : String(err) }));
      return inbound;
    },
    onSessionExpired: () => {
      logger.warn('Session expired, will keep retrying...');
      console.error('⚠️ 微信会话已过期，请重新运行 setup 扫码绑定');
    },
  });

  // Last in startup, so a bot that hangs before it never writes one; a timer only fires while the event loop turns.
  // Each write replaces the last one, and the file stays behind on exit.
  const beat = () => {
    try {
      writeFileSync(HEARTBEAT_FILE, `pid=${process.pid}\ntime=${Date.now()}\n`);
    } catch (err) {
      logger.warn('Heartbeat write failed', { error: String(err) });
    }
  };
  beat();
  setInterval(beat, HEARTBEAT_MS).unref();

  logger.info('Daemon started', { accountId });
  console.log(`已启动 (账号: ${accountId})`);

  await monitor.run();
}
const command = process.argv[2];

function showHelp(): void {
  console.log(`
wechat-opencode-bot - 微信接入 OpenCode

用法: node dist/main.js <命令>
  --setup              扫码绑定微信，设置工作目录（也可以 npm run setup）
  --daemon             在前台运行 bot，launchd 运行的就是它；已有 bot 在运行时直接退出
  --status             查看状态
  --tasks [数量]       查看最近的任务
  --simulate "<内容>"  在本进程模拟一条微信消息（回复打印到终端）
  --notify "<内容>"    主动给微信发一条消息
  --session <id|标题>  只读：打印这台 OpenCode 上某个会话的最后回复和它的子会话报告
  --sessions [关键词]  只读：毫秒级检索本机 OpenCode 与 Antigravity 会话（支持 --json / --detail N / --source / --limit）

常驻运行由 launchd 管理（docs/DEPLOY.md）:
  重启  launchctl kickstart -k gui/$(id -u)/com.yupeng.opencode-wechat-bot
  停止  launchctl bootout gui/$(id -u)/com.yupeng.opencode-wechat-bot
`);
}

/** --status and --tasks report on the bot account; before setup, on the --simulate account. */
const cliAccountId = (): string => loadLatestAccount()?.accountId ?? SIMULATE_ACCOUNT;

function runStatus(): void {
  const holder = lockHolder();
  if (holder) {
    console.log(`wechat-opencode-bot 运行中 (PID: ${holder.pid}, 启动于 ${holder.startedAt})`);
    console.log(`入口: ${holder.entry}`);
  } else {
    console.log('wechat-opencode-bot 未运行');
  }

  console.log(`\n${formatStatus(openStateDb(), cliAccountId())}`);
}

/** --simulate, --notify and --session report their outcome through the exit code. */
function runWithExitCode(run: (text: string) => Promise<number>): void {
  const text = process.argv.slice(3).join(' ').trim();
  if (!text) {
    console.error(`用法: node dist/main.js ${command} "<内容>"`);
    process.exit(1);
  }
  run(text).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      logger.error('Command failed', { command, error: err instanceof Error ? err.message : String(err) });
      console.error('运行失败:', err);
      process.exitCode = 1;
    },
  );
}

/** --session: what an earlier task's session and its subagents said, for the orchestrators' recall by id. */
const SESSION_READ_TIMEOUT_MS = 30_000;

/** 0 when it printed a session's text, 1 when there was none or the session could not be read (then on stderr). */
async function runSession(query: string): Promise<number> {
  const { text, found } = await readSession(query, { children: true, signal: AbortSignal.timeout(SESSION_READ_TIMEOUT_MS) });
  if (found) console.log(text);
  else console.error(text);
  return found ? 0 : 1;
}

/** --sessions: millisecond read-only session probe across local OpenCode and Antigravity databases. */
function runSessions(argv: string[]): void {
  let asJson = false;
  let source: 'all' | 'opencode' | 'antigravity' | undefined;
  let limit = 8;
  let detail = 0;
  let modelHint: string | undefined;
  const queryParts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') asJson = true;
    else if (arg === '--source' && argv[i + 1]) {
      const val = argv[++i];
      if (val === 'opencode' || val === 'antigravity' || val === 'all') source = val;
    } else if (arg === '--limit' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (n > 0) limit = Math.min(n, 30);
    } else if (arg === '--detail' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (n >= 0) detail = Math.min(n, 10);
    } else if (arg === '--model' && argv[i + 1]) {
      modelHint = argv[++i];
    } else {
      queryParts.push(arg);
    }
  }
  const query = queryParts.join(' ').trim();
  const hints = query ? extractSessionHints(query) : { source: 'all' as const, keywords: [] as string[], modelHint: undefined };
  const result = querySessions({
    source: source ?? hints.source,
    keywords: hints.keywords.length ? hints.keywords : query ? [query] : undefined,
    modelHint: modelHint ?? hints.modelHint,
    limit,
    includeDetail: detail,
  });
  if (asJson) console.log(JSON.stringify(result, null, 2));
  else console.log(formatSessionList(result, query || undefined));
}

if (command === '--setup' || command === 'setup') {
  runSetup().catch((err) => {
    logger.error('Setup failed', { error: err instanceof Error ? err.message : String(err) });
    console.error('设置失败:', err);
    process.exit(1);
  });
} else if (command === '--daemon') {
  runDaemon().catch((err) => {
    logger.error('Daemon failed', { error: err instanceof Error ? err.message : String(err) });
    console.error('运行失败:', err);
    process.exit(1);
  });
} else if (command === '--status' || command === 'status') {
  runStatus();
} else if (command === '--tasks' || command === 'tasks') {
  console.log(formatTasks(openStateDb(), cliAccountId(), parseTaskLimit(process.argv[3] ?? '')));
} else if (command === '--simulate') {
  runWithExitCode(runSimulate);
} else if (command === '--notify') {
  runWithExitCode(runNotify);
} else if (command === '--session') {
  runWithExitCode(runSession);
} else if (command === '--sessions') {
  runSessions(process.argv.slice(3));
} else if (!command || command === '--help' || command === '-h') {
  showHelp();
} else {
  console.error(`未知命令: ${command}`);
  showHelp();
  process.exit(1);
}
