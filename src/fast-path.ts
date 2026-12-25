// L0 / L1 Fast-Path Engine: answers local session lookups, pure chat/knowledge, and memory queries
// in 0.5-3.5s without paying OpenCode's 23K-token session / subagent double-hop overhead.
// Automatically escalates to L2 (full OpenCode agent) whenever write actions, remote hosts,
// missing evidence, or complex multi-step investigation is required.
import { saveMemories, type Memory } from './agentmemory.js';
import { directChat, directDefaultModel, directFallbackModel, directLlmEnabled } from './direct-llm.js';
import { logger } from './logger.js';
import { extractSessionHints, formatSessionList, querySessions } from './session-lens.js';
import type { TaskRow, TaskUsage } from './tasks/db.js';

export type FastIntent = 'session_list' | 'session_qa' | 'chat';

export interface FastPathContext {
  input: string;
  hasImage: boolean;
  hasContinuation: boolean;
  botId?: string;
  isReadOnly: boolean;
  projectId?: string;
  explicitModel?: string;
}

export interface FastPathResult {
  intent: FastIntent;
  reply: string;
  summary: string;
  model: string;
  usage: TaskUsage;
  elapsedMs: number;
  memoryWrites?: { saved: number; updated: number; failed: number };
}

const ESCALATE_TOKEN = '[[ESCALATE_L2]]';

/** Any action, edit, automation, deep multi-repo review, or cross-host request must go straight to L2. */
const L2_REQUIRED_RE =
  /(修改|改一下|改掉|帮我改|写一个|写篇|新建|新增|创建|删除|删掉|修一下|修复|\bfix\b|\bedit\b|\bbuild\b|\bdeploy\b|\bcommit\b|\bpush\b|\bmerge\b|开\s*pr|开\s*cr|提\s*cr|截图|启动|跑一下|运行|执行|填写|周报|hook|自动化|浏览器|画图|画出来|发邮件|发送|部署|重跑|帮我处理|全面\s*review|double\s*check|去问一下|催促|指导|调度|操作|重构|升级|安装|卸载)/i;

/** Generic remote-host signals plus optional comma-separated OWB_REMOTE_HOSTS aliases. */
const GENERIC_REMOTE_RE = /(远端|远程|\bssh\b|另一台|其他机器|别的机器)/i;

function mentionsRemoteHost(text: string): boolean {
  if (GENERIC_REMOTE_RE.test(text)) return true;
  const hosts = (process.env.OWB_REMOTE_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of hosts) {
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(text)) return true;
  }
  return false;
}

/** Session-lookup signals that session-lens can satisfy locally in <150ms. */
const SESSION_SIGNAL_RE = /(session|会话|opencode|open\s*code|antigravity|anti\s*gravity|\bagy\b)/i;

/** Pure zero-LLM status/list requests (L0). */
const PURE_LIST_RE =
  /^(?:帮我)?(?:看看|看下|看一下|列出|查下|查一下|列下|列一下)?(?:我)?(?:本机|本地)?(?:的)?(?:最近|当前|现在|正在跑|在跑|所有|全部)?(?:的)?(?:有哪些|有什么|有几个)?(?:opencode|open\s*code|antigravity|anti\s*gravity|agy)?\s*(?:的)?(?:session|sessions|会话)(?:列表|状态|清单)?[?？]?$/i;

/** Non-chat local/external tool signals that disqualify L1-chat (must go to L2 if not a session lookup). */
const TOOL_OR_EXTERNAL_RE =
  /(https?:\/\/|\/Users\/|~\/|\.(?:ts|js|mjs|py|md|json|yaml|yml|log|db|sh|go|rs)\b|日志|报错|代码|仓库|\brepo\b|\bgit\b|分支|提交|工作内容|日报|邮箱|邮件|文档|知识库|\bwiki\b|会议|日程|机票|酒店|行程|账单|数据库|\bsql\b|mysql|clickhouse|metabase|redis|docker|k8s|端口|进程|目录|文件|服务|接口|页面|网站|github|\bpr\b|\bcr\b|skill|mcp|插件|电脑|本机|系统|网络|代理)/i;

export function fastPathEnabled(): boolean {
  if (process.env.OWB_FAST_PATH === 'false') return false;
  return directLlmEnabled();
}

/** Decide whether a task qualifies for L0/L1 fast-path; returns null to route straight to L2 OpenCode. */
export function classifyFastPath(ctx: FastPathContext): FastIntent | null {
  if (!fastPathEnabled()) return null;
  if (ctx.hasImage || ctx.hasContinuation || ctx.explicitModel) return null;
  if (ctx.botId && ctx.botId !== 'chief' && ctx.botId !== 'research') return null;
  const text = ctx.input.replace(/^\[语音\]\s*/, '').trim();
  if (!text) return null;
  if (L2_REQUIRED_RE.test(text) || mentionsRemoteHost(text)) return null;

  if (SESSION_SIGNAL_RE.test(text)) {
    if (PURE_LIST_RE.test(text)) return 'session_list';
    return 'session_qa';
  }

  if (!ctx.projectId && text.length <= 200 && !TOOL_OR_EXTERNAL_RE.test(text)) {
    return 'chat';
  }
  return null;
}

const SESSION_QA_SYSTEM = [
  '你是用户的微信本地会话极速助手。只基于提供的真实本地会话数据与用户记忆用中文纯文本回答。',
  '规则：',
  '- 结论先行，简洁准确，不要使用 Markdown 标题、表格或加粗，不要提内部工具名或检索机制。',
  '- 绝不编造未在证据中出现的事实、路径、数字或进度。',
  `- 如果提供的本地会话证据与记忆不足以回答问题（例如需要读代码仓库、查外部网页/邮件、或深度多步排查），只输出 ${ESCALATE_TOKEN}，不要写其他任何字。`,
].join('\n');

const CHAT_SYSTEM = [
  '你是用户的微信私人助手。用中文纯文本直接回答，简洁自然，不要使用 Markdown 标题、表格或加粗。',
  '规则：',
  '- 如果用户明确要求“记住某条长期偏好/事实”，正常确认并在回复末尾另起一行输出 `[[MEMORY: 一句话中文事实]]`（最多 2 条）。',
  `- 如果问题需要访问本机文件、代码库、命令、网络实时信息或执行操作，只输出 ${ESCALATE_TOKEN}，不要写其他任何字。`,
].join('\n');

const MEMORY_TAG_RE = /\[\[MEMORY:\s*(.+?)\s*\]\]/g;

function extractMemoryTags(raw: string): { reply: string; facts: string[] } {
  const facts: string[] = [];
  const reply = raw
    .replace(MEMORY_TAG_RE, (_m, fact: string) => {
      const cleaned = fact.trim();
      if (cleaned) facts.push(cleaned);
      return '';
    })
    .trim();
  return { reply, facts };
}

function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Attempt to answer a task via L0/L1 fast-path.
 * Returns null if the task is ineligible, escalates via [[ESCALATE_L2]], or direct LLM fails
 * (caller transparently runs the full L2 OpenCode pipeline).
 */
export async function tryFastPath(params: {
  intent: FastIntent;
  task: TaskRow;
  memories: Memory[];
  recentTasks: TaskRow[];
  readOnlyMemory?: boolean;
  signal: AbortSignal;
}): Promise<FastPathResult | null> {
  const { intent, task, memories, recentTasks, readOnlyMemory, signal } = params;
  const startedAt = Date.now();
  const text = task.input.trim();

  if (intent === 'session_list') {
    const hints = extractSessionHints(text);
    const result = querySessions({ source: hints.source, limit: 8, includeDetail: 0 });
    const reply = formatSessionList(result);
    return {
      intent,
      reply,
      summary: clipLine(`列出本机最近 ${result.sessions.length} 条会话`, 80),
      model: 'local/session-lens',
      usage: { input: 0, output: 0, cost: 0 },
      elapsedMs: Date.now() - startedAt,
    };
  }

  const memBlock = memories.length
    ? memories.map((m) => `- [${m.id}${m.date ? ` ${m.date}` : ''}] ${m.text}`).join('\n')
    : '(无)';

  if (intent === 'session_qa') {
    const hints = extractSessionHints(text);
    const result = querySessions({
      source: hints.source,
      keywords: hints.keywords,
      modelHint: hints.modelHint,
      limit: 5,
      includeDetail: 3,
    });
    if (!result.sessions.length && !memories.length) {
      logger.info('Fast-path session_qa escalated: no local hits', { taskId: task.id, seq: task.seq, elapsedMs: result.elapsedMs });
      return null;
    }
    const evidence = result.sessions.slice(0, 3).map((s) =>
      JSON.stringify({
        source: s.source,
        id: s.id,
        title: s.title,
        state: s.state,
        model: s.model,
        updated: s.updated,
        messages: s.messages,
        children: s.children,
        tail: s.tail?.slice(-1400) || '',
        matched: s.matchedText?.slice(0, 1600) || '',
      }),
    );
    const userPrompt = [
      `用户问题：${text}`,
      `相关记忆：\n${memBlock}`,
      `本机会话检索结果（耗时 ${result.elapsedMs}ms，共命中 ${result.sessions.length} 条，以下展示最相关 ${evidence.length} 条）：\n${evidence.join('\n\n')}`,
    ].join('\n\n');

    try {
      const res = await directChat({
        system: SESSION_QA_SYSTEM,
        user: userPrompt,
        model: directDefaultModel(),
        fallbackModel: directFallbackModel(),
        effort: 'none',
        maxTokens: 2048,
        signal,
      });
      if (res.text.startsWith(ESCALATE_TOKEN)) {
        logger.info('Fast-path session_qa escalated by model', { taskId: task.id, seq: task.seq, ms: Date.now() - startedAt });
        return null;
      }
      const totalIn = res.usage.input + res.usage.cacheRead + res.usage.cacheWrite;
      const totalOut = res.usage.output + res.usage.reasoning;
      return {
        intent,
        reply: res.text,
        summary: clipLine(res.text, 80),
        model: `direct/${res.model}`,
        usage: { input: totalIn, output: totalOut, cost: res.usage.cost },
        elapsedMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (signal.aborted) throw err;
      logger.warn('Fast-path session_qa failed; escalating to L2', { taskId: task.id, seq: task.seq, error: String(err) });
      return null;
    }
  }

  // intent === 'chat'
  const recentBlock = recentTasks.length
    ? recentTasks
        .slice(-4)
        .map((t) => `#${t.seq} 用户: ${clipLine(t.input, 80)}${t.summary ? ` | 摘要: ${clipLine(t.summary, 60)}` : ''}`)
        .join('\n')
    : '(无)';
  const userPrompt = [
    `用户记忆：\n${memBlock}`,
    `最近对话：\n${recentBlock}`,
    `当前消息：\n${text}`,
  ].join('\n\n');

  try {
    const res = await directChat({
      system: CHAT_SYSTEM,
      user: userPrompt,
      model: directDefaultModel(),
      fallbackModel: directFallbackModel(),
      effort: 'none',
      maxTokens: 1024,
      signal,
    });
    if (res.text.startsWith(ESCALATE_TOKEN)) {
      logger.info('Fast-path chat escalated by model', { taskId: task.id, seq: task.seq, ms: Date.now() - startedAt });
      return null;
    }
    const { reply, facts } = extractMemoryTags(res.text);
    if (!reply) return null;
    let memoryWrites: { saved: number; updated: number; failed: number } | undefined;
    if (facts.length && !readOnlyMemory) {
      const updatable = new Set(memories.filter((m) => m.full).map((m) => m.id));
      memoryWrites = await saveMemories(facts, updatable);
    }
    const totalIn = res.usage.input + res.usage.cacheRead + res.usage.cacheWrite;
    const totalOut = res.usage.output + res.usage.reasoning;
    return {
      intent,
      reply,
      summary: clipLine(reply, 80),
      model: `direct/${res.model}`,
      usage: { input: totalIn, output: totalOut, cost: res.usage.cost },
      elapsedMs: Date.now() - startedAt,
      memoryWrites,
    };
  } catch (err) {
    if (signal.aborted) throw err;
    logger.warn('Fast-path chat failed; escalating to L2', { taskId: task.id, seq: task.seq, error: String(err) });
    return null;
  }
}
