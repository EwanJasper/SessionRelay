// [recall 1202] 谱系折叠（docs/design-recall.md §3.2）：zcode parent_id/task_type → 入库 → 检索折并
// 背景：fork / selection_side_chat 把父会话历史整份复制，子代理 / 工作流子会话挂在父对话下。
// 不读 parent_id 时副本被当成全新会话，同一句话在结果里出现 5-8 遍。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runSync } from '../../src/capture/sync.js';
import { discover, resetConn } from '../../src/adapters/zcode/index.js';
import { createDb, insertSession, insertMessage, listDecisions, listSessions } from '../../src/store/db.js';
import { sessionIdOf } from '../../src/shared/paths.js';
import { searchSessions } from '../../src/search-svc/engine.js';
import { loadLineage, projectLineageRoots, ALSO_IN_CAP } from '../../src/search-svc/lineage.js';
import { suggestRelated } from '../../src/search-svc/related.js';
import { defaultConfig, type RelayConfig } from '../../src/shared/config.js';
import { projectIdOf } from '../../src/shared/paths.js';

const TMP = path.resolve('test/.tmp/lineage');
const PROJECT = path.join(TMP, 'myapp');
const PID = projectIdOf(PROJECT);

beforeAll(() => {
  for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch { /* retry */ } }
  fs.mkdirSync(path.join(PROJECT, '.sessionrelay'), { recursive: true });
});
afterAll(() => {
  resetConn(); // 释放假库连接（Windows 下否则删不掉文件）
  for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch { /* retry */ } }
});

/** 造一个 ZCode 形状的库；withLineage=false 模拟没有 parent_id/task_type 的旧库 */
function buildFakeZcodeDb(file: string, withLineage: boolean): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const z = new Database(file);
  z.exec(`
    CREATE TABLE session (id text primary key, project_id text, directory text not null, title text not null,
                          time_created integer not null, time_updated integer not null
                          ${withLineage ? ', parent_id text, task_type text' : ''});
    CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null, data text not null, sequence integer);
    CREATE TABLE part (id text primary key, message_id text not null, session_id text not null,
                       time_created integer, time_updated integer, data text not null, sequence integer);
  `);
  const T0 = 1787800000000;
  const insS = z.prepare(`INSERT INTO session VALUES (?,?,?,?,?,?${withLineage ? ',?,?' : ''})`);
  const insM = z.prepare('INSERT INTO message VALUES (?,?,?,?,?)');
  const insP = z.prepare('INSERT INTO part VALUES (?,?,?,?,?,?,?)');
  let seq = 0;
  const session = (id: string, title: string, parent: string | null, taskType: string | null, texts: string[]) => {
    insS.run(id, 'proj_x', PROJECT, title, T0, T0 + 1000, ...(withLineage ? [parent, taskType] : []));
    for (const [i, t] of texts.entries()) {
      const mid = `${id}_m${i}`;
      insM.run(mid, id, T0 + ++seq, JSON.stringify({ role: i % 2 === 0 ? 'user' : 'assistant', time: { created: 1 } }), seq);
      insP.run(`${mid}_p0`, mid, id, 1, 1, JSON.stringify({ type: 'text', text: t }), 0);
    }
  };
  session('sess_root', '登录闪黑排查', null, 'interactive', ['登录闪黑怎么排查', '登录闪黑的根因在启动页，修复完成']);
  session('sess_fork', '登录闪黑排查', 'sess_root', 'fork', ['登录闪黑怎么排查', '登录闪黑的根因在启动页，修复完成', '分叉后继续：补了回归测试']);
  session('sess_side', 'Selection side chat 登录', 'sess_root', 'selection_side_chat', ['登录闪黑怎么排查', '旁支追问']);
  session('sess_sub', '调研：登录链路', 'sess_root', 'subagent_child', ['调研了登录链路，登录闪黑与启动页有关']);
  session('sess_wf', 'workflow subagent 施工', 'sess_root', 'workflow_child', ['登录闪黑 施工日志']);
  session('sess_other', '数据库选型', null, 'interactive', ['数据库选 PostgreSQL']);
  z.close();
}

const cfg = (zcodeDb: string): RelayConfig => ({
  ...defaultConfig(),
  capture: { ...defaultConfig().capture, sources: ['zcode'], zcode_db_path: zcodeDb },
  identity: { project_id: PID },
});

describe('谱系 · 适配器与入库', () => {
  it('discover 读出 parent_id / task_type；workflow_child 标 origin=workflow', () => {
    const file = path.join(TMP, 'zc-new', 'db.sqlite');
    buildFakeZcodeDb(file, true);
    const bySid = new Map(discover(PROJECT, file).map((d) => [d.sourceSessionId, d]));
    expect(bySid.get('sess_root')!.lineage).toEqual({ parentSourceSessionId: null, kind: 'interactive' });
    expect(bySid.get('sess_fork')!.lineage).toEqual({ parentSourceSessionId: 'sess_root', kind: 'fork' });
    expect(bySid.get('sess_sub')!.lineage).toEqual({ parentSourceSessionId: 'sess_root', kind: 'subagent_child' });
    expect(bySid.get('sess_wf')!.originHint).toBe('workflow');
    expect(bySid.get('sess_root')!.originHint).toBeUndefined();
  });

  it('旧库（无谱系两列）：discover 不报错、不带 lineage；入库后谱系为空', async () => {
    const file = path.join(TMP, 'zc-old', 'db.sqlite');
    buildFakeZcodeDb(file, false);
    const ds = discover(PROJECT, file);
    expect(ds.length).toBe(6);
    expect(ds.every((d) => d.lineage === undefined)).toBe(true);
    const db = createDb();
    await runSync({ projectRoot: PROJECT, config: cfg(file), db });
    const rows = listSessions(db, { projectId: PID, limit: 50 });
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.parent_session_id == null && r.session_kind == null)).toBe(true);
    db.close();
  });

  it('入库写 parent_session_id（父会话的本库 id）与 session_kind', async () => {
    const file = path.join(TMP, 'zc-new', 'db.sqlite');
    const db = createDb();
    await runSync({ projectRoot: PROJECT, config: cfg(file), db });
    const bySid = new Map(listSessions(db, { projectId: PID, limit: 50 }).map((r) => [r.source_session_id, r]));
    expect(bySid.get('sess_root')!.parent_session_id).toBeNull();
    expect(bySid.get('sess_root')!.session_kind).toBe('interactive');
    expect(bySid.get('sess_fork')!.parent_session_id).toBe(sessionIdOf('zcode', 'sess_root'));
    expect(bySid.get('sess_fork')!.session_kind).toBe('fork');
    expect(bySid.get('sess_fork')!.origin).toBe('auto');
    expect(bySid.get('sess_wf')!.origin).toBe('workflow');
    expect(bySid.get('sess_wf')!.session_kind).toBe('workflow_child');
    // 再跑一轮幂等，谱系不被抹掉
    await runSync({ projectRoot: PROJECT, config: cfg(file), db });
    expect(listSessions(db, { projectId: PID, limit: 50 }).find((r) => r.source_session_id === 'sess_fork')!.parent_session_id)
      .toBe(sessionIdOf('zcode', 'sess_root'));
    db.close();
  });
});

/** 直接在 relay 库里造谱系（不经适配器），专测折叠规则 */
function seedFamily(): DB {
  const db = createDb();
  const add = (id: string, kind: string | null, parent: string | null, text: string, lastEventAt: string) => {
    insertSession(db, { id, source: 'zcode', sourceSessionId: `s-${id}`, projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: `会话 ${id}`, state: 'confirmed' });
    insertMessage(db, { sessionId: id, role: 'assistant', content: text, seqNum: 1 });
    db.prepare('UPDATE sessions SET session_kind = ?, parent_session_id = ?, last_event_at = ? WHERE id = ?').run(kind, parent, lastEventAt, id);
  };
  const ROOT = 'root0000000000001';
  add(ROOT, 'interactive', null, '排队发送卡滞的根因', '2026-08-20T10:00:00Z');
  add('fork0000000000001', 'fork', ROOT, '排队发送卡滞的根因', '2026-08-23T10:00:00Z'); // 1 条，但最近活跃
  add('fork0000000000002', 'fork', ROOT, '排队发送卡滞的根因', '2026-08-22T10:00:00Z'); // 5 条 → 最完整的副本
  insertMessage(db, { sessionId: 'fork0000000000002', role: 'user', content: '补充一', seqNum: 2 });
  insertMessage(db, { sessionId: 'fork0000000000002', role: 'user', content: '补充二', seqNum: 3 });
  insertMessage(db, { sessionId: 'fork0000000000002', role: 'user', content: '补充三', seqNum: 4 });
  insertMessage(db, { sessionId: 'fork0000000000002', role: 'user', content: '补充四', seqNum: 5 });
  add('sub00000000000001', 'subagent_child', ROOT, '调研报告：排队发送卡滞', '2026-08-21T11:00:00Z');
  add('wf00000000000001', 'workflow_child', ROOT, '排队发送卡滞 施工', '2026-08-21T12:00:00Z');
  add('note0000000000001', null, null, '排队发送卡滞：根因与修法', '2026-08-23T10:00:00Z');
  db.prepare("UPDATE sessions SET source = 'note', origin = 'manual' WHERE id = 'note0000000000001'").run();
  add('other000000000001', 'interactive', null, '数据库选型', '2026-08-24T10:00:00Z');
  // 入库链路靠 bumpMessageCount 维护 message_count；直接造数时按实际消息数补上
  db.prepare('UPDATE sessions SET message_count = (SELECT COUNT(*) FROM messages m WHERE m.session_id = sessions.id)').run();
  return db;
}

describe('谱系 · 决策去重', () => {
  it('同一决策文本在父会话和分叉副本里各有一份 → 只留最早一条', () => {
    const db = createDb();
    const add = (id: string, text: string, at: string) => {
      insertSession(db, { id, source: 'zcode', sourceSessionId: `d-${id}`, projectId: PID, createdAt: at, state: 'confirmed' });
      insertMessage(db, { sessionId: id, role: 'assistant', content: '占位', seqNum: 1 });
      db.prepare('UPDATE sessions SET decisions = ? WHERE id = ?').run(JSON.stringify([{ text, seq: 1, at }]), id);
    };
    add('dec0000000000001', '决定用 JWT 做认证', '2026-08-20T08:00:00Z');
    add('dec0000000000002', '决定用 JWT 做认证', '2026-08-21T08:00:00Z'); // 分叉副本里的同一条
    add('dec0000000000003', '决定用 Redis 做缓存', '2026-08-22T08:00:00Z');
    const all = listDecisions(db, PID);
    expect(all.map((d) => d.text)).toEqual(['决定用 JWT 做认证', '决定用 Redis 做缓存']);
    expect(all[0].sessionId).toBe('dec0000000000001');
    expect(listDecisions(db, PID, { since: '2026-08-21T00:00:00Z' }).map((d) => d.text)).toEqual(['决定用 Redis 做缓存']);
    db.close();
  });
});

describe('谱系 · 检索折叠', () => {
  const FAMILY = ['root0000000000001', 'fork0000000000001', 'fork0000000000002', 'sub00000000000001', 'wf00000000000001'];

  it('一族命中合成一条：正式对话当主条目，分叉/子会话挂 alsoIn；笔记与无关会话不受影响', () => {
    const db = seedFamily();
    const hits = searchSessions(db, { project: PID, query: '排队发送卡滞', limit: 20 });
    expect(hits.map((h) => h.sessionId).sort()).toEqual(['note0000000000001', 'root0000000000001']);
    const main = hits.find((h) => h.sessionId === 'root0000000000001')!;
    expect(main.alsoIn!.map((m) => m.kind).sort()).toEqual(['fork', 'fork', 'subagent_child', 'workflow_child']);
    expect(main.alsoIn!.every((m) => m.title && m.messageCount >= 1 && m.lastEventAt)).toBe(true);
    expect(main.alsoInTruncated).toBeUndefined();
    expect(hits.find((h) => h.sessionId === 'note0000000000001')!.alsoIn).toBeUndefined();
    // 折并前这一族有 5 个会话命中（副本 + 子会话），现在只占一个名额
    expect(1 + main.alsoIn!.length).toBe(5);
    db.close();
  });

  it('只有分叉副本命中时：取消息最多的副本当主条目', () => {
    const db = seedFamily();
    // 根因这句在 root 与两个 fork 里都有 → 主条目是正式对话本体（interactive 最优先）
    const withRoot = searchSessions(db, { project: PID, query: '"排队发送卡滞的根因"', limit: 20 });
    expect(withRoot[0].sessionId).toBe('root0000000000001');
    // 只命中分叉独有的内容时不产生 alsoIn（单条命中原样返回）
    const only = searchSessions(db, { project: PID, query: '补充四', limit: 20 });
    expect(only.map((h) => h.sessionId)).toEqual(['fork0000000000002']);
    expect(only[0].alsoIn).toBeUndefined();
    // 去掉正式对话后：两个 fork 都命中 → 消息多的（fork…002，5 条）当主条目；
    // fork…001 反而最近活跃——证明主条目是按"最完整"而不是按"最新"选的
    db.prepare("DELETE FROM sessions WHERE id = 'root0000000000001'").run();
    const forks = searchSessions(db, { project: PID, query: '"排队发送卡滞的根因"', limit: 20 });
    expect(forks.map((h) => h.sessionId)).toEqual(['fork0000000000002']);
    expect(forks[0].alsoIn!.map((m) => m.sessionId)).toEqual(['fork0000000000001']);
    db.close();
  });

  it('limit 语义：折并后一族只占一个名额，别的会话进得来', () => {
    const db = seedFamily();
    // 两个词没有任何会话同时覆盖 → 走 OR 兜底；折并前前几名全是 root 一族的副本
    const hits = searchSessions(db, { project: PID, query: '排队发送 选型', limit: 2 });
    expect(hits).toHaveLength(2);
    expect(hits.some((h) => !FAMILY.includes(h.sessionId))).toBe(true);
    db.close();
  });

  it('alsoIn 上限 8，超出标 alsoInTruncated', () => {
    const db = createDb();
    insertSession(db, { id: 'root0000000000009', source: 'zcode', sourceSessionId: 'r', projectId: PID, createdAt: '2026-08-20T08:00:00Z', state: 'confirmed' });
    insertMessage(db, { sessionId: 'root0000000000009', role: 'assistant', content: '共享话题甲', seqNum: 1 });
    const ids: string[] = [];
    for (let i = 0; i < ALSO_IN_CAP + 3; i++) {
      const id = `chil${String(i).padStart(10, '0')}`;
      ids.push(id);
      insertSession(db, { id, source: 'zcode', sourceSessionId: `c${i}`, projectId: PID, createdAt: '2026-08-21T08:00:00Z', state: 'confirmed' });
      insertMessage(db, { sessionId: id, role: 'assistant', content: '共享话题甲', seqNum: 1 });
      db.prepare("UPDATE sessions SET session_kind = 'workflow_child', parent_session_id = 'root0000000000009' WHERE id = ?").run(id);
    }
    const hits = searchSessions(db, { project: PID, query: '共享话题甲', limit: 20 });
    expect(hits).toHaveLength(1);
    expect(hits[0].sessionId).toBe('root0000000000009');
    expect(hits[0].alsoIn).toHaveLength(ALSO_IN_CAP);
    expect(hits[0].alsoInTruncated).toBe(true);
    expect(ids.slice(0, ALSO_IN_CAP)).toEqual(hits[0].alsoIn!.map((m) => m.sessionId));
    db.close();
  });

  it('父行不在库里：兄弟仍归一组；环状脏数据不死循环', () => {
    const db = createDb();
    insertSession(db, { id: 'sib1000000000001', source: 'zcode', sourceSessionId: 's1', projectId: PID, createdAt: '2026-08-20T08:00:00Z', state: 'confirmed' });
    insertSession(db, { id: 'sib2000000000001', source: 'zcode', sourceSessionId: 's2', projectId: PID, createdAt: '2026-08-20T08:00:00Z', state: 'confirmed' });
    insertMessage(db, { sessionId: 'sib1000000000001', role: 'assistant', content: '孤儿兄弟', seqNum: 1 });
    insertMessage(db, { sessionId: 'sib2000000000001', role: 'assistant', content: '孤儿兄弟', seqNum: 1 });
    db.prepare("UPDATE sessions SET parent_session_id = 'missing-parent' WHERE id LIKE 'sib%'").run();
    const hits = searchSessions(db, { project: PID, query: '孤儿兄弟', limit: 20 });
    expect(hits).toHaveLength(1);
    expect(hits[0].alsoIn).toHaveLength(1);

    insertSession(db, { id: 'cyc1000000000001', source: 'zcode', sourceSessionId: 'k1', projectId: PID, createdAt: '2026-08-20T08:00:00Z', state: 'confirmed' });
    insertSession(db, { id: 'cyc2000000000001', source: 'zcode', sourceSessionId: 'k2', projectId: PID, createdAt: '2026-08-20T08:00:00Z', state: 'confirmed' });
    insertMessage(db, { sessionId: 'cyc1000000000001', role: 'assistant', content: '互相指父', seqNum: 1 });
    insertMessage(db, { sessionId: 'cyc2000000000001', role: 'assistant', content: '互相指父', seqNum: 1 });
    db.prepare("UPDATE sessions SET parent_session_id = 'cyc2000000000001' WHERE id = 'cyc1000000000001'").run();
    db.prepare("UPDATE sessions SET parent_session_id = 'cyc1000000000001' WHERE id = 'cyc2000000000001'").run();
    const lin = loadLineage(db, ['cyc1000000000001', 'cyc2000000000001']);
    expect(lin.size).toBe(2); // 返回即未死循环
    expect(searchSessions(db, { project: PID, query: '互相指父', limit: 20 }).length).toBe(2);
    db.close();
  });

  it('suggest_related：自家谱系不算相关', async () => {
    const db = seedFamily();
    // root 与 sub、other 共享话题 auth；sub 是自家子会话 → 只应推荐 other
    for (const id of ['root0000000000001', 'sub00000000000001', 'other000000000001']) {
      db.prepare("UPDATE sessions SET topics = '[\"auth\"]' WHERE id = ?").run(id);
    }
    const roots = projectLineageRoots(db, PID);
    expect(roots.get('fork0000000000001')).toBe('root0000000000001');
    expect(roots.get('wf00000000000001')).toBe('root0000000000001');
    const { items } = await suggestRelated(db, defaultConfig(), { projectId: PID, anchorId: 'root0000000000001', limit: 5 });
    // 自家 4 个成员一个都不该出现；共享话题的 other 应该在
    expect(items.filter((i) => FAMILY.includes(i.sessionId))).toHaveLength(0);
    expect(items.map((i) => i.sessionId)).toContain('other000000000001');
    db.close();
  });
});
