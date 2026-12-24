// MCP 契约测试（技术方案 §10.1 契约层）：
// 真实 stdio 握手 → 8 工具 schema → 出处强制 → Scope 交集语义 → 命中不足 hint → 热更新（T28）
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createDb, insertSession, insertMessage, confirmSession } from '../../src/store/db.js';
import { defaultConfig, saveConfig } from '../../src/shared/config.js';
import { dbFile, projectIdOf } from '../../src/shared/paths.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url)); // 仓库根
const TMP = path.resolve('test/.tmp/mcp');
const PROJECT = path.join(TMP, 'app');
const PID = projectIdOf(PROJECT);

const daysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();

beforeAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(path.join(PROJECT, '.sessionrelay'), { recursive: true });
  const cfg = defaultConfig();
  cfg.identity.project_id = PID;
  cfg.search.auto_days = 30; // A 档：近 30 天
  saveConfig(PROJECT, cfg);

  const db = createDb(dbFile(PROJECT));
  // sNew：10 天前（A 档窗口内）· topic db
  insertSession(db, { id: 'snew000000000001', source: 'zcode', sourceSessionId: 'z1', projectId: PID, createdAt: daysAgo(10), topics: ['db'], title: '数据库选型' });
  insertMessage(db, { sessionId: 'snew000000000001', role: 'user', content: '数据库怎么选？', seqNum: 1, createdAt: daysAgo(10) });
  insertMessage(db, { sessionId: 'snew000000000001', role: 'assistant', content: '决定采用 PostgreSQL，文件 src/db/schema.sql', seqNum: 2, createdAt: daysAgo(10) });
  db.prepare('UPDATE sessions SET last_event_at=? WHERE id=?').run(daysAgo(10), 'snew000000000001');
  // sOld：90 天前（A 档窗口外）
  insertSession(db, { id: 'sold0000000000001', source: 'claude-code', sourceSessionId: 'c1', projectId: PID, createdAt: daysAgo(90), topics: ['db'], title: '老会话：索引讨论' });
  insertMessage(db, { sessionId: 'sold0000000000001', role: 'user', content: '数据库索引策略', seqNum: 1, createdAt: daysAgo(90) });
  db.prepare('UPDATE sessions SET last_event_at=? WHERE id=?').run(daysAgo(90), 'sold0000000000001');
  // sAuth：近 · topic auth
  insertSession(db, { id: 'sauth0000000000001', source: 'zcode', sourceSessionId: 'z2', projectId: PID, createdAt: daysAgo(5), topics: ['auth'], title: '认证讨论' });
  insertMessage(db, { sessionId: 'sauth0000000000001', role: 'assistant', content: '认证方案定为 JWT', seqNum: 1, createdAt: daysAgo(5) });
  db.prepare('UPDATE sessions SET last_event_at=? WHERE id=?').run(daysAgo(5), 'sauth0000000000001');
  // [recall 1202] sinj：30 条系统注入消息（ZCode 把它们存成 user 角色）夹在两条真实提问之间
  insertSession(db, { id: 'sinj0000000000001', source: 'zcode', sourceSessionId: 'z3', projectId: PID, createdAt: daysAgo(3), title: '注入消息样本' });
  insertMessage(db, { sessionId: 'sinj0000000000001', role: 'user', content: '真实提问一', seqNum: 1, createdAt: daysAgo(3) });
  for (let i = 2; i <= 31; i++) insertMessage(db, { sessionId: 'sinj0000000000001', role: 'user', content: `<total_tokens>{"total_tokens":${1000 + i}}</total_tokens>`, seqNum: i, createdAt: daysAgo(3) });
  insertMessage(db, { sessionId: 'sinj0000000000001', role: 'user', content: '真实提问二', seqNum: 32, createdAt: daysAgo(3) });
  for (let i = 33; i <= 60; i++) insertMessage(db, { sessionId: 'sinj0000000000001', role: 'assistant', content: `回答 ${i}`, seqNum: i, createdAt: daysAgo(3) });
  db.prepare('UPDATE sessions SET last_event_at=? WHERE id=?').run(daysAgo(3), 'sinj0000000000001');
  db.prepare('UPDATE sessions SET message_count = 60 WHERE id = ?').run('sinj0000000000001');
  confirmSession(db, 'snew000000000001', daysAgo(9));
  confirmSession(db, 'sauth0000000000001', daysAgo(4));
  // fixture 直插消息需手动维护 message_count（真实流程由 sync 维护）
  db.prepare('UPDATE sessions SET message_count = 2 WHERE id = ?').run('snew000000000001');
  db.prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run('sauth0000000000001');
  db.close();
});

afterAll(() => {
  for (let i = 0; i < 3; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch { /* retry */ }
  }
});

let client: Client;
let transport: StdioClientTransport;

beforeAll(async () => {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', `file:///${path.join(REPO, 'node_modules/tsx/dist/loader.mjs').replace(/\\/g, '/')}`, path.join(REPO, 'src/bin/srelay.ts'), 'serve'],
    env: { ...process.env, SRELAY_PROJECT_ROOT: PROJECT, SRELAY_NO_DAEMON_SPAWN: '1' } as Record<string, string>,
    stderr: 'ignore',
  });
  client = new Client({ name: 'srelay-contract-test', version: '0.0.0' });
  await client.connect(transport);
}, 30000);

afterAll(async () => { try { await client.close(); } catch {} });

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError ?? false).toBe(false);
  const text = (res.content as Array<{ type: string; text: string }>)[0].text;
  return JSON.parse(text) as Record<string, unknown>;
};

describe('P3 · MCP 契约（stdio 真握手）', () => {
  it('initialize + tools/list：16 个工具全部注册（9 读 + 7 写域）+ 删除类名称黑名单扫描', async () => {
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'annotate_session', 'export_handoff', 'get_decisions', 'get_file_history',
      'get_linked_sessions', 'get_session_detail', 'get_stats', 'get_unresolved',
      'import_handoff', 'link_sessions', 'list_sessions', 'release_quarantine',
      'save_note', 'search_sessions', 'set_scope', 'suggest_related_sessions',
    ]);
    // 不变量（forget 设计 §2 的真正意图）：删除是人的特权——工具名含删除语义即 fail，
    // 这条不随工具数增长失效（比"恒 N 个"计数更强）
    for (const n of names) {
      expect(n).not.toMatch(/delete|remove|forget|purge/i);
    }
  });

  it('suggest_related_sessions：锚会话推荐 + 可解释 reason + viaVector 标注', async () => {
    // 夹具的 confirmed 会话 topics 已被 confirmSession 提取覆写——自足造一对重叠信号（active 不覆写）
    const w = new Database(path.join(PROJECT, '.sessionrelay', 'relay.sqlite'));
    w.prepare(`INSERT OR REPLACE INTO sessions (id, source, source_session_id, project_id, state, title, created_at, topics) VALUES ('rel0000000000001','zcode','rel1',?,'active','向量索引调优','2026-08-28T00:00:00Z','["db"]')`).run(PID);
    w.prepare(`INSERT OR REPLACE INTO sessions (id, source, source_session_id, project_id, state, title, created_at, topics) VALUES ('rel0000000000002','zcode','rel2',?,'active','分区表设计','2026-08-28T00:00:00Z','["db"]')`).run(PID);
    w.close();
    const out = (await call('suggest_related_sessions', { session_id: 'rel0000000000001' })) as {
      found: boolean; anchor: { sessionId: string }; count: number;
      suggestions: Array<{ sessionId: string; score: number; reason: string; viaVector: boolean }>;
      hint?: string;
    };
    expect(out.found).toBe(true);
    expect(out.count).toBeGreaterThanOrEqual(1); // rel2 共享话题 db
    for (const s of out.suggestions) {
      expect(s.reason).toBeTruthy(); // 每条推荐说得出为什么（可解释性）
      expect(typeof s.viaVector).toBe('boolean');
    }
    expect(out.hint).toContain('get_session_detail');
  });

  it('suggest_related_sessions：scope 收窄不拦截推荐（导航辅助，钉住 design-related §4 裁决）', async () => {
    try {
      fs.writeFileSync(path.join(PROJECT, '.sessionrelay', 'scope.json'),
        JSON.stringify({ version: '1.0', mode: 'predicate', filters: { topics: ['不存在的话题'] }, issued_at: new Date().toISOString() }));
      const out = (await call('suggest_related_sessions', { session_id: 'rel0000000000001' })) as { found: boolean; count: number };
      expect(out.found).toBe(true);
      expect(out.count).toBeGreaterThanOrEqual(1); // scope 收窄不影响导航推荐
    } finally {
      fs.rmSync(path.join(PROJECT, '.sessionrelay', 'scope.json'), { force: true }); // 必须还原：断言失败也不污染后续用例
    }
  });

  it('search_sessions：A 档 auto-scope 生效（老会话被裁剪）+ 出处块 + 命中不足 hint', async () => {
    const out = (await call('search_sessions', { query: '数据库' })) as {
      count: number; hits: Array<{ provenance: { sessionId: string; msg: number } }>; hint?: string;
    };
    expect(out.count).toBe(1); // sNew 命中；sOld 被 A 档（近30天）裁剪
    expect(out.hits[0].provenance.sessionId).toBe('snew000000000001');
    expect(typeof out.hits[0].provenance.msg).toBe('number'); // D10 出处
    expect(out.hint).toBeTruthy();
    expect(String(out.hint)).toContain('set_scope'); // 命中不足 → 放宽提示（验收）
  });

  it('B 档 scope.json 收窄：按提取出的 topic 过滤；CLI/MCP 共用契约', async () => {
    fs.writeFileSync(path.join(PROJECT, '.sessionrelay', 'scope.json'),
      JSON.stringify({ version: '1.0', mode: 'predicate', filters: { topics: ['认证'] }, issued_at: new Date().toISOString() }));
    const out = (await call('search_sessions', { query: '认证' })) as { count: number; hits: Array<{ sessionId: string }> };
    expect(out.count).toBe(1);
    expect(out.hits[0].sessionId).toBe('sauth0000000000001');
    const miss = (await call('search_sessions', { query: '数据库' })) as { count: number };
    expect(miss.count).toBe(0); // B 档交集：只能收窄（验收：scoped 语境不串台）
  });

  it('热更新 + 逃生口（T28/D5）：set_scope full 后老会话立即恢复可见', async () => {
    const out = (await call('set_scope', { mode: 'full' })) as { ok: boolean };
    expect(out.ok).toBe(true);
    const search = (await call('search_sessions', { query: '数据库' })) as { count: number; escaped: boolean; hits: Array<{ sessionId: string }> };
    expect(search.escaped).toBe(true);
    expect(search.count).toBe(2); // sNew + sOld（A 档随 full 解除）
    expect(search.hits.map((h) => h.sessionId).sort()).toEqual(['snew000000000001', 'sold0000000000001']);
  });

  it('[recall 1202] full 模式下调用参数仍然生效（此前被静默丢弃）；list_sessions 带谱系字段', async () => {
    const list = (await call('list_sessions', { source: 'claude-code' })) as { count: number; sessions: Array<{ sessionId: string; source: string; kind?: string }> };
    expect(list.count).toBe(1);
    expect(list.sessions[0].source).toBe('claude-code');
    expect(list.sessions[0].kind).toBeUndefined(); // 夹具没有谱系信息 → 不带该字段
    const search = (await call('search_sessions', { query: '数据库', source: 'claude-code' })) as { count: number; escaped: boolean };
    expect(search.count).toBe(1);
    expect(search.escaped).toBe(true); // 环境预设仍是解除状态，只是调用参数不再被丢
  });

  it('[recall 1202] get_session_detail 默认跳过注入消息；include_injected 可看原件；20 条护栏不变', async () => {
    const out = (await call('get_session_detail', { session_id: 'sinj', role: 'user' })) as {
      messages: Array<{ seq: number; content: string }>; returned: number; truncated: boolean;
    };
    expect(out.messages.map((m) => m.seq)).toEqual([1, 32]); // 30 条 <total_tokens> 没占"用户提问"的名额
    expect(out.messages.every((m) => !m.content.includes('total_tokens'))).toBe(true);
    const raw = (await call('get_session_detail', { session_id: 'sinj', role: 'user', include_injected: true })) as { messages: Array<{ seq: number }>; returned: number };
    expect(raw.returned).toBe(20); // 护栏按"返回条数"算
    expect(raw.messages[1].seq).toBe(2);
  });

  it('详情覆盖序号 0、跳号和连续注入后的尾部', async () => {
    const db = new Database(dbFile(PROJECT));
    const id = 'sparse0000000001';
    try {
      insertSession(db, { id, source: 'zcode', sourceSessionId: 'zsparse', projectId: PID, createdAt: daysAgo(1) });
      for (const seqNum of [0, 1, 937]) insertMessage(db, { sessionId: id, role: 'user', seqNum,
        content: seqNum === 1 ? 'SessionStart hook additional context: test' : '正文' });
      db.prepare('UPDATE sessions SET message_count=3 WHERE id=?').run(id);
      const detail = await call('get_session_detail', { session_id: id }) as { messages: { seq: number }[] };
      expect(detail.messages.map(m => m.seq)).toEqual([0, 937]);
    } finally {
      db.prepare('DELETE FROM sessions WHERE id=?').run(id);
      db.close();
    }
  });

  it('get_session_detail：前缀解析 + 消息返回', async () => {
    const out = (await call('get_session_detail', { session_id: 'snew' })) as {
      found: boolean; messages: Array<{ seq: number; role: string }>; provenance: { sessionId: string };
    };
    expect(out.found).toBe(true);
    expect(out.messages).toHaveLength(2);
    expect(out.provenance.sessionId).toBe('snew000000000001');
  });

  it('get_decisions：决策含出处（msg 序号）', async () => {
    const out = (await call('get_decisions', {})) as {
      decisions: Array<{ text: string; provenance: { sessionId: string; msg: number } }>;
    };
    expect(out.decisions.length).toBeGreaterThanOrEqual(1);
    expect(out.decisions[0].provenance.msg).toBeGreaterThan(0);
  });

  // ══════════ 写域工具（D21）══════════

  it('save_note：写入结论笔记 → 可检索、决策句式入库', async () => {
    const note = (await call('save_note', {
      title: '会话接力 v0.1.0 发布结论',
      content: '决定采用 v0.1.0 作为首个公开发布版本，交接格式定为 hop/1.0。',
      tags: ['发布', '里程碑'],
    })) as { ok: boolean; sessionId: string };
    expect(note.ok).toBe(true);
    const search = (await call('search_sessions', { query: '里程碑 发布' })) as { hits: Array<{ sessionId: string }> };
    expect(search.hits.some((h) => h.sessionId === note.sessionId)).toBe(true);
    const decs = (await call('get_decisions', {})) as { decisions: Array<{ text: string }> };
    expect(decs.decisions.some((d) => d.text.includes('v0.1.0'))).toBe(true); // 笔记决策句式直接进决策库
  });

  it('annotate_session：标签增删 + 摘要写入并生效', async () => {
    const r = (await call('annotate_session', {
      session_id: 'snew', add_tags: ['重要'], summary: '数据库定 PostgreSQL 的会话',
    })) as { ok: boolean; userTags: string[]; userSummary?: string };
    expect(r.ok).toBe(true);
    expect(r.userTags).toContain('重要');
    expect(r.userSummary).toContain('PostgreSQL');
    const back = (await call('annotate_session', { session_id: 'snew', remove_tags: ['重要'] })) as { userTags: string[] };
    expect(back.userTags).not.toContain('重要');
  });

  it('link_sessions / get_linked_sessions：关联双向可查', async () => {
    const l = (await call('link_sessions', {
      session_id: 'snew', linked_ids: ['sauth'], kind: 'related',
    })) as { ok: boolean; linked: string[] };
    expect(l.ok).toBe(true);
    expect(l.linked).toHaveLength(1);
    const out = (await call('get_linked_sessions', { session_id: 'snew' })) as { count: number; links: Array<{ direction: string }> };
    expect(out.count).toBe(1);
    expect(out.links[0].direction).toBe('out');
    const inn = (await call('get_linked_sessions', { session_id: 'sauth' })) as { links: Array<{ direction: string }> };
    expect(inn.links.some((x) => x.direction === 'in')).toBe(true);
  });

  it('export_handoff → import_handoff（默认隔离）→ release_quarantine 全链路', async () => {
    const pkgPath = path.join(TMP, 'mcp-handoff.hop');
    const exp = (await call('export_handoff', { output: pkgPath, all: true })) as { ok: boolean; file: string; sessionCount: number };
    expect(exp.ok).toBe(true);
    expect(exp.sessionCount).toBeGreaterThanOrEqual(3);
    expect(fs.existsSync(pkgPath)).toBe(true);
    // 同项目重导入（隔离默认开）：同身份同指纹 → 跳过（幂等）
    const imp = (await call('import_handoff', { path: pkgPath })) as { ok: boolean; imported: number; skipped: number; quarantined: number };
    expect(imp.ok).toBe(true);
    // fixture 会话为原生捕获（content_hash 空）→ 重导自己的包按合并规则生成隔离副本（P35-C 文档化行为）
    expect(imp.imported).toBeGreaterThanOrEqual(3);
    expect(imp.quarantined).toBe(imp.imported);
    const rel = (await call('release_quarantine', { session_id_prefix: 'zzzz-none' })) as { released: number };
    expect(rel.released).toBe(0);
  });

  it('get_stats：统计与当前 scope', async () => {
    const out = (await call('get_stats', {})) as { sessions: Record<string, number>; scope: { mode: string } | null };
    expect(out.sessions.total).toBeGreaterThanOrEqual(3); // 写域测试会新增笔记/导入副本
    expect(out.scope?.mode).toBe('full');
  });

  // [staleness 1209] 记忆过期：新笔记声明"我取代旧笔记"之后，旧笔记从各检索出口默认消失
  it('[staleness 1209] save_note(supersedes)：旧笔记让位（search / list_sessions / get_decisions），include_superseded 可看并带 supersededBy', async () => {
    const old = (await call('save_note', { title: '集成分支状态：已推送，未建 PR', content: '决定先不建 PR，等 devbranch 合完再说。' })) as { sessionId: string };
    const neu = (await call('save_note', { title: '集成分支状态：已合并', content: '决定采用合并后的 devbranch 作为基线。', supersedes: old.sessionId })) as { ok: boolean; sessionId: string; superseded?: { sessionId: string } };
    expect(neu.ok).toBe(true);
    expect(neu.superseded?.sessionId).toBe(old.sessionId);

    const hidden = (await call('search_sessions', { query: 'devbranch', limit: 50 })) as { hits: Array<{ sessionId: string }> };
    expect(hidden.hits.some((h) => h.sessionId === old.sessionId)).toBe(false);
    expect(hidden.hits.some((h) => h.sessionId === neu.sessionId)).toBe(true);
    const shown = (await call('search_sessions', { query: 'devbranch', limit: 50, include_superseded: true })) as { hits: Array<{ sessionId: string; supersededBy?: { sessionId: string } }> };
    expect(shown.hits.find((h) => h.sessionId === old.sessionId)?.supersededBy?.sessionId).toBe(neu.sessionId);

    const list = (await call('list_sessions', { limit: 200 })) as { sessions: Array<{ sessionId: string }> };
    expect(list.sessions.some((s) => s.sessionId === old.sessionId)).toBe(false);
    const listAll = (await call('list_sessions', { limit: 200, include_superseded: true })) as { sessions: Array<{ sessionId: string; supersededBy?: unknown }> };
    expect(listAll.sessions.find((s) => s.sessionId === old.sessionId)?.supersededBy).toBeTruthy();

    const decs = (await call('get_decisions', { limit: 500 })) as { decisions: Array<{ provenance: { sessionId: string } }> };
    expect(decs.decisions.some((d) => d.provenance.sessionId === old.sessionId)).toBe(false);

    // 详情仍可直接取（顺着链接回看旧版本），但带着"已被谁取代"
    const detail = (await call('get_session_detail', { session_id: old.sessionId })) as { found: boolean; supersededBy?: { sessionId: string }; hint?: string };
    expect(detail.found).toBe(true);
    expect(detail.supersededBy?.sessionId).toBe(neu.sessionId);
    expect(detail.hint).toContain('取代');
  });

  it('[staleness 1209] supersedes 校验失败不落库并带回原因；被取代的笔记让位后未决问题与关联同样受约束', async () => {
    const before = (await call('get_stats', {})) as { sessions: { total: number } };
    const old = (await call('save_note', { title: '缓存选型待定', content: '缓存方案还没定，要不要下周再定？' })) as { sessionId: string };
    const neu = (await call('save_note', { title: '缓存选型已定', content: '决定采用 Caffeine 作为本地缓存。', supersedes: old.sessionId })) as { sessionId: string };
    // 只多出成功写入的两条
    const after = (await call('get_stats', {})) as { sessions: { total: number } };
    expect(after.sessions.total).toBe(before.sessions.total + 2);

    // 只能取代笔记
    const notNote = (await call('save_note', { title: '取代一个普通会话', content: '决定采用无效取代测试。', supersedes: 'snew' })) as { ok: boolean; reason?: string };
    expect(notNote.ok).toBe(false);
    expect(notNote.reason).toContain('笔记');
    // 已被取代的笔记不能再被取代一次：原因里指出当前版本
    const again = (await call('save_note', { title: '再取代一次', content: '决定采用重复取代测试。', supersedes: old.sessionId })) as { ok: boolean; reason?: string };
    expect(again.ok).toBe(false);
    expect(again.reason).toContain('已被「缓存选型已定」');
    // 已被取代的会话也不能再去取代别人
    const rej = (await call('link_sessions', { session_id: old.sessionId, linked_ids: ['sauth'], kind: 'supersedes' })) as { ok: boolean; linked: string[]; rejected: Array<{ id: string; reason: string }> };
    expect(rej.ok).toBe(false);
    expect(rej.linked).toEqual([]);
    expect(rej.rejected[0].reason).toContain('自身已被取代');
    const still = (await call('get_stats', {})) as { sessions: { total: number } };
    expect(still.sessions.total).toBe(after.sessions.total);

    // 未决问题：待定笔记的未决问题在列；被取代后，即使不限时间（max_age_days: 0）也不再出现
    const pending = (await call('save_note', { title: '消息队列选型待定', content: '消息队列还没定，要不要下周再定？' })) as { sessionId: string };
    const isListed = async () => ((await call('get_unresolved', { limit: 50, max_age_days: 0 })) as { unresolved: Array<{ provenance: { sessionId: string } }> })
      .unresolved.some((u) => u.provenance.sessionId === pending.sessionId);
    expect(await isListed()).toBe(true);
    const settled = (await call('save_note', { title: '消息队列选型已定', content: '决定采用 Redis Streams 作为消息队列，不再讨论。', supersedes: pending.sessionId })) as { ok: boolean };
    expect(settled.ok).toBe(true);
    expect(await isListed()).toBe(false);
  });
});
