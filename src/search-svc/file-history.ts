// 文件讨论史（design-recall §4）：某文件被哪些会话改过 / 读过 / 提到过。
// MCP get_file_history 与 CLI srelay history 共用这一个实现。
//
// [recall 1202] 此前只有一条路：把路径当短语丢给全文检索。结果是"正文里抄过这个路径的会话"，
// 不是"动过这个文件的会话"——agent 改文件靠工具调用，调用入参不在消息正文里。
// 现在两路取并集：
//   ① 结构化索引 session_files：工具调用里实际读写过的（kind=tool，分改过/读过）+ 正文提及（kind=mention）；
//   ② 全文检索：索引还没覆盖到的（未提取的活跃会话、只按元数据命中的会话）。
// 同一谱系（分叉副本 / 子会话）合成一条，主条目挑"动得最实的那个"。
import type { DB } from '../store/db.js';
import { querySessionFiles, NOT_SUPERSEDED_WHERE, type SessionFileRow } from '../store/db.js';
import { searchSessions } from './engine.js';
import { loadLineage, lineageTier, ALSO_IN_CAP, type AlsoInMember } from './lineage.js';
import { normalizePathQuery } from '../core/extract/paths.js';
import { gitEnabled, type RelayConfig } from '../shared/config.js';
import { assembleScope } from '../core/scope/assemble.js';
import { intersect } from '../core/scope/evaluator.js';
import { sessionCommits, fileCommits, type SessionCommitsResult, type GitUnavailable, type SessionSpan } from '../core/git/bridge.js';

/** access：工具改过 > 工具读过 > 正文提及 > 仅全文匹配（索引未覆盖） */
export type FileAccess = 'edit' | 'read' | 'mention' | 'text';

export interface FileHistoryEntry {
  sessionId: string;
  title: string | null;
  source: string;
  createdAt: string;
  lastEventAt: string | null;
  /** note=人工笔记；fork/subagent_child/… 见 lineage */
  kind?: string;
  parentId?: string;
  access: FileAccess;
  /** 第一次（改/读/提到）它的消息序号；仅全文匹配时为命中消息的序号。可作 get_session_detail 的 start_msg */
  aroundMsg: number | null;
  /** 入索引时文件是否还在：true/false/null（判断不了） */
  fileExists: boolean | null;
  /** 索引里实际对上的那条路径（按文件名查时可能是别的目录下的同名文件） */
  matchedPath?: string;
  snippet?: string;
  alsoIn?: AlsoInMember[];
  alsoInTruncated?: boolean;
}

export interface FileHistoryOptions {
  root: string;
  cfg: RelayConfig;
  project: string;
  filePath: string;
  limit?: number;
}

export interface FileHistoryResult {
  file: string;
  query: { path: string; basename: string; byBasename: boolean };
  /** 折叠前的会话总数（含分叉副本） */
  total: number;
  entries: FileHistoryEntry[];
}

const ACCESS_RANK: Record<FileAccess, number> = { edit: 0, read: 1, mention: 2, text: 3 };
const INDEX_SCAN = 400; // 索引扫描上限：热门文件（如 build.gradle.kts）可能有上百个会话碰过
const FTS_SCAN = 60;

type Pending = {
  sessionId: string; access: FileAccess; seq: number | null; fileExists: boolean | null;
  matchedPath?: string; snippet?: string; lastEventAt: string | null;
};

const accessOf = (r: SessionFileRow): FileAccess => (r.kind === 'tool' ? (r.op === 'edit' ? 'edit' : 'read') : 'mention');

/** 名次：动得实的前 → 对话本体 / 笔记优先于子会话 → 最近活跃的前 */
function rank(a: Pending, kinds: Map<string, string | null>): number {
  return ACCESS_RANK[a.access] * 100 + lineageTier(kinds.get(a.sessionId));
}

function compare(a: Pending, b: Pending, kinds: Map<string, string | null>): number {
  return rank(a, kinds) - rank(b, kinds) || (b.lastEventAt ?? '').localeCompare(a.lastEventAt ?? '');
}

export function fileHistory(db: DB, o: FileHistoryOptions): FileHistoryResult {
  const limit = Math.max(1, Math.min(o.limit ?? 20, 100));
  const q = normalizePathQuery(o.filePath, o.root);
  const shape = { path: q.path, basename: q.basename, byBasename: !q.path.includes('/') };
  if (!q.path) return { file: o.filePath, query: shape, total: 0, entries: [] };
  const asm = assembleScope({ root: o.root, cfg: o.cfg, includeAuto: true });
  // [staleness 1209] 已被取代的会话（多半是过时笔记）不进文件讨论史——结构化索引与全文两路同一过滤
  const where = intersect(asm.where, NOT_SUPERSEDED_WHERE);

  // ① 结构化索引。一个会话可能有多行（别的目录下的同名文件）——查询已按"改过 > 读过 > 提及、
  //    再按最近活跃"排好，每个会话取第一行即可
  const rows = querySessionFiles(db, { projectId: o.project, match: { path: q.path, byBasename: shape.byBasename }, where, limit: INDEX_SCAN });
  const best = new Map<string, SessionFileRow>();
  for (const r of rows) if (!best.has(r.sessionId)) best.set(r.sessionId, r);

  // ② 全文检索（不折叠，下面统一折叠）：覆盖索引还没到的会话
  const fts = searchSessions(db, { project: o.project, query: `"${q.path}"`, limit: FTS_SCAN, extraWhere: where, collapse: false });

  const pending = new Map<string, Pending>();
  for (const r of best.values()) {
    pending.set(r.sessionId, {
      sessionId: r.sessionId, access: accessOf(r), seq: r.first_seq,
      fileExists: r.file_exists === null ? null : r.file_exists === 1,
      matchedPath: r.path, lastEventAt: r.last_event_at,
    });
  }
  for (const h of fts) {
    const p = pending.get(h.sessionId);
    if (p) {
      // 索引里已有：带上正文里提到它的那一句（有消息正文时才有）
      if (h.snippet && h.seq > 0) { p.snippet = h.snippet; if (p.seq === null) p.seq = h.seq; }
      continue;
    }
    pending.set(h.sessionId, { sessionId: h.sessionId, access: 'text', seq: h.seq > 0 ? h.seq : null, fileExists: null, snippet: h.snippet, lastEventAt: briefOf(db, h.sessionId)?.last_event_at ?? null });
  }
  const all = [...pending.values()];
  const total = all.length;

  // 谱系折叠：同族合成一条。主条目 = 组内名次最高的成员；其余成员挂 alsoIn。组的先后 = 组内最好成员的名次
  const lineage = loadLineage(db, all.map((p) => p.sessionId));
  // 笔记没有 session_kind：按对话本体同级排（它是人工写的结论，比子会话施工日志更该先看）
  const kinds = new Map(all.map((p) => [p.sessionId, lineage.get(p.sessionId)?.kind ?? (briefOf(db, p.sessionId)?.source === 'note' ? 'interactive' : null)]));
  const groups = new Map<string, Pending[]>();
  for (const p of all) {
    const root = lineage.get(p.sessionId)?.rootId ?? p.sessionId;
    const arr = groups.get(root);
    if (arr) arr.push(p); else groups.set(root, [p]);
  }
  const ranked = [...groups.values()].map((m) => [...m].sort((a, b) => compare(a, b, kinds))).sort((ga, gb) => compare(ga[0], gb[0], kinds));

  const entries: FileHistoryEntry[] = ranked.slice(0, limit).map((members) => {
    const primary = members[0];
    const b = briefOf(db, primary.sessionId);
    const node = lineage.get(primary.sessionId);
    const kind = node?.kind ?? (b?.source === 'note' ? 'note' : undefined);
    const others = members.slice(1);
    const alsoIn: AlsoInMember[] = others.map((m) => {
      const mb = briefOf(db, m.sessionId);
      return { sessionId: m.sessionId, title: mb?.title ?? null, kind: lineage.get(m.sessionId)?.kind ?? null, lastEventAt: m.lastEventAt, messageCount: mb?.message_count ?? 0 };
    });
    return {
      sessionId: primary.sessionId,
      title: b?.title ?? null,
      source: b?.source ?? '',
      createdAt: b?.created_at ?? '',
      lastEventAt: primary.lastEventAt,
      ...(kind ? { kind } : {}),
      ...(node?.parentId ? { parentId: node.parentId } : {}),
      access: primary.access,
      aroundMsg: primary.seq,
      fileExists: primary.fileExists,
      ...(primary.matchedPath && primary.matchedPath !== shape.path ? { matchedPath: primary.matchedPath } : {}),
      ...(primary.snippet ? { snippet: primary.snippet } : {}),
      ...(alsoIn.length ? { alsoIn: alsoIn.slice(0, ALSO_IN_CAP), alsoInTruncated: alsoIn.length > ALSO_IN_CAP } : {}),
    };
  });
  return { file: o.filePath, query: shape, total, entries };
}

type Brief = { title: string | null; source: string; created_at: string; last_event_at: string | null; message_count: number };

function briefOf(db: DB, id: string): Brief | undefined {
  return db.prepare('SELECT title, source, created_at, last_event_at, message_count FROM sessions WHERE id = ?').get(id) as Brief | undefined;
}

/** 谱系折叠后的数量提示 */
export function fileHistoryHint(r: FileHistoryResult): string {
  const parts = [
    'access 含义：edit=工具改过（最可信，aroundMsg 附近是现场，可作 get_session_detail 的 start_msg）；read=工具只读过；mention=正文提到；text=仅全文匹配（该会话还没建文件索引）',
  ];
  if (r.total > r.entries.length) parts.push(`共 ${r.total} 个会话（含分叉副本），折并后显示 ${r.entries.length} 条`);
  if (r.query.byBasename) parts.push('按文件名匹配：matchedPath 是实际对上的路径，可能不是同一个文件');
  return parts.join(' | ');
}

// ───────────────────────── 会话 ↔ 代码（design-recall §5）：文件 + 提交 ─────────────────────────

export interface SessionCode {
  /** 会话第一次入库时所在分支（历史会话为 null） */
  branch: string | null;
  /** 工具实际改过 / 读过的文件（改过在前），最多 40 条 */
  files: Array<{ path: string; access: 'edit' | 'read'; aroundMsg: number | null }>;
  filesTotal: number;
  filesTruncated: boolean;
  /** 会话时间窗内的提交，三档可信度（见 core/git/bridge.ts）；git 不可用 / 已关闭时 available:false */
  commits: SessionCommitsResult | GitUnavailable;
}

const CODE_FILES_CAP = 40;

export async function sessionCode(db: DB, root: string, cfg: RelayConfig, s: SessionSpan & { git_branch?: string | null }, opts?: { limit?: number }): Promise<SessionCode> {
  const rows = db.prepare(`
    SELECT path, op, first_seq FROM session_files WHERE session_id = ? AND kind = 'tool'
    ORDER BY CASE op WHEN 'edit' THEN 0 ELSE 1 END, first_seq LIMIT ?
  `).all(s.id, CODE_FILES_CAP + 1) as Array<{ path: string; op: string | null; first_seq: number | null }>;
  const commits = gitEnabled(cfg)
    ? await sessionCommits(db, root, s, opts)
    : { available: false as const, reason: 'git 桥已关闭（config.json 里 git.enabled=false）' };
  return {
    branch: s.git_branch ?? null,
    files: rows.slice(0, CODE_FILES_CAP).map((r) => ({ path: r.path, access: r.op === 'edit' ? 'edit' as const : 'read' as const, aroundMsg: r.first_seq })),
    filesTotal: rows.length,
    filesTruncated: rows.length > CODE_FILES_CAP,
    commits,
  };
}

/** 文件最近 N 次提交（get_file_history 顺带返回）；git 关闭时 available:false */
export async function commitsForFile(root: string, cfg: RelayConfig, filePath: string, limit = 10) {
  return gitEnabled(cfg) ? fileCommits(root, filePath, limit) : { available: false as const, reason: 'git 桥已关闭（config.json 里 git.enabled=false）' };
}
