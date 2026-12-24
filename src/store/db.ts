// 存储层（方针 §7.2 完整 DDL + Review#3/#4 修订 + T34/T20/R8 实现增补）。
// R8（实现发现，待回填方针 Review #5）：cooldown 计时需要 pending 时刻 → sessions.pending_at。
// T34：source_files.cursor 通用水位（文件型=字节偏移 JSON；SQLite 型=rowid 水位 JSON）。
import Database from 'better-sqlite3';
import { toSearchText } from '../core/tokenize/tokenizer.js';

// 便捷再导出：dbFile 常被误从本模块导入（实测已误 4 次），统一出口消灭此类错误
export { dbFile } from '../shared/paths.js';

export type DB = Database.Database;

const SCHEMA_VERSION = 6;

const DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  source            TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  project_id        TEXT NOT NULL,
  origin            TEXT NOT NULL DEFAULT 'auto',
  state             TEXT NOT NULL DEFAULT 'active',
  git_branch        TEXT,
  title             TEXT,
  created_at        TEXT NOT NULL,
  last_event_at     TEXT,
  confirmed_at      TEXT,
  pending_at        TEXT,
  message_count     INTEGER NOT NULL DEFAULT 0,
  files_mentioned   TEXT,
  topics            TEXT,
  decisions         TEXT,
  key_questions     TEXT,
  code_changes      TEXT,
  summary_rule      TEXT,
  summary_ai        TEXT,
  user_summary      TEXT,
  user_tags         TEXT,
  author            TEXT,
  imported_from     TEXT,
  origin_project    TEXT,
  content_hash      TEXT,
  source_file       TEXT,
  synced_at         TEXT,
  meta_text         TEXT,
  parent_session_id TEXT,          -- v6：谱系父会话（本库 id；fork/side chat/子代理/工作流子会话）
  session_kind      TEXT           -- v6：源端类型 zcode task_type（interactive/fork/…）
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_src ON sessions(source, source_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_state ON sessions(state);
CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_author ON sessions(author);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,
  content     TEXT NOT NULL,
  search_text TEXT,
  seq_num     INTEGER NOT NULL,
  created_at  TEXT
);
-- T20：幂等去重键（崩溃重放去重 + 排序二合一）
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_session_seq ON messages(session_id, seq_num);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  search_text, content='messages', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, search_text) VALUES (new.id, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF search_text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
  INSERT INTO messages_fts(rowid, search_text) VALUES (new.id, new.search_text);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
  meta_text, content='sessions', content_rowid='rowid'
);
-- F1（方针 Review #4）：外部内容表三处触发器缺一不可
CREATE TRIGGER IF NOT EXISTS sessions_fts_ai AFTER INSERT ON sessions BEGIN
  INSERT INTO sessions_fts(rowid, meta_text) VALUES (new.rowid, new.meta_text);
END;
CREATE TRIGGER IF NOT EXISTS sessions_fts_au AFTER UPDATE OF meta_text ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, meta_text) VALUES ('delete', old.rowid, old.meta_text);
  INSERT INTO sessions_fts(rowid, meta_text) VALUES (new.rowid, new.meta_text);
END;
CREATE TRIGGER IF NOT EXISTS sessions_fts_ad AFTER DELETE ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, meta_text) VALUES ('delete', old.rowid, old.meta_text);
END;

CREATE TABLE IF NOT EXISTS session_links (
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  linked_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL DEFAULT 'pinned',
  created_at        TEXT NOT NULL,
  PRIMARY KEY (session_id, linked_session_id, kind)
);

CREATE TABLE IF NOT EXISTS source_files (
  source     TEXT NOT NULL,
  file_path  TEXT NOT NULL,
  cursor     TEXT,          -- T34：通用水位 JSON（{offset,lines} 或 {rowid}）
  file_hash  TEXT,
  line_count INTEGER,
  bad_lines  INTEGER NOT NULL DEFAULT 0,
  suspect    INTEGER NOT NULL DEFAULT 0,
  last_seen  TEXT NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source, file_path)
);

CREATE TABLE IF NOT EXISTS scope_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL, predicate TEXT NOT NULL, issued_by TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transfer_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL, file_path TEXT NOT NULL, from_user TEXT, to_user TEXT,
  session_ids TEXT, created_at TEXT NOT NULL
);

-- ═══════════ M2：归档审计（隐私与数据生命周期设计） ═══════════
CREATE TABLE IF NOT EXISTS cleanup_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  triggered_by      TEXT NOT NULL,
  mode              TEXT NOT NULL,
  criteria          TEXT NOT NULL,
  sessions_affected INTEGER NOT NULL,
  sessions_skipped  INTEGER NOT NULL,
  bytes_freed       INTEGER NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cleanup_detail (
  cleanup_log_id INTEGER NOT NULL REFERENCES cleanup_log(id) ON DELETE CASCADE,
  session_id     TEXT NOT NULL,
  title          TEXT,
  source         TEXT NOT NULL,
  message_count  INTEGER NOT NULL,
  decision_count INTEGER NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cleanup_detail_log ON cleanup_detail(cleanup_log_id);
CREATE INDEX IF NOT EXISTS idx_cleanup_detail_session ON cleanup_detail(session_id);

-- ═══════════ v3：遗忘（srelay forget，设计 v4 §3.2/§3.4） ═══════════
-- 墓碑：防复活次级防线（主防线是 .sessionrelayignore 的 session: 规则，跨 rebuild 存活；
-- 墓碑随库走，rebuild 后消失——故只是 ignore 被用户清理后的兜底）
CREATE TABLE IF NOT EXISTS forget_tombstones (
  source            TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  forgot_at         TEXT NOT NULL,
  PRIMARY KEY (source, source_session_id)
);

-- 审计：删除本身被永久记住（先例：cleanup_log/cleanup_detail）。
-- 规范决策（设计 v4 §3.4 评审 A1）：forget_detail.session_id 为裸 TEXT、故意无外键——
-- 被删行的 id 必须留在审计里，审计链自身永不删除。禁止后续"补上 FK"（会级联破坏审计）。
CREATE TABLE IF NOT EXISTS forget_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  triggered_by      TEXT NOT NULL,
  mode              TEXT NOT NULL,
  criteria          TEXT NOT NULL,
  sessions_affected INTEGER NOT NULL,
  messages_affected INTEGER NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forget_detail (
  forget_log_id INTEGER NOT NULL REFERENCES forget_log(id) ON DELETE CASCADE,
  session_id    TEXT NOT NULL,
  title         TEXT,
  source        TEXT,
  message_count INTEGER,
  created_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_forget_detail_log ON forget_detail(forget_log_id);

-- ═══════════ v4：语义检索（设计 design-semantic §3.4） ═══════════
-- model 列是向量版本键：换模型 = 旧行视为不存在（查询过滤 + digest 覆盖重嵌），杜绝跨维度混算。
-- FK ON DELETE CASCADE：forget 删会话连带清向量（0.2.5 forget 代码零改动即联动）。
CREATE TABLE IF NOT EXISTS session_vectors (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  dim         INTEGER NOT NULL,
  vec         BLOB NOT NULL,        -- Float32Array little-endian，已 L2 归一化
  embedded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_vectors_model ON session_vectors(model);

-- ═══════════ v6：结构化文件索引（design-recall §4）═════════
-- kind：tool = agent 工具实际读写（高精度，来自 part(type='tool').state.input.file_path）；
--       mention = 正文提及（正则 + 清洗）。path 为 posix 规范化（项目内相对路径，否则绝对路径），
--       basename 单独一列：笔记常只写文件名，按文件名也能查到。
-- op（仅 tool 行）：edit = Edit/Write 改过；read = 只读过。Read 调用远多于 Edit，不区分的话
--       查一个常用文件时"改过它的会话"会被"只读过的会话"淹没。
-- first_seq：第一次（改/读）它的消息序号——get_session_detail(start_msg=它) 可直接跳到现场。
-- 只存路径不存内容（"为什么归会话，是什么归 git"）。file_exists = 入索引时文件是否还在（0/1），只标注不丢弃
--（不能叫 exists——SQLite 保留字）。
CREATE TABLE IF NOT EXISTS session_files (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL COLLATE NOCASE,
  basename   TEXT NOT NULL,
  kind       TEXT NOT NULL,
  op         TEXT,
  first_seq  INTEGER,
  file_exists INTEGER,
  PRIMARY KEY (session_id, path, kind)
);
CREATE INDEX IF NOT EXISTS idx_session_files_path ON session_files(path);
CREATE INDEX IF NOT EXISTS idx_session_files_base ON session_files(basename);
`;

/**
 * 迁移（createDb 与 openExisting 共用）：两处各抄一份时很容易只改一边，这里收拢。
 * 前置条件：v <= SCHEMA_VERSION 已由调用方校验。幂等：CREATE IF NOT EXISTS + ALTER 前查列。
 */
function migrate(db: DB, v: number): void {
  db.exec(DDL);
  // M2 迁移：给已有库加归档列（CREATE TABLE IF NOT EXISTS 不会加列）
  if (v < 2) {
    const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    const hasCleanupAt = cols.some(c => c.name === 'cleanup_at');
    if (!hasCleanupAt) {
      db.exec('ALTER TABLE sessions ADD COLUMN cleanup_at TEXT');
      db.exec('ALTER TABLE sessions ADD COLUMN original_message_count INTEGER DEFAULT 0');
    }
  }
  // v5 迁移（游标竞态修复的自愈）：清空 zcode 源游标，下次 sync 全量重扫。
  // 0.4.4 及之前 assistant 消息可能因 part 流式延迟被跳过且游标越过——重扫按
  // messages (session_id, seq_num) 唯一键幂等，已捕获的不会重复，缺失的被补齐。
  if (v < 5) {
    db.prepare("DELETE FROM source_files WHERE source = 'zcode'").run();
  }
  // v6 迁移（design-recall §3.2）：谱系两列。只加列不改数据；存量由下一次 sync 从源端回填。
  if (v < 6) {
    const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'parent_session_id')) db.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT');
    if (!cols.some(c => c.name === 'session_kind')) db.exec('ALTER TABLE sessions ADD COLUMN session_kind TEXT');
  }
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

export function createDb(file: string = ':memory:'): DB {
  const db = new Database(file);
  if (file !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  const v = db.pragma('user_version', { simple: true }) as number;
  if (v > SCHEMA_VERSION) {
    db.close();
    throw new Error(`数据库由更新版本的 srelay 创建（v${v} > 支持 v${SCHEMA_VERSION}），请升级 srelay（T30）`);
  }
  migrate(db, v);
  return db;
}

/** 打开已初始化的库（自动执行迁移；T30 探测同 createDb） */
export function openExisting(file: string): DB {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  const v = db.pragma('user_version', { simple: true }) as number;
  if (v > SCHEMA_VERSION) {
    db.close();
    throw new Error(`数据库由更新版本的 srelay 创建（v${v}），请升级 srelay（T30）`);
  }
  // 自动迁移：确保旧库升级到当前 schema
  if (v < SCHEMA_VERSION) migrate(db, v);
  return db;
}

export function metaTextOf(title: string | null | undefined, topics: string[] = []): string {
  return toSearchText([title ?? '', ...topics].join(' '));
}

// ───────────────────────── 捕获写入（sync 引擎用） ─────────────────────────

export interface UpsertCapture {
  source: string;
  sourceSessionId: string;
  projectId: string;
  title?: string | null;
  createdAt: string;
  lastEventAt: string;
  sourceFile: string;
  origin?: 'auto' | 'manual' | 'workflow';
  /** [recall 1202] 谱系：父会话的本库 id（父会话尚未入库时也照写——折叠按 id 归组，不要求父行存在） */
  parentSessionId?: string | null;
  sessionKind?: string | null;
  /** [recall 1202] 会话第一次入库时项目所在的分支（填上一直空着的 git_branch 列）。只在 INSERT 时写：
   *  历史会话不猜（留空），长活会话后来切了分支也不改——"它是在哪条分支上开的头" */
  gitBranch?: string | null;
}

export function upsertCapturedSession(
  db: DB,
  s: UpsertCapture,
): { id: string; isNew: boolean; prevState: string; title: string | null } {
  const existing = db
    .prepare('SELECT id, state, title FROM sessions WHERE source = ? AND source_session_id = ?')
    .get(s.source, s.sourceSessionId) as { id: string; state: string; title: string | null } | undefined;
  const parent = s.parentSessionId ?? null;
  const kind = s.sessionKind ?? null;
  if (!existing) {
    const id = require$sessionId(s.source, s.sourceSessionId);
    db.prepare(`
      INSERT INTO sessions (id, source, source_session_id, project_id, origin, state, title,
                            created_at, last_event_at, source_file, meta_text, synced_at, parent_session_id, session_kind, git_branch)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, s.source, s.sourceSessionId, s.projectId, s.origin ?? 'auto', s.title ?? null, s.createdAt,
      s.lastEventAt, s.sourceFile, metaTextOf(s.title ?? null), new Date().toISOString(), parent, kind, s.gitBranch ?? null);
    return { id, isNew: true, prevState: 'active', title: s.title ?? null };
  }
  // 标题为空时允许补填（首条用户消息晚到）；origin 显式传入时更新（手动 save 覆盖 auto）
  // 谱系两列 COALESCE：源端这次没给（undefined）就保留旧值，不把已有谱系抹掉
  if (!existing.title && s.title) {
    db.prepare('UPDATE sessions SET title = ?, meta_text = ?, last_event_at = ?, synced_at = ?, origin = COALESCE(?, origin), parent_session_id = COALESCE(?, parent_session_id), session_kind = COALESCE(?, session_kind) WHERE id = ?')
      .run(s.title, metaTextOf(s.title), s.lastEventAt, new Date().toISOString(), s.origin ?? null, parent, kind, existing.id);
  } else {
    db.prepare('UPDATE sessions SET last_event_at = ?, synced_at = ?, origin = COALESCE(?, origin), parent_session_id = COALESCE(?, parent_session_id), session_kind = COALESCE(?, session_kind) WHERE id = ?')
      .run(s.lastEventAt, new Date().toISOString(), s.origin ?? null, parent, kind, existing.id);
  }
  return { id: existing.id, isNew: false, prevState: existing.state, title: existing.title ?? s.title ?? null };
}

// 独立小函数避免循环依赖（paths.ts 引入 crypto 而已，直接内联实现同样轻量）
import { createHash } from 'node:crypto';
function require$sessionId(source: string, sid: string): string {
  return createHash('sha1').update(`${source}:${sid}`).digest('hex').slice(0, 16);
}

export function rollbackSession(db: DB, id: string): void {
  db.prepare(`UPDATE sessions SET state = 'active', summary_rule = NULL, pending_at = NULL WHERE id = ?`).run(id);
  // 语义联动（design-semantic §3.2）：resume 回滚=正文将增长，旧向量过期，待 confirm 后重嵌
  db.prepare('DELETE FROM session_vectors WHERE session_id = ?').run(id);
}

export function markPending(db: DB, id: string, at: string): void {
  db.prepare(`UPDATE sessions SET state = 'pending_end', pending_at = ? WHERE id = ? AND state = 'active'`).run(at, id);
}

export function markConfirmed(db: DB, id: string, at: string): void {
  db.prepare(`UPDATE sessions SET state = 'confirmed', confirmed_at = ? WHERE id = ? AND state = 'pending_end'`).run(at, id);
}

export function forceConfirm(db: DB, id: string, at: string): number {
  return db.prepare(`UPDATE sessions SET state = 'confirmed', confirmed_at = ? WHERE id = ?`).run(at, id).changes;
}

export function purgePending(db: DB, projectId: string): number {
  return db.prepare(`DELETE FROM sessions WHERE project_id = ? AND state = 'pending_end'`).run(projectId).changes;
}

export function bumpMessageCount(db: DB, id: string, delta: number): void {
  db.prepare('UPDATE sessions SET message_count = message_count + ? WHERE id = ?').run(delta, id);
}

export function getCursor(db: DB, source: string, filePath: string): unknown {
  const row = db.prepare('SELECT cursor FROM source_files WHERE source = ? AND file_path = ?').get(source, filePath) as { cursor: string | null } | undefined;
  if (!row || !row.cursor) return null;
  try { return JSON.parse(row.cursor); } catch { return null; }
}

export function recordCursor(
  db: DB,
  source: string,
  filePath: string,
  cursor: unknown,
  extra?: { badLines?: number; lineCount?: number; suspect?: boolean },
): void {
  db.prepare(`
    INSERT INTO source_files (source, file_path, cursor, bad_lines, line_count, suspect, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, file_path) DO UPDATE SET
      cursor = excluded.cursor, last_seen = excluded.last_seen,
      bad_lines = bad_lines + excluded.bad_lines,
      line_count = COALESCE(excluded.line_count, line_count),
      suspect = MAX(suspect, excluded.suspect)
  `).run(source, filePath, JSON.stringify(cursor), extra?.badLines ?? 0, extra?.lineCount ?? null,
    extra?.suspect ? 1 : 0, new Date().toISOString());
}

// ───────────────────────── 查询（CLI/judge 用） ─────────────────────────

export interface SessionRow {
  id: string; source: string; source_session_id: string; state: string; origin: string;
  title: string | null; created_at: string; last_event_at: string | null;
  message_count: number; summary_rule: string | null;
  /** v6 谱系两列（getSession/findSessionByPrefix/listSessions 必带；其它自写 SELECT 的调用方可选） */
  parent_session_id?: string | null; session_kind?: string | null;
  /** 会话第一次入库时项目所在的分支（历史会话为空） */
  git_branch?: string | null;
}

const SESSION_COLS = 'id, source, source_session_id, state, origin, title, created_at, last_event_at, message_count, summary_rule, parent_session_id, session_kind, git_branch';

export function getSession(db: DB, id: string): SessionRow | undefined {
  return db.prepare(`SELECT ${SESSION_COLS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
}

export function findSessionByPrefix(db: DB, prefix: string, projectId: string): SessionRow | undefined {
  return db.prepare(`SELECT ${SESSION_COLS} FROM sessions WHERE project_id = ? AND id LIKE ? ORDER BY last_event_at DESC LIMIT 1`).get(projectId, prefix + '%') as SessionRow | undefined;
}

export function listSessions(db: DB, opts: { projectId: string; source?: string; state?: string; limit?: number; offset?: number; where?: { sql: string; params: unknown[] } | null; includeSuperseded?: boolean }): SessionRow[] {
  const conds = ['project_id = ?'];
  const params: unknown[] = [opts.projectId];
  if (opts.source) { conds.push('source = ?'); params.push(opts.source); }
  if (opts.state) { conds.push('state = ?'); params.push(opts.state); }
  // [staleness 1209] 已被取代的会话默认不列（见 NOT_SUPERSEDED_WHERE）；交接包导出同走这里——
  // 包里不带 session_links，带出去的旧笔记在对方库里会失去"已被取代"标记，反而成了现行结论
  if (!opts.includeSuperseded) conds.push(NOT_SUPERSEDED_WHERE.sql);
  if (opts.where) { conds.push(opts.where.sql); params.push(...opts.where.params); }
  params.push(opts.limit ?? 20, opts.offset ?? 0);
  return db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE ${conds.join(' AND ')} ORDER BY COALESCE(s.last_event_at, s.created_at) DESC LIMIT ? OFFSET ?`).all(...params) as SessionRow[];
}

/** Scope 审计（方针 §7.2 scope_log；Team 版复用） */
export function insertScopeLog(db: DB, action: string, predicate: unknown, issuedBy?: string): void {
  db.prepare('INSERT INTO scope_log (action, predicate, issued_by, created_at) VALUES (?, ?, ?, ?)')
    .run(action, JSON.stringify(predicate ?? {}), issuedBy ?? null, new Date().toISOString());
}

export function recentScopeLogs(db: DB, limit = 10): Array<{ action: string; predicate: string; created_at: string }> {
  return db.prepare('SELECT action, predicate, created_at FROM scope_log ORDER BY id DESC LIMIT ?').all(limit) as Array<{ action: string; predicate: string; created_at: string }>;
}

export function countsByState(db: DB, projectId: string): Record<string, number> {
  const rows = db.prepare('SELECT state, COUNT(*) n FROM sessions WHERE project_id = ? GROUP BY state').all(projectId) as Array<{ state: string; n: number }>;
  return Object.fromEntries(rows.map(r => [r.state, r.n]));
}

export function countsBySource(db: DB, projectId: string): Record<string, number> {
  const rows = db.prepare('SELECT source, COUNT(*) n FROM sessions WHERE project_id = ? GROUP BY source').all(projectId) as Array<{ source: string; n: number }>;
  return Object.fromEntries(rows.map(r => [r.source, r.n]));
}

export function recentSessions(db: DB, projectId: string, n = 3): SessionRow[] {
  return listSessions(db, { projectId, limit: n });
}

// ── ui 仪表盘只读查询（design-dashboard §4.3；不写库、不迁移） ──

/** 只读连接（ui 用）：readonly 模式，库不存在由 better-sqlite3 抛错（不静默建库） */
export function openReadonly(file: string): DB {
  const db = new Database(file, { readonly: true });
  db.pragma('busy_timeout = 3000');
  return db;
}

/** 每日增长（ui 仪表盘）：消息数 + 当天有活动的会话数，按 UTC date() 聚合（U12） */
export function growthByDay(db: DB, projectId: string, days = 30): Array<{ date: string; msgs: number; sess: number }> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const msgRows = db.prepare(`
    SELECT date(m.created_at) AS d, COUNT(*) AS c
    FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE s.project_id = ? AND m.created_at IS NOT NULL AND date(m.created_at) >= ?
    GROUP BY d
  `).all(projectId, since) as Array<{ d: string; c: number }>;
  const sessRows = db.prepare(`
    SELECT date(COALESCE(last_event_at, created_at)) AS d, COUNT(*) AS c
    FROM sessions WHERE project_id = ? AND last_event_at IS NOT NULL
      AND date(COALESCE(last_event_at, created_at)) >= ?
    GROUP BY d
  `).all(projectId, since) as Array<{ d: string; c: number }>;
  const mm = new Map(msgRows.map((r) => [r.d, r.c]));
  const sm = new Map(sessRows.map((r) => [r.d, r.c]));
  const dates = new Set([...mm.keys(), ...sm.keys()]);
  return [...dates].sort().map((d) => ({ date: d, msgs: mm.get(d) ?? 0, sess: sm.get(d) ?? 0 }));
}

/** 项目汇总（总览卡片）：消息总数 + 最近事件时刻 */
export function projectSummary(db: DB, projectId: string): { messageTotal: number; lastEventAt: string | null } {
  const r = db.prepare(
    'SELECT COALESCE(SUM(message_count), 0) AS t, MAX(last_event_at) AS e FROM sessions WHERE project_id = ?'
  ).get(projectId) as { t: number; e: string | null };
  return { messageTotal: r.t, lastEventAt: r.e };
}

/** 会话内关键词扫描（ui）：字面 LIKE 匹配（不经分词，中文按原文命中），% _ \ 转义 */
export function searchInSession(db: DB, sessionId: string, q: string, limit = 200): { total: number; matches: Array<{ seq: number; role: string; at: string | null; snippet: string }> } {
  const pat = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  const total = (db.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND content LIKE ? ESCAPE '\\'"
  ).get(sessionId, pat) as { n: number }).n;
  const rows = db.prepare(
    "SELECT seq_num, role, created_at, content FROM messages WHERE session_id = ? AND content LIKE ? ESCAPE '\\' ORDER BY seq_num LIMIT ?"
  ).all(sessionId, pat, limit) as Array<{ seq_num: number; role: string; created_at: string | null; content: string }>;
  const lower = q.toLowerCase();
  const matches = rows.map((r) => {
    const idx = r.content.toLowerCase().indexOf(lower);
    const start = Math.max(0, idx - 60);
    const end = idx + q.length + 80;
    const snippet = (start > 0 ? '…' : '') + r.content.slice(start, end).replace(/\s+/g, ' ').trim() + (end < r.content.length ? '…' : '');
    return { seq: r.seq_num, role: r.role, at: r.created_at, snippet };
  });
  return { total, matches };
}

export function dueIdle(db: DB, projectId: string, cutoffIso: string): string[] {
  return (db.prepare(`SELECT id FROM sessions WHERE project_id = ? AND state = 'active' AND last_event_at IS NOT NULL AND last_event_at < ?`).all(projectId, cutoffIso) as Array<{ id: string }>).map(r => r.id);
}

export function dueConfirm(db: DB, projectId: string, cutoffIso: string): string[] {
  return (db.prepare(`SELECT id FROM sessions WHERE project_id = ? AND state = 'pending_end' AND pending_at IS NOT NULL AND pending_at < ?`).all(projectId, cutoffIso) as Array<{ id: string }>).map(r => r.id);
}

export function messageBounds(db: DB, id: string): { first: number; last: number } {
  return db.prepare(`SELECT COALESCE(MIN(seq_num),1) AS first, COALESCE(MAX(seq_num),1) AS last
    FROM messages WHERE session_id=?`).get(id) as { first: number; last: number };
}

export function getMessageRange(db: DB, sessionId: string, fromSeq: number, toSeq: number): Array<{ role: string; content: string; seq_num: number; created_at: string | null }> {
  return db.prepare('SELECT role, content, seq_num, created_at FROM messages WHERE session_id = ? AND seq_num >= ? AND seq_num <= ? ORDER BY seq_num').all(sessionId, fromSeq, toSeq) as Array<{ role: string; content: string; seq_num: number; created_at: string | null }>;
}

// ───────────────────── Phase 2：confirmed 副作用与元数据查询 ─────────────────────

import { extractMessages, extractDecisions, extractQuestions, summaryRule, isInjectedMessage, isNoiseFilePath, keepLatestDecisions, type Msg, type ExtractedMeta } from '../core/extract/extract.js';
import { normalizeFilePath, fileBasename, fileExistsUnder } from '../core/extract/paths.js';

/** 提取用的会话消息：跳过系统注入消息（见 isInjectedMessage）。保留原文。 */
function extractable(msgs: Msg[]): Msg[] {
  return msgs.filter((m) => !isInjectedMessage(m.content));
}

export function getSessionMessages(db: DB, sessionId: string): Msg[] {
  return (db.prepare('SELECT role, content, seq_num, created_at FROM messages WHERE session_id = ? ORDER BY seq_num')
    .all(sessionId) as Array<{ role: string; content: string; seq_num: number; created_at: string | null }>)
    .map((r) => ({ role: r.role === 'user' ? 'user' : 'assistant', content: r.content, seqNum: r.seq_num, createdAt: r.created_at }));
}

/** confirmed 统一入口（judge 与 srelay confirm 共用）：提取元数据 + summary_rule + meta_text 重算 */
/** [fork 0924] 提取刷新（不改变状态）：长活会话在 pending 转换时调用——
 *  决策/话题/问题随消息增量对齐，不再冻结到 6h 确认（mc整合包实测：活跃会话决策滞后 20+ 小时） */
export function refreshExtraction(db: DB, id: string, opts?: { root?: string; cleanIndex?: boolean }): boolean {
  const s = getSession(db, id);
  if (!s) return false;
  // meta 模式无正文 → 提取为空，摘要仅标题/计数；[recall 1202] 注入消息不参与提取（topics/files 不再被工具文档淹没）
  const raw = getSessionMessages(db, id);
  if (opts?.cleanIndex) {
    const clear = db.prepare("UPDATE messages SET search_text='' WHERE session_id=? AND seq_num=? AND search_text<>''");
    for (const m of raw) if (isInjectedMessage(m.content)) clear.run(id, m.seqNum);
  }
  const msgs = extractable(raw);
  const meta: ExtractedMeta = extractMessages(msgs);
  const summary = summaryRule(s.title, meta, {
    messageCount: s.message_count,
    source: s.source,
    firstAt: s.created_at,
    lastAt: s.last_event_at,
  });
  applyExtraction(db, id, meta, summary, opts);
  return true;
}

/** root（可选）：给了才能判断"文件此刻是否还在"，并把项目根下的绝对路径转成相对路径 */
export function confirmSession(db: DB, id: string, at: string, opts?: { root?: string }): boolean {
  const s = getSession(db, id);
  if (!s) return false;
  if (!refreshExtraction(db, id, opts)) return false;
  db.prepare(`UPDATE sessions SET state = 'confirmed', confirmed_at = ?, pending_at = NULL WHERE id = ?`).run(at, id);
  return true;
}

/** [fork 0924b] 决策/问题增量刷新（pending 转换用，O(增量)）：
 *  水位 = 决策列里已有的最大 seq；只对新消息跑提取并追加（键去重）。
 *  topics/summary/meta_text 的全量重建留给 confirm（6h 一次，成本可摊）。
 *  没有水位的会话（从未提取过）退化为全量——与旧行为一致。 */
export function refreshDecisionsIncremental(db: DB, id: string): boolean {
  const s = getSession(db, id);
  if (!s) return false;
  let existing: Array<{ text: string; seq: number; at?: string }> = [];
  try { existing = JSON.parse((db.prepare('SELECT decisions FROM sessions WHERE id = ?').get(id) as { decisions?: string } | undefined)?.decisions ?? '[]'); } catch { existing = []; }
  const lastSeq = existing.reduce((m, d) => Math.max(m, d.seq ?? 0), 0);
  const msgs = extractable((db.prepare('SELECT role, content, seq_num AS seqNum, created_at AS createdAt FROM messages WHERE session_id = ? AND seq_num > ? ORDER BY seq_num')
    .all(id, lastSeq) as Msg[]).map((m) => ({ ...m, role: m.role === 'user' ? 'user' as const : 'assistant' as const })));
  const newDecs = extractDecisions(msgs);
  const newQs = extractQuestions(msgs);
  if (newDecs.length === 0 && newQs.length === 0) return true;
  // [staleness 1209] 与全量提取同一口径（keepLatestDecisions：前 20 字去重 + 只留最新 N 条）。
  // 此前只做精确文本去重、不设上限，决策列随会话长度无限长；confirm 时又被全量结果整个覆盖
  const mergedDecs = keepLatestDecisions([...existing, ...newDecs]);
  let questions: Array<{ q: string; seq: number; at?: string; unresolved: boolean }> = [];
  try { questions = JSON.parse((db.prepare('SELECT key_questions FROM sessions WHERE id = ?').get(id) as { key_questions?: string } | undefined)?.key_questions ?? '[]'); } catch { questions = []; }
  const qKeys = new Set(questions.map((q) => (q.q ?? '').slice(0, 40)));
  const mergedQs = [...questions, ...newQs.filter((q) => !qKeys.has((q.q ?? '').slice(0, 40)))];
  const existingTags = (() => {
    const row = db.prepare('SELECT user_tags, topics FROM sessions WHERE id = ?').get(id) as { user_tags?: string | null; topics?: string | null } | undefined;
    try { return JSON.parse(row?.user_tags ?? '[]') as string[]; } catch { return []; }
  })();
  let existingTopics: string[] = [];
  try { existingTopics = JSON.parse((db.prepare('SELECT topics FROM sessions WHERE id = ?').get(id) as { topics?: string | null } | undefined)?.topics ?? '[]') as string[]; } catch { existingTopics = []; }
  const topicsAndDecisions = [...existingTopics, ...mergedDecs.map((d) => d.text.slice(0, 30)), ...existingTags];
  db.prepare('UPDATE sessions SET decisions = ?, key_questions = ?, meta_text = ? WHERE id = ?')
    .run(JSON.stringify(mergedDecs), JSON.stringify(mergedQs), metaTextOf(s.title, topicsAndDecisions), id);
  return true;
}

export function applyExtraction(db: DB, id: string, meta: ExtractedMeta, summary: string, opts?: { root?: string }): void {
  const s = getSession(db, id);
  // [fork 0924] meta_text 重写必须并回既有 user_tags（confirm/refresh 路径同 annotate/save——
  // 否则刷新一次，用户标签就从检索索引里静默消失）
  let existingTags: string[] = [];
  try {
    existingTags = JSON.parse((db.prepare('SELECT user_tags FROM sessions WHERE id = ?').get(id) as { user_tags?: string | null } | undefined)?.user_tags ?? '[]') as string[];
  } catch { /* 空标签 */ }
  const topicsAndDecisions = [...meta.topics, ...meta.decisions.map((d) => d.text.slice(0, 30)), ...existingTags];
  db.prepare(`
    UPDATE sessions SET
      files_mentioned = ?, topics = ?, decisions = ?, key_questions = ?, code_changes = ?,
      summary_rule = ?, meta_text = ?
    WHERE id = ?
  `).run(
    JSON.stringify(meta.files),
    JSON.stringify(meta.topics),
    JSON.stringify(meta.decisions),
    JSON.stringify(meta.questions),
    JSON.stringify({ codeBlockCount: meta.codeBlockCount, keyExchanges: meta.keyExchanges }),
    summary,
    metaTextOf(s?.title ?? null, topicsAndDecisions),
    id,
  );
  // [recall 1202] 正文提及的文件同时进结构化索引（提取是全量幂等重算 → 整体替换）
  replaceSessionMentionFiles(db, id, meta.files, opts?.root);
}

// ───────────────────────── v6：结构化文件索引 session_files（design-recall §4）─────────────────────────

/**
 * 正文提及的文件 → session_files(kind='mention')。只存路径不存内容。
 * path 在项目根下的转相对路径（与 git 写法一致）；basename 单独一列——笔记常只写文件名。
 */
export function replaceSessionMentionFiles(db: DB, id: string, files: string[], root?: string): number {
  // 删除+插入放一个事务：中途失败不会留下"旧索引已删、新索引没写全"的半截状态（外层已有事务时是保存点）
  return db.transaction((): number => {
    db.prepare("DELETE FROM session_files WHERE session_id = ? AND kind = 'mention'").run(id);
    if (files.length === 0) return 0;
    const ins = db.prepare("INSERT OR IGNORE INTO session_files (session_id, path, basename, kind, file_exists) VALUES (?, ?, ?, 'mention', ?)");
    let n = 0;
    for (const f of files) {
      const p = normalizeFilePath(f, root);
      if (!p) continue;
      // path 列是 NOCASE，大小写不同的同一路径只留第一条
      n += ins.run(id, p, fileBasename(p), fileExistsUnder(root, p)).changes;
    }
    return n;
  })();
}

/**
 * agent 工具实际读写过的文件（来自工具调用记录）→ session_files(kind='tool')。入库时增量写，幂等。
 * 同一 (会话, 路径) 只留一行：改过优先于读过（op 升级为 edit，first_seq 改记第一次改它的位置）；
 * 同为读过/同为改过时保留最早那次——"第一次动它是在哪"比"最后一次"更适合当跳转入口。
 */
export function upsertSessionToolFiles(db: DB, sessionId: string, files: Array<{ path: string; op: 'edit' | 'read'; seqNum?: number }>, root?: string): number {
  if (files.length === 0) return 0;
  const ins = db.prepare(`
    INSERT INTO session_files (session_id, path, basename, kind, op, first_seq, file_exists) VALUES (?, ?, ?, 'tool', ?, ?, ?)
    ON CONFLICT(session_id, path, kind) DO UPDATE SET
      op = 'edit',
      first_seq = COALESCE(excluded.first_seq, session_files.first_seq),
      file_exists = COALESCE(excluded.file_exists, session_files.file_exists)
    WHERE excluded.op = 'edit' AND session_files.op <> 'edit'
  `);
  let n = 0;
  for (const f of files) {
    const p = normalizeFilePath(f.path, root);
    // agent 读自己的技能文件、插件缓存不算"碰过项目文件"
    if (!p || isNoiseFilePath(p)) continue;
    n += ins.run(sessionId, p, fileBasename(p), f.op, f.seqNum ?? null, fileExistsUnder(root, p, true)).changes;
  }
  return n;
}

export interface SessionFileRow { sessionId: string; kind: string; op: string | null; path: string; first_seq: number | null; file_exists: number | null; last_event_at: string | null }

/**
 * 查"哪些会话碰过这个文件"（design-recall §4）。match 两种口径：
 *  - 带目录的路径：精确比 path 列（NOCASE）。不做"以它结尾"的模糊匹配——那会把别的仓库里
 *    路径尾巴相同的文件也算进来（存成绝对路径的正是项目外的文件）；
 *  - 光文件名：只比 basename 列（同名不同目录的都算，由调用方标 matchedPath）。
 * 排序：改过 > 读过 > 正文提及，再按会话最近活跃倒序。调用方负责截断与谱系折叠。
 */
export function querySessionFiles(db: DB, opts: { projectId: string; match: { path: string; byBasename: boolean }; where?: { sql: string; params: unknown[] } | null; limit?: number }): SessionFileRow[] {
  const conds = ['s.project_id = ?'];
  const params: unknown[] = [opts.projectId];
  if (opts.where) { conds.push(opts.where.sql); params.push(...opts.where.params); }
  conds.push(opts.match.byBasename ? 'sf.basename = ?' : 'sf.path = ?');
  params.push(opts.match.path);
  params.push(opts.limit ?? 50);
  return db.prepare(`
    SELECT sf.session_id AS sessionId, sf.kind AS kind, sf.op AS op, sf.path AS path, sf.first_seq AS first_seq, sf.file_exists AS file_exists, s.last_event_at AS last_event_at
    FROM session_files sf JOIN sessions s ON s.id = sf.session_id
    WHERE ${conds.join(' AND ')}
    ORDER BY CASE sf.kind WHEN 'tool' THEN 0 ELSE 1 END,
             CASE sf.op WHEN 'edit' THEN 0 ELSE 1 END,
             COALESCE(s.last_event_at, s.created_at) DESC
    LIMIT ?
  `).all(...params) as SessionFileRow[];
}

export interface DecisionRow {
  at: string; source: string; sessionId: string; title: string | null;
  text: string; seq: number; msgAt?: string;
}

/** 未决问题的保质期（天）：老问题没被再问起就该淡出。CLI / MCP / hook / UI 共用同一口径 */
export const UNRESOLVED_FADE_DAYS = 14;

export const MAIN_SESSION_SQL = "COALESCE(s.session_kind,'') NOT IN ('subagent_child','workflow_child')";

export function listDecisions(db: DB, projectId: string, filter?: { topic?: string; source?: string; since?: string; includeSuperseded?: boolean; mainOnly?: boolean }): DecisionRow[] {
  // [fork 0924b] 不再过滤 state='confirmed'——长活会话（一直 active）的决策也要可见，
  // 否则决策列再新鲜也进不了简报（mc整合包 0924 实测：791 条消息的活跃会话 9 条决策不可见）。
  // 未确认会话的"半成品"风险由抽取守卫+origin 排除+简报 48h 窗三层兜住。
  const conds = ['s.project_id = ?', 's.decisions IS NOT NULL', "(s.origin IS NULL OR s.origin != 'workflow')"];
  const params: unknown[] = [projectId];
  if (filter?.mainOnly) conds.push(MAIN_SESSION_SQL);
  if (filter?.source) { conds.push('s.source = ?'); params.push(filter.source); }
  // [staleness 1209] 已被取代的会话，它的决策不再出现（旧笔记里"分支未合并"之类的结论已作废）
  if (!filter?.includeSuperseded) conds.push(NOT_SUPERSEDED_WHERE.sql);
  const rows = db.prepare(`SELECT s.id, s.source, s.title, s.created_at, s.decisions, s.topics FROM sessions s WHERE ${conds.join(' AND ')} ORDER BY s.created_at DESC`).all(...params) as Array<{
    id: string; source: string; title: string | null; created_at: string; decisions: string; topics: string | null;
  }>;
  const out: DecisionRow[] = [];
  for (const r of rows) {
    let decs: Array<{ text: string; seq: number; at?: string }> = [];
    let topics: string[] = [];
    try { decs = JSON.parse(r.decisions); topics = JSON.parse(r.topics ?? '[]'); } catch { continue; }
    if (filter?.topic && !topics.includes(filter.topic) && !r.title?.includes(filter.topic)) continue;
    for (const d of decs) {
      out.push({ at: d.at ?? r.created_at, source: r.source, sessionId: r.id, title: r.title, text: d.text, seq: d.seq, msgAt: d.at });
    }
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  // [recall 1202] 同一决策文本只留最早一条：分叉副本把父会话历史整份复制，同一条决策会重复出现 5-8 遍
  // （与 listUnresolved 同款做法）。按时间升序过滤，留下的自然是最早那次，出处指向原会话。
  const seenText = new Set<string>();
  const deduped = out.filter((d) => {
    const key = (d.text ?? '').replace(/\s+/g, '').slice(0, 40);
    if (!key || seenText.has(key)) return false;
    seenText.add(key);
    return true;
  });
  // since 放在去重之后：先筛后去重会让"窗口内最早的那份"顶替原会话，出处指到副本上
  const since = filter?.since;
  return since ? deduped.filter((d) => d.at >= since) : deduped;
}

export interface UnresolvedRow { q: string; at: string; source: string; sessionId: string; title: string | null }

/**
 * 未决问题。按提问时间倒序取最近 limit 条；默认只留 UNRESOLVED_FADE_DAYS 天内的（maxAgeDays 传 0 = 不限）。
 * [staleness 1209] 未决从不关闭——一个项目攒了 618 条、158 条挂着"未决"，开场简报里的"未决 N 条"只增不减。
 * CLI 早就按 14 天淡出，MCP 与 hook 没有同一口径；现在收拢到这里。
 */
export function listUnresolved(db: DB, projectId: string, limit = 20, opts: { maxAgeDays?: number | null; mainOnly?: boolean } = {}): UnresolvedRow[] {
  // [fork 0924] 同步排除 workflow 施工会话（与 listDecisions 同规，问题 4 的垃圾同源）
  const conds = ['s.project_id = ?', 's.key_questions IS NOT NULL', "(s.origin IS NULL OR s.origin != 'workflow')", NOT_SUPERSEDED_WHERE.sql];
  if (opts.mainOnly) conds.push(MAIN_SESSION_SQL);
  const rows = db.prepare(`SELECT s.id, s.source, s.title, s.created_at, s.key_questions FROM sessions s WHERE ${conds.join(' AND ')} ORDER BY s.created_at DESC`).all(projectId) as Array<{
    id: string; source: string; title: string | null; created_at: string; key_questions: string;
  }>;
  const out: UnresolvedRow[] = [];
  const seenQ = new Set<string>();
  for (const r of rows) {
    let qs: Array<{ q: string; at?: string; unresolved: boolean }> = [];
    try { qs = JSON.parse(r.key_questions); } catch { continue; }
    for (const q of qs.filter((x) => x.unresolved)) {
      // [fork 0924] 同一问题在多个会话被捕获时去重（简报曾同条双显）
      const key = (q.q ?? '').replace(/\s+/g, '').slice(0, 40);
      if (key && seenQ.has(key)) continue;
      if (key) seenQ.add(key);
      out.push({ q: q.q, at: q.at ?? r.created_at, source: r.source, sessionId: r.id, title: r.title });
    }
  }
  // [staleness 1209] 先按提问时间倒序再截断：此前按"会话创建时间"排，长活会话里今天刚问的问题排在最后、被 limit 截掉
  out.sort((a, b) => b.at.localeCompare(a.at));
  const days = opts.maxAgeDays === undefined ? UNRESOLVED_FADE_DAYS : opts.maxAgeDays;
  if (days && days > 0) {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    return out.filter((r) => r.at >= cutoff).slice(0, limit);
  }
  return out.slice(0, limit);
}

// ───────────────────── Phase 3.5：HOP 导出/导入/团队 ─────────────────────

export interface SessionFull {
  id: string; source: string; sourceSessionId: string; projectId: string; origin: string;
  state: string; title: string | null; createdAt: string; lastEventAt: string | null;
  messageCount: number; files: string[]; topics: string[];
  decisions: Array<{ text: string; seq: number; at?: string }>;
  questions: Array<{ q: string; seq: number; at?: string; unresolved: boolean }>;
  summaryRule: string | null; userTags: string[]; author: string | null;
  importedFrom: string | null; originProject: string | null; contentHash: string | null;
  sourceFile: string | null;
  parentSessionId: string | null; sessionKind: string | null;
}

export function getSessionFull(db: DB, id: string): SessionFull | undefined {
  const r = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!r) return undefined;
  const j = <T,>(v: unknown, fb: T): T => { try { return v == null ? fb : JSON.parse(String(v)) as T; } catch { return fb; } };
  return {
    id: String(r.id), source: String(r.source), sourceSessionId: String(r.source_session_id),
    projectId: String(r.project_id), origin: String(r.origin), state: String(r.state),
    title: (r.title as string | null) ?? null, createdAt: String(r.created_at),
    lastEventAt: (r.last_event_at as string | null) ?? null, messageCount: Number(r.message_count ?? 0),
    files: j<string[]>(r.files_mentioned, []), topics: j<string[]>(r.topics, []),
    decisions: j(r.decisions, []), questions: j(r.key_questions, []),
    summaryRule: (r.summary_rule as string | null) ?? null, userTags: j<string[]>(r.user_tags, []),
    author: (r.author as string | null) ?? null, importedFrom: (r.imported_from as string | null) ?? null,
    originProject: (r.origin_project as string | null) ?? null,
    contentHash: (r.content_hash as string | null) ?? null, sourceFile: (r.source_file as string | null) ?? null,
    parentSessionId: (r.parent_session_id as string | null) ?? null, sessionKind: (r.session_kind as string | null) ?? null,
  };
}

export interface ImportedSessionInput {
  source: string; sourceSessionId: string; projectId: string;
  title: string | null; createdAt: string; lastEventAt: string | null;
  messageCount: number; topics: string[]; decisions: Array<{ text: string; seq: number; at?: string }>;
  summaryRule: string | null; author: string | null; importedFrom: string | null; originProject: string | null;
  contentHash: string | null; sourceFile: string | null;
}

/** 导入（T21 归化 + 往返规则）：同身份同 hash 跳过；同身份不同 hash → 后缀保留双方 */
export function insertImportedSession(db: DB, s: ImportedSessionInput): { id: string; skipped: boolean } {
  const existing = db.prepare('SELECT id, content_hash FROM sessions WHERE source = ? AND source_session_id = ?')
    .get(s.source, s.sourceSessionId) as { id: string; content_hash: string | null } | undefined;
  if (existing && s.contentHash && existing.content_hash === s.contentHash) {
    return { id: existing.id, skipped: true };
  }
  let sid = s.sourceSessionId;
  if (existing) sid = `${s.sourceSessionId}#imp-${Date.now().toString(36)}`;
  const id = require$sessionId(s.source, sid);
  const metaText = metaTextOf(s.title, [...s.topics, ...s.decisions.map((d) => d.text.slice(0, 30))]);
  db.prepare(`
    INSERT INTO sessions (id, source, source_session_id, project_id, origin, state, title, created_at, last_event_at,
                          message_count, topics, decisions, summary_rule, meta_text, author, imported_from,
                          origin_project, content_hash, source_file, confirmed_at)
    VALUES (?, ?, ?, ?, 'imported', 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, s.source, sid, s.projectId, s.title, s.createdAt, s.lastEventAt ?? s.createdAt,
    s.messageCount, JSON.stringify(s.topics), JSON.stringify(s.decisions), s.summaryRule, metaText,
    s.author, s.importedFrom, s.originProject, s.contentHash, s.sourceFile, new Date().toISOString());
  return { id, skipped: false };
}

export function insertImportedMessage(db: DB, sessionId: string, m: { seq: number; role: string; content: string; createdAt?: string | null }): number {
  return insertMessage(db, { sessionId, role: m.role, content: m.content, seqNum: m.seq, createdAt: m.createdAt ?? undefined });
}

// ── 归档审计（隐私与数据生命周期设计） ──

export function insertCleanupLog(db: DB, o: { triggeredBy: string; mode: string; criteria: string }): number {
  return Number(db.prepare(
    'INSERT INTO cleanup_log (triggered_by, mode, criteria, sessions_affected, sessions_skipped, bytes_freed, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(o.triggeredBy, o.mode, o.criteria, 0, 0, 0, new Date().toISOString()).lastInsertRowid);
}

export function insertCleanupDetail(db: DB, o: {
  cleanupLogId: number; sessionId: string; title: string | null; source: string;
  messageCount: number; decisionCount: number;
}): void {
  db.prepare(
    'INSERT INTO cleanup_detail (cleanup_log_id, session_id, title, source, message_count, decision_count, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(o.cleanupLogId, o.sessionId, o.title, o.source, o.messageCount, o.decisionCount, new Date().toISOString());
}

// ── 遗忘：墓碑与审计（设计 v4 §3.2/§3.4；MCP 永不获得删除能力） ──

/** 整表一次载入（规范形态，评审 A2：禁止 per-session 点查——常态 <100 行，Set 常驻零成本） */
export function loadTombstones(db: DB): Set<string> {
  const rows = db.prepare('SELECT source, source_session_id FROM forget_tombstones').all() as Array<{ source: string; source_session_id: string }>;
  return new Set(rows.map((r) => `${r.source}:${r.source_session_id}`));
}

export function insertTombstone(db: DB, source: string, sourceSessionId: string, at: string): void {
  db.prepare('INSERT OR REPLACE INTO forget_tombstones (source, source_session_id, forgot_at) VALUES (?,?,?)')
    .run(source, sourceSessionId, at);
}

export function insertForgetLog(db: DB, o: { triggeredBy: string; mode: string; criteria: string }): number {
  return Number(db.prepare(
    'INSERT INTO forget_log (triggered_by, mode, criteria, sessions_affected, messages_affected, created_at) VALUES (?,?,?,?,?,?)'
  ).run(o.triggeredBy, o.mode, o.criteria, 0, 0, new Date().toISOString()).lastInsertRowid);
}

export function finalizeForgetLog(db: DB, id: number, sessionsAffected: number, messagesAffected: number): void {
  db.prepare('UPDATE forget_log SET sessions_affected = ?, messages_affected = ? WHERE id = ?')
    .run(sessionsAffected, messagesAffected, id);
}

export function insertForgetDetail(db: DB, o: {
  forgetLogId: number; sessionId: string; title: string | null; source: string;
  messageCount: number; createdAt: string | null;
}): void {
  db.prepare(
    'INSERT INTO forget_detail (forget_log_id, session_id, title, source, message_count, created_at) VALUES (?,?,?,?,?,?)'
  ).run(o.forgetLogId, o.sessionId, o.title, o.source, o.messageCount, o.createdAt);
}

export function getForgetHistory(db: DB, opts?: { verbose?: boolean; logId?: number }): Array<Record<string, unknown>> {
  if (opts?.logId) {
    return db.prepare('SELECT session_id, title, source, message_count, created_at FROM forget_detail WHERE forget_log_id = ?').all(opts.logId) as Array<Record<string, unknown>>;
  }
  const logs = db.prepare('SELECT * FROM forget_log ORDER BY id DESC').all() as Array<Record<string, unknown>>;
  if (!opts?.verbose) return logs;
  return logs.map((l) => ({
    ...l,
    details: db.prepare('SELECT session_id, title, source, message_count FROM forget_detail WHERE forget_log_id = ?').all(l.id),
  }));
}

// ── 语义检索向量（设计 v4 §3.4；未 enable 时表恒空——升级零影响的构造性保证） ──

export function upsertSessionVector(db: DB, sessionId: string, model: string, vec: Float32Array): void {
  db.prepare('INSERT OR REPLACE INTO session_vectors (session_id, model, dim, vec, embedded_at) VALUES (?,?,?,?,?)')
    .run(sessionId, model, vec.length, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), new Date().toISOString());
}

export function deleteSessionVector(db: DB, sessionId: string): void {
  db.prepare('DELETE FROM session_vectors WHERE session_id = ?').run(sessionId);
}

/** 向量库签名（R1：进程内缓存失效检测——COUNT+MAX 变化才重载） */
export function vectorSignature(db: DB, model: string): string {
  const r = db.prepare('SELECT COUNT(*) n, COALESCE(MAX(embedded_at),\'\') mx FROM session_vectors WHERE model = ?').get(model) as { n: number; mx: string };
  return `${r.n}:${r.mx}`;
}

export function loadSessionVectors(db: DB, model: string): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  const rows = db.prepare('SELECT session_id, vec FROM session_vectors WHERE model = ?').all(model) as Array<{ session_id: string; vec: Uint8Array }>;
  for (const r of rows) out.set(r.session_id, new Float32Array(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength / 4));
  return out;
}

/** digest 候选：confirmed 且（无向量行 OR model 不匹配）——imported（直插 confirmed）天然覆盖（R9） */
export function pendingSemanticTargets(db: DB, model: string, limit: number, projectId?: string): Array<{ id: string; title: string | null }> {
  const rows = db.prepare(`
    SELECT s.id AS id, s.title AS title FROM sessions s
    WHERE s.state = 'confirmed'
      AND NOT EXISTS (SELECT 1 FROM session_vectors v WHERE v.session_id = s.id AND v.model = ?)
      ${projectId ? 'AND s.project_id = ?' : ''}
    ORDER BY COALESCE(s.last_event_at, s.created_at) DESC LIMIT ?
  `).all(...(projectId ? [model, projectId, limit] : [model, limit])) as Array<{ id: string; title: string | null }>;
  return rows;
}

export function countSemanticBacklog(db: DB, model: string): number {
  return (db.prepare(`
    SELECT COUNT(*) n FROM sessions s
    WHERE s.state = 'confirmed'
      AND NOT EXISTS (SELECT 1 FROM session_vectors v WHERE v.session_id = s.id AND v.model = ?)
  `).get(model) as { n: number }).n;
}

// ── 会话关联（P3-A 提前落地：link/get_linked 由 MCP 工具驱动） ──

export type LinkKind = 'pinned' | 'continues' | 'related' | 'supersedes';

export function addSessionLink(db: DB, sessionId: string, linkedSessionId: string, kind: LinkKind = 'related'): number {
  if (sessionId === linkedSessionId) return 0;
  // supersedes 带读侧后果（旧会话从各检索出口消失），必须过校验；要拿原因走 supersedeSession
  if (kind === 'supersedes' && checkSupersede(db, linkedSessionId, sessionId)) return 0;
  return db.prepare('INSERT OR IGNORE INTO session_links (session_id, linked_session_id, kind, created_at) VALUES (?,?,?,?)')
    .run(sessionId, linkedSessionId, kind, new Date().toISOString()).changes;
}

// ── 取代关系（[staleness 1209]）──
// 记忆会过期：笔记写着"分支未合并"，合并之后没人回去改，AI 检索到的仍是旧状态。
// 旧会话内容不可变（D21），所以不是改写它，而是让新会话声明"我取代它"：
// session_links 存一条 kind='supersedes'（session_id=新, linked_session_id=旧）——kind 是自由文本，不需要迁移 schema。
// 读侧默认把"已被取代"的会话挡在检索出口之外；显式要看时给出"被谁取代"。
// 撤销：删掉新会话（srelay forget），外键级联清掉这条关系，旧会话自动恢复可见。

/** 各检索出口共用的"未被取代"过滤片段（引用 sessions 别名 s，与 ScopePredicate 编译出的片段同形） */
export const NOT_SUPERSEDED_WHERE: { sql: string; params: unknown[] } = {
  sql: "NOT EXISTS (SELECT 1 FROM session_links sl WHERE sl.kind = 'supersedes' AND sl.linked_session_id = s.id)",
  params: [],
};

export interface Superseder {
  sessionId: string;
  title: string | null;
  createdAt: string;
  supersededAt: string; // 取代关系建立的时刻
}

/**
 * 一批会话 → 取代它们的当前版本。沿链走到头（A←B←C 时 A 的当前版本是 C）；入参里没被取代的不出现在返回里。
 */
export function supersededByMap(db: DB, ids: string[]): Map<string, Superseder> {
  const out = new Map<string, Superseder>();
  const one = db.prepare(`
    SELECT sl.session_id AS cur, sl.created_at AS at, s.title AS title, s.created_at AS ca
    FROM session_links sl JOIN sessions s ON s.id = sl.session_id
    WHERE sl.kind = 'supersedes' AND sl.linked_session_id = ?
  `);
  for (const id of [...new Set(ids)]) {
    let cur = id;
    let first: { at: string } | undefined;
    let last: { cur: string; title: string | null; ca: string } | undefined;
    const seen = new Set<string>([id]);
    for (let depth = 0; depth < 16; depth++) {
      const r = one.get(cur) as { cur: string; at: string; title: string | null; ca: string } | undefined;
      if (!r || seen.has(r.cur)) break; // 环状脏数据不死循环
      seen.add(r.cur);
      first ??= r;
      last = r;
      cur = r.cur;
    }
    if (last && first) out.set(id, { sessionId: last.cur, title: last.title, createdAt: last.ca, supersededAt: first.at });
  }
  return out;
}

export class SupersedeError extends Error {
  constructor(reason: string) { super(reason); this.name = 'SupersedeError'; }
}

/** 取代关系的前置校验：通过返回 null，否则返回给人看的原因。newId 允许还不存在（save_note 先校验再建笔记） */
export function checkSupersede(db: DB, oldId: string, newId: string | null, opts?: { noteOnly?: boolean }): string | null {
  const old = db.prepare('SELECT id, source, project_id FROM sessions WHERE id = ?').get(oldId) as
    { id: string; source: string; project_id: string } | undefined;
  if (!old) return '未找到要被取代的会话';
  if (newId === oldId) return '会话不能取代自己';
  if (opts?.noteOnly && old.source !== 'note') return '只能取代笔记（source=note）';
  if (newId) {
    const nu = db.prepare('SELECT project_id FROM sessions WHERE id = ?').get(newId) as { project_id: string } | undefined;
    if (!nu) return '新会话不存在';
    if (nu.project_id !== old.project_id) return '两个会话不在同一项目';
    if (db.prepare("SELECT 1 FROM session_links WHERE kind = 'supersedes' AND linked_session_id = ?").get(newId)) {
      return '新会话自身已被取代，不能再取代别的会话；请取代它的当前版本';
    }
  }
  const prev = db.prepare(`
    SELECT sl.session_id AS id, s.title AS title FROM session_links sl JOIN sessions s ON s.id = sl.session_id
    WHERE sl.kind = 'supersedes' AND sl.linked_session_id = ?
  `).get(oldId) as { id: string; title: string | null } | undefined;
  // 一个会话只被取代一次：否则新旧两个版本都指向它，"当前版本"有歧义（重复调用同一条幂等）
  if (prev && prev.id !== newId) return `目标已被「${prev.title ?? prev.id}」(${prev.id}) 取代；请改为取代当前版本，或去掉 supersedes`;
  return null;
}

/** 建立"A 取代 B"。失败时 ok=false + reason，不写任何东西 */
export function supersedeSession(db: DB, newId: string, oldId: string, opts?: { noteOnly?: boolean }): { ok: boolean; reason?: string; superseded?: Superseder } {
  const reason = checkSupersede(db, oldId, newId, opts);
  if (reason) return { ok: false, reason };
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO session_links (session_id, linked_session_id, kind, created_at) VALUES (?,?,'supersedes',?)").run(newId, oldId, now);
  const nu = db.prepare('SELECT title, created_at FROM sessions WHERE id = ?').get(newId) as { title: string | null; created_at: string };
  return { ok: true, superseded: { sessionId: newId, title: nu.title, createdAt: nu.created_at, supersededAt: now } };
}

export interface LinkedSessionBrief {
  sessionId: string; title: string | null; source: string; createdAt: string;
  state: string; kind: string; direction: 'out' | 'in';
}

export function getLinkedSessions(db: DB, sessionId: string): LinkedSessionBrief[] {
  const out = db.prepare(`
    SELECT l.kind AS kind, s.id AS sid, s.title AS title, s.source AS source, s.created_at AS ca, s.state AS st
    FROM session_links l JOIN sessions s ON s.id = l.linked_session_id
    WHERE l.session_id = ?
  `).all(sessionId) as Array<{ kind: string; sid: string; title: string | null; source: string; ca: string; st: string }>;
  const inn = db.prepare(`
    SELECT l.kind AS kind, s.id AS sid, s.title AS title, s.source AS source, s.created_at AS ca, s.state AS st
    FROM session_links l JOIN sessions s ON s.id = l.session_id
    WHERE l.linked_session_id = ?
  `).all(sessionId) as Array<{ kind: string; sid: string; title: string | null; source: string; ca: string; st: string }>;
  return [
    ...out.map((r) => ({ sessionId: r.sid, title: r.title, source: r.source, createdAt: r.ca, state: r.st, kind: r.kind, direction: 'out' as const })),
    ...inn.map((r) => ({ sessionId: r.sid, title: r.title, source: r.source, createdAt: r.ca, state: r.st, kind: r.kind, direction: 'in' as const })),
  ];
}

// ── AI 笔记会话（MCP 写域：结论性记忆，source='note'，可溯源可检索） ──

/** supersedes：本笔记取代的旧笔记 id。校验在写入之前——不合法时抛 SupersedeError，库里不多出半条笔记 */
export function createNoteSession(db: DB, o: { projectId: string; title: string; content: string; tags?: string[]; root?: string; supersedes?: string }): string {
  if (o.supersedes) {
    const reason = checkSupersede(db, o.supersedes, null, { noteOnly: true });
    if (reason) throw new SupersedeError(reason);
  }
  const now = new Date();
  const nid = `note-${now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const id = require$sessionId('note', nid);
  const tags = o.tags ?? [];
  db.prepare(`
    INSERT INTO sessions (id, source, source_session_id, project_id, origin, state, title, created_at,
                          last_event_at, user_tags, meta_text, source_file)
    VALUES (?, 'note', ?, ?, 'manual', 'active', ?, ?, ?, ?, ?, 'mcp:save_note')
  `).run(id, nid, o.projectId, o.title.slice(0, 120), now.toISOString(), now.toISOString(),
    JSON.stringify(tags), metaTextOf(o.title, tags));
  insertMessage(db, { sessionId: id, role: 'user', content: o.content, seqNum: 1, createdAt: now.toISOString() });
  bumpMessageCount(db, id, 1);
  confirmSession(db, id, now.toISOString(), { root: o.root }); // 立即提取（笔记中的决策句式直接进决策库）+ 摘要
  // confirm 会以提取结果重写 meta_text → 再并入标签，保证标签可搜
  const s = getSessionFull(db, id);
  if (s) {
    db.prepare('UPDATE sessions SET meta_text = ? WHERE id = ?')
      .run(metaTextOf(s.title, [...s.topics, ...tags]), id);
  }
  if (o.supersedes) supersedeSession(db, id, o.supersedes, { noteOnly: true });
  return id;
}

export function insertTransferLog(db: DB, type: 'export' | 'import', filePath: string, fromUser: string | null, toUser: string | null, sessionIds: string[]): void {
  db.prepare('INSERT INTO transfer_log (type, file_path, from_user, to_user, session_ids, created_at) VALUES (?,?,?,?,?,?)')
    .run(type, filePath, fromUser, toUser, JSON.stringify(sessionIds), new Date().toISOString());
}

export function listTransferLog(db: DB, limit = 20): Array<{ type: string; file_path: string; from_user: string | null; to_user: string | null; session_ids: string; created_at: string }> {
  return db.prepare('SELECT type, file_path, from_user, to_user, session_ids, created_at FROM transfer_log ORDER BY id DESC LIMIT ?').all(limit) as Array<{ type: string; file_path: string; from_user: string | null; to_user: string | null; session_ids: string; created_at: string }>;
}

export interface TeamStatus { native: number; imported: number; byAuthor: Record<string, number>; byImporter: Record<string, number>; packages: number }

export function teamStatus(db: DB, projectId: string): TeamStatus {
  const origin = db.prepare('SELECT origin, COUNT(*) n FROM sessions WHERE project_id = ? GROUP BY origin').all(projectId) as Array<{ origin: string; n: number }>;
  const byAuthor: Record<string, number> = {};
  for (const r of db.prepare('SELECT COALESCE(author, imported_from, "（未署名）") a, COUNT(*) n FROM sessions WHERE project_id = ? GROUP BY a').all(projectId) as Array<{ a: string; n: number }>) byAuthor[r.a] = r.n;
  const byImporter: Record<string, number> = {};
  for (const r of db.prepare("SELECT COALESCE(imported_from, '（本地捕获）') a, COUNT(*) n FROM sessions WHERE project_id = ? GROUP BY a").all(projectId) as Array<{ a: string; n: number }>) byImporter[r.a] = r.n;
  return {
    native: origin.find((r) => r.origin !== 'imported')?.n ?? 0,
    imported: origin.find((r) => r.origin === 'imported')?.n ?? 0,
    byAuthor, byImporter,
    packages: (db.prepare("SELECT COUNT(DISTINCT file_path) n FROM transfer_log WHERE type='import'").get() as { n: number }).n,
  };
}

// ───────────────────────── Spike 期兼容 API（既有测试沿用） ─────────────────────────

export interface SessionSeed {
  id: string; source: string; sourceSessionId: string; projectId: string;
  title?: string; createdAt: string; topics?: string[]; files?: string[]; tags?: string[];
  state?: string; metaText?: string;
}

export function insertSession(db: DB, s: SessionSeed): void {
  db.prepare(`
    INSERT OR REPLACE INTO sessions
      (id, source, source_session_id, project_id, state, title, created_at,
       topics, files_mentioned, user_tags, meta_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    s.id, s.source, s.sourceSessionId, s.projectId, s.state ?? 'active',
    s.title ?? null, s.createdAt,
    s.topics ? JSON.stringify(s.topics) : null,
    s.files ? JSON.stringify(s.files) : null,
    s.tags ? JSON.stringify(s.tags) : null,
    s.metaText ?? null,
  );
}

export function insertMessage(
  db: DB,
  m: { sessionId: string; role: string; content: string; seqNum: number; createdAt?: string },
): number {
  // [fork 0922] 索引文本截断 100KB：jieba 对超大消息（工具输出转储）同步分词会卡事件循环秒级；
  // 100KB 内检索召回完整，超出部分正文仍全量入库、只是不进全文索引
  const idxSource = m.content.length > 100_000 ? m.content.slice(0, 100_000) : m.content;
  const info = db.prepare(`
    INSERT OR IGNORE INTO messages (session_id, role, content, search_text, seq_num, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(m.sessionId, m.role, m.content, isInjectedMessage(m.content) ? '' : toSearchText(idxSource), m.seqNum, m.createdAt ?? null);
  return info.changes;
}

export function countMessages(db: DB, sessionId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number }).n;
}

export function setSessionState(
  db: DB,
  id: string,
  state: string,
  patch?: { summaryRule?: string | null; confirmedAt?: string },
): void {
  if (patch && 'summaryRule' in patch) {
    db.prepare('UPDATE sessions SET state = ?, summary_rule = ?, confirmed_at = COALESCE(?, confirmed_at) WHERE id = ?')
      .run(state, patch.summaryRule ?? null, patch.confirmedAt ?? null, id);
  } else {
    db.prepare('UPDATE sessions SET state = ? WHERE id = ?').run(state, id);
  }
}
