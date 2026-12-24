// hook 进场记忆提示（design-recall §10，「召回主动」批）
// 目标：AI 不用等人说"去查查记忆"。用户消息里出现任何实体（域名 / 工单号 / 提交号 / 文件路径），
// 在回答之前就先收到一条本地检索出的记忆指针。
// 通用性靠"实体即触发键"，不维护任何固定名单：随便丢一个新链接进来，只要历史笔记里出现过
// 这个域名（当年摸索出访问方法后 save_note 固化的积累），它就会自动浮现。
// 安全红线：只注入指针（标题 + 会话 id + 命中原因），绝不注入内容摘要——凭据只活在笔记正文里，
// AI 按需用 get_session_detail 去取，取了也不外传。
import type { DB } from '../../store/db.js';
import { searchSessions, type SearchHit } from '../../search-svc/engine.js';
import { MAIN_SESSION_SQL, querySessionFiles, listSessions, listDecisions, listUnresolved, NOT_SUPERSEDED_WHERE, UNRESOLVED_FADE_DAYS } from '../../store/db.js';
import { extractFiles } from '../extract/extract.js';

// ── 时间与陈旧度（[staleness 1209]）──
// 实测痛点：简报里的"最近结论"不带日期，"…"是无条件拼上去的（看着像被截断，其实原文就那么长）；
// 一条 11-02 的"分支未合并"和一条今天写的长得一模一样。记忆是快照——读的人得知道它是哪天的快照。
/** 超过这么多天的"状态类"记录就算可能过期 */
export const STALE_STATUS_DAYS = 7;
/** 状态类措辞（否定前缀 + 状态动词的组合）：写下来的那天是真的，之后随时会变 */
export const STATUS_WORDS = /(?:未|不|还没|尚未|没)(?:合并|推送|建\s*PR|提\s*PR|完成|修复|解决|上线|发布|部署|响应|回复|定|做|改|处理|验证|测试|确认|通过|审核)|待(?:合并|推送|审核|确认|处理|办|验证|测试|定|修复|上线|发布|回复|补充|跟进)|进行中|阻塞|卡住|卡在|搁置|暂停|已过期|TODO|WIP|pending|blocked|in\s*progress/i;

function daysAgo(iso: string, now: Date): number {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? Math.floor((now.getTime() - t) / 86_400_000) : 0;
}

/** "12-09(今天)" / "12-06(3天前)" / "11-02"；跨年带年份 */
export function dayLabel(iso: string, now: Date): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const base = d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}-${md}`;
  const n = daysAgo(iso, now);
  if (n <= 0) return `${base}(今天)`;
  if (n === 1) return `${base}(昨天)`;
  return n <= 30 ? `${base}(${n}天前)` : base;
}

/** "陈旧的状态类记录"：天数够久、且措辞是在描述某个状态（合并/推送/上线…之后没人回来改） */
export function isStaleStatus(iso: string | undefined, text: string, now: Date): boolean {
  return !!iso && daysAgo(iso, now) >= STALE_STATUS_DAYS && STATUS_WORDS.test(text);
}

export interface TriggerEntities {
  hosts: string[];   // URL 域名（去 www.、小写）
  tickets: string[]; // 工单号（DEVICE-56）
  hashes: string[];  // 提交号（7-40 位十六进制）
  paths: string[];   // 文件路径（复用正文提取规则：扩展名白名单 + 噪声过滤）
}

/**
 * 从一句话里抽"可查记忆的实体"。四类都是通用键，没有固定工具名/域名清单——
 * 命中记忆库靠的是历史笔记里写过同一个键（"成功过一次 → 固化 → 下次浮现"的循环）。
 */
export function extractEntities(text: string): TriggerEntities {
  const out: TriggerEntities = { hosts: [], tickets: [], hashes: [], paths: [] };
  const cap = (arr: string[], v: string, n: number) => {
    if (v && !arr.includes(v) && arr.length < n) arr.push(v);
  };
  // 1) URL → 域名。尾部非 ASCII 剥掉（"…/DEVICE-56这个" 直接贴在链接后面是常态），剥完再解析
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>()\[\]{}|]+/gi)) {
    try {
      const u = new URL(m[0].replace(/[^\x20-\x7e]+$/u, ''));
      cap(out.hosts, u.hostname.toLowerCase().replace(/^www\./, ''), 3);
    } catch { /* 半截 URL / 中文 host，忽略 */ }
  }
  // 2) 工单号：大写字母开头-数字（Plane / Jira 风格）
  for (const m of text.matchAll(/\b[A-Z][A-Z0-9]{1,12}-\d{1,6}\b/g)) cap(out.tickets, m[0], 3);
  // 3) 提交号：要求至少含一个数字——"feedback" 这类纯字母英文词不再误报成 hash
  for (const m of text.toLowerCase().matchAll(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g)) cap(out.hashes, m[0], 2);
  // 4) 文件路径：直接复用正文的提取规则（扩展名白名单、噪声目录、URL 排除全部同步）
  for (const p of extractFiles([text])) cap(out.paths, p, 3);
  return out;
}

// ── 指针组装 ──

interface MemPointer {
  id: string;
  source: string;
  title: string;
  why: string;   // 命中原因（哪个实体）
  score: number;
}

const HITS_PER_ENTITY = 2;   // 每个实体最多取几条
const POINTERS_CAP = 3;      // 整条注入最多几个指针（上下文护栏）
const COVERAGE_BAR = 0.5;    // 字面命中的单元覆盖下限——OR 兜底的沾边结果（如 "com*" 沾到 commit）不算

function titleOf(t: string | null, summary: string | null): string {
  const base = (t ?? summary?.split('\n')[0] ?? '').trim() || '（无标题）';
  return base.length > 36 ? base.slice(0, 36) + '…' : base;
}

function briefSessions(db: DB, ids: string[]): Map<string, { title: string | null; source: string; summary: string | null; at: string }> {
  const map = new Map<string, { title: string | null; source: string; summary: string | null; at: string }>();
  for (const id of ids) {
    const r = db.prepare('SELECT title, source, summary_rule, created_at FROM sessions WHERE id = ?').get(id) as
      | { title: string | null; source: string; summary_rule: string | null; created_at: string }
      | undefined;
    if (r) map.set(id, { title: r.title, source: r.source, summary: r.summary_rule, at: r.created_at });
  }
  return map;
}

export interface PromptContextResult {
  context: string;
  entities: TriggerEntities;
  hits: MemPointer[];
}

/**
 * prompt 进场提示：抽实体 → 逐个查本地库 → 组装指针文本。无实体 / 无命中返回 null（注入为空）。
 */
export function buildPromptContext(db: DB, projectId: string, prompt: string, now = new Date()): PromptContextResult | null {
  const ents = extractEntities(prompt);
  const n = ents.hosts.length + ents.tickets.length + ents.hashes.length + ents.paths.length;
  if (n === 0) return null;

  const byId = new Map<string, MemPointer>();
  const keep = (id: string, why: string, score: number) => {
    if (byId.has(id)) return;
    byId.set(id, { id, source: '', title: '', why, score });
  };
  const addHits = (why: string, hits: SearchHit[]) => {
    for (const h of hits.slice(0, HITS_PER_ENTITY)) {
      if (h.coverage >= COVERAGE_BAR || h.viaSemantic) keep(h.sessionId, why, h.score);
    }
  };
  // [staleness 1209] 已被取代的会话不浮上来（旧笔记里的访问方法/结论已被新笔记替代）
  const find = (query: string) => searchSessions(db, { project: projectId, query, limit: 6, hideSuperseded: true });

  // 强实体优先：工单号 / 提交号最具体；域名次之（链接是最高频场景）
  for (const t of ents.tickets) addHits(`工单号 ${t}`, find(t));
  for (const h of ents.hashes) addHits(`提交号 ${h}`, find(h));
  for (const d of ents.hosts) addHits(`域名 ${d}`, find(d));
  // 文件：先查结构化索引（工具改过/读过 > 正文提及），空了退回全文——笔记里提到的文件也要能浮现
  for (const p of ents.paths) {
    const rows = querySessionFiles(db, {
      projectId,
      match: { path: p, byBasename: !p.includes('/') },
      where: NOT_SUPERSEDED_WHERE,
      limit: HITS_PER_ENTITY,
    });
    for (const r of rows) keep(r.sessionId, `文件 ${p}`, rows.indexOf(r) === 0 ? 100 : 99);
    if (!rows.length) addHits(`文件 ${p}`, find(p));
  }
  if (byId.size === 0) return null;

  const briefs = briefSessions(db, [...byId.keys()]);
  const hits = [...byId.values()]
    .map((h) => {
      const b = briefs.get(h.id);
      const title = titleOf(b?.title ?? null, b?.summary ?? null);
      return { ...h, source: b?.source ?? '', title, at: b?.at, stale: isStaleStatus(b?.at, title, now) };
    })
    .filter((h) => h.source) // 会话元数据查不到的（理论不该发生）不注入
    // 笔记优先（人工固化的积累排最前），其余按得分
    .sort((a, b) => (b.source === 'note' ? 1 : 0) - (a.source === 'note' ? 1 : 0) || b.score - a.score)
    .slice(0, POINTERS_CAP);
  if (hits.length === 0) return null;

  // [staleness 1209] 指针带日期：一条 20 天前的"未合并"和今天写的不该长得一样
  const lines = [`【记忆提示】这句话在本项目记忆库命中 ${hits.length} 条，动手前建议先读：`];
  for (const h of hits) {
    lines.push(`- 「${h.title}」(${h.source === 'note' ? 'note' : 'session'} ${h.id}${h.at ? ` · ${dayLabel(h.at, now)}` : ''} · 因${h.why}命中)${h.stale ? ' ⚠' : ''}`);
  }
  lines.push('动相关系统/文件前先用 get_session_detail 读对应条目（访问方法/凭据线索通常在里面；凭据只取用不外传）。');
  if (hits.some((h) => h.stale)) {
    lines.push(`⚠ 是 ≥${STALE_STATUS_DAYS} 天前的状态类记录，大概率已变化——以仓库/系统现状为准；确认已变的用 save_note(supersedes=旧条 id) 写新笔记，旧条自动让位。`);
  }
  lines.push('若这是记忆库没有的新系统、本次摸索出了可用做法，收尾前用 save_note 固化，下次自动浮现。');
  return { context: lines.join('\n'), entities: ents, hits: hits.map(({ stale: _s, at: _a, ...h }) => h) };
}

// ── session-start 开场简报 ──

/**
 * 会话开场简报：最近在做什么 / 最近结论 / 未决问题 + 使用习惯。
 * 无任何内容（空项目）返回 null。
 * [staleness 1209] 每条都带日期（原实现没有日期、"…"还是无条件拼的）；≥ STALE_STATUS_DAYS 天的状态类记录标 ⚠，
 * 并提示"以现状为准 + 用 save_note(supersedes) 更新"——把"发现过期"接到"更新记忆"上。
 */
export function buildSessionStartContext(db: DB, projectId: string, now = new Date()): string | null {
  const recent = listSessions(db, { projectId, limit: 4, where: { sql: MAIN_SESSION_SQL, params: [] } });
  const decs = listDecisions(db, projectId, { mainOnly: true }).slice(-3).reverse();
  const unresolved = listUnresolved(db, projectId, 20, { mainOnly: true });
  if (recent.length === 0 && decs.length === 0) return null;
  // 已被取代的不算在"现有记忆"里，但要让人知道它们存在（不是丢了）
  const total = (db.prepare(`SELECT COUNT(*) n FROM sessions s WHERE s.project_id = ? AND ${NOT_SUPERSEDED_WHERE.sql}`).get(projectId) as { n: number }).n;
  const supersededN = (db.prepare(`
    SELECT COUNT(*) n FROM session_links sl JOIN sessions s ON s.id = sl.linked_session_id
    WHERE sl.kind = 'supersedes' AND s.project_id = ?
  `).get(projectId) as { n: number }).n;

  const lines = [`【记忆库·开场】本项目共 ${total} 条记忆${supersededN > 0 ? `（另有 ${supersededN} 条已被取代的旧笔记，默认不展示）` : ''}。`];
  let stale = 0;
  if (recent.length > 0) {
    lines.push('最近在做：' + recent.map((s) => {
      const t = (s.title ?? '（无标题）').slice(0, 28);
      const at = s.last_event_at ?? s.created_at;
      const old = isStaleStatus(at, s.title ?? '', now);
      if (old) stale++;
      return `「${t}」(${s.id.slice(0, 8)} ${dayLabel(at, now)})${old ? ' ⚠' : ''}`;
    }).join('  '));
  }
  if (decs.length > 0) {
    lines.push('最近结论：' + decs.map((d) => {
      const full = d.text.replace(/\s+/g, ' ');
      const t = full.length > 36 ? full.slice(0, 36) + '…' : full;
      const old = isStaleStatus(d.at, d.text, now);
      if (old) stale++;
      return `「${t}」(${dayLabel(d.at, now)} ${d.sessionId.slice(0, 8)})${old ? ' ⚠' : ''}`;
    }).join('；'));
  }
  if (stale > 0) {
    lines.push(`⚠ 标记的是 ≥${STALE_STATUS_DAYS} 天前的状态类记录（未合并/未推送/待办…），大概率已变化——以仓库与系统现状为准；确认已变的，用 save_note(supersedes=旧条 id) 写新笔记，旧条自动让位。`);
  }
  lines.push(`近 ${UNRESOLVED_FADE_DAYS} 天未决问题 ${unresolved.length}${unresolved.length >= 20 ? '+' : ''} 条。`);
  lines.push('习惯：陌生系统/报错先 search_sessions 查历史结论；摸索出新做法后 save_note 固化。');
  return lines.join('\n');
}
