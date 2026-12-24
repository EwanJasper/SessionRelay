// [staleness 1209] 记忆过期的回归锁：旧笔记写着的结论后来变了（分支合并了、方案换了），没人回去改旧笔记。
// 修法不是改写它（会话内容不可变），而是让新笔记声明"我取代它"（session_links kind='supersedes'），
// 各检索出口默认把被取代的旧笔记挡在外面；显式要看时带上"被谁取代"。
// 场景取自实测：项目 B 的集成分支 12-09 已合并（PR #25），记忆库里 5 条笔记仍写着"未推送/未建 PR"。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import {
  createDb, createNoteSession, listSessions, listDecisions, listUnresolved, supersededByMap,
  supersedeSession, checkSupersede, addSessionLink, getLinkedSessions, insertSession, insertMessage,
  confirmSession, refreshDecisionsIncremental, SupersedeError, NOT_SUPERSEDED_WHERE,
} from '../../src/store/db.js';
import { searchSessions } from '../../src/search-svc/engine.js';
import { fileHistory } from '../../src/search-svc/file-history.js';
import { suggestRelated } from '../../src/search-svc/related.js';
import { defaultConfig } from '../../src/shared/config.js';

const PID = 'proj-supersede';
const ROOT = os.tmpdir();
const cfg = defaultConfig();
let db: ReturnType<typeof createDb>;

beforeEach(() => { db = createDb(); });
afterEach(() => { db.close(); });

const note = (title: string, content: string, extra: { supersedes?: string; tags?: string[] } = {}) =>
  createNoteSession(db, { projectId: PID, title, content, ...extra });
const visibleIds = () => listSessions(db, { projectId: PID, limit: 100 }).map((s) => s.id);
const decisionOf = (id: string) => JSON.parse((db.prepare('SELECT decisions FROM sessions WHERE id = ?').get(id) as { decisions: string }).decisions) as Array<{ text: string; seq: number }>;

describe('[staleness 1209] 取代关系：旧笔记让位', () => {
  it('save_note(supersedes)：旧笔记从 列表 / 决策 / 未决 / 搜索 消失，并记着被谁取代', () => {
    const oldId = note('集成分支状态：已推送，未建 PR', '决定先不建 PR，等 devbranch 合完再说。迁移方案还没定，要不要下周再定？');
    const newId = note('集成分支状态：已合并', '决定采用合并后的 devbranch 作为后续基线。', { supersedes: oldId });

    expect(visibleIds()).toEqual([newId]);
    expect(listSessions(db, { projectId: PID, limit: 100, includeSuperseded: true }).map((s) => s.id).sort()).toEqual([oldId, newId].sort());
    expect(supersededByMap(db, [oldId, newId]).get(oldId)).toMatchObject({ sessionId: newId, title: '集成分支状态：已合并' });
    expect(supersededByMap(db, [newId]).has(newId)).toBe(false);

    // 旧笔记里的决策句、未决问题不再出现
    expect(listDecisions(db, PID).map((d) => d.sessionId)).not.toContain(oldId);
    expect(listDecisions(db, PID).map((d) => d.text).join('|')).not.toContain('先不建 PR');
    expect(listUnresolved(db, PID).map((u) => u.sessionId)).not.toContain(oldId);
    // 显式要看时仍拿得到
    expect(listDecisions(db, PID, { includeSuperseded: true }).map((d) => d.sessionId)).toContain(oldId);

    // 搜索：默认不带旧笔记；includeSuperseded（这里即 hideSuperseded:false）带出来
    const hidden = searchSessions(db, { project: PID, query: 'devbranch', limit: 10, hideSuperseded: true }).map((h) => h.sessionId);
    expect(hidden).toContain(newId);
    expect(hidden).not.toContain(oldId);
    expect(searchSessions(db, { project: PID, query: 'devbranch', limit: 10 }).map((h) => h.sessionId)).toContain(oldId);
  });

  it('校验：只能取代笔记、不能取代自己、一个笔记只被取代一次（重复同一条幂等）、不跨项目', () => {
    insertSession(db, { id: 'conv0000000000001', source: 'zcode', sourceSessionId: 'z1', projectId: PID, createdAt: new Date().toISOString(), title: '普通对话' });
    // 不是笔记
    expect(() => note('X', '决定采用无效取代测试甲', { supersedes: 'conv0000000000001' })).toThrow(SupersedeError);
    expect(() => note('X', '决定采用无效取代测试甲', { supersedes: 'conv0000000000001' })).toThrow(/只能取代笔记/);
    expect(() => note('X', '决定采用无效取代测试甲', { supersedes: 'no-such-id' })).toThrow(/未找到/);
    // 校验在写入之前：三次失败都没建出笔记
    expect(db.prepare("SELECT COUNT(*) n FROM sessions WHERE title = 'X'").get()).toEqual({ n: 0 });

    const a = note('A', '决定采用方案甲甲甲');
    const b = note('B', '决定采用方案乙乙乙', { supersedes: a });
    // a 已经被 b 取代：再来一条要取代 a 的，拒绝并指出当前版本
    expect(() => note('C', '决定采用方案丙丙丙', { supersedes: a })).toThrow(/已被「B」/);
    // 同一条关系重复建立是幂等的
    expect(supersedeSession(db, b, a)).toMatchObject({ ok: true });
    expect(db.prepare("SELECT COUNT(*) n FROM session_links WHERE kind = 'supersedes'").get()).toEqual({ n: 1 });
    // 自己取代自己
    expect(supersedeSession(db, a, a)).toMatchObject({ ok: false, reason: '会话不能取代自己' });
    expect(addSessionLink(db, a, a, 'supersedes')).toBe(0);
    // 不跨项目
    insertSession(db, { id: 'other000000000001', source: 'zcode', sourceSessionId: 'z9', projectId: 'proj-other', createdAt: new Date().toISOString(), title: '别的项目' });
    expect(checkSupersede(db, 'other000000000001', a)).toContain('不在同一项目');
  });

  it('链 A←B←C：A 和 B 都不列，A 的"当前版本"是 C', () => {
    const a = note('A', '决定采用方案甲甲甲');
    const b = note('B', '决定采用方案乙乙乙', { supersedes: a });
    const c = note('C', '决定采用方案丙丙丙', { supersedes: b });
    expect(visibleIds()).toEqual([c]);
    const m = supersededByMap(db, [a, b, c]);
    expect(m.get(a)!.sessionId).toBe(c);
    expect(m.get(b)!.sessionId).toBe(c);
    expect(m.has(c)).toBe(false);
    // 已被取代的会话不能再取代别的会话（否则"当前版本"有歧义）
    const d = note('D', '决定采用方案丁丁丁');
    expect(supersedeSession(db, b, d)).toMatchObject({ ok: false, reason: expect.stringContaining('自身已被取代') });
    // 关联可双向查（方向：新 → 旧）
    expect(getLinkedSessions(db, a).map((l) => `${l.direction}:${l.kind}`)).toEqual(['in:supersedes']);
    expect(getLinkedSessions(db, b).map((l) => l.kind)).toEqual(['supersedes', 'supersedes']);
  });

  it('撤销：删掉新笔记，旧笔记自动恢复可见（外键级联清掉取代关系）', () => {
    const oldId = note('旧', '决定采用方案戊戊戊');
    const newId = note('新', '决定采用方案己己己', { supersedes: oldId });
    expect(visibleIds()).toEqual([newId]);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(newId); // srelay forget 的核心步骤
    expect(visibleIds()).toEqual([oldId]);
    expect(getLinkedSessions(db, oldId)).toEqual([]);
    expect(listDecisions(db, PID).map((d) => d.sessionId)).toEqual([oldId]);
  });

  it('普通会话也能被取代（link_sessions 后端），同样过校验', () => {
    const now = new Date().toISOString();
    insertSession(db, { id: 'conv0000000000001', source: 'zcode', sourceSessionId: 'z1', projectId: PID, createdAt: now, title: '旧对话' });
    insertMessage(db, { sessionId: 'conv0000000000001', role: 'assistant', content: '决定采用 kuzuqi 作为缓存引擎', seqNum: 1, createdAt: now });
    confirmSession(db, 'conv0000000000001', now);
    expect(listDecisions(db, PID).map((d) => d.text).join('|')).toContain('kuzuqi');
    const n = note('新结论', '缓存引擎的结论已更新，以本条为准。');
    expect(supersedeSession(db, n, 'conv0000000000001')).toMatchObject({ ok: true });
    expect(listDecisions(db, PID).map((d) => d.sessionId)).not.toContain('conv0000000000001');
    expect(listDecisions(db, PID, { includeSuperseded: true }).map((d) => d.sessionId)).toContain('conv0000000000001');
    // 同一对重复提交：幂等
    expect(supersedeSession(db, n, 'conv0000000000001')).toMatchObject({ ok: true });
    // 过滤片段引用的是 sessions 别名 s
    expect(NOT_SUPERSEDED_WHERE.sql).toContain('sl.linked_session_id = s.id');
  });

  it('get_file_history 与 suggest_related 不再带出被取代的笔记', async () => {
    const oldId = note('旧笔记', '决定采用 app/src/Store.kt 里的分片做法。', { tags: ['存储'] });
    const peerId = note('同标签的现行笔记', '决定采用 WAL 日志模式。', { tags: ['存储'] });
    const newId = note('新笔记', '决定采用合并 WAL 后再收缩的做法。', { tags: ['存储'], supersedes: oldId });

    const fh = fileHistory(db, { root: ROOT, cfg, project: PID, filePath: 'Store.kt' });
    expect(fh.entries.map((e) => e.sessionId)).not.toContain(oldId);

    const { items } = await suggestRelated(db, cfg, { projectId: PID, anchorId: newId, limit: 5 });
    const ids = items.map((it) => it.sessionId);
    expect(ids).toContain(peerId); // 同标签的现行笔记照常推荐——证明过滤是有选择的，不是把推荐整个打空
    expect(ids).not.toContain(oldId);
  });
});

describe('[staleness 1209] 决策列 = 该会话最新的 N 条（全量提取与增量刷新同一口径）', () => {
  const SESSION = 'long0000000000001';
  const seed = () => {
    const at = new Date().toISOString();
    insertSession(db, { id: SESSION, source: 'zcode', sourceSessionId: 'z-long', projectId: PID, createdAt: at, title: '长活会话' });
    for (let i = 1; i <= 10; i++) insertMessage(db, { sessionId: SESSION, role: 'assistant', content: `决定采用第${i}步方案甲乙丙`, seqNum: i, createdAt: at });
    db.prepare('UPDATE sessions SET message_count = ? WHERE id = ?').run(10, SESSION);
    confirmSession(db, SESSION, at);
  };
  const append = (from: number, to: number) => {
    for (let i = from; i <= to; i++) insertMessage(db, { sessionId: SESSION, role: 'assistant', content: `决定采用第${i}步方案甲乙丙`, seqNum: i, createdAt: new Date().toISOString() });
  };
  const seqs = () => decisionOf(SESSION).map((d) => d.seq);

  it('增量追加超过上限后只留最新 10 条，且幂等', () => {
    seed();
    expect(seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    append(11, 16);
    expect(refreshDecisionsIncremental(db, SESSION)).toBe(true);
    expect(seqs()).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(refreshDecisionsIncremental(db, SESSION)).toBe(true); // 再跑一遍不重复、不丢
    expect(seqs()).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  });

  it('confirm（全量重算）不再把增量追加的决策冲掉', () => {
    seed();
    append(11, 16);
    refreshDecisionsIncremental(db, SESSION);
    // 此前：全量提取取最早的 10 条 → confirm 一次，后 6 条（恰恰是最新的结论）全丢，回到 1..10
    expect(confirmSession(db, SESSION, new Date().toISOString())).toBe(true);
    expect(seqs()).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    // 没有新决策消息时增量刷新不动决策列
    insertMessage(db, { sessionId: SESSION, role: 'assistant', content: '收到，继续。', seqNum: 17, createdAt: new Date().toISOString() });
    refreshDecisionsIncremental(db, SESSION);
    expect(seqs()).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  });
});
