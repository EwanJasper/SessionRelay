// [recall 1202] 会话 ↔ git 桥（docs/design-recall.md §5）：在临时目录 git init 造几个提交，
// 验证三档可信度、分叉只认分叉之后、文件提交史、超时保护、路径安全、入库记分支。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { createDb, insertSession, insertMessage, upsertSessionToolFiles, listSessions } from '../../src/store/db.js';
import { sessionCommits, fileCommits, repoInfo, currentBranch, resetGitCache, gitFailureReason } from '../../src/core/git/bridge.js';
import { sessionCode, commitsForFile } from '../../src/search-svc/file-history.js';
import { defaultConfig, type RelayConfig } from '../../src/shared/config.js';
import { runSync } from '../../src/capture/sync.js';
import { resetConn } from '../../src/adapters/zcode/index.js';
import { projectIdOf } from '../../src/shared/paths.js';

const TMP = path.resolve('test/.tmp/gitbridge');
const REPO = path.join(TMP, 'repo');
const NOW = Date.now();
const H = 3_600_000;
const D = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();

const git = (args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd: REPO, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

function commit(msg: string, atMs: number, files: Record<string, string>): string {
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(REPO, f)), { recursive: true });
    fs.writeFileSync(path.join(REPO, f), c);
  }
  git(['add', '-A', '--', '.']);
  const date = iso(atMs);
  git(['commit', '-m', msg, '--date', date], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(['rev-parse', '--short=7', 'HEAD']).trim();
}

/** test/.tmp 本身在本仓库里：造"非 git 目录"时要挡住 git 往上找（GIT_CEILING_DIRECTORIES） */
async function withNoRepoLookup<T>(run: () => Promise<T>): Promise<T> {
  const prev = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.resolve('test/.tmp');
  try { return await run(); } finally {
    if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = prev;
  }
}

const C: Record<string, string> = {};
const cfg: RelayConfig = { ...defaultConfig(), identity: { project_id: 'p' } };

beforeAll(() => {
  for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch { /* retry */ } }
  fs.mkdirSync(REPO, { recursive: true });
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(['config', 'user.name', 'srelay-test']);
  git(['config', 'user.email', 'srelay@test.local']);
  git(['config', 'commit.gpgsign', 'false']);
  C.c1 = commit('c1 改 a', NOW - 3 * D, { 'app/a.kt': 'a1' });
  git(['checkout', '-q', '-b', 'feature/x']);
  C.c2 = commit('c2 再改 a，加 b', NOW - 2 * D, { 'app/a.kt': 'a2', 'app/b.kt': 'b' });
  C.c3 = commit('c3 文档', NOW - 2 * D + H, { 'docs/x.md': 'x' });
  git(['checkout', '-q', 'main']);
  C.c4 = commit('c4 新文件 c', NOW - D, { 'app/c.kt': 'c' });
  git(['merge', '-q', '--no-ff', 'feature/x', '-m', 'merge feature/x'], { GIT_COMMITTER_DATE: iso(NOW - D + 30 * 60_000), GIT_AUTHOR_DATE: iso(NOW - D + 30 * 60_000) });
  C.c5 = commit('c5 zzz', NOW - 5 * H, { 'app/zzz.kt': 'z' });
  C.c6 = commit('c6 短横线开头的文件名', NOW - 4 * H, { '-weird.kt': 'w' });
});
afterAll(() => {
  resetConn();
  resetGitCache();
  for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch { /* retry */ } }
});

/** 直插 relay 库：一个对话会话 + 一个分叉副本（复制来的消息时间早于分叉时刻） */
function seed(): ReturnType<typeof createDb> {
  const db = createDb();
  const forkAt = NOW - 2 * D + 2 * H;
  insertSession(db, { id: 'gggg0000000000001', source: 'zcode', sourceSessionId: 'g1', projectId: 'p', createdAt: iso(NOW - 3 * D - 10 * 60_000), title: '主对话' });
  db.prepare("UPDATE sessions SET last_event_at = ?, session_kind = 'interactive' WHERE id = 'gggg0000000000001'").run(iso(NOW - H));
  insertMessage(db, { sessionId: 'gggg0000000000001', role: 'user', content: `先把 ${C.c2} 这个提交回滚一下再说`, seqNum: 1, createdAt: iso(NOW - 3 * D) });
  // c6 的提交号只出现在注入的 git 状态快照里（ZCode 把它存成 user 消息，开头是这句），不算这个会话提到的
  insertMessage(db, { sessionId: 'gggg0000000000001', role: 'user', content: `As you answer the user's questions, you can use the following context:\n# gitStatus\nRecent commits:\n${C.c6} c6 短横线开头的文件名`, seqNum: 3, createdAt: iso(NOW - 3 * H) });
  insertMessage(db, { sessionId: 'gggg0000000000001', role: 'assistant', content: `好，${C.c4} 也要一起看。颜色码 #deadbeef 不算提交`, seqNum: 2, createdAt: iso(NOW - 2 * H) });
  upsertSessionToolFiles(db, 'gggg0000000000001', [{ path: 'app/a.kt', op: 'edit', seqNum: 2 }], REPO);

  insertSession(db, { id: 'gggg0000000000002', source: 'zcode', sourceSessionId: 'g2', projectId: 'p', createdAt: iso(forkAt), title: '分叉副本' });
  db.prepare("UPDATE sessions SET last_event_at = ?, session_kind = 'fork', parent_session_id = 'gggg0000000000001' WHERE id = 'gggg0000000000002'").run(iso(NOW - 30 * 60_000));
  // 复制来的消息（时间早于分叉）提到了 c2 和 c4；分叉之后自己的消息没提任何提交
  insertMessage(db, { sessionId: 'gggg0000000000002', role: 'user', content: `先把 ${C.c2} 这个提交回滚一下再说；另外 ${C.c4} 也看一下`, seqNum: 1, createdAt: iso(NOW - 3 * D) });
  insertMessage(db, { sessionId: 'gggg0000000000002', role: 'assistant', content: '分叉后继续：只改了样式', seqNum: 2, createdAt: iso(NOW - 40 * 60_000) });
  upsertSessionToolFiles(db, 'gggg0000000000002', [{ path: 'app/a.kt', op: 'edit', seqNum: 1 }], REPO);
  return db;
}

const S1 = { id: 'gggg0000000000001', created_at: iso(NOW - 3 * D - 10 * 60_000), last_event_at: iso(NOW - H), session_kind: 'interactive' };
const S2 = { id: 'gggg0000000000002', created_at: iso(NOW - 2 * D + 2 * H), last_event_at: iso(NOW - 30 * 60_000), session_kind: 'fork' };

describe('git 桥 · 仓库信息与分支', () => {
  it('G0 repoInfo：仓库根、项目根前缀；非 git 目录 → null；currentBranch', async () => {
    resetGitCache();
    expect(await repoInfo(REPO)).toEqual({ toplevel: REPO.replace(/\\/g, '/'), prefix: '' });
    // 项目根是仓库子目录：toplevel 是仓库根，prefix 是相对仓库根的前缀
    const sub = path.join(REPO, 'app');
    expect(await repoInfo(sub)).toEqual({ toplevel: REPO.replace(/\\/g, '/'), prefix: 'app' });
    const plain = await withNoRepoLookup(async () => repoInfo(path.join(TMP, 'plain')));
    expect(plain).toBeNull();
    expect(await currentBranch(REPO)).toBe('main');
  });
});

describe('git 桥 · 会话时间窗内的提交（三档可信度）', () => {
  let db: ReturnType<typeof createDb>;
  beforeAll(() => { db = seed(); });
  afterAll(() => { db.close(); });

  it('G1 mentioned（提交号在对话里出现）> files（改了会话动过的文件）> window（只在时间窗内）；merge 提交不算', async () => {
    const r = await sessionCommits(db, REPO, S1);
    expect(r.available).toBe(true);
    if (!r.available) return;
    const by = new Map(r.commits.map((c) => [c.hash, c]));
    expect(r.total).toBe(6); // c1 c2 c3 c4 c5 c6；merge 被 --no-merges 排除
    expect(r.counts).toEqual({ mentioned: 2, files: 1, window: 3 });
    expect(by.get(C.c2)!.confidence).toBe('mentioned');
    expect(by.get(C.c4)!.confidence).toBe('mentioned'); // 8 位写法也对得上（这里用 7 位）
    expect(by.get(C.c1)!.confidence).toBe('files');
    expect(by.get(C.c1)!.files).toEqual(['app/a.kt']);
    expect(by.get(C.c3)!.confidence).toBe('window');
    expect(by.get(C.c5)!.confidence).toBe('window');
    expect(by.get(C.c6)!.confidence).toBe('window'); // 只在注入的 git 快照里出现 → 不算 mentioned
    // 排序：mentioned → files → window，各按时间倒序（c4 比 c2 新）
    expect(r.commits.map((c) => c.hash)).toEqual([C.c4, C.c2, C.c1, C.c6, C.c5, C.c3]);
    expect(r.truncated).toBe(false);
    // 分支：c4 只在 main 上；它后面还有 merge、c5、c6，所以离 main 顶端 3 代
    expect(by.get(C.c4)!.branch).toBe('main');
    expect(by.get(C.c4)!.branchOffset).toBe(3);
    expect(by.get(C.c6)!.branchOffset).toBe(0);
    expect(by.get(C.c3)!.subject).toBe('c3 文档'); // 中文标题不乱码
  });

  it('G2 默认最多 10 条，truncated + counts 说明被截掉的是什么', async () => {
    const r = await sessionCommits(db, REPO, S1, { limit: 3 });
    if (!r.available) throw new Error('expected available');
    expect(r.commits).toHaveLength(3);
    expect(r.truncated).toBe(true);
    expect(r.total).toBe(6);
    expect(r.counts).toEqual({ mentioned: 2, files: 1, window: 3 });
    expect(r.window.until > S1.last_event_at).toBe(true); // 末尾留了余量
  });

  it('G3 分叉会话只认"分叉之后"：复制来的消息里提到的提交不算 mentioned；时间窗从分叉时刻起', async () => {
    const r = await sessionCommits(db, REPO, S2);
    if (!r.available) throw new Error('expected available');
    // 窗口 [分叉时刻, 末尾+1h]：c3（分叉前）不在；c4 在窗内但它只在复制来的消息里被提到 → window
    const hashes = r.commits.map((c) => c.hash);
    expect(hashes).toEqual([C.c6, C.c5, C.c4]);
    expect(r.counts).toEqual({ mentioned: 0, files: 0, window: 3 });
    // 同一个库、非分叉的父会话：c2 是 mentioned（对照）
    const p = await sessionCommits(db, REPO, S1);
    if (!p.available) throw new Error('expected available');
    expect(p.commits.find((c) => c.hash === C.c2)!.confidence).toBe('mentioned');
  });

  it('G4 sessionCode：文件（改过在前）+ 提交；git 关闭时 commits.available=false 但文件照给', async () => {
    const s = listSessions(db, { projectId: 'p' }).find((x) => x.id === S1.id)!;
    const code = await sessionCode(db, REPO, cfg, { ...s, git_branch: 'feature/codex-share-iteration' });
    expect(code.branch).toBe('feature/codex-share-iteration');
    expect(code.files).toEqual([{ path: 'app/a.kt', access: 'edit', aroundMsg: 2 }]);
    expect(code.commits.available).toBe(true);
    const off = await sessionCode(db, REPO, { ...cfg, git: { enabled: false } }, { ...s, git_branch: null });
    expect(off.commits).toEqual({ available: false, reason: expect.stringContaining('已关闭') });
    expect(off.files).toHaveLength(1);
    // 非 git 目录：reason 说明原因，不抛错
    const none = await withNoRepoLookup(() => sessionCommits(db, path.join(TMP, 'plain'), S1));
    expect(none.available).toBe(false);
    if (!none.available) expect(none.reason).toContain('不是 git 仓库');
  });
});

describe('git 桥 · 文件提交史', () => {
  it('F1 某文件最近 N 次提交；绝对路径也行；不在仓库里 → available:false', async () => {
    const r = await fileCommits(REPO, 'app/a.kt', 10);
    if (!r.available) throw new Error('expected available');
    expect(r.commits.map((c) => c.hash)).toEqual([C.c2, C.c1]);
    expect(r.commits[0].files).toEqual(['app/a.kt']); // 只列这个文件（同一提交里的 b.kt 不混进来）
    expect(r.commits[0].branch).not.toBeNull();
    const abs = await fileCommits(REPO, path.join(REPO, 'app', 'a.kt'), 10);
    expect(abs.available && abs.commits.map((c) => c.hash)).toEqual([C.c2, C.c1]);
    const out = await fileCommits(REPO, path.join(TMP, 'outside.kt'), 10);
    expect(out).toEqual({ available: false, reason: '文件不在仓库里' });
    // 项目根是仓库子目录：相对路径自动补前缀
    const sub = await fileCommits(path.join(REPO, 'app'), 'a.kt', 10);
    expect(sub.available && sub.commits.map((c) => c.hash)).toEqual([C.c2, C.c1]);
  });

  it('F2 以短横线开头的文件名不会被 git 当成选项', async () => {
    const r = await fileCommits(REPO, '-weird.kt', 10);
    if (!r.available) throw new Error('expected available');
    expect(r.commits.map((c) => c.hash)).toEqual([C.c6]);
    expect(r.commits[0].files).toEqual(['-weird.kt']);
  });

  it('F3 commitsForFile：git 关闭 → available:false', async () => {
    const r = await commitsForFile(REPO, { ...cfg, git: { enabled: false } }, 'app/a.kt');
    expect(r.available).toBe(false);
  });
});

describe('git 桥 · 超时保护', () => {
  it('T1 git 超时 / 缺失：返回 available:false + 原因，不抛错、不挂住', async () => {
    expect(gitFailureReason({ killed: true, signal: 'SIGTERM' })).toContain('超时');
    expect(gitFailureReason({ code: 'ENOENT' })).toContain('PATH');
    expect(gitFailureReason(new Error('fatal: bad revision\nline2'))).toBe('git 调用失败：fatal: bad revision');
    // 真 git 在快速机器上可能不到 1ms 就结束。固定仓库探测结果，只让 log 走真实的慢子进程。
    const prev = process.env.SRELAY_GIT_TIMEOUT_MS;
    const db = createDb();
    process.env.SRELAY_GIT_TIMEOUT_MS = '500';
    vi.resetModules();
    vi.doMock('node:child_process', async (importOriginal) => {
      const native = await importOriginal<typeof import('node:child_process')>();
      return {
        ...native,
        execFile(file: string, args: string[], options: import('node:child_process').ExecFileOptionsWithStringEncoding,
          callback: (error: Error | null, stdout: string) => void) {
          if (file === 'git' && args[0] === 'rev-parse') return callback(null, REPO);
          if (file === 'git' && args.includes('log')) {
            return native.execFile(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], options, callback);
          }
          return native.execFile(file, args, options, callback);
        },
      };
    });
    try {
      const mod = await import('../../src/core/git/bridge.js');
      const t0 = Date.now();
      const r = await mod.sessionCommits(db, REPO, S1);
      expect(r).toMatchObject({ available: false, reason: 'git 超时（0.5s）' });
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      db.close();
      vi.doUnmock('node:child_process');
      if (prev === undefined) delete process.env.SRELAY_GIT_TIMEOUT_MS; else process.env.SRELAY_GIT_TIMEOUT_MS = prev;
      vi.resetModules();
    }
  });
});

describe('git 桥 · 入库记分支', () => {
  const ZDB = path.join(TMP, 'zc', 'db.sqlite');
  it('B1 新会话第一次入库记当前分支；之后同步不改；git 关闭时不记', async () => {
    fs.mkdirSync(path.join(REPO, '.sessionrelay'), { recursive: true });
    fs.mkdirSync(path.dirname(ZDB), { recursive: true });
    const z = new Database(ZDB);
    z.exec(`
      CREATE TABLE session (id text primary key, project_id text, directory text not null, title text not null,
                            time_created integer not null, time_updated integer not null);
      CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null, data text not null, sequence integer);
      CREATE TABLE part (id text primary key, message_id text not null, session_id text not null,
                         time_created integer, time_updated integer, data text not null, sequence integer);
    `);
    const addSource = (id: string, title: string) => {
      const z2 = new Database(ZDB);
      z2.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run(id, 'p', REPO, title, NOW - 1000, NOW - 1000);
      z2.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(`${id}_m1`, id, NOW - 1000, JSON.stringify({ role: 'user' }), 1);
      z2.prepare('INSERT INTO part VALUES (?,?,?,?,?,?,?)').run(`${id}_p1`, `${id}_m1`, id, 1, 1, JSON.stringify({ type: 'text', text: '你好' }), 0);
      z2.close();
    };
    addSource('g_new', '新会话');
    z.close();
    const withGit: RelayConfig = { ...cfg, capture: { ...cfg.capture, sources: ['zcode'], zcode_db_path: ZDB } };
    const db = createDb();
    await runSync({ projectRoot: REPO, config: withGit, db });
    const row = db.prepare("SELECT git_branch FROM sessions WHERE source_session_id = 'g_new'").get() as { git_branch: string | null };
    expect(row.git_branch).toBe('main');
    // git 关闭：不问 git，之后新入库的会话分支留空
    addSource('g_off', '关闭 git 时的会话');
    await runSync({ projectRoot: REPO, config: { ...withGit, git: { enabled: false } }, db });
    const off = db.prepare("SELECT git_branch FROM sessions WHERE source_session_id = 'g_off'").get() as { git_branch: string | null };
    expect(off.git_branch).toBeNull();
    // 已入库的会话：切到别的分支再同步，分支不被改写
    git(['checkout', '-q', '-b', 'other']);
    await runSync({ projectRoot: REPO, config: withGit, db });
    const still = db.prepare("SELECT git_branch FROM sessions WHERE source_session_id = 'g_new'").get() as { git_branch: string | null };
    expect(still.git_branch).toBe('main');
    db.close();
    expect(projectIdOf(REPO)).toBeTruthy();
  });
});
