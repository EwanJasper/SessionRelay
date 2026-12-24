// [hook 1202] hook-context 集成测试（design-recall §10）：
// 笔记命中 → additionalContext 指针（且不泄凭据本体）；无命中 / 坏输入 / 非项目目录 → 静默无输出
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDb, createNoteSession, refreshExtraction, type DB } from '../../src/store/db.js';
import { dbFile } from '../../src/shared/paths.js';
import { makeProject, runCli } from '../forget/helpers.js';
import { cmdHookContext } from '../../src/cli/hook-context.js';
import { buildPromptContext } from '../../src/core/hook/context.js';

const TMP = path.resolve('test/.tmp/hookctx');
const PROJECT = path.join(TMP, 'myapp');

let root = '';
let pid = '';
let noteId = '';
let fileNoteId = '';

beforeAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  const p = makeProject(PROJECT);
  root = p.root;
  pid = p.pid;
  const db: DB = createDb(dbFile(root));
  // 密钥安全基调：凭据写在笔记正文里，指针绝不能把它带出去
  noteId = createNoteSession(db, {
    projectId: pid, root,
    title: 'Plane（dev-plane.example.org）只读工单做法',
    content: '用 https://dev-plane.example.org 的 API，凭据 sk-secret-xxx 放 Bearer 头；DEVICE 单先 GET /workspaces 再按 project 过滤。',
  });
  fileNoteId = createNoteSession(db, {
    projectId: pid, root,
    title: 'Store 分片落盘的踩坑结论',
    content: '改 app/src/main/kotlin/Store.kt 时先合并 WAL 再收缩，否则 300MB 库越滚越大。',
  });
  db.close();
});

afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const lastOut = (cap: { out: string[] }): { additionalContext: string } | null => {
  if (cap.out.length === 0) return null;
  expect(cap.out).toHaveLength(1);
  return JSON.parse(cap.out[0]);
};

describe('[hook 1202] hook-context 端到端', () => {
  it('链接+工单号 → 命中笔记，指针含标题和 id，凭据本体绝不外泄', async () => {
    const { cap } = await runCli(() => cmdHookContext({
      event: 'prompt',
      text: '分析一下 https://dev-plane.example.org/browse/DEVICE-56 这个链接',
      cwdOverride: root,
    }));
    const out = lastOut(cap);
    expect(out).not.toBeNull();
    expect(out!.additionalContext).toContain('只读工单做法');
    expect(out!.additionalContext).toContain(noteId);
    expect(out!.additionalContext).toContain('get_session_detail');
    expect(out!.additionalContext).toContain('save_note');
    expect(out!.additionalContext).not.toContain('sk-secret-xxx');
    expect(out!.additionalContext).not.toContain('Bearer'); // 不输出内容摘要，只有指针
  });

  it('文件路径 → 命中提过该文件的笔记', async () => {
    const { cap } = await runCli(() => cmdHookContext({
      event: 'prompt',
      text: '把 app/src/main/kotlin/Store.kt 的保存逻辑改一下',
      cwdOverride: root,
    }));
    const out = lastOut(cap);
    expect(out).not.toBeNull();
    expect(out!.additionalContext).toContain('Store 分片落盘');
    expect(out!.additionalContext).toContain(fileNoteId);
  });

  it('无实体 / 未命中 → 静默（stdout 为空）', async () => {
    const a = await runCli(() => cmdHookContext({ event: 'prompt', text: '把这个功能的逻辑再讲一遍', cwdOverride: root }));
    expect(a.cap.out).toHaveLength(0);
    const b = await runCli(() => cmdHookContext({ event: 'prompt', text: '看看 https://totally-unknown-domain.example.com/x', cwdOverride: root }));
    expect(b.cap.out).toHaveLength(0); // 沾边兜底命中（com* 沾到 commit 等）被覆盖度下限挡住
  });

  it('坏输入不炸：非 JSON / 非项目目录都静默 exit 0', async () => {
    const a = await runCli(() => cmdHookContext({ payloadJson: 'not json', cwdOverride: root }));
    expect(a.exitCode).toBeNull();
    expect(a.cap.out).toHaveLength(0);
    const b = await runCli(() => cmdHookContext({ event: 'prompt', text: '分析 https://dev-plane.example.org/x', cwdOverride: path.join(TMP, 'nowhere') }));
    expect(b.exitCode).toBeNull();
    expect(b.cap.out).toHaveLength(0);
  });

  it('session-start → 开场简报；空项目 → 静默', async () => {
    const { cap } = await runCli(() => cmdHookContext({ event: 'session-start', cwdOverride: root }));
    const out = lastOut(cap);
    expect(out).not.toBeNull();
    expect(out!.additionalContext).toContain('记忆库·开场');
    expect(out!.additionalContext).toContain('最近在做');
    expect(out!.additionalContext).toContain('search_sessions');
    const empty = makeProject(path.join(TMP, 'fresh'));
    const e = await runCli(() => cmdHookContext({ event: 'session-start', cwdOverride: empty.root }));
    expect(e.cap.out).toHaveLength(0);
  });

  it('buildPromptContext：无实体直接返回 null（根本不碰 db）', () => {
    // db 传 null：若实现先查库后抽实体，这里会以 TypeError 失败——正好守住"快速短路"的顺序
    expect(buildPromptContext(null as never, pid, '随便聊聊')).toBeNull();
  });

  // [staleness 1209] 简报是给读的人判断"这条记忆还作数吗"用的：每条带日期，陈旧的状态类记录标 ⚠，被取代的不出现。
  // 此前："最近结论"没有日期、"…"是无条件拼的；20 天前的"未建 PR"和今天写的长得一模一样。
  it('[staleness 1209] session-start 简报：带日期、不无故加省略号、陈旧的状态类记录标 ⚠、被取代的笔记让位', async () => {
    const db = createDb(dbFile(root));
    // 20 天前的状态类笔记："未建 PR"——后来其实合并了
    const staleId = createNoteSession(db, { projectId: pid, root, title: '集成分支状态：已推送，未建 PR', content: '决定先不建 PR，等对方合完再说。' });
    const old = new Date(Date.now() - 20 * 86_400_000);
    const oldIso = old.toISOString();
    db.prepare('UPDATE sessions SET created_at = ?, last_event_at = ? WHERE id = ?').run(oldIso, oldIso, staleId);
    db.prepare('UPDATE messages SET created_at = ? WHERE session_id = ?').run(oldIso, staleId);
    // 决策里的时间是提取时从消息带出来的：回填消息时间后重提取一次（真实会话的提取本就发生在消息之后）
    refreshExtraction(db, staleId, { root });
    createNoteSession(db, { projectId: pid, root, title: '本周在做登录改造', content: '登录改造进行中，决定采用短信验证码登录。' });
    db.close();
    const oldMd = `${String(old.getMonth() + 1).padStart(2, '0')}-${String(old.getDate()).padStart(2, '0')}`;
    const brief = async () => lastOut((await runCli(() => cmdHookContext({ event: 'session-start', cwdOverride: root }))).cap)!.additionalContext;

    const first = await brief();
    // 结论带日期 + 出处；"…"只在真被截断时出现（这条没到 36 字，不该有省略号）
    expect(first).toContain(`「决定先不建 PR，等对方合完再说」(${oldMd}(20天前) ${staleId.slice(0, 8)}) ⚠`);
    expect(first).toMatch(/「决定采用短信验证码登录」\(\d{2}-\d{2}\(今天\) [0-9a-z]{8}\)/);
    expect(first).not.toContain('验证码登录…');
    // 陈旧的状态类记录：标 ⚠ + 提示以现状为准 + 接到"更新记忆"的动作上
    expect(first).toContain('以仓库与系统现状为准');
    expect(first).toContain('save_note(supersedes=');
    expect(first).toContain('近 14 天未决问题');

    // 新笔记取代旧笔记之后：旧笔记的标题、决策都不再出现，并说明有笔记被取代了
    const db2 = createDb(dbFile(root));
    createNoteSession(db2, { projectId: pid, root, title: '集成分支状态：已合并', content: '决定采用合并后的 dev 分支作为基线。' , supersedes: staleId });
    db2.close();
    const second = await brief();
    expect(second).not.toContain('未建 PR');
    expect(second).not.toContain('决定先不建 PR');
    expect(second).toContain('决定采用合并后的 dev 分支作为基线');
    expect(second).toContain('1 条已被取代');
  });

  it('[staleness 1209] prompt 指针带日期；被取代的笔记不再浮现，由新笔记顶上', async () => {
    const today = new Date();
    const md = `${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const ctxOf = async (text: string) =>
      lastOut((await runCli(() => cmdHookContext({ event: 'prompt', text, cwdOverride: root }))).cap)?.additionalContext ?? '';
    const prompt = '分析一下 https://dev-plane.example.org/browse/DEVICE-56 这个链接';
    expect(await ctxOf(prompt)).toContain(` · ${md}(今天) · 因`);
    const db = createDb(dbFile(root));
    createNoteSession(db, {
      projectId: pid, root, supersedes: noteId,
      title: 'Plane 工单访问做法 v2',
      content: '用 https://dev-plane.example.org 的新版 API，凭据走环境变量；工单仍按 DEVICE 前缀查。',
    });
    db.close();
    const after = await ctxOf(prompt);
    expect(after).not.toContain('只读工单做法');
    expect(after).toContain('工单访问做法 v2');
  });
});
