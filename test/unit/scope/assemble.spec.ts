// [recall 1202] assembleScope：scope.json 的 full 只解除环境预设（A/B），不解除调用参数。
// 回归锁：此前 scope.json 一旦 full，list/search 的 since/until/source/tag/file/topic 全部静默失效
// （design-recall.md §3.1；方针 §6.4"调用参数只能互相收窄"）
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDb, insertSession, insertMessage, listSessions } from '../../../src/store/db.js';
import { searchSessions } from '../../../src/search-svc/engine.js';
import { defaultConfig, type RelayConfig } from '../../../src/shared/config.js';
import { assembleScope } from '../../../src/core/scope/assemble.js';
import { saveScopeFile, makeScopeFile, resetScopeFile } from '../../../src/core/scope/scopeFile.js';

const TMP = path.resolve('test/.tmp/assemble-scope');
const PROJECT = path.join(TMP, 'app');
const PID = 'p-assemble';
const NOW = new Date('2026-12-02T00:00:00Z');
const AUTO_SINCE = '2026-11-02T00:00:00.000Z'; // NOW - 30 天（auto_days 默认值）
const cfg: RelayConfig = { ...defaultConfig(), identity: { project_id: PID } };

beforeAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(PROJECT, '.sessionrelay'), { recursive: true });
});
afterAll(() => {
  resetScopeFile(PROJECT);
  fs.rmSync(TMP, { recursive: true, force: true });
});

function seed() {
  const db = createDb();
  insertSession(db, { id: 'zold000000000001', source: 'zcode', sourceSessionId: 'z-old', projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: '排队发送（8 月）' });
  insertMessage(db, { sessionId: 'zold000000000001', role: 'assistant', content: '排队发送卡滞的根因', seqNum: 1 });
  insertSession(db, { id: 'znew000000000001', source: 'zcode', sourceSessionId: 'z-new', projectId: PID, createdAt: '2026-12-01T08:00:00Z', title: '登录闪黑' });
  insertMessage(db, { sessionId: 'znew000000000001', role: 'assistant', content: '登录闪黑的根因', seqNum: 1 });
  insertSession(db, { id: 'cnew000000000001', source: 'claude-code', sourceSessionId: 'c-new', projectId: PID, createdAt: '2026-12-01T09:00:00Z', title: '排队发送（claude）' });
  insertMessage(db, { sessionId: 'cnew000000000001', role: 'assistant', content: '排队发送 卡滞', seqNum: 1 });
  insertSession(db, { id: 'note0000000000001', source: 'note', sourceSessionId: 'note-1', projectId: PID, createdAt: '2026-11-20T08:00:00Z', title: '排队发送笔记' });
  insertMessage(db, { sessionId: 'note0000000000001', role: 'user', content: '排队发送卡滞：根因与修法', seqNum: 1 });
  return db;
}

describe('assembleScope · scope.json = full 时的调用参数', () => {
  afterAll(() => { resetScopeFile(PROJECT); });
  beforeAll(() => { saveScopeFile(PROJECT, makeScopeFile({}, { full: true })); });

  it('full + call.sources：环境预设解除，调用参数保留并真实过滤', () => {
    const asm = assembleScope({ root: PROJECT, cfg, callPred: { sources: ['zcode'] }, includeAuto: true, now: NOW });
    expect(asm.escaped).toBe(true);
    expect(asm.where).not.toBeNull();
    expect(asm.where!.sql).toContain('s.source IN (?)');
    expect(asm.where!.params).toEqual(['zcode']); // 不混入 auto-scope 的时间参数
    const db = seed();
    const rows = listSessions(db, { projectId: PID, limit: 50, where: asm.where });
    expect(rows.map((r) => r.source).sort()).toEqual(['zcode', 'zcode']);
    db.close();
  });

  it('full + call.since：auto 30 天窗解除，但调用方自己给的时间窗生效', () => {
    const asm = assembleScope({ root: PROJECT, cfg, callPred: { since: '2026-11-01T00:00:00Z' }, includeAuto: true, now: NOW });
    expect(asm.where!.sql.match(/s\.created_at >= \?/g)).toHaveLength(1);
    expect(asm.where!.params).toEqual(['2026-11-01T00:00:00Z']);
    expect(asm.where!.params).not.toContain(AUTO_SINCE);
    const db = seed();
    const rows = listSessions(db, { projectId: PID, limit: 50, where: asm.where });
    expect(rows.map((r) => r.id).sort()).toEqual(['cnew000000000001', 'note0000000000001', 'znew000000000001']);
    db.close();
  });

  it('full + 无调用参数：仍是全库（逃生口本身不变）', () => {
    const asm = assembleScope({ root: PROJECT, cfg, includeAuto: true, now: NOW });
    expect(asm.escaped).toBe(true);
    expect(asm.where).toBeNull();
    expect(asm.auto).toBeNull();
  });

  it('调用谓词自己声明 mode:full → 整体放行（内部逃生口语义不变）', () => {
    const asm = assembleScope({ root: PROJECT, cfg, callPred: { mode: 'full', sources: ['zcode'] }, includeAuto: true, now: NOW });
    expect(asm.where).toBeNull();
  });

  it('搜索路径同样受限：full + sources=zcode 时笔记与 claude 会话不出现', () => {
    const asm = assembleScope({ root: PROJECT, cfg, callPred: { sources: ['zcode'] }, includeAuto: true, now: NOW });
    const db = seed();
    const scoped = searchSessions(db, { project: PID, query: '排队发送 卡滞', limit: 20, extraWhere: asm.where });
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((h) => h.sessionId.startsWith('z'))).toBe(true);
    const all = searchSessions(db, { project: PID, query: '排队发送 卡滞', limit: 20, extraWhere: assembleScope({ root: PROJECT, cfg, includeAuto: true, now: NOW }).where });
    expect(all.map((h) => h.sessionId)).toContain('note0000000000001');
    db.close();
  });

  it('CLI 路径（includeAuto=false）：full + tags 不被丢弃', () => {
    const asm = assembleScope({ root: PROJECT, cfg, callPred: { tags: ['share'] }, includeAuto: false });
    expect(asm.where?.sql).toContain('s.user_tags');
  });
});

describe('assembleScope · scope.json = predicate 时仍是交集', () => {
  beforeAll(() => { saveScopeFile(PROJECT, makeScopeFile({ sources: ['zcode', 'claude-code'] })); });
  afterAll(() => { resetScopeFile(PROJECT); });

  it('B ∩ call ∩ A 三段都在', () => {
    const asm = assembleScope({ root: PROJECT, cfg, callPred: { sources: ['zcode'] }, includeAuto: true, now: NOW });
    expect(asm.escaped).toBe(false);
    expect(asm.where!.sql).toContain('s.source IN (?)');
    expect(asm.where!.sql).toContain('s.created_at >= ?');
    expect(asm.where!.params).toContain(AUTO_SINCE);
  });
});
