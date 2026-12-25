// Millisecond read-only local session probe across OpenCode (opencode.db) and Antigravity
// (conversation_summaries.db + brain markdown artifacts). Uses Node's built-in node:sqlite,
// zero external dependencies, and runs in-process (<50-150ms) or via `node main.js --sessions`.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type SessionSource = 'opencode' | 'antigravity' | 'antigravity-cli';

export interface SessionSummary {
  source: SessionSource;
  id: string;
  title: string;
  state: string;
  model: string;
  directory: string;
  updated: string;
  updatedMs: number;
  messages: number;
  children: number;
  score: number;
  tail?: string;
  matchedText?: string;
}

export interface SessionLensPaths {
  opencodeDb?: string;
  antigravityDirs?: Array<{ source: 'antigravity' | 'antigravity-cli'; root: string }>;
}

export interface SessionQueryOptions {
  keywords?: string[];
  modelHint?: string;
  source?: 'all' | 'opencode' | 'antigravity';
  limit?: number;
  includeDetail?: number;
  paths?: SessionLensPaths;
}

export interface SessionQueryResult {
  sessions: SessionSummary[];
  elapsedMs: number;
}

const TIME_FMT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function fmtMs(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '';
  return TIME_FMT.format(ms);
}

function defaultPaths(override?: SessionLensPaths): {
  opencodeDb: string;
  antigravityDirs: Array<{ source: 'antigravity' | 'antigravity-cli'; root: string }>;
} {
  const home = homedir();
  return {
    opencodeDb: override?.opencodeDb ?? process.env.OWB_OPENCODE_DB ?? join(home, '.local', 'share', 'opencode', 'opencode.db'),
    antigravityDirs: override?.antigravityDirs ?? [
      { source: 'antigravity', root: process.env.OWB_ANTIGRAVITY_HOME ?? join(home, '.gemini', 'antigravity') },
      { source: 'antigravity-cli', root: process.env.OWB_ANTIGRAVITY_CLI_HOME ?? join(home, '.gemini', 'antigravity-cli') },
    ],
  };
}

function openRo(path: string): DatabaseSync | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return new DatabaseSync(path, { readOnly: true });
  } catch {
    return undefined;
  }
}

function safeJson(raw: unknown): any {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function readOpenCodeDetail(
  db: DatabaseSync,
  sessionId: string,
  keywords: string[],
  tailMessages = 5,
  maxChars = 2400,
): { tail: string; matchedText: string } {
  const msgs = db
    .prepare('SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
    .all(sessionId, tailMessages * 2) as Array<Record<string, any>>;
  msgs.reverse();

  const lines: string[] = [];
  for (const m of msgs) {
    if (m.type !== 'user' && m.type !== 'assistant' && m.type !== 'idle') continue;
    const d = safeJson(m.data);
    if (m.type === 'idle') {
      lines.push(`[idle outcome=${d.outcome ?? ''} err=${String(d.error?.message ?? d.error ?? '').slice(0, 120)}]`);
      continue;
    }
    const parts = db
      .prepare('SELECT type, data FROM session_part WHERE message_id = ? ORDER BY ordinal')
      .all(m.id) as Array<Record<string, any>>;
    const texts: string[] = [];
    const tools: string[] = [];
    for (const p of parts) {
      const pd = safeJson(p.data);
      const pt = pd.type || p.type;
      if (pt === 'text' && typeof pd.text === 'string' && pd.text.trim()) {
        texts.push(pd.text.trim());
      } else if (pt === 'tool') {
        tools.push(`${pd.name ?? 'tool'}(${pd.state?.status ?? ''})`);
      }
    }
    if (m.type === 'user' && !texts.length) {
      const ut = typeof d.text === 'string' ? d.text.trim() : '';
      if (ut) texts.push(ut);
    }
    let line = `[${m.type} ${fmtMs(m.time_created)}]`;
    if (tools.length) line += ` tools=[${tools.slice(0, 8).join(', ')}]`;
    if (texts.length) line += ` ${texts.join('\n').slice(0, 1100)}`;
    if (tools.length || texts.length) lines.push(line);
  }
  const tail = lines.join('\n').slice(-maxChars);

  let matchedText = '';
  const kws = keywords.filter((k) => k.length >= 2);
  if (kws.length) {
    const likeSql = kws.map(() => 'sp.data LIKE ?').join(' OR ');
    const params: Array<string | number> = [sessionId, ...kws.map((k) => `%${k}%`)];
    const hits = db
      .prepare(
        `SELECT sm.seq, sm.type, sm.time_created, sp.type AS ptype, sp.data
         FROM session_part sp
         JOIN session_message sm ON sm.id = sp.message_id
         WHERE sp.session_id = ? AND sp.type IN ('text', 'tool') AND (${likeSql})
         ORDER BY sm.seq DESC LIMIT 16`,
      )
      .all(...params) as Array<Record<string, any>>;
    const scored: Array<{ score: number; seq: number; snippet: string }> = [];
    for (const h of hits) {
      const pd = safeJson(h.data);
      const raw =
        h.ptype === 'text'
          ? String(pd.text ?? '')
          : `${pd.name ?? 'tool'}: ${String(pd.state?.output ?? pd.state?.input?.command ?? '')}`;
      const low = raw.toLowerCase();
      const score = kws.reduce((n, k) => n + (low.includes(k.toLowerCase()) ? 1 : 0), 0);
      if (score > 0) {
        scored.push({ score, seq: Number(h.seq) || 0, snippet: `[${h.type}/${h.ptype} ${fmtMs(h.time_created)}] ${raw.slice(0, 1100)}` });
      }
    }
    scored.sort((a, b) => b.score - a.score || b.seq - a.seq);
    matchedText = scored
      .slice(0, 3)
      .map((s) => s.snippet)
      .join('\n---\n')
      .slice(0, maxChars);
  }
  return { tail, matchedText };
}

export function searchOpenCode(options: SessionQueryOptions = {}): SessionSummary[] {
  const { opencodeDb } = defaultPaths(options.paths);
  const db = openRo(opencodeDb);
  if (!db) return [];
  try {
    const kws = (options.keywords ?? []).map((k) => k.trim()).filter(Boolean);
    const modelHint = options.modelHint?.trim().toLowerCase() || '';
    const limit = options.limit ?? 6;
    const includeDetail = options.includeDetail ?? 0;

    let rows: Array<Record<string, any>>;
    if (kws.length || modelHint) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      for (const k of kws) {
        clauses.push("(lower(coalesce(title,'')) LIKE ? OR lower(coalesce(directory,'')) LIKE ?)");
        params.push(`%${k.toLowerCase()}%`, `%${k.toLowerCase()}%`);
      }
      if (modelHint) {
        clauses.push("lower(coalesce(model,'')) LIKE ?");
        params.push(`%${modelHint}%`);
      }
      rows = db
        .prepare(
          `SELECT id, title, directory, model, time_updated, time_busy, time_idle, idle_outcome
           FROM session_v2
           WHERE parent_id IS NULL AND (${clauses.join(' OR ')})
           ORDER BY time_updated DESC LIMIT 30`,
        )
        .all(...params) as Array<Record<string, any>>;
    } else {
      rows = db
        .prepare(
          `SELECT id, title, directory, model, time_updated, time_busy, time_idle, idle_outcome
           FROM session_v2
           WHERE parent_id IS NULL
           ORDER BY time_updated DESC LIMIT ?`,
        )
        .all(limit) as Array<Record<string, any>>;
    }

    const scored = rows.map((r) => {
      const blob = `${r.title ?? ''} ${r.directory ?? ''} ${r.model ?? ''}`.toLowerCase();
      const hits =
        kws.reduce((n, k) => n + (blob.includes(k.toLowerCase()) ? 2 : 0), 0) +
        (modelHint && String(r.model ?? '').toLowerCase().includes(modelHint) ? 2 : 0);
      return { r, hits, updatedMs: Number(r.time_updated) || 0 };
    });
    scored.sort((a, b) => b.hits - a.hits || b.updatedMs - a.updatedMs);

    const out: SessionSummary[] = [];
    for (const [idx, { r, hits, updatedMs }] of scored.slice(0, limit).entries()) {
      const busy = (Number(r.time_busy) || 0) > (Number(r.time_idle) || 0);
      const msgRow = db.prepare('SELECT COUNT(*) AS n FROM session_message WHERE session_id = ?').get(r.id) as { n: number } | undefined;
      const childRow = db.prepare('SELECT COUNT(*) AS n FROM session_v2 WHERE parent_id = ?').get(r.id) as { n: number } | undefined;
      const entry: SessionSummary = {
        source: 'opencode',
        id: String(r.id),
        title: String(r.title ?? ''),
        state: busy ? 'running' : String(r.idle_outcome || 'idle'),
        model: String(r.model ?? ''),
        directory: String(r.directory ?? ''),
        updated: fmtMs(updatedMs),
        updatedMs,
        messages: Number(msgRow?.n) || 0,
        children: Number(childRow?.n) || 0,
        score: hits,
      };
      if (idx < includeDetail) {
        const detail = readOpenCodeDetail(db, entry.id, kws);
        entry.tail = detail.tail;
        entry.matchedText = detail.matchedText;
      }
      out.push(entry);
    }
    return out;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function readAntigravityDetail(db: DatabaseSync, root: string, cid: string, maxChars = 3200): string {
  const chunks: string[] = [];
  try {
    const ftsRows = db
      .prepare('SELECT chunk_index, user_body, agent_body FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index DESC LIMIT 3')
      .all(cid) as Array<Record<string, any>>;
    for (const r of ftsRows.reverse()) {
      const ub = String(r.user_body ?? '').trim();
      const ab = String(r.agent_body ?? '').trim();
      if (ub) chunks.push(`[USER #${r.chunk_index}] ${ub.slice(-900)}`);
      if (ab) chunks.push(`[AGENT #${r.chunk_index}] ${ab.slice(-1800)}`);
    }
  } catch {
    // FTS table is optional across older versions.
  }
  const brainDir = join(root, 'brain', cid);
  if (existsSync(brainDir)) {
    try {
      const mds = readdirSync(brainDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => ({ f, p: join(brainDir, f), mtime: statSync(join(brainDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 2);
      for (const { f, p } of mds) {
        const txt = readFileSync(p, 'utf-8').slice(0, 1600);
        if (txt.trim()) chunks.push(`[ARTIFACT ${f}] ${txt}`);
      }
    } catch {
      // Ignore unreadable brain dir.
    }
  }
  return chunks.join('\n---\n').slice(-maxChars);
}

export function searchAntigravity(options: SessionQueryOptions = {}): SessionSummary[] {
  const { antigravityDirs } = defaultPaths(options.paths);
  const kws = (options.keywords ?? []).map((k) => k.trim()).filter(Boolean);
  const limit = options.limit ?? 6;
  const includeDetail = options.includeDetail ?? 0;

  const byId = new Map<string, { summary: SessionSummary; dbPath: string; root: string }>();

  for (const { source, root } of antigravityDirs) {
    const dbPath = join(root, 'conversation_summaries.db');
    const db = openRo(dbPath);
    if (!db) continue;
    try {
      if (kws.length) {
        const likeSql = kws.map(() => "(lower(coalesce(title,'')) LIKE ? OR lower(coalesce(preview,'')) LIKE ?)").join(' OR ');
        const params = kws.flatMap((k) => [`%${k.toLowerCase()}%`, `%${k.toLowerCase()}%`]);
        const srows = db
          .prepare(
            `SELECT conversation_id, title, preview, step_count, last_modified_time, status, workspace_uris
             FROM conversation_summaries
             WHERE ${likeSql}
             ORDER BY last_modified_time DESC LIMIT 20`,
          )
          .all(...params) as Array<Record<string, any>>;
        for (const r of srows) {
          const cid = String(r.conversation_id);
          const blob = `${r.title ?? ''} ${r.preview ?? ''}`.toLowerCase();
          const score = kws.reduce((n, k) => n + (blob.includes(k.toLowerCase()) ? 2 : 0), 0);
          const updatedStr = String(r.last_modified_time ?? '').slice(0, 19);
          const updatedMs = Date.parse(String(r.last_modified_time ?? '')) || 0;
          const prev = byId.get(cid);
          if (!prev || score > prev.summary.score) {
            byId.set(cid, {
              dbPath,
              root,
              summary: {
                source,
                id: cid,
                title: String(r.title || r.preview || '').slice(0, 100),
                state: String(r.status ?? '').replace('CASCADE_RUN_STATUS_', '').toLowerCase() || 'idle',
                model: '',
                directory: String(r.workspace_uris ?? '').slice(0, 120),
                updated: updatedStr,
                updatedMs,
                messages: Number(r.step_count) || 0,
                children: 0,
                score,
              },
            });
          }
        }
        try {
          const ftsQuery = kws.map((k) => `"${k.replace(/"/g, '')}"`).join(' OR ');
          const frows = db
            .prepare(
              `SELECT conversation_id, title, substr(user_body, 1, 240) AS ub, substr(agent_body, 1, 360) AS ab
               FROM conversations_fts
               WHERE conversations_fts MATCH ? LIMIT 20`,
            )
            .all(ftsQuery) as Array<Record<string, any>>;
          for (const fr of frows) {
            const cid = String(fr.conversation_id);
            const blob = `${fr.title ?? ''} ${fr.ub ?? ''} ${fr.ab ?? ''}`.toLowerCase();
            const score = kws.reduce((n, k) => n + (blob.includes(k.toLowerCase()) ? 1 : 0), 0);
            const existing = byId.get(cid);
            if (existing) {
              existing.summary.score += score;
            } else {
              const sr = db
                .prepare('SELECT title, preview, step_count, last_modified_time, status, workspace_uris FROM conversation_summaries WHERE conversation_id = ?')
                .get(cid) as Record<string, any> | undefined;
              const updatedStr = String(sr?.last_modified_time ?? '').slice(0, 19);
              const updatedMs = Date.parse(String(sr?.last_modified_time ?? '')) || 0;
              byId.set(cid, {
                dbPath,
                root,
                summary: {
                  source,
                  id: cid,
                  title: String(sr?.title || fr.title || sr?.preview || '').slice(0, 100),
                  state: String(sr?.status ?? '').replace('CASCADE_RUN_STATUS_', '').toLowerCase() || 'idle',
                  model: '',
                  directory: String(sr?.workspace_uris ?? '').slice(0, 120),
                  updated: updatedStr,
                  updatedMs,
                  messages: Number(sr?.step_count) || 0,
                  children: 0,
                  score,
                },
              });
            }
          }
        } catch {
          // Ignore malformed FTS syntax or missing FTS table.
        }
      } else {
        const srows = db
          .prepare(
            `SELECT conversation_id, title, preview, step_count, last_modified_time, status, workspace_uris
             FROM conversation_summaries
             WHERE step_count > 0
             ORDER BY last_modified_time DESC LIMIT ?`,
          )
          .all(limit) as Array<Record<string, any>>;
        for (const r of srows) {
          const cid = String(r.conversation_id);
          const updatedStr = String(r.last_modified_time ?? '').slice(0, 19);
          const updatedMs = Date.parse(String(r.last_modified_time ?? '')) || 0;
          if (!byId.has(cid)) {
            byId.set(cid, {
              dbPath,
              root,
              summary: {
                source,
                id: cid,
                title: String(r.title || r.preview || '').slice(0, 100),
                state: String(r.status ?? '').replace('CASCADE_RUN_STATUS_', '').toLowerCase() || 'idle',
                model: '',
                directory: String(r.workspace_uris ?? '').slice(0, 120),
                updated: updatedStr,
                updatedMs,
                messages: Number(r.step_count) || 0,
                children: 0,
                score: 1,
              },
            });
          }
        }
      }
    } catch {
      // Ignore corrupt or evolving DB schema gracefully.
    } finally {
      db.close();
    }
  }

  const ranked = [...byId.values()].sort((a, b) => b.summary.score - a.summary.score || b.summary.updatedMs - a.summary.updatedMs).slice(0, limit);
  for (const [idx, item] of ranked.entries()) {
    if (idx < includeDetail) {
      const db = openRo(item.dbPath);
      if (db) {
        try {
          item.summary.tail = readAntigravityDetail(db, item.root, item.summary.id);
        } finally {
          db.close();
        }
      }
    }
  }
  return ranked.map((r) => r.summary);
}

/** Extract high-signal search keywords and hints from a natural-language Chinese/English session query. */
export function extractSessionHints(query: string): {
  source: 'all' | 'opencode' | 'antigravity';
  modelHint?: string;
  keywords: string[];
} {
  const low = query.toLowerCase();
  const mentionsOc = /opencode|open\s*code/.test(low);
  const mentionsAgy = /antigravity|anti\s*gravity|\bagy\b/.test(low);
  const source: 'all' | 'opencode' | 'antigravity' =
    mentionsOc && !mentionsAgy ? 'opencode' : mentionsAgy && !mentionsOc ? 'antigravity' : 'all';

  const modelMatch = /\b(opus|sonnet|deepseek|kimi|gemini|gpt|astra|sol|minimax|ernie|neon|carbon)\b/i.exec(query);
  const modelHint = modelMatch?.[1];

  const stop = new Set([
    '看', '看一下', '看下', '去看一下', '查', '查一下', '查下', '一下', '我', '我的', '本地', '本地的', '本机', '本机的',
    '这个', '那个', '一个', '两个', '最新', '最新的', '今天', '昨天', '关于', '有没有', '有哪些', '有什么', '有几个',
    '当前', '现在', '所有', '全部', '是不是', '怎么', '什么', '进度', '状态', '挂了', '挂了没', '挂了么', '出结果',
    '出结果没', '记录', '会话', 'session', 'sessions', 'opencode', 'open', 'code', 'antigravity', 'anti', 'gravity',
    'agy', 'local', 'running', 'status', 'progress', '的', '了', '吗', '么', '呢', '在跑', '一直在跑', '正在跑',
    '正在', '原文', '返回给我', '不要', '只是', '列表', '最近',
  ]);
  const tokens = new Set<string>();
  // ASCII words / identifiers (len >= 2)
  for (const m of query.matchAll(/[A-Za-z][A-Za-z0-9._-]{1,}/g)) {
    const w = m[0];
    if (!stop.has(w.toLowerCase())) tokens.add(w);
  }
  // Chinese segments split on common particles/punctuation
  const cleaned = query
    .replace(/[A-Za-z0-9._/-]+/g, ' ')
    .replace(/[，。！？、：；“”"'（）()\[\]【】\s]+/g, ' ')
    .replace(/(去看一下|看一下|看下|查一下|查下|有没有|有哪些|有什么|有几个|是不是|帮我|给我|关于|本地的|本机的|本地|本机|最新的|最新|我的|当前|现在|所有|全部|一直|正在|怎么|那么|这么|一个|两个|那个|这个|会话|进度|状态|挂了没|挂了么|挂了|出结果没|出结果|记录|列表|最近|在跑|里|的|了|吗|么|呢|和|与|把|给|去|看)/g, ' ');
  for (const seg of cleaned.split(/\s+/)) {
    const s = seg.trim();
    if (s.length >= 2 && !stop.has(s)) {
      tokens.add(s);
      // Also emit 2-4 char sub-chunks if a long unsegmented Chinese phrase remains
      if (s.length > 6) {
        tokens.add(s.slice(0, 4));
        tokens.add(s.slice(-4));
      }
    }
  }
  if (modelHint) tokens.delete(modelHint);
  return { source, modelHint, keywords: [...tokens].slice(0, 8) };
}

/** Query local OpenCode and/or Antigravity sessions in milliseconds. */
export function querySessions(options: SessionQueryOptions = {}): SessionQueryResult {
  const startedAt = Date.now();
  const source = options.source ?? 'all';
  const limit = options.limit ?? 6;
  const includeDetail = options.includeDetail ?? 2;
  const sessions: SessionSummary[] = [];

  if (source === 'all' || source === 'opencode') {
    sessions.push(...searchOpenCode({ ...options, limit, includeDetail }));
  }
  if (source === 'all' || source === 'antigravity') {
    sessions.push(...searchAntigravity({ ...options, limit, includeDetail }));
  }

  sessions.sort((a, b) => b.score - a.score || b.updatedMs - a.updatedMs);
  return { sessions: sessions.slice(0, limit), elapsedMs: Date.now() - startedAt };
}

/** Format a compact plain-text session summary list for WeChat / CLI (L0 zero-LLM output). */
export function formatSessionList(result: SessionQueryResult, query?: string): string {
  if (!result.sessions.length) {
    return query ? `本机未命中与「${query}」相关的 OpenCode / Antigravity 会话（${result.elapsedMs}ms）。` : '本机暂无 OpenCode / Antigravity 会话记录。';
  }
  const head = query
    ? `🔎 本机会话检索「${query}」（${result.sessions.length} 条，${result.elapsedMs}ms）：`
    : `🔎 本机最近会话（${result.sessions.length} 条，${result.elapsedMs}ms）：`;
  const lines = result.sessions.map((s, i) => {
    const icon = s.state === 'running' ? '🟢' : s.state === 'failed' || s.state === 'interrupted' ? '🟡' : '⚪';
    const src = s.source === 'opencode' ? 'OC' : s.source === 'antigravity-cli' ? 'AGY-CLI' : 'AGY';
    const meta = [s.state, s.model ? s.model.split('/').pop() : '', s.updated.slice(5, 16), `${s.messages}条`].filter(Boolean).join(' · ');
    return `${i + 1}. ${icon} [${src}] ${s.title || '(无标题)'}\n   ${s.id} | ${meta}`;
  });
  return [head, ...lines].join('\n');
}
