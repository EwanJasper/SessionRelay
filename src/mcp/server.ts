// MCP Server（方针 §九 / 技术方案 §3.5/§5.4）
// 契约：检索类工具逐条携带出处块（D10）；全部受 Scope 交集语义约束（D5）；
//       scope.json 每次调用 stat 热更新（T28）；命中不足返回放宽 hint。
// 本服务永不触发会话状态迁移（§1.2 约束 2）；set_scope 仅写 scope.json + scope_log。
// 根解析信号链（design-serve-resolve）：env → cwd → MCP roots → 注册表 → 显式 project 参数。
// 红线：绝不静默猜项目；解析失败不退出，连接保持 + 工具返回指导性错误（可诊断性）。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import { loadConfig, type RelayConfig } from '../shared/config.js';
import { dbFile, findRelayRoot, relayDir } from '../shared/paths.js';
import { touchRegistry, registryCandidates, type RegistryCandidate } from '../shared/registry.js';
import { openExisting, listSessions, listDecisions, listUnresolved,
         findSessionByPrefix, getSession, countsByState, countsBySource,
         insertScopeLog, addSessionLink, getLinkedSessions, createNoteSession,
         getSessionFull, metaTextOf, checkSupersede, supersedeSession, supersededByMap,
         NOT_SUPERSEDED_WHERE, type DB, type LinkKind } from '../store/db.js';
import { searchSessions } from '../search-svc/engine.js';
import { loadLineage } from '../search-svc/lineage.js';
import { fileHistory, fileHistoryHint, sessionCode, commitsForFile } from '../search-svc/file-history.js';
import { isInjectedMessage } from '../core/extract/extract.js';
import { runExport, runExportMarkdown } from '../relay/export.js';
import { runImport, runRelease } from '../relay/import.js';
import { ZipSlipError, IntegrityError } from '../relay/hop.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDaemonAlive } from '../shared/lock.js';
import pkg from '../../package.json' with { type: 'json' };
const VERSION: string = pkg.version;
import type { ScopePredicate } from '../core/scope/evaluator.js';
import { compilePredicate, intersect } from '../core/scope/evaluator.js';
import { assembleScope } from '../core/scope/assemble.js';
import { loadScopeFile, saveScopeFile, makeScopeFile } from '../core/scope/scopeFile.js';

/** 一次工具调用时的服务上下文（连接内可随项目选中而切换） */
export interface ServeCtx { root: string; db: DB; cfg: RelayConfig; project: string; via?: 'env' | 'cwd' | 'roots' | 'registry' | 'project' }

/** 解析失败指导载荷经此抛出，由 guard 统一转 isError 工具响应（design §4） */
export class UnresolvedProject extends Error {
  constructor(readonly payload: Record<string, unknown>) { super('unresolved_project'); }
}

/** 各信号的下场（进指导载荷，AI 能向用户转述失败原因——可诊断性闭环） */
type Tried = { env: string; cwd: string; roots: string; registry: string; project?: string };

function toolOut(obj: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(obj, null, 2) }] };
}

const zPred = {
  topic: z.string().optional().describe('按话题过滤（精确）'),
  tag: z.string().optional().describe('按用户标签过滤'),
  file: z.string().optional().describe('按涉及文件前缀过滤'),
  source: z.string().optional().describe('按来源 agent 过滤：claude-code | zcode | …'),
  since: z.string().optional().describe('ISO 日期下界'),
  until: z.string().optional().describe('ISO 日期上界'),
};

// 多项目参数（design-serve-resolve §6）：全部 16 工具可选；选中后本连接记住
const zProject = {
  project: z.string().optional().describe('项目根绝对路径。仅当服务端提示 unresolved_project（多项目/未自动识别）时选择传此参；传一次后本连接记住'),
};

type zPredShape = { topic?: string; tag?: string; file?: string; source?: string; since?: string; until?: string };

function predFrom(args: zPredShape): ScopePredicate {
  const p: ScopePredicate = {};
  if (args.topic) p.topics = [args.topic];
  if (args.tag) p.tags = [args.tag];
  if (args.file) p.files = [args.file];
  if (args.source) p.sources = [args.source];
  if (args.since) p.since = args.since;
  if (args.until) p.until = args.until;
  return p;
}

function sessionBrief(db: DB, sessionId: string) {
  const s = getSession(db, sessionId);
  return s
    ? { sessionId: s.id, title: s.title, source: s.source, createdAt: s.created_at, state: s.state }
    : { sessionId };
}

export function buildServer(get: () => ServeCtx, select?: (p: string) => Promise<unknown>): McpServer {
  const server = new McpServer({ name: 'sessionrelay', version: VERSION });

  /** 统一守卫：显式 project 优先（选中/切换），解析失败转指导性 isError 响应 */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 直通保住 registerTool 的 zod 参数推断
  const guard = (h: (args: any) => unknown): ((args: { project?: string }) => Promise<any>) =>
    async (args) => {
      try {
        if (args?.project && select) await select(args.project);
        return await h(args);
      } catch (e) {
        if (e instanceof UnresolvedProject) return { isError: true, ...toolOut(e.payload) };
        throw e;
      }
    };

  /** 命中不足提示（方针 §6.4）：返回 scope 外还有多少可用 */
  const buildHint = (db: DB, cfg: RelayConfig, project: string, callPred: ScopePredicate, hitCount: number): string | null => {
    if (hitCount >= cfg.search.min_hits_hint) return null;
    const w = compilePredicate(callPred);
    const row = db.prepare(
      `SELECT COUNT(*) AS n FROM sessions s WHERE s.project_id = ?${w ? ` AND ${w.sql}` : ''}`,
    ).get(project, ...(w?.params ?? [])) as { n: number };
    if (row.n > hitCount) {
      return `当前 scope 命中 ${hitCount} 条，满足条件的有 ${row.n} 条在 scope 之外，可调用 set_scope({mode:'full'}) 放宽（隐私 ignore 不受影响）`;
    }
    return null;
  };

  server.registerTool('search_sessions', {
    title: '搜索历史会话',
    description: '搜索本项目的历史会话记忆。何时用：用户问"之前/上次/为什么当时/我们讨论过吗"、接手项目需要背景、实现前确认已有决策、报错排查怀疑有历史结论。何时不调：纯新问题、当前对话刚说过的内容。结果说明：同一对话的分叉副本/子会话已折并为一条（其余成员列在 alsoIn）；kind=note 是人工笔记，通常最值得先看；kind=subagent_child|workflow_child 是子会话，要"为什么"先看 parentId 指向的对话。已被新笔记取代的旧笔记默认不在结果里（include_superseded=true 可看，带 supersededBy）；带日期的状态类结论（未合并/未推送/待办…）可能已变化，以仓库与系统现状为准',
    inputSchema: { query: z.string().describe('搜索词，支持 "短语" 精确匹配'), limit: z.number().optional(), include_superseded: z.boolean().optional().describe('true = 连已被新笔记取代的旧笔记一起返回（每条带 supersededBy）'), ...zPred, ...zProject },
  }, guard(async (args: { query: string; limit?: number; include_superseded?: boolean; project?: string } & zPredShape) => {
    const cur = get();
    const callPred = predFrom(args);
    // T28：每次调用重新装配（scope.json 热更新）
    const asm = assembleScope({ root: cur.root, cfg: cur.cfg, callPred, includeAuto: true });
    // [staleness 1209] 已被取代的会话默认不进字面与语义两路（见 store/db.ts NOT_SUPERSEDED_WHERE）
    const extra = args.include_superseded ? asm.where : intersect(asm.where, NOT_SUPERSEDED_WHERE);
    // 语义补充命中（design-semantic：未启用返回 null = 纯 FTS，行为与 0.2.5 等价）
    const { semanticSearch } = await import('../search-svc/semantic.js');
    const semHits = await semanticSearch(cur.db, cur.cfg, args.query, { project: cur.project, extraWhere: extra });
    const hits = searchSessions(cur.db, { project: cur.project, query: args.query, limit: args.limit ?? 10, extraWhere: extra, semanticHits: semHits });
    // [recall 1202] 谱系信息一次取齐：kind / parentId 让 AI 分得清"正式对话 / 分叉副本 / 子会话 / 笔记"
    const lineage = loadLineage(cur.db, hits.map((h) => h.sessionId));
    const superseded = args.include_superseded ? supersededByMap(cur.db, hits.map((h) => h.sessionId)) : null;
    const out = hits.map((h) => {
      const brief = sessionBrief(cur.db, h.sessionId);
      const node = lineage.get(h.sessionId);
      const kind = node?.kind ?? (brief.source === 'note' ? 'note' : undefined);
      const sup = superseded?.get(h.sessionId);
      return {
        ...brief,
        ...(kind ? { kind } : {}),
        ...(node?.parentId ? { parentId: node.parentId } : {}),
        ...(sup ? { supersededBy: sup } : {}),
        score: Number(h.score.toFixed(3)),
        coverage: h.coverage,
        viaMeta: h.viaMeta,
        viaSemantic: h.viaSemantic ?? false,
        snippet: h.snippet,
        ...(h.alsoIn?.length ? {
          alsoIn: h.alsoIn.map((m) => ({ sessionId: m.sessionId, title: m.title, kind: m.kind ?? undefined, lastEventAt: m.lastEventAt, messageCount: m.messageCount })),
          alsoInTruncated: h.alsoInTruncated ?? false,
        } : {}),
        provenance: { ...brief, msg: h.seq, note: `get_session_detail 可取全文` },
      };
    });
    // token 感知：告诉 AI 本次响应量 + 省 token 的深入路径
    const respBytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
    const tokenHint = `本次响应约 ${Math.round(respBytes / 3)} tokens。深入时省 token：get_session_detail(role:'user') 只看用户提问；get_decisions() 直接拿结论`;
    const hint2 = buildHint(cur.db, cur.cfg, cur.project, callPred, hits.length);
    return toolOut({
      query: args.query, scoped: !!asm.where, escaped: asm.escaped,
      count: out.length, hits: out,
      estimated_tokens: Math.round(respBytes / 3),
      hint: [tokenHint, hint2].filter(Boolean).join(' | '),
    });
  }));

  server.registerTool('get_session_detail', {
    title: '会话详情',
    description: '取某会话的消息（可按角色过滤、限制范围与长度）。默认安全：最多 20 条 × 1000 字 ≈ 20KB。要更多请显式传 start_msg/end_msg 或 max_chars。session_id 支持前缀',
    inputSchema: {
      session_id: z.string(),
      start_msg: z.number().optional().describe('起始消息序号（含）'),
      end_msg: z.number().optional().describe('结束消息序号（含）'),
      role: z.enum(['user', 'assistant']).optional().describe('只取该角色的消息（user=用户提问，轻量）'),
      include_exchanges: z.boolean().optional().describe('附带关键往返（用户提问+AI结论对，约 3KB）——理解"为什么"的中间粒度，省去拉全文'),
      include_injected: z.boolean().optional().describe('默认会跳过系统注入消息（token 统计 / TodoWrite 提醒 / 后台任务通知等，它们在源端被存成 user 角色）。要看原件时传 true'),
      include_code: z.boolean().optional().describe('附带这个会话动过的文件（工具改过/读过）和会话期间仓库里的提交。提交带可信度：mentioned=提交号在对话里出现过（最准）> files=改了会话动过的文件 > window=只落在时间窗内（并行开了多个会话时有噪音）。默认最多 10 条提交。想知道"上次具体改了什么代码"时用'),
      code_limit: z.number().optional().describe('include_code 时最多返回多少条提交（默认 10，上限 100）；hint 里提示被截断时调大'),
      max_chars: z.number().optional().describe('单条截断长度（默认 1000；需全文时显式传大值如 5000）'),
      ...zProject,
    },
  }, guard(async (args: { session_id: string; start_msg?: number; end_msg?: number; role?: 'user' | 'assistant'; include_exchanges?: boolean; include_injected?: boolean; include_code?: boolean; code_limit?: number; max_chars?: number }) => {
    const { db, project, root, cfg } = get();
    const s = findSessionByPrefix(db, args.session_id, project) ?? getSession(db, args.session_id);
    if (!s) return toolOut({ found: false, reason: '未找到会话' });
    // [staleness 1209] 被取代的会话仍可直接取（顺着链接回看旧版本），但必须带着"已被谁取代"
    const supersededBy = supersededByMap(db, [s.id]).get(s.id);
    const DEFAULT_MSGS = 20;    // 上下文安全护栏（D22）
    const DEFAULT_CHARS = 1000;
    const HARD_TOTAL = 50 * 1024; // 50KB 硬顶
    const from = args.start_msg ?? 0;
    const cap = Math.max(1, args.max_chars ?? DEFAULT_CHARS);
    // 序号可从 0 开始且不连续，按索引逐行读取，过滤后多看一条判断是否还有下一页。
    const rows = db.prepare(`SELECT role, content, seq_num, created_at FROM messages
      WHERE session_id=? AND seq_num BETWEEN ? AND ? ORDER BY seq_num`)
      .iterate(s.id, from, args.end_msg ?? Number.MAX_SAFE_INTEGER) as Iterable<{
        role: string; content: string; seq_num: number; created_at: string | null;
      }>;

    // 逐条累积，超 50KB 硬顶即停
    const result: Array<{ seq: number; role: string; content: string; createdAt: string | null }> = [];
    let totalBytes = 0;
    let truncated = false;
    for (const m of rows) {
      if (args.role && m.role !== args.role) continue;
      if (!args.include_injected && isInjectedMessage(m.content)) continue;
      if (result.length === DEFAULT_MSGS) { truncated = true; break; }
      const content = m.content.length > cap
        ? m.content.slice(0, cap) + `…(全文 ${m.content.length} 字，max_chars 可调大)`
        : m.content;
      const bytes = Buffer.byteLength(content, 'utf8');
      if (totalBytes + bytes > HARD_TOTAL) {
        if (!result.length) return toolOut({ found: true, returned: 0, messages: [], truncated: true,
          nextFrom: m.seq_num, hint: '单条消息超过 50KB，请调小 max_chars 后重试。' });
        truncated = true;
        break;
      }
      totalBytes += bytes;
      result.push({ seq: m.seq_num, role: m.role, content, createdAt: m.created_at });
    }

    // 构建 hint（AI 行动指引——不信任 AI 自觉，用提示引导正确行为）
    const hints: string[] = [];
    if (supersededBy) hints.push(`此条已被「${supersededBy.title ?? '（无标题）'}」(${supersededBy.sessionId}) 取代（${supersededBy.supersededAt.slice(0, 10)}），内容可能已过期——以新条为准`);
    const firstSeq = result[0]?.seq ?? from;
    const to = result.at(-1)?.seq ?? from;
    if (truncated) {
      hints.push(`当前显示 ${result.length} 条（共 ${s.message_count} 条）`);
      if (s.message_count > 20) hints.push('建议：role="user" 只看用户提问（通常很少）；get_decisions() 直接拿全部决策；start_msg 翻页');
    }
    // 关键往返（可选）：从 code_changes 列的 keyExchanges 字段取（归档后仍保留）
    let keyExchanges: unknown = undefined;
    if (args.include_exchanges) {
      try {
        const full = getSessionFull(db, s.id);
        const cc = full ? (db.prepare('SELECT code_changes FROM sessions WHERE id = ?').get(s.id) as { code_changes: string | null } | undefined) : undefined;
        const parsed = cc?.code_changes ? JSON.parse(cc.code_changes) : null;
        keyExchanges = parsed?.keyExchanges ?? [];
      } catch { keyExchanges = []; }
    }
      // [recall 1202] 文件 + 提交（design-recall §5）：git 现场问，失败/超时不影响正文返回
      let code: unknown = undefined;
      if (args.include_code) {
        try {
          const c = await sessionCode(db, root, cfg, s, { limit: Math.min(Math.max(1, args.code_limit ?? 10), 100) }); // D22 护栏：上限 100
          code = c;
          // 长会话动辄几十个提交：说清被截掉的是什么、怎么拿更多
          if (c.commits.available && c.commits.truncated) {
            hints.push(`code.commits 共 ${c.commits.total} 条（mentioned ${c.commits.counts.mentioned} / files ${c.commits.counts.files} / window ${c.commits.counts.window}），只返回了 ${c.commits.commits.length} 条；要更多传 code_limit（上限 100）`);
          }
        } catch (e) {
          code = { branch: s.git_branch ?? null, files: [], filesTotal: 0, filesTruncated: false, commits: { available: false, reason: `git 关联失败：${(e as Error).message}` } };
        }
      }
    return toolOut({
      found: true,
      session: sessionBrief(db, s.id),
      summary_rule: s.summary_rule,
      range: [firstSeq, to],
      roleFilter: args.role ?? 'all',
      totalInDb: s.message_count,
      returned: result.length,
      totalBytesKB: Math.round(totalBytes / 1024),
      estimated_tokens: Math.round(totalBytes / 3),
      truncated,
      // 从最后一条实际返回的消息之后继续。
      ...(truncated && result.length > 0 ? { nextFrom: to + 1 } : {}),
      ...(keyExchanges !== undefined ? { key_exchanges: keyExchanges } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(supersededBy ? { supersededBy } : {}),
      ...(hints.length > 0 ? { hint: hints.join('；') } : {}),
      messages: result,
      provenance: { sessionId: s.id, source: s.source, createdAt: s.created_at, state: s.state },
    });
  }));

  server.registerTool('list_sessions', {
    title: '列出会话',
    description: '按过滤条件列出本项目会话（scope 生效）。已被新笔记取代的旧笔记默认不列（include_superseded=true 可看，带 supersededBy）',
    inputSchema: { limit: z.number().optional(), state: z.string().optional().describe('active|pending_end|confirmed'), include_superseded: z.boolean().optional().describe('true = 连已被新笔记取代的旧笔记一起列出'), ...zPred, ...zProject },
  }, guard(async (args: { limit?: number; state?: string; include_superseded?: boolean; project?: string } & zPredShape) => {
    const { root, cfg, db, project } = get();
    const callPred = predFrom(args);
    const asm = assembleScope({ root, cfg, callPred, includeAuto: true });
    const rows = listSessions(db, { projectId: project, state: args.state, limit: args.limit ?? 20, where: asm.where, includeSuperseded: args.include_superseded });
    const superseded = args.include_superseded ? supersededByMap(db, rows.map((r) => r.id)) : null;
    return toolOut({
      count: rows.length,
      sessions: rows.map((s) => ({
        ...sessionBrief(db, s.id), messageCount: s.message_count, summary: s.summary_rule?.split('\n')[0] ?? null,
        // [recall 1202] 谱系两字段：kind 区分正式对话/分叉副本/子会话；parentId 指回所属对话
        ...(s.session_kind ? { kind: s.session_kind } : {}),
        ...(s.parent_session_id ? { parentId: s.parent_session_id } : {}),
        ...(superseded?.get(s.id) ? { supersededBy: superseded.get(s.id) } : {}),
      })),
    });
  }));

  server.registerTool('get_decisions', {
    title: '决策列表',
    description: '本项目技术决策（带出处，可回跳；同一决策只出现一次）。默认返回最近 100 条，truncated=true 时用 since/limit 调整',
    inputSchema: { topic: z.string().optional(), source: z.string().optional(), since: z.string().optional().describe('只要这个日期之后的决策（ISO）'), limit: z.number().optional().describe('最多返回条数（默认 100，硬顶 500）'), ...zProject },
  }, guard(async (args: { topic?: string; source?: string; since?: string; limit?: number }) => {
    const { db, project } = get();
    const all = listDecisions(db, project, { topic: args.topic, source: args.source, since: args.since });
    // [recall 1202] 默认只给最近 100 条（D22 上下文护栏）：此前不设上限，几百个会话的项目一次能回十几万字符
    const limit = Math.min(Math.max(1, args.limit ?? 100), 500);
    const rows = all.length > limit ? all.slice(-limit) : all;
    const truncated = all.length > limit;
    return toolOut({
      count: rows.length,
      total: all.length,
      truncated,
      ...(truncated ? { hint: `共 ${all.length} 条决策，只返回了最近 ${rows.length} 条；要更早的传 since=${rows[0].at?.slice(0, 10)} 或调大 limit` } : {}),
      decisions: rows.map((r) => ({
        at: r.at, text: r.text,
        provenance: { sessionId: r.sessionId, source: r.source, title: r.title, msg: r.seq },
      })),
    });
  }));

  server.registerTool('get_file_history', {
    title: '文件讨论史',
    description: '某个文件被哪些会话改过 / 读过 / 提到过（跨 agent）。何时用：接手一个文件想知道上次为什么这么改、动它之前先看有没有历史约定、排查某段代码的来历。file_path 传项目内相对路径、绝对路径或光文件名都行（光文件名按文件名匹配，结果里的 matchedPath 是实际对上的路径）。access：edit=工具改过（最可信）> read=工具只读过 > mention=正文提到 > text=仅全文匹配。aroundMsg 是第一次动它的消息序号，可直接作 get_session_detail 的 start_msg 跳到现场。同一对话的分叉副本已折并为一条（其余在 alsoIn）',
    inputSchema: { file_path: z.string(), limit: z.number().optional().describe('最多返回条数（默认 20，上限 100）'), ...zProject },
  }, guard(async (args: { file_path: string; limit?: number }) => {
    const { root, cfg, db, project } = get();
    // [recall 1202] 结构化索引（工具调用 + 正文提及）∪ 全文检索，谱系折叠；实现在 search-svc/file-history.ts（CLI 共用）
    const r = fileHistory(db, { root, cfg, project, filePath: args.file_path, limit: args.limit });
    // [recall 1202] 顺带该文件最近 10 次提交（现场问 git；失败/超时只影响这一段）
    const commits = await commitsForFile(root, cfg, r.query.path, 10).catch((e: unknown) => ({ available: false as const, reason: `git 关联失败：${(e as Error).message}` }));
    return toolOut({
      file: r.file,
      query: r.query,
      count: r.entries.length,
      total: r.total,
      sessions: r.entries.map((e) => ({
        ...e,
        provenance: { sessionId: e.sessionId, source: e.source, title: e.title, msg: e.aroundMsg },
      })),
      commits,
      hint: fileHistoryHint(r),
    });
  }));

  server.registerTool('get_unresolved', {
    title: '未决问题',
    description: '会话中提出但（启发式判定）未解决的问题。默认只返回最近 14 天内提出的——未决从不自动关闭，老问题没被再问起就该淡出（max_age_days: 0 看全部）',
    inputSchema: { limit: z.number().optional(), max_age_days: z.number().optional().describe('只要这么多天内提出的未决问题（默认 14；传 0 不限时间）'), ...zProject },
  }, guard(async (args: { limit?: number; max_age_days?: number }) => {
    const { db, project } = get();
    const rows = listUnresolved(db, project, args.limit ?? 20, { maxAgeDays: args.max_age_days });
    return toolOut({ count: rows.length, unresolved: rows.map((r) => ({ q: r.q, at: r.at, provenance: sessionBrief(db, r.sessionId) })) });
  }));

  server.registerTool('get_stats', {
    title: '索引统计',
    description: '本项目记忆库统计（会话数/状态/来源/体积/当前 scope）。开始处理项目任务前可调用，了解记忆库规模与覆盖范围',
    inputSchema: { ...zProject },
  }, guard(async () => {
    const { root, cfg, db, project } = get();
    const byState = countsByState(db, project);
    const bySource = countsBySource(db, project);
    const sf = loadScopeFile(root);
    return toolOut({
      project,
      root,
      mode: cfg.capture.mode,
      sessions: { total: Object.values(byState).reduce((a, b) => a + b, 0), ...byState },
      bySource,
      dbSizeMB: Number((fs.existsSync(dbFile(root)) ? fs.statSync(dbFile(root)).size / 1024 / 1024 : 0).toFixed(2)),
      scope: sf ? { mode: sf.mode, filters: sf.filters, issued_at: sf.issued_at } : null,
    });
  }));

  server.registerTool('set_scope', {
    title: '调整检索边界（逃生口）',
    description: '收得太紧时的放宽通道：mode:"full" 解除裁剪（隐私 ignore 永不受影响）；或设置新过滤条件',
    inputSchema: {
      mode: z.enum(['predicate', 'full']).optional(),
      filters: z.object({
        topics: z.array(z.string()).optional(), tags: z.array(z.string()).optional(),
        files: z.array(z.string()).optional(), sources: z.array(z.string()).optional(),
        since: z.string().optional(), until: z.string().optional(),
      }).optional(),
      ...zProject,
    },
  }, guard(async (args: { mode?: 'predicate' | 'full'; filters?: Record<string, unknown> }) => {
    const { root, db } = get();
    const sf = makeScopeFile(args.filters ?? {}, { full: args.mode === 'full', by: 'mcp:set_scope' });
    saveScopeFile(root, sf);
    insertScopeLog(db, 'set', sf.filters, 'mcp:set_scope');
    return toolOut({ ok: true, scope: { mode: sf.mode, filters: sf.filters }, note: 'full 只解除 A/B/C 裁剪；隐私 ignore 是捕获层硬边界，不受影响' });
  }));

  // ══════════ 写域工具（D21：内容不可变的旁路写入；状态迁移仍归 watch/CLI） ══════════

  server.registerTool('annotate_session', {
    title: '注释会话（标签/摘要）',
    description: '为会话添加/移除标签、设置人工摘要（进入检索索引）。这是元数据编辑，不改写对话内容',
    inputSchema: {
      session_id: z.string().describe('会话 ID（支持前缀）'),
      add_tags: z.array(z.string()).optional(),
      remove_tags: z.array(z.string()).optional(),
      summary: z.string().optional().describe('人工摘要（覆盖旧值；会成为权威摘要层）'),
      ...zProject,
    },
  }, guard(async (args: { session_id: string; add_tags?: string[]; remove_tags?: string[]; summary?: string }) => {
    const { db, project } = get();
    const s = findSessionByPrefix(db, args.session_id, project) ?? getSession(db, args.session_id);
    if (!s) return toolOut({ ok: false, reason: '未找到会话' });
    const full = getSessionFull(db, s.id);
    if (!full) return toolOut({ ok: false, reason: '会话数据缺失' });
    const remove = new Set(args.remove_tags ?? []);
    const tags = [...new Set([...full.userTags, ...(args.add_tags ?? [])])].filter((t) => !remove.has(t));
    // [fork 0922] 重写 meta_text 必须并回决策文本（confirm 时 meta_text 含决策，
    // 原实现覆盖后 viaMeta 检索面静默变窄）
    db.prepare('UPDATE sessions SET user_tags = ?, user_summary = COALESCE(?, user_summary), meta_text = ? WHERE id = ?')
      .run(JSON.stringify(tags), args.summary ?? null,
        metaTextOf(full.title, [...full.topics, ...tags, ...(args.summary ? [args.summary] : []), ...full.decisions.map((d) => d.text.slice(0, 30))]), s.id);
    return toolOut({ ok: true, sessionId: s.id, userTags: tags, ...(args.summary ? { userSummary: args.summary } : {}), note: '标签与摘要已进入检索索引' });
  }));

  server.registerTool('save_note', {
    title: '写入结论笔记',
    description: '把结论/备忘写入项目记忆（source=note，origin=manual，立即确认并提取）。笔记中的决策句式会直接进入决策库。旧笔记已过时（如"分支未合并"后来合并了）时传 supersedes：旧笔记从各检索出口默认消失',
    inputSchema: {
      title: z.string().min(2),
      content: z.string().min(4),
      tags: z.array(z.string()).optional(),
      supersedes: z.string().optional().describe('被本笔记取代的旧笔记 ID（支持前缀，须是笔记）。各检索出口默认不再返回旧笔记，并标注"已被本笔记取代"；删掉本笔记即可恢复'),
      project: z.string().refine(p => path.isAbsolute(p), '请传项目绝对路径').optional().describe('笔记所属项目的绝对根路径。注册表推断或跨项目切换后须明确指定。'),
    },
  }, guard(async (args: { title: string; content: string; tags?: string[]; supersedes?: string; project?: string }) => {
    const { db, project, root, via } = get();
    // 注册表推断和前一次调用切换的根都不代表本次写入意图。并发切根时也不能写错库。
    if (args.project ? path.resolve(args.project) !== path.resolve(root) : via === 'registry' || via === 'project') {
      return toolOut({ ok: false, reason: '请核对笔记目标并显式传入 project 项目根路径后重试', root, project });
    }
    // [staleness 1209] 先校验再建笔记：目标不合法时库里不多出半条笔记
    let supersedes: string | undefined;
    if (args.supersedes) {
      const old = findSessionByPrefix(db, args.supersedes, project) ?? getSession(db, args.supersedes);
      if (!old) return toolOut({ ok: false, reason: `未找到要被取代的笔记：${args.supersedes}` });
      const reason = checkSupersede(db, old.id, null, { noteOnly: true });
      if (reason) return toolOut({ ok: false, reason });
      supersedes = old.id;
    }
    const id = db.transaction(() => {
      const id = createNoteSession(db, { projectId: project, title: args.title, content: args.content, tags: args.tags, root, supersedes });
      insertScopeLog(db, 'note', { id, title: args.title, root, project, cwd: process.cwd(),
        via: args.project ? 'project' : via ?? 'unknown', ...(supersedes ? { supersedes } : {}) }, 'mcp:save_note');
      return id;
    })();
    const superseded = supersedes ? supersededByMap(db, [supersedes]).get(supersedes) : undefined;
    return toolOut({
      ok: true, root, project, sessionId: id, source: 'note', state: 'confirmed',
      ...(supersedes ? { superseded: { sessionId: supersedes, supersededAt: superseded?.supersededAt } } : {}),
      note: superseded
        ? `笔记已可被 search / get_decisions / export 检索；旧笔记 ${supersedes} 已被本笔记取代，默认不再出现在 search / list_sessions / get_decisions / 开场简报里。要恢复旧笔记：删除本笔记（srelay forget ${id}）`
        : '笔记已可被 search / get_decisions / export 检索；可由用户以 srelay forget 移除',
    });
  }));

  server.registerTool('export_handoff', {
    title: '导出交接包',
    description: '生成 .hop 交接包（sha256 完整性 + 默认脱敏）或 HANDOFF.md。默认尊重当前 scope',
    inputSchema: {
      output: z.string().optional().describe('输出绝对路径（缺省在项目根）'),
      all: z.boolean().optional().describe('忽略 scope 导出全库'),
      decisions_only: z.boolean().optional(),
      format: z.enum(['hop', 'markdown']).optional().default('hop'),
      ...zProject,
    },
  }, guard(async (args: { output?: string; all?: boolean; decisions_only?: boolean; format?: 'hop' | 'markdown' }) => {
    const { root, cfg, db } = get();
    try {
      const opts = {
        root, cfg, db,
        output: args.output ?? path.join(root, `${path.basename(root)}-handoff.${args.format === 'markdown' ? 'md' : 'hop'}`),
        all: args.all, decisionsOnly: args.decisions_only,
      };
      const r = args.format === 'markdown'
        ? (() => { const m = runExportMarkdown(opts); return { file: m.file, sessionCount: m.sessionCount, messageCount: 0, redactionHits: 0 }; })()
        : runExport(opts);
      return toolOut({ ok: true, ...r, format: args.format ?? 'hop', note: '把文件发给同事：srelay import <file>' });
    } catch (e) {
      return toolOut({ ok: false, reason: (e as Error).message });
    }
  }));

  server.registerTool('import_handoff', {
    title: '导入交接包（默认隔离）',
    description: '导入 .hop 交接包：sha256 全量校验 + 归化到当前项目。经 AI 发起的导入默认走隔离模式（只入元数据与摘要，正文待 release）',
    inputSchema: {
      path: z.string().describe('包文件绝对路径'),
      from: z.string().optional().describe('来源人'),
      quarantine: z.boolean().optional().default(true).describe('默认 true（隔离导入）；显式 false 需用户明确要求'),
      ...zProject,
    },
  }, guard(async (args: { path: string; from?: string; quarantine?: boolean }) => {
    const { root, cfg, db } = get();
    try {
      const r = runImport({ root, cfg, db, pkgPath: args.path, from: args.from, quarantine: args.quarantine ?? true });
      return toolOut({ ok: true, ...r, note: r.quarantined > 0 ? '隔离会话可用 release_quarantine 放行' : '归化完成，search 立即可用' });
    } catch (e) {
      if (e instanceof ZipSlipError || e instanceof IntegrityError) {
        return toolOut({ ok: false, rejected: e.message, reason: '完整性/安全校验失败，已整体拒绝' });
      }
      return toolOut({ ok: false, reason: (e as Error).message });
    }
  }));

  server.registerTool('release_quarantine', {
    title: '放行隔离会话',
    description: '把隔离导入的会话正文放行入库（用户确认后使用）',
    inputSchema: { session_id_prefix: z.string(), ...zProject },
  }, guard(async (args: { session_id_prefix: string }) => {
    const { root, db } = get();
    const r = runRelease({ root, db, idPrefix: args.session_id_prefix });
    return toolOut({ ok: true, released: r.released });
  }));

  server.registerTool('link_sessions', {
    title: '建立会话关联',
    description: '把两个会话建立关联（continues=延续 / related=相关 / pinned=挂载），供 get_linked_sessions 与跨会话追溯。kind=supersedes 表示"新会话的结论取代旧会话"（需用户确认）：被取代的会话从各检索出口默认消失，带 supersededBy 可回看',
    inputSchema: {
      session_id: z.string().describe('会话 ID（支持前缀）；kind=supersedes 时是"新会话"'),
      linked_ids: z.array(z.string()).min(1),
      kind: z.enum(['continues', 'related', 'pinned', 'supersedes']).optional().default('related').describe('supersedes=本会话取代 linked_ids（它们过时了）；其余为普通关联'),
      ...zProject,
    },
  }, guard(async (args: { session_id: string; linked_ids: string[]; kind?: LinkKind; project?: string }) => {
    const { db, project } = get();
    const a = findSessionByPrefix(db, args.session_id, project) ?? getSession(db, args.session_id);
    if (!a) return toolOut({ ok: false, reason: '未找到主会话' });
    const resolved: string[] = []; const missed: string[] = [];
    const rejected: Array<{ id: string; reason: string }> = [];
    for (const p of args.linked_ids) {
      const b = findSessionByPrefix(db, p, project) ?? getSession(db, p);
      if (!b) { missed.push(p); continue; }
      // [staleness 1209] supersedes 有读侧后果，逐条过校验并把原因带回给调用方
      if (args.kind === 'supersedes') {
        const r = supersedeSession(db, a.id, b.id);
        if (!r.ok) { rejected.push({ id: b.id, reason: r.reason ?? '无法取代' }); continue; }
      } else {
        addSessionLink(db, a.id, b.id, args.kind ?? 'related');
      }
      resolved.push(b.id);
    }
    return toolOut({
      ok: missed.length === 0 && rejected.length === 0, sessionId: a.id, linked: resolved, missed, kind: args.kind ?? 'related',
      ...(rejected.length > 0 ? { rejected } : {}),
    });
  }));

  server.registerTool('get_linked_sessions', {
    title: '查询会话关联',
    description: '某会话的全部关联（双向：它指向的 / 指向它的），带 kind 与方向',
    inputSchema: { session_id: z.string(), ...zProject },
  }, guard(async (args: { session_id: string }) => {
    const { db, project } = get();
    const s = findSessionByPrefix(db, args.session_id, project) ?? getSession(db, args.session_id);
    if (!s) return toolOut({ ok: false, reason: '未找到会话' });
    const links = getLinkedSessions(db, s.id);
    return toolOut({ ok: true, sessionId: s.id, count: links.length, links });
  }));

  // 第 16 个工具（design-related）：算法发现的相关会话——与 get_linked_sessions（显式建立）语义不同
  server.registerTool('suggest_related_sessions', {
    title: '相关会话推荐',
    description: '推荐与某会话主题相关的其他历史会话（算法发现，非显式关联）。何时用：正在看一个会话想知道"还有哪些相关讨论"、开新会话前想找可 attach 的历史、记不清关键词搜不到时以会话为锚找线索。注意：推荐仅为导航线索，内容以 get_session_detail 为准',
    inputSchema: {
      session_id: z.string().describe('锚会话 ID（支持前缀）'),
      limit: z.number().optional().describe('默认 5，上限 10'),
      ...zProject,
    },
  }, guard(async (args: { session_id: string; limit?: number }) => {
    const { db, cfg, project } = get();
    const s = findSessionByPrefix(db, args.session_id, project) ?? getSession(db, args.session_id);
    if (!s) return toolOut({ found: false, hint: '未找到锚会话；用 list_sessions 查看可用会话' });
    const { suggestRelated } = await import('../search-svc/related.js');
    const { items } = await suggestRelated(db, cfg, { projectId: project, anchorId: s.id, limit: args.limit });
    return toolOut({
      found: true,
      anchor: sessionBrief(db, s.id),
      count: items.length,
      suggestions: items.map((it) => ({ ...it, provenance: { sessionId: it.sessionId, source: it.source, createdAt: it.createdAt } })),
      hint: '推荐仅为导航线索（不过 scope 契约）；深入内容用 get_session_detail，检索仍用 search_sessions',
    });
  }));

  return server;
}

// ══════════ 根解析信号链（design-serve-resolve §3/§4） ══════════

/** serve 进程单例：持有当前上下文；无根时 require() 抛指导载荷 */
class RootHolder {
  private candidates: RegistryCandidate[] = [];
  constructor(
    private cur: ServeCtx | null,
    public tried: Tried,
    private maySpawn: boolean,
  ) {}

  current(): ServeCtx | null { return this.cur; }

  require(): ServeCtx {
    if (!this.cur) throw new UnresolvedProject(this.guidance('unresolved_project'));
    return this.cur;
  }

  private guidance(error: string) {
    return {
      error,
      message: '未能确定要服务哪个项目的记忆库（连接保持可用）。任选一个候选，重试任意工具并传 project="<candidates[].root>"，本连接会记住。',
      tried: this.tried,
      candidates: this.candidates,
      howTo: '① 重试任意工具并传 project 参数（候选见 candidates）；② 客户端 MCP 配置设置 SRELAY_PROJECT_ROOT 指向项目根；③ 在项目根运行 srelay init 后重连',
    };
  }

  /** 显式选中（project 参数 / roots 单根 / 注册表单存活共用）：验证 → 打开 → 记住 */
  async adopt(root: string, via: 'roots' | 'registry' | 'project'): Promise<boolean> {
    if (via !== 'project' && this.cur) return false; // 延迟到达的 roots/registry 不得覆盖显式选择
    const abs = path.resolve(root);
    if (this.cur && path.resolve(this.cur.root) === abs) return true; // 同根重复选择 → 短路（避免重复开库句柄）
    if (!fs.existsSync(relayDir(abs))) {
      if (via === 'project') throw new UnresolvedProject(this.guidance(`invalid_project:${abs}`));
      return false;
    }
    try {
      if (this.maySpawn) {
        const { ensureDaemon } = await import('../cli/ui.js');
        if (via !== 'project' && this.cur) return false;
        ensureDaemon(abs);
      }
      const cfg = loadConfig(abs);
      const db = openExisting(dbFile(abs));
      // [fork 0922] 换根先关旧句柄——原实现直接覆盖 this.cur，旧 better-sqlite3 连接泄漏，
      // 且被持有的 relay.sqlite 会让 forget/rebuild 的文件操作报 EBUSY
      try { this.cur?.db?.close(); } catch { /* 已关 */ }
      this.cur = { root: abs, db, cfg, via, project: cfg.identity.project_id ?? abs };
      if (via === 'project') this.tried.project = abs; else this.tried[via] = abs;
      if (this.maySpawn) touchRegistry(abs);
      return true;
    } catch (e) {
      const note = `${via} error: ${(e as Error).message}`;
      if (via === 'project') throw new UnresolvedProject(this.guidance(note));
      this.tried[via] = note;
      return false;
    }
  }

  private pushCandidate(c: RegistryCandidate): void {
    if (!this.candidates.some((x) => path.resolve(x.root) === path.resolve(c.root))) this.candidates.push(c);
  }

  /** 信号 3：MCP roots——只在客户端声明能力时请求（否则挂到超时，A2） */
  async resolveViaRoots(server: McpServer): Promise<void> {
    try {
      // initialize 握手完成后 _clientCapabilities 才可用；Protocol.connect 不等 initialize，
      // connect 后立即查恒为 undefined（R3 抓出的真 bug）——轮询等能力就绪，上限 5s
      const t0 = Date.now();
      let caps = server.server.getClientCapabilities();
      while (!caps && Date.now() - t0 < 5000) {
        await new Promise((r) => setTimeout(r, 50));
        caps = server.server.getClientCapabilities();
      }
      if (!caps?.roots) { this.tried.roots = caps ? 'unsupported' : 'init_timeout'; return; }
      const res = await server.server.listRoots({}, { timeout: 3000 });
      const dirs = (res.roots ?? []).map((r) => {
        try { return fileURLToPath(r.uri); } catch { return null; }
      }).filter((x): x is string => !!x);
      const valid = dirs.filter((d) => fs.existsSync(relayDir(d)));
      process.stderr.write(`[srelay-serve] roots 回报 ${dirs.length} 个目录，有效 ${valid.length} 个\n`);
      if (valid.length === 1) {
        this.tried.roots = 'single';
        await this.adopt(valid[0], 'roots');
      } else {
        this.tried.roots = valid.length === 0 ? 'none' : 'multiple';
        for (const d of valid) this.pushCandidate({ root: d, name: path.basename(d), daemonAlive: isDaemonAlive(d).alive, lastActiveAt: null });
      }
    } catch (e) {
      this.tried.roots = `error: ${(e as Error).message}`;
    }
  }

  /** 信号 4：注册表——仅当恰好一个项目的守护存活时自动选中（红线：绝不猜） */
  async resolveViaRegistry(): Promise<void> {
    try {
      const cands = registryCandidates();
      const alive = cands.filter((c) => c.daemonAlive);
      if (alive.length === 1) {
        this.tried.registry = 'single_alive';
        await this.adopt(alive[0].root, 'registry');
      } else {
        this.tried.registry = cands.length === 0 ? 'empty' : alive.length === 0 ? 'none_alive' : 'multiple_alive';
        for (const c of cands) this.pushCandidate(c);
      }
    } catch (e) {
      this.tried.registry = `error: ${(e as Error).message}`;
    }
  }
}

/** 打开一个根为 ServeCtx；成功即登记注册表（用得越多，注册表候选越准）。失败抛出由调用方定夺 */
async function openRoot(root: string, maySpawn: boolean): Promise<ServeCtx> {
  if (maySpawn) { const { ensureDaemon } = await import('../cli/ui.js'); ensureDaemon(root); }
  const cfg = loadConfig(root);
  const db = openExisting(dbFile(root));
  if (maySpawn) touchRegistry(root);
  return { root, db, cfg, project: cfg.identity.project_id ?? root };
}

export async function runServe(): Promise<void> {
  // 测试环境跳过守护拉起/注册表写：MCP 契约测试以子进程方式起 serve，ensureDaemon 会拉起真实守护
  // 持有测试 DB 文件句柄，导致 CI Windows 清理报 EBUSY（回归修复 46f4371 沿革）。
  const maySpawn = !process.env.VITEST && !process.env.SRELAY_NO_DAEMON_SPAWN;
  const tried: Tried = { env: 'unset', cwd: 'miss', roots: 'skip', registry: 'skip' };

  // 信号 1：env（显式配置错误保持"就绪前退出"语义，但报错可读——C4/R1b）
  let ctx: ServeCtx | null = null;
  const envRoot = process.env.SRELAY_PROJECT_ROOT;
  if (envRoot) {
    const r = findRelayRoot(envRoot) ?? envRoot;
    try { ctx = await openRoot(r, maySpawn); ctx.via = 'env'; tried.env = r; } catch (e) {
      process.stderr.write(`srelay serve: SRELAY_PROJECT_ROOT=${envRoot} 无法打开记忆库：${(e as Error).message}\n`);
      process.exit(1);
    }
  }
  // 信号 2：cwd 向上探测（Claude Code / ZCode 在此命中；行为与 0.4.x 逐字节一致）
  if (!ctx) {
    const r = findRelayRoot(process.cwd());
    if (r) {
      try { ctx = await openRoot(r, maySpawn); ctx.via = 'cwd'; tried.cwd = r; } catch (e) {
        process.stderr.write(`srelay serve: ${r} 记忆库打不开：${(e as Error).message}\n`);
        process.exit(1);
      }
    }
  }
  // TTY 特例（B5）：人在终端裸跑且无根 → 维持旧行为；MCP 客户端全是管道，走 deferred
  if (!ctx && process.stdin.isTTY) {
    process.stderr.write('srelay serve: 未找到 .sessionrelay（先在项目内 srelay init）\n');
    process.exit(1);
  }

  const holder = new RootHolder(ctx, tried, maySpawn);
  const server = buildServer(
    () => holder.require(),
    (p) => holder.adopt(p, 'project'),
  );
  await server.connect(new StdioServerTransport());

  // deferred：连接已就绪，继续尝试信号 3/4（早到的工具调用会拿到指导载荷，竞态安全）
  if (!holder.current()) {
    await holder.resolveViaRoots(server);
    if (!holder.current()) await holder.resolveViaRegistry();
  }

  const cur = holder.current();
  process.stderr.write(cur
    ? `[srelay-serve] 项目 ${cur.root} · tools 就绪（stdio）\n`
    : `[srelay-serve] 项目未解析（deferred）· tools 就绪 · tried=${JSON.stringify(tried)}\n`);
  await new Promise(() => {}); // 常驻
}
