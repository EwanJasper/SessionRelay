// [recall 1202] 注入消息不参与提取与语义向量（design-recall §3.3）。
// 背景：ZCode 把 <total_tokens> / TodoWrite 提醒 / <task-notification> / 技能清单当成 user 角色消息存进会话中段，
// 实测一个 223 会话的项目里有 4000+ 条——topics 被 if / tool / working 淹没，files 被技能路径占满，向量被带偏。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDb, upsertCapturedSession, refreshExtraction, insertSession, insertMessage, confirmSession, getSessionFull } from '../../src/store/db.js';
import { digestSemantic, semanticSearch, resetSemanticCaches } from '../../src/search-svc/semantic.js';
import { defaultConfig, saveConfig, type RelayConfig } from '../../src/shared/config.js';
import { projectIdOf } from '../../src/shared/paths.js';

const TMP = path.resolve('test/.tmp/injected');
const PROJECT = path.join(TMP, 'app');
const PID = projectIdOf(PROJECT);

afterAll(() => {
  delete process.env.SRELAY_SEMANTIC_FAKE;
  resetSemanticCaches();
  for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch { /* retry */ } }
});

const INJECTED = [
  '<total_tokens>{"total_tokens":4321,"working":true}</total_tokens>',
  "The TodoWrite tool hasn't been used recently. Consider using the TodoWrite tool to track progress. todo list pending completed",
  'The following skills are available for use with the Skill tool:\n- agent-producer: C:\\Users\\developer\\.zcode\\skills\\agent-producer\\SKILL.md\n- api-to-apipost: C:\\Users\\developer\\.zcode\\skills\\api-to-apipost\\SKILL.md',
  '<task-notification>\n<status>completed</status>\n</task-notification>',
];

function seed(sessionId: string): void {
  insertSession(db, { id: sessionId, source: 'zcode', sourceSessionId: `s-${sessionId}`, projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: '登录闪黑排查' });
  insertMessage(db, { sessionId, role: 'user', content: '登录闪黑的根因是什么', seqNum: 1 });
  for (let i = 0; i < 40; i++) insertMessage(db, { sessionId, role: 'user', content: INJECTED[i % INJECTED.length], seqNum: 2 + i });
  insertMessage(db, { sessionId, role: 'assistant', content: '根因在启动页，修复完成', seqNum: 42 });
  db.prepare('UPDATE sessions SET message_count = 42 WHERE id = ?').run(sessionId);
}

let db = createDb();
const cfgWith = (semantic?: RelayConfig['semantic']): RelayConfig => {
  const cfg = defaultConfig();
  cfg.identity.project_id = PID;
  if (semantic) cfg.semantic = semantic;
  fs.mkdirSync(path.join(PROJECT, '.sessionrelay'), { recursive: true });
  saveConfig(PROJECT, cfg);
  return cfg;
};

describe('注入消息 · 提取', () => {
  it('confirmSession 提取出的 topics / files 不含注入内容', () => {
    seed('inj00000000000001');
    confirmSession(db, 'inj00000000000001', '2026-08-20T09:00:00Z');
    const full = getSessionFull(db, 'inj00000000000001')!;
    const topics = full.topics.join(' ').toLowerCase();
    expect(topics).toContain('登录');
    expect(topics).not.toMatch(/total_tokens|todowrite|working|skills/);
    expect(full.files.some((f) => f.includes('.zcode/skills'))).toBe(false);
    expect(full.decisions.map((d) => d.text).join(' ')).not.toMatch(/total_tokens|TodoWrite/);
  });
});

describe('注入消息 · 语义向量输入', () => {
  it('digest 跳过注入消息：40 条注入挡在前面，向量仍代表真实对话', async () => {
    process.env.SRELAY_SEMANTIC_FAKE = '1';
    const cfg = cfgWith({ enabled: true, model: 'fake-ci', threshold: 0.4 });
    resetSemanticCaches();
    try {
      const { embedded } = await digestSemantic(db, cfg, { projectId: PID, limit: 10 });
      expect(embedded).toBe(1);
      const hits = await semanticSearch(db, cfg, '登录闪黑排查\n登录闪黑的根因是什么 根因在启动页，修复完成', { project: PID, threshold: 0.9 });
      expect(hits!.map((h) => h.sessionId)).toEqual(['inj00000000000001']);
    } finally { resetSemanticCaches(); }
    db.close();
  });
});

it('新旧 Hook 都保留原文并退出全文索引，开场不展示子会话', async () => {
  const { buildSessionStartContext } = await import('../../src/core/hook/context.js');
  const store = createDb();
  try {
    const now = new Date().toISOString();
    const content = 'SessionStart hook additional context: hooknoise';
    const { id } = upsertCapturedSession(store, { source: 'zcode', sourceSessionId: 'hookchild', projectId: PID,
      createdAt: now, lastEventAt: now, sourceFile: 'fixture', title: '子代理检查', sessionKind: 'subagent_child' });
    insertMessage(store, { sessionId: id, role: 'user', content, seqNum: 0 });
    const count = () => store.prepare("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH 'hooknoise'").pluck().get();
    expect(count()).toBe(0);
    store.prepare("UPDATE messages SET search_text='hooknoise'").run();
    expect(count()).toBe(1);
    refreshExtraction(store, id, { cleanIndex: true });
    expect(count()).toBe(0);
    expect(store.prepare('SELECT content FROM messages').pluck().get()).toBe(content);
    expect(buildSessionStartContext(store, PID)).toBeNull();
  } finally { store.close(); }
});
