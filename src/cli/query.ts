// srelay search / show / list（方针 §8.2；出处块强制 D10；B 档 scope 契约对 CLI 同样生效）
import { loadConfig, type CaptureMode } from '../shared/config.js';
import { assembleScope } from '../core/scope/assemble.js';
import { intersect } from '../core/scope/evaluator.js';
import { searchSessions } from '../search-svc/engine.js';
import { findSessionByPrefix, getSession, listSessions, messageBounds, getMessageRange, supersededByMap, NOT_SUPERSEDED_WHERE } from '../store/db.js';
import { openStats } from '../core/stats/counter.js';
import { requireRoot, openRelayDb, pc, fmtDate, stateBadge } from './ui.js';

export interface SearchFlags {
  topic?: string; tag?: string; file?: string; source?: string; since?: string; until?: string;
  limit?: number; json?: boolean;
  /** [staleness 1209] 连已被新笔记取代的旧笔记一起返回 */
  includeSuperseded?: boolean;
}

export async function cmdSearch(query: string, flags: SearchFlags): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  const stats = openStats(root);
  stats.increment('cli_search');
  try {
    const pred = {
      topics: flags.topic ? [flags.topic] : undefined,
      tags: flags.tag ? [flags.tag] : undefined,
      files: flags.file ? [flags.file] : undefined,
      sources: flags.source ? [flags.source] : undefined,
      since: flags.since,
      until: flags.until,
    };
    // B 档 scope 契约对 CLI 生效（交集只能收窄；CLI 不吃 A 档 auto-scope——人自己管时间窗）
    const asm = assembleScope({ root, cfg, callPred: pred, includeAuto: false });
    // [staleness 1209] 已被取代的会话默认不进结果；--include-superseded 才带出来（每条注明被谁取代）
    const where = flags.includeSuperseded ? asm.where : intersect(asm.where, NOT_SUPERSEDED_WHERE);
    // 语义补充命中（未启用 → null → 与纯 FTS 行为等价）
    const { semanticSearch } = await import('../search-svc/semantic.js');
    const semHits = await semanticSearch(db, cfg, query, { project: cfg.identity.project_id ?? root, extraWhere: where });
    const hits = searchSessions(db, {
      project: cfg.identity.project_id ?? root,
      query,
      limit: flags.limit ?? 10,
      extraWhere: where,
      semanticHits: semHits,
    });
    const superseded = flags.includeSuperseded ? supersededByMap(db, hits.map((h) => h.sessionId)) : null;
    if (flags.json) {
      const rows = hits.map((h) => {
        const s = getSession(db, h.sessionId);
        return {
          sessionId: h.sessionId, title: s?.title ?? null, source: s?.source ?? null,
          createdAt: s?.created_at ?? null, state: s?.state ?? null,
          kind: s?.session_kind ?? (s?.source === 'note' ? 'note' : null), parentId: s?.parent_session_id ?? null,
          ...(superseded?.get(h.sessionId) ? { supersededBy: superseded.get(h.sessionId) } : {}),
          score: Number(h.score.toFixed(3)), coverage: h.coverage, viaMeta: h.viaMeta,
          viaSemantic: h.viaSemantic ?? false,
          snippet: h.snippet, provenance: { sessionId: h.sessionId },
          ...(h.alsoIn?.length ? { alsoIn: h.alsoIn, alsoInTruncated: h.alsoInTruncated ?? false } : {}),
        };
      });
      console.log(JSON.stringify({ query, count: rows.length, hits: rows }, null, 2));
      return;
    }
    if (hits.length === 0) {
      const scopedNote = asm.scopeFile && asm.scopeFile.mode !== 'full' ? pc.dim('（scope 契约生效中：srelay scope show 查看 / scope reset 放宽）') : '';
      console.log(pc.yellow('未找到。') + scopedNote);
      return;
    }
    const snap = stats.snapshot();
    if (snap['first_hit'] === undefined) stats.increment('first_hit');
    hits.forEach((h, i) => {
      const s = getSession(db, h.sessionId);
      const no = pc.cyan(`${i + 1}.`);
      console.log(`${no} ${(s?.title ?? h.sessionId).slice(0, 44)}  ${pc.dim(`${s?.source ?? ''} · ${fmtDate(s?.created_at)} · `)}${stateBadge(s?.state ?? '')}`);
      if (h.snippet) console.log(pc.dim(`   ${h.snippet.slice(0, 100)}`));
      if (!h.viaMeta) console.log(pc.dim(`   srelay show ${h.sessionId} · 命中覆盖 ${Math.round(h.coverage * 100)}%`));
      const sup = superseded?.get(h.sessionId);
      if (sup) console.log(pc.yellow(`   ⛔ 已被「${(sup.title ?? '').slice(0, 30)}」(${sup.sessionId}) 取代，内容可能已过期`));
      // [recall 1202] 同族（分叉副本/子会话）已折并进本条：列前 3 个，--json 看全部
      if (h.alsoIn?.length) {
        const preview = h.alsoIn.slice(0, 3).map((m) => `${m.kind ?? 'session'} ${m.sessionId}`).join('、');
        console.log(pc.dim(`   同族另 ${h.alsoIn.length}${h.alsoInTruncated ? '+' : ''} 条也命中：${preview}${h.alsoIn.length > 3 ? '…' : ''}`));
      }
    });
    console.log(pc.dim(`\n${hits.length} 条命中。--json 看机器格式。`));
  } finally {
    db.close();
  }
}

export async function cmdShow(idPrefix: string, opts: { range?: string; json?: boolean }): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  const stats = openStats(root);
  stats.increment('cli_show');
  try {
    const s = findSessionByPrefix(db, idPrefix, cfg.identity.project_id ?? root);
    if (!s) { console.log(pc.red('✗ 未找到会话：') + idPrefix); return; }
    // [staleness 1209] 被取代的会话仍可查看，但先说清"已被谁取代"
    const supersededBy = supersededByMap(db, [s.id]).get(s.id);
    const [from, to] = parseRange(opts.range, messageBounds(db, s.id));
    if (opts.json) {
      const msgs = getMessageRange(db, s.id, from, to);
      console.log(JSON.stringify({ session: s, range: [from, to], messages: msgs, ...(supersededBy ? { supersededBy } : {}) }, null, 2));
      return;
    }
    console.log(pc.bold(`「${s.title ?? s.id}」`));
    console.log(pc.dim(`${s.source} · ${fmtDate(s.created_at)} · ${s.state} · ${s.message_count} 消息 · 显示 #${from}-#${to}`));
    if (supersededBy) console.log(pc.yellow(`⛔ 此条已被「${supersededBy.title ?? '（无标题）'}」(${supersededBy.sessionId}) 取代，内容可能已过期——以新条为准`));
    console.log('─'.repeat(58));
    const msgs = getMessageRange(db, s.id, from, to);
    // 总预算保护（20KB）：超出时停止输出并提示分段查看
    const BUDGET = 20 * 1024;
    let used = 0;
    let stopped = false;
    for (const m of msgs) {
      const body = m.content.length > 600 ? m.content.slice(0, 600) + ` …(截断，共 ${m.content.length} 字)` : m.content;
      used += Buffer.byteLength(body, 'utf8');
      if (used > BUDGET) {
        stopped = true;
        const shown = msgs.indexOf(m);
        console.log(pc.yellow(`\n⚠️ 输出已达 20KB 预算，已显示 #${from}–#${msgs[shown - 1].seq_num}（共 ${msgs.length} 条中）。`));
        console.log(pc.dim(`  分段查看：--range ${m.seq_num}:${to}；只看提问：MCP get_session_detail(role: 'user')`));
        break;
      }
      const who = m.role === 'user' ? pc.cyan('用户') : pc.green('AI  ');
      console.log(`${pc.dim(`#${m.seq_num}`)} ${who} ${body.replace(/\n+/g, '\n   ')}`);
    }
    if (!stopped) {
      console.log(pc.dim(`\n💡 省上下文技巧：MCP get_session_detail 支持 role:'user' 只看提问、max_chars 控制单条长度`));
    }
  } finally {
    db.close();
  }
}

export async function cmdList(opts: { source?: string; state?: string; limit?: number; json?: boolean; includeSuperseded?: boolean }): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  try {
    const asm = assembleScope({ root, cfg, includeAuto: false });
    // [staleness 1209] 已被取代的会话默认不列；--include-superseded 才列出并逐条注明
    const rows = listSessions(db, { projectId: cfg.identity.project_id ?? root, source: opts.source, state: opts.state, limit: opts.limit ?? 20, where: asm.where, includeSuperseded: opts.includeSuperseded });
    const superseded = opts.includeSuperseded ? supersededByMap(db, rows.map((r) => r.id)) : null;
    if (opts.json) {
      console.log(JSON.stringify({ count: rows.length, sessions: rows.map((r) => ({ ...r, ...(superseded?.get(r.id) ? { supersededBy: superseded.get(r.id) } : {}) })) }, null, 2));
      return;
    }
    if (rows.length === 0) { console.log(pc.dim('（空）先 srelay sync 或等待守护捕获。')); return; }
    const mark = (id: string) => {
      const sup = superseded?.get(id);
      return sup ? pc.yellow(`  ⛔ 已被「${(sup.title ?? '').slice(0, 30)}」(${sup.sessionId}) 取代`) : '';
    };
    // 笔记单独分组展示（note 是 AI 结论记录，不是对话会话）
    const sessions = rows.filter(s => s.source !== 'note');
    const notes = rows.filter(s => s.source === 'note');
    for (const s of sessions) {
      console.log(`${pc.dim(fmtDate(s.last_event_at ?? s.created_at))}  ${s.source.padEnd(11)} ${stateBadge(s.state).padEnd(10)} 「${(s.title ?? '').slice(0, 36)}」 ${pc.dim(`${s.id} · ${s.message_count}msg`)}${mark(s.id)}`);
    }
    if (notes.length > 0) {
      console.log(pc.dim(`\n── AI 笔记（${notes.length} 条，srelay list --source note 查看）──`));
      for (const s of notes) {
        console.log(`${pc.dim(fmtDate(s.created_at))}  📝 「${(s.title ?? '').slice(0, 40)}」 ${pc.dim(s.id)}${mark(s.id)}`);
      }
    }
  } finally {
    db.close();
  }
}

function parseRange(r: string | undefined, { first, last }: { first: number; last: number }): [number, number] {
  const m = /^(\d*):(\d*)$/.exec(r ?? '');
  return [Number(m?.[1] || first), Number(m?.[2] || last)];
}

// srelay related（design-related）：以会话为锚推荐相关历史——人用的导航入口
export async function cmdRelated(idPrefix: string, opts?: { limit?: string; json?: boolean }): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  try {
    const anchor = findSessionByPrefix(db, idPrefix, cfg.identity.project_id ?? root) ?? getSession(db, idPrefix);
    if (!anchor) { console.log(pc.yellow('未找到锚会话。') + pc.dim('用 srelay list 查看可用会话')); return; }
    const { suggestRelated, RELATED_HARD_CAP } = await import('../search-svc/related.js');
    let limit: number | undefined;
    if (opts?.limit !== undefined) {
      limit = Number(opts.limit);
      if (!Number.isFinite(limit)) { console.log(pc.yellow('--limit 需要数字')); process.exit(2); }
      limit = Math.min(limit, RELATED_HARD_CAP);
    }
    const { items } = await suggestRelated(db, cfg, {
      projectId: cfg.identity.project_id ?? root, anchorId: anchor.id, limit,
    });
    if (opts?.json) { console.log(JSON.stringify({ anchor: { sessionId: anchor.id, title: anchor.title }, count: items.length, suggestions: items }, null, 2)); return; }
    console.log(`与「${(anchor.title ?? anchor.id).slice(0, 36)}」相关的会话：`);
    if (items.length === 0) { console.log(pc.dim('（无——共享话题/文件/向量相似度都不够；语义未启用时可 srelay semantic enable 增强）')); return; }
    for (const it of items) {
      console.log(`  ${String(it.score).padEnd(6)} 「${(it.title ?? '').slice(0, 32)}」 ${pc.dim(`${it.source} · ${it.state} · ${it.reason}`)} ${pc.dim(it.sessionId)}`);
    }
    console.log(pc.dim('  推荐仅为导航线索；srelay show <id> 看原文'));
  } finally {
    db.close();
  }
}
