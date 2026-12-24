// 搜索引擎 Spike（方针 §6.3 / 技术方案 §六）：
// - 双索引面：messages_fts（正文主面）+ sessions_fts（meta 模式/元数据命中）
// - 会话级 AND 覆盖度：query 的每个单元都必须被会话覆盖（可跨消息，满足 C4）
// - AND 零命中 → OR 兜底（Spike 决策：满足 C2「认证方案」命中「用 JWT 做认证」这类
//   用户只记得部分关键词的真实查询；待回填技术方案 §6.1）
// - 合并确定性：messages 命中优先于 meta 命中（技术方案 T27）
import type { DB, } from '../store/db.js';
import { NOT_SUPERSEDED_WHERE } from '../store/db.js';
import { parseQuery, unitExpr } from '../core/tokenize/tokenizer.js';
import { collapseLineage, type AlsoInMember } from './lineage.js';
import { isInjectedMessage } from '../core/extract/extract.js';
import { intersect } from '../core/scope/evaluator.js';

export interface ExtraWhere {
  sql: string;
  params: unknown[];
}

export interface SearchHit {
  sessionId: string;
  score: number;
  snippet: string;
  viaMeta: boolean;
  coverage: number; // 覆盖的单元数 / 总单元数
  seq: number;      // 最佳命中消息序号（出处块的 msg#，D10）
  viaSemantic?: boolean; // 语义补充命中（design-semantic §3.2：B−A 追加，排序在 FTS 之后）
  /** [recall 1202] 同一谱系的其它命中（分叉副本 / 兄弟子会话）。有值即表示本条已把一族合成一条（design-recall §3.2） */
  alsoIn?: AlsoInMember[];
  alsoInTruncated?: boolean;
}

interface UnitHits {
  map: Map<string, { score: number; rid: number }>;
}

function queryUnit(db: DB, expr: string, project: string, extra?: ExtraWhere | null): UnitHits {
  const map = new Map<string, { score: number; rid: number }>();
  const rows = db.prepare(`
    SELECT m.session_id AS sid, messages_fts.rowid AS rid, -bm25(messages_fts) AS sc
    FROM messages_fts
    JOIN messages m ON m.id = messages_fts.rowid
    JOIN sessions s ON s.id = m.session_id
    WHERE messages_fts MATCH ? AND s.project_id = ?${extra ? ` AND ${extra.sql}` : ''}
  `).all(expr, project, ...(extra?.params ?? [])) as Array<{ sid: string; rid: number; sc: number }>;
  for (const r of rows) {
    const prev = map.get(r.sid);
    if (!prev || r.sc > prev.score) map.set(r.sid, { score: r.sc, rid: r.rid });
  }
  return { map };
}

function excerpt(db: DB, rid: number, firstToken: string): string {
  const row = db.prepare('SELECT content FROM messages WHERE id = ?').get(rid) as { content: string } | undefined;
  if (!row) return '';
  const idx = row.content.indexOf(firstToken);
  const start = Math.max(0, (idx === -1 ? 0 : idx) - 40);
  return row.content.slice(start, start + 120).replace(/\s+/g, ' ').trim();
}

/** 语义命中（字面没命中）的 snippet：首条真实消息的开头。只看前 5 条、跳过注入消息；都没有就返回 null */
function firstMessageExcerpt(db: DB, sessionId: string): string | null {
  const rows = db.prepare("SELECT substr(content, 1, 400) AS c FROM messages WHERE session_id = ? ORDER BY seq_num LIMIT 5").all(sessionId) as Array<{ c: string }>;
  const first = rows.map((r) => r.c).find((c) => c.trim() && !isInjectedMessage(c));
  return first ? first.replace(/\s+/g, ' ').trim().slice(0, 120) : null;
}

function queryMetaUnits(db: DB, exprs: string[], project: string, extra?: ExtraWhere | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const expr of exprs) {
    const rows = db.prepare(`
      SELECT s.id AS sid, -bm25(sessions_fts) AS sc
      FROM sessions_fts
      JOIN sessions s ON s.rowid = sessions_fts.rowid
      WHERE sessions_fts MATCH ? AND s.project_id = ?${extra ? ` AND ${extra.sql}` : ''}
    `).all(expr, project, ...(extra?.params ?? [])) as Array<{ sid: string; sc: number }>;
    for (const r of rows) out.set(r.sid, Math.max(out.get(r.sid) ?? 0, r.sc));
  }
  return out;
}

export interface SearchOptions {
  project: string;
  query: string;
  limit?: number;
  extraWhere?: ExtraWhere | null;
  /** 语义补充命中（调用方经 semanticSearch 预计算注入；不传/空 = 与纯 FTS 行为等价） */
  semanticHits?: Array<{ sessionId: string; score: number }> | null;
  /** [recall 1202] false = 不做谱系折叠（调用方要把结果和别的来源合并后自己折叠，如 file-history） */
  collapse?: boolean;
  /** [staleness 1209] true = 已被取代的会话不进结果（面向人的检索出口都该开；评估/自检类的内部调用保持 false） */
  hideSuperseded?: boolean;
}

export function searchSessions(db: DB, opts: SearchOptions): SearchHit[] {
  const limit = opts.limit ?? 20;
  const { units } = parseQuery(opts.query);
  if (units.length === 0) return [];
  const where = opts.hideSuperseded ? intersect(opts.extraWhere ?? null, NOT_SUPERSEDED_WHERE) : opts.extraWhere ?? null;

  const unitHits = units.map((u) => queryUnit(db, unitExpr(u), opts.project, where));

  // 会话级 AND：所有单元都被覆盖（跨消息）；零命中 → OR 兜底
  let sids: string[] = [];
  const andMap = new Map<string, number>();
  for (const uh of unitHits) {
    if (sids.length === 0 && andMap.size === 0) {
      for (const [sid, v] of uh.map) { sids.push(sid); andMap.set(sid, v.score); }
    } else {
      const next: string[] = [];
      for (const sid of sids) {
        const hit = uh.map.get(sid);
        if (hit) { next.push(sid); andMap.set(sid, (andMap.get(sid) ?? 0) + hit.score); }
      }
      sids = next;
    }
  }
  let viaFallback = false;
  if (sids.length === 0) {
    viaFallback = true;
    const union = new Map<string, number>();
    for (const uh of unitHits) for (const [sid, v] of uh.map) union.set(sid, (union.get(sid) ?? 0) + v.score);
    sids = [...union.keys()];
    for (const sid of sids) andMap.set(sid, union.get(sid)!);
  }

  // meta 面（C6：meta 模式会话无正文，仅 title/topics 可命中）
  const metaHits = queryMetaUnits(db, units.map(unitExpr), opts.project, where);

  const hits: SearchHit[] = [];
  const coverageOf = (sid: string) => unitHits.filter((uh) => uh.map.has(sid)).length / units.length;
  const seqOf = (rid: number) => rid > 0
    ? ((db.prepare('SELECT seq_num AS n FROM messages WHERE id = ?').get(rid) as { n: number } | undefined)?.n ?? 0)
    : 0;
  for (const sid of sids) {
    const best = unitHits.find((uh) => uh.map.has(sid))?.map.get(sid);
    hits.push({
      sessionId: sid,
      score: andMap.get(sid) ?? 0,
      snippet: excerpt(db, best?.rid ?? 0, units[0].join('')),
      viaMeta: false,
      coverage: coverageOf(sid),
      seq: seqOf(best?.rid ?? 0),
    });
  }
  for (const [sid, sc] of metaHits) {
    if (hits.some((h) => h.sessionId === sid)) continue; // messages 优先（T27）
    hits.push({ sessionId: sid, score: sc * 0.5, snippet: '', viaMeta: true, coverage: coverageOf(sid), seq: 0 });
  }

  hits.sort((a, b) => b.score - a.score || b.coverage - a.coverage);
  if (viaFallback) {
    // 兜底模式下覆盖度高的排前（有更多关键词命中的更相关）
    hits.sort((a, b) => b.coverage - a.coverage || b.score - a.score);
  }

  // [recall 1202] 语义与字面的融合位次（design-recall §3.4，修订 design-semantic §3.2）。
  // 此前语义一律垫底，而大库的字面命中几乎总能填满 limit——实测换说法的查询
  // "邮件一直显示等待中没发出去"：语义前几位正是根因笔记（余弦 0.6+），融合结果里却一条都看不到。
  // 两种情形实测各堵一条路：
  //   ① 兜底模式（没有会话覆盖全部关键词）：字面结果全是"只沾到一个词"的弱命中 → 语义排在他们前面。
  //   ② 非兜底（有字面全命中）：巨型会话靠跨消息凑齐所有常用词也算"全覆盖"，照样挤掉语义 →
  //      字面命中之间相对顺序不变，但语义保底占一半名额，插在前一半字面命中之后。
  const semScore = new Map((opts.semanticHits ?? []).map((s) => [s.sessionId, s.score]));
  const semEntries: SearchHit[] = [...semScore]
    .sort((a, b) => b[1] - a[1])
    .map(([sessionId, score]) => {
      const lit = hits.find((h) => h.sessionId === sessionId);
      // 字面也命中的：复用字面 snippet（比只有标题可读）；字面没命中的：首条真实消息做 snippet
      return lit
        ? { ...lit, viaSemantic: true }
        : { sessionId, score, snippet: firstMessageExcerpt(db, sessionId) ?? ((db.prepare('SELECT title FROM sessions WHERE id = ?').get(sessionId) as { title: string | null } | undefined)?.title ?? ''), viaMeta: false, coverage: 0, seq: 0, viaSemantic: true };
    });
  let merged: SearchHit[];
  if (viaFallback) {
    const semIds = new Set(semScore.keys());
    merged = [
      ...hits.filter((h) => h.coverage >= 1),
      ...semEntries,
      ...hits.filter((h) => h.coverage < 1 && !semIds.has(h.sessionId)),
    ];
  } else {
    const semCap = Math.floor(limit / 2);
    const headLen = Math.min(hits.length, limit - semCap);
    const head = hits.slice(0, headLen);
    const headIds = new Set(head.map((h) => h.sessionId));
    // 字面命中少时把剩余名额让给语义（否则 limit=10 只有 1 条字面命中时语义也只能进 5 条）
    const semAdd = semEntries.filter((h) => !headIds.has(h.sessionId)).slice(0, limit - headLen);
    const addIds = new Set(semAdd.map((h) => h.sessionId));
    merged = [...head, ...semAdd, ...hits.slice(headLen).filter((h) => !addIds.has(h.sessionId))];
  }
  // [recall 1202] 谱系折叠：同一族（分叉副本 / 兄弟子会话）的命中合成一条，再截断——
  // 否则一族的 5-8 份副本先把 limit 占满，别的会话根本进不了结果（design-recall §3.2）
  return (opts.collapse === false ? merged : collapseLineage(db, merged)).slice(0, limit);
}
