// 谱系折叠（docs/design-recall.md §3.2）。
// 背景：ZCode 的 fork / selection_side_chat 把父会话历史整份复制一份；subagent_child / workflow_child
// 是父对话派生的子任务。实测一个项目 224 个会话里 200 个带 parent_id——不归组时同一句话在检索结果里
// 出现 5-8 遍，真正的笔记被挤到后面。
// 做法：数据一份不删（父会话被压缩后，副本可能是唯一留存），读取时把"同一谱系的命中"合成一条：
//   - 主条目：interactive（对话本体）优先；其次 fork / side chat 里消息最多的那份（最完整的版本），
//     再按最近活跃；子代理 / 工作流子会话内容各不相同，层内保留原排序（得分高者在前）。
//   - 其余命中成员挂到 alsoIn（上限 8，超出标 alsoInTruncated），带类型与时间，可按需回跳。
import type { DB } from '../store/db.js';

/** 主条目层级（越小越优先）。未知类型按 1 处理（与子代理同级）。 */
const TIER: Record<string, number> = { interactive: 0, fork: 0.5, selection_side_chat: 0.5, subagent_child: 1, workflow_child: 2 };
const DEFAULT_TIER = 1;
export const ALSO_IN_CAP = 8;
const MAX_DEPTH = 16;

/** 会话类型 → 主条目层级（file-history 自己挑主条目时用同一张表，两处口径不漂移） */
export function lineageTier(kind: string | null | undefined): number {
  return TIER[kind ?? ''] ?? DEFAULT_TIER;
}

export interface LineageNode { parentId: string | null; kind: string | null; rootId: string }
interface RawNode { parentId: string | null; kind: string | null }

type Row = { id: string; parent_session_id: string | null; session_kind: string | null };

/** 由 id→父 的原始映射算出每个会话的谱系根。父行不在库里时以父 id 作根（兄弟仍归一组）；环状脏数据不死循环。 */
function resolveRoots(raw: Map<string, RawNode>): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of raw.keys()) {
    let cur = id;
    const seen = new Set<string>();
    for (;;) {
      const n = raw.get(cur);
      if (!n || !n.parentId) break;
      if (!raw.has(n.parentId)) { cur = n.parentId; break; }
      if (seen.has(n.parentId)) break;
      seen.add(n.parentId);
      cur = n.parentId;
    }
    out.set(id, cur);
  }
  return out;
}

/** 取一批会话及其祖先的谱系信息（按层批量查，最多 16 层）。 */
export function loadLineage(db: DB, ids: string[]): Map<string, LineageNode> {
  const raw = new Map<string, RawNode>();
  let frontier = [...new Set(ids)];
  for (let depth = 0; frontier.length > 0 && depth < MAX_DEPTH; depth++) {
    const rows = db.prepare(`SELECT id, parent_session_id, session_kind FROM sessions WHERE id IN (${frontier.map(() => '?').join(',')})`)
      .all(...frontier) as Row[];
    const next: string[] = [];
    for (const r of rows) {
      raw.set(r.id, { parentId: r.parent_session_id ?? null, kind: r.session_kind ?? null });
      const p = r.parent_session_id;
      if (p && !raw.has(p) && !next.includes(p)) next.push(p);
    }
    frontier = next;
  }
  const roots = resolveRoots(raw);
  const out = new Map<string, LineageNode>();
  for (const [id, n] of raw) out.set(id, { ...n, rootId: roots.get(id) ?? id });
  return out;
}

/** 全项目会话 → 谱系根（related 排除自家副本用；一次查询 + 内存计算，5000 行 <10ms——design-related §4 性能注记同款） */
export function projectLineageRoots(db: DB, projectId: string): Map<string, string> {
  const rows = db.prepare('SELECT id, parent_session_id, session_kind FROM sessions WHERE project_id = ?').all(projectId) as Row[];
  const raw = new Map<string, RawNode>(rows.map((r) => [r.id, { parentId: r.parent_session_id ?? null, kind: r.session_kind ?? null }]));
  return resolveRoots(raw);
}

export interface AlsoInMember { sessionId: string; title: string | null; kind: string | null; lastEventAt: string | null; messageCount: number }
type Brief = { title: string | null; last_event_at: string | null; message_count: number; session_kind: string | null };

function loadBriefs(db: DB, ids: string[]): Map<string, Brief> {
  const uniq = [...new Set(ids)];
  if (uniq.length === 0) return new Map();
  const rows = db.prepare(`SELECT id, title, last_event_at, message_count, session_kind FROM sessions WHERE id IN (${uniq.map(() => '?').join(',')})`)
    .all(...uniq) as Array<Brief & { id: string }>;
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * 把同一谱系的命中合成一条。返回新数组（不改入参）；各组按其首个命中在原结果中的位置排列，
 * 原相关性排序不因折叠改变。
 */
export function collapseLineage<T extends { sessionId: string }>(
  db: DB, hits: T[], lineage?: Map<string, LineageNode>,
): Array<T & { alsoIn?: AlsoInMember[]; alsoInTruncated?: boolean }> {
  if (hits.length < 2) return hits;
  const lin = lineage ?? loadLineage(db, hits.map((h) => h.sessionId));
  const groups = new Map<string, number[]>(); // 根 → 命中下标（保持原顺序）
  hits.forEach((h, i) => {
    const root = lin.get(h.sessionId)?.rootId ?? h.sessionId;
    const arr = groups.get(root);
    if (arr) arr.push(i); else groups.set(root, [i]);
  });
  if (groups.size === hits.length) return hits; // 没有同族重复

  const briefs = loadBriefs(db, hits.map((h) => h.sessionId));
  const tierOf = (i: number) => lineageTier(lin.get(hits[i].sessionId)?.kind);
  const pickPrimary = (idxs: number[]): number => {
    const best = Math.min(...idxs.map(tierOf));
    const top = idxs.filter((i) => tierOf(i) === best);
    if (best >= 1 || top.length === 1) return top[0];
    // 对话层：消息最多的版本最完整；一样多取最近活跃的
    return top.reduce((a, b) => {
      const x = briefs.get(hits[a].sessionId), y = briefs.get(hits[b].sessionId);
      const byCount = (y?.message_count ?? 0) - (x?.message_count ?? 0);
      return byCount !== 0 ? (byCount > 0 ? b : a) : ((y?.last_event_at ?? '') > (x?.last_event_at ?? '') ? b : a);
    });
  };

  const out: Array<T & { alsoIn?: AlsoInMember[]; alsoInTruncated?: boolean }> = [];
  for (const idxs of groups.values()) {
    if (idxs.length === 1) { out.push(hits[idxs[0]]); continue; }
    const pi = pickPrimary(idxs);
    const members: AlsoInMember[] = [];
    for (const i of idxs) {
      if (i === pi) continue;
      const b = briefs.get(hits[i].sessionId);
      if (!b) continue;
      members.push({ sessionId: hits[i].sessionId, title: b.title, kind: b.session_kind ?? null, lastEventAt: b.last_event_at, messageCount: b.message_count });
    }
    if (members.length === 0) { out.push(hits[pi]); continue; }
    out.push({
      ...hits[pi],
      alsoIn: members.slice(0, ALSO_IN_CAP),
      ...(members.length > ALSO_IN_CAP ? { alsoInTruncated: true } : {}),
    });
  }
  return out;
}
