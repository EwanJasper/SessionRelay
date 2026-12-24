// [recall 1202] 结构化文件索引 session_files（docs/design-recall.md §4）：
// 工具调用里的文件 → kind=tool（改过/读过）；正文提及 → kind=mention；get_file_history / srelay history 查它。
// 背景：此前"涉及哪些文件"只能靠正则从聊天文字里猜，agent 实际改了什么文件根本没入库。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runSync } from '../../src/capture/sync.js';
import { resetConn } from '../../src/adapters/zcode/index.js';
import { createDb, openExisting, insertSession, insertMessage, insertImportedSession, refreshExtraction, createNoteSession,
         upsertSessionToolFiles, replaceSessionMentionFiles, querySessionFiles, listSessions, type DB } from '../../src/store/db.js';
import { sessionIdOf, dbFile, projectIdOf } from '../../src/shared/paths.js';
import { fileHistory } from '../../src/search-svc/file-history.js';
import { saveScopeFile, makeScopeFile, resetScopeFile } from '../../src/core/scope/scopeFile.js';
import { defaultConfig, type RelayConfig } from '../../src/shared/config.js';
import { makeProject, runCli } from '../forget/helpers.js';

const TMP = path.resolve('test/.tmp/sfiles');
const PROJECT = path.join(TMP, 'myapp');
const PID = projectIdOf(PROJECT);
const ZDB = path.join(TMP, 'zc', 'db.sqlite');
const STORE = 'app/src/main/kotlin/Store.kt';
// 一天前：落在 scope 的 30 天环境预设窗口内（更早的会话默认被裁掉），又避开"空正文 10 分钟宽限"
const T0 = Date.now() - 86_400_000;

const cfg: RelayConfig = {
  ...defaultConfig(),
  capture: { ...defaultConfig().capture, sources: ['zcode'], zcode_db_path: ZDB },
  identity: { project_id: PID },
};

const win = (rel: string) => path.join(PROJECT, ...rel.split('/')); // 工具入参是 Windows 绝对路径（反斜杠）

/** 往源库追加一条"带 Edit 调用"的消息（模拟会话继续） */
function appendEdit(sess: string, rel: string): number {
  const z = new Database(ZDB);
  const seq = (z.prepare('SELECT MAX(sequence) m FROM message WHERE session_id = ?').get(sess) as { m: number }).m + 1;
  const mid = `${sess}_m${seq}`;
  z.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(mid, sess, T0 + seq, JSON.stringify({ role: 'assistant' }), seq);
  z.prepare('INSERT INTO part VALUES (?,?,?,?,?,?,?)').run(`${mid}_t9`, mid, sess, 1, 1, JSON.stringify({ type: 'tool', tool: 'Edit', state: { status: 'completed', input: { file_path: win(rel) } } }), 1);
  z.close();
  return seq;
}

/** 造 ZCode 形状的源库：消息 + 文本 part + 工具调用 part */
/** 源库里几条关键消息的序号（message.sequence；本库 messages.seq_num 与之一致） */
const src = { editSeq: 0, readerReadSeq: 0 };

function buildSource(): void {
  fs.mkdirSync(path.dirname(ZDB), { recursive: true });
  const z = new Database(ZDB);
  z.exec(`
    CREATE TABLE session (id text primary key, project_id text, directory text not null, title text not null,
                          time_created integer not null, time_updated integer not null, parent_id text, task_type text);
    CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null, data text not null, sequence integer);
    CREATE TABLE part (id text primary key, message_id text not null, session_id text not null,
                       time_created integer, time_updated integer, data text not null, sequence integer);
  `);
  const insS = z.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?)');
  const insM = z.prepare('INSERT INTO message VALUES (?,?,?,?,?)');
  const insP = z.prepare('INSERT INTO part VALUES (?,?,?,?,?,?,?)');
  let seq = 0;
  let pid = 0;
  const msg = (sess: string, role: 'user' | 'assistant', text: string | null): number => {
    const mid = `${sess}_m${++seq}`;
    insM.run(mid, sess, T0 + seq, JSON.stringify({ role }), seq);
    if (text !== null) insP.run(`${mid}_p${++pid}`, mid, sess, 1, 1, JSON.stringify({ type: 'text', text }), 0);
    return seq;
  };
  const tool = (sess: string, mseq: number, name: string, input: Record<string, unknown>) => {
    insP.run(`${sess}_t${++pid}`, `${sess}_m${mseq}`, sess, 1, 1, JSON.stringify({ type: 'tool', callID: `c${pid}`, tool: name, state: { status: 'completed', input, output: '…几十 KB 的工具输出…' } }), 1);
  };
  const rootHistory = (sess: string) => {
    msg(sess, 'user', '把 Store.kt 的保存逻辑改一下');                                              // seq 1
    const m1 = msg(sess, 'assistant', '我来看看');                                                   // seq 2
    tool(sess, m1, 'Read', { file_path: win('app/build.gradle') });
    tool(sess, m1, 'Bash', { command: `sed -i s/a/b/ ${win('app/secret.kt')}` });                   // Bash 里改的文件拿不到（已知局限）
    tool(sess, m1, 'Read', { file_path: 'C:/Users/x/.zcode/skills/graphify/SKILL.md' });           // agent 自己的技能文件：噪声
    const m2 = msg(sess, 'assistant', null);                                                         // 只有工具调用、没有正文
    if (sess === 'sess_root') src.editSeq = m2;
    tool(sess, m2, 'Edit', { file_path: win(STORE), old_string: 'a', new_string: 'b' });
    msg(sess, 'assistant', '改好了，顺便看了 app/build.gradle，旧文档 docs/old/removed.md 可以删');   // seq 4
  };
  insS.run('sess_root', 'p', PROJECT, '改保存逻辑', T0, T0 + 1000, null, 'interactive');
  rootHistory('sess_root');
  insS.run('sess_fork', 'p', PROJECT, '改保存逻辑', T0, T0 + 1000, 'sess_root', 'fork');
  rootHistory('sess_fork'); // 分叉：父会话历史（含工具调用记录）整份复制
  msg('sess_fork', 'assistant', '分叉后继续：补了回归测试');
  insS.run('sess_reader', 'p', PROJECT, '看 Store', T0, T0 + 2000, null, 'interactive');
  msg('sess_reader', 'user', '看一下 Store.kt');
  const r2 = msg('sess_reader', 'assistant', '看完了');
  src.readerReadSeq = r2;
  tool('sess_reader', r2, 'Read', { file_path: win(STORE) });
  insS.run('sess_other', 'p', PROJECT, '问 Store', T0, T0 + 3000, null, 'interactive');
  msg('sess_other', 'user', 'Store.kt 里有 bug 吗');
  msg('sess_other', 'assistant', '没有');
  z.close();
}

const filesOf = (db: DB, sid: string) => (db.prepare('SELECT kind, op, path, first_seq, file_exists FROM session_files WHERE session_id = ? ORDER BY kind, path').all(sid) as Array<Record<string, unknown>>);

describe('session_files · 适配器读工具调用 → 入库 → 文件讨论史', () => {
  let db: DB;
  let noteId = '';
  const rootId = sessionIdOf('zcode', 'sess_root');
  const forkId = sessionIdOf('zcode', 'sess_fork');
  const readerId = sessionIdOf('zcode', 'sess_reader');
  const otherId = sessionIdOf('zcode', 'sess_other');

  beforeAll(() => {
    for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch { /* retry */ } }
    fs.mkdirSync(path.join(PROJECT, '.sessionrelay'), { recursive: true });
    for (const rel of [STORE, 'app/build.gradle']) {
      fs.mkdirSync(path.dirname(path.join(PROJECT, rel)), { recursive: true });
      fs.writeFileSync(path.join(PROJECT, rel), 'x');
    }
    buildSource();
  });
  afterAll(() => {
    resetConn();
    for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch { /* retry */ } }
  });

  it('F1 工具调用里的文件入 session_files：绝对路径转项目内相对路径、改过/读过分开、Bash 与技能文件不入', async () => {
    db = createDb(dbFile(PROJECT));
    await runSync({ projectRoot: PROJECT, config: cfg, db });
    expect(filesOf(db, rootId).filter((r) => r.kind === 'tool')).toEqual([
      { kind: 'tool', op: 'read', path: 'app/build.gradle', first_seq: 2, file_exists: 1 },
      { kind: 'tool', op: 'edit', path: STORE, first_seq: src.editSeq, file_exists: 1 },
    ]);
    // 只有工具调用、没有正文的消息不进 messages，但它的序号照记（跳转现场用）
    expect((db.prepare('SELECT COUNT(*) n FROM messages WHERE session_id = ?').get(rootId) as { n: number }).n).toBe(3);
    expect(filesOf(db, readerId)).toEqual([{ kind: 'tool', op: 'read', path: STORE, first_seq: src.readerReadSeq, file_exists: 1 }]);
    expect(filesOf(db, otherId)).toEqual([]);
    // 分叉副本的工具记录同样入库（读取时折叠）
    expect(filesOf(db, forkId).some((r) => r.op === 'edit')).toBe(true);
  });

  it('F2 提取写 mention 行：正文提到的文件入索引，标注此刻是否还在；笔记同路', () => {
    refreshExtraction(db, rootId, { root: PROJECT });
    const mention = filesOf(db, rootId).filter((r) => r.kind === 'mention') as Array<{ path: string; file_exists: number | null }>;
    expect(mention.map((r) => r.path).sort()).toEqual(['Store.kt', 'app/build.gradle', 'docs/old/removed.md'].sort());
    expect(mention.find((r) => r.path === 'docs/old/removed.md')!.file_exists).toBe(0); // 已删文件照记，只标注不丢弃
    expect(mention.find((r) => r.path === 'app/build.gradle')!.file_exists).toBe(1);
    // 再提取一次是整体替换，不累加
    refreshExtraction(db, rootId, { root: PROJECT });
    expect(filesOf(db, rootId).filter((r) => r.kind === 'mention')).toHaveLength(3);
    // 没给 root：判断不了在不在（null）
    refreshExtraction(db, otherId);
    expect(filesOf(db, otherId)).toEqual([{ kind: 'mention', op: null, path: 'Store.kt', first_seq: null, file_exists: null }]);

    createNoteSession(db, { projectId: PID, title: 'Store 保存逻辑结论', content: 'Store.kt 的保存逻辑已改为事务写入，见 app/src/main/kotlin/Store.kt；旧文档 docs/old/removed.md 已删', tags: ['store'], root: PROJECT });
    noteId = listSessions(db, { projectId: PID, limit: 50 }).find((s) => s.source === 'note')!.id;
    const rows = filesOf(db, noteId) as Array<{ path: string; file_exists: number | null }>;
    expect(rows.find((r) => r.path === STORE)!.file_exists).toBe(1);
    expect(rows.find((r) => r.path === 'docs/old/removed.md')!.file_exists).toBe(0);
  });

  it('H1 传全路径：改过 > 读过 > 提到；分叉副本折并；aroundMsg 是工具调用的消息序号', () => {
    const r = fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: STORE });
    expect(r.query).toEqual({ path: STORE, basename: 'Store.kt', byBasename: false });
    expect(r.total).toBe(4); // root / fork / reader / note
    const ids = r.entries.map((e) => e.sessionId);
    expect(ids[0]).toBe(rootId);
    expect(ids).toEqual([rootId, readerId, noteId]);
    expect(ids).not.toContain(otherId); // 只提到了光文件名，不算这个路径
    const top = r.entries[0];
    expect(top.access).toBe('edit');
    expect(top.aroundMsg).toBe(src.editSeq);
    expect(top.fileExists).toBe(true);
    expect(top.alsoIn?.map((m) => m.sessionId)).toEqual([forkId]);
    expect(r.entries[1].access).toBe('read');
    expect(r.entries[2].access).toBe('mention');
    // 绝对路径、反斜杠也能查
    expect(fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: win(STORE) }).entries).toHaveLength(3);
  });

  it('H2 光文件名：按 basename 匹配，只写文件名的正文也算；同名不同目录标 matchedPath；受 limit 约束', () => {
    // 另一个会话改了测试目录下的同名文件
    insertSession(db, { id: 'tttt0000000000001', source: 'zcode', sourceSessionId: 't1', projectId: PID, createdAt: new Date(T0 + 5000).toISOString(), title: '测试替身' });
    upsertSessionToolFiles(db, 'tttt0000000000001', [{ path: 'app/src/test/kotlin/Store.kt', op: 'edit', seqNum: 4 }], PROJECT);
    const r = fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: ' Store.kt ' });
    expect(r.query.byBasename).toBe(true);
    const byId = new Map(r.entries.map((e) => [e.sessionId, e]));
    expect(byId.get(rootId)!.access).toBe('edit');
    expect(byId.get(readerId)!.access).toBe('read');
    expect(byId.get(otherId)!.access).toBe('mention');
    expect(byId.get(noteId)!.access).toBe('mention');
    expect(byId.get('tttt0000000000001')!.matchedPath).toBe('app/src/test/kotlin/Store.kt');
    expect(r.entries.length).toBe(5); // root(含 fork) / reader / note / other / 测试替身
    expect(fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: 'Store.kt', limit: 2 }).entries).toHaveLength(2);
    // 全路径查法不会把别的目录的同名文件带出来
    expect(fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: STORE }).entries.some((e) => e.sessionId === 'tttt0000000000001')).toBe(false);
  });

  it('H3 受 scope 约束：scope.json 只留 note 时，其它会话不出现', () => {
    saveScopeFile(PROJECT, makeScopeFile({ sources: ['note'] }));
    try {
      expect(fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: 'Store.kt' }).entries.map((e) => e.sessionId)).toEqual([noteId]);
    } finally {
      resetScopeFile(PROJECT);
    }
    expect(fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: 'Store.kt' }).entries.length).toBeGreaterThan(1);
  });

  it('F3 增量游标 toolRowid：第二轮只读新来的工具调用；读过之后改过 → 升级为 edit、排到最前', async () => {
    const newSeq = appendEdit('sess_reader', STORE);
    await runSync({ projectRoot: PROJECT, config: cfg, db });
    expect(filesOf(db, readerId)).toEqual([{ kind: 'tool', op: 'edit', path: STORE, first_seq: newSeq, file_exists: 1 }]);
    // 再跑一轮：不重复、不改
    await runSync({ projectRoot: PROJECT, config: cfg, db });
    expect(filesOf(db, readerId)).toHaveLength(1);
    const r = fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: STORE });
    expect(r.entries[0].sessionId).toBe(readerId); // 同为改过：最近活跃的在前
    expect(r.entries[1].sessionId).toBe(rootId);
  });

  it('H4 会话删掉后索引随之消失（外键级联）', () => {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(otherId);
    expect(filesOf(db, otherId)).toEqual([]);
    expect(fileHistory(db, { root: PROJECT, cfg, project: PID, filePath: 'Store.kt' }).entries.some((e) => e.sessionId === otherId)).toBe(false);
    db.close();
  });
});

describe('session_files · 存储规则', () => {
  it('S1 同一文件：改过优先于读过，记最早那次改的位置；之后的读/改不覆盖；噪声路径不入', () => {
    const db = createDb();
    insertSession(db, { id: 'ssss0000000000001', source: 'zcode', sourceSessionId: 's1', projectId: 'p', createdAt: '2026-08-01T00:00:00Z' });
    const f = 'a/b.kt';
    upsertSessionToolFiles(db, 'ssss0000000000001', [{ path: f, op: 'read', seqNum: 2 }]);
    upsertSessionToolFiles(db, 'ssss0000000000001', [{ path: f, op: 'edit', seqNum: 9 }, { path: f, op: 'edit', seqNum: 12 }, { path: f, op: 'read', seqNum: 15 }]);
    expect(db.prepare('SELECT op, first_seq FROM session_files').get()).toEqual({ op: 'edit', first_seq: 9 });
    // 先改后读：读不改写它
    upsertSessionToolFiles(db, 'ssss0000000000001', [{ path: 'c.kt', op: 'edit', seqNum: 3 }, { path: 'c.kt', op: 'read', seqNum: 4 }]);
    expect(db.prepare("SELECT op, first_seq FROM session_files WHERE path = 'c.kt'").get()).toEqual({ op: 'edit', first_seq: 3 });
    // 噪声路径不入；反斜杠归一
    expect(upsertSessionToolFiles(db, 'ssss0000000000001', [{ path: 'C:\\Users\\x\\.zcode\\skills\\a\\SKILL.md', op: 'read' }, { path: 'node_modules\\foo\\index.js', op: 'edit' }, { path: 'src\\ui\\A.kt', op: 'read' }])).toBe(1);
    expect((db.prepare("SELECT path FROM session_files WHERE basename = 'A.kt'").get() as { path: string }).path).toBe('src/ui/A.kt');
    db.close();
  });

  it('S2 查询口径：带目录 = 精确比 path（不分大小写，不做尾巴匹配）；光文件名 = 比 basename', () => {
    const db = createDb();
    insertSession(db, { id: 'ssss0000000000002', source: 'zcode', sourceSessionId: 's2', projectId: 'p', createdAt: '2026-08-01T00:00:00Z' });
    // root 是别的目录 → 绝对路径原样保留
    upsertSessionToolFiles(db, 'ssss0000000000002', [{ path: 'D:/elsewhere/lib/a_b.kt', op: 'edit' }, { path: 'D:/elsewhere/lib/aXb.kt', op: 'edit' }, { path: 'D:/elsewhere/xb/lib/a_b.kt', op: 'read' }], 'D:/proj');
    const q = (p: string) => querySessionFiles(db, { projectId: 'p', match: { path: p, byBasename: false } }).map((r) => `${r.op}:${r.path}`);
    expect(q('lib/a_b.kt')).toEqual([]); // 尾巴相同不算——那是别的目录树里的文件
    expect(q('D:/elsewhere/lib/a_b.kt')).toEqual(['edit:D:/elsewhere/lib/a_b.kt']);
    expect(q('D:/ELSEWHERE/LIB/A_B.KT')).toEqual(['edit:D:/elsewhere/lib/a_b.kt']); // path 列 NOCASE
    expect(querySessionFiles(db, { projectId: 'p', match: { path: 'a_b.kt', byBasename: true } }).map((r) => r.path).sort())
      .toEqual(['D:/elsewhere/lib/a_b.kt', 'D:/elsewhere/xb/lib/a_b.kt']);
    // scope 的 where 片段照常生效
    expect(querySessionFiles(db, { projectId: 'p', match: { path: 'a_b.kt', byBasename: true }, where: { sql: "s.source = 'note'", params: [] } })).toEqual([]);
    db.close();
  });

  it('S3 mention 行整体替换；root 下的绝对路径转相对；file_exists 三态', () => {
    const dir = path.resolve('test/.tmp/sfiles-m');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'here.ts'), 'x');
    const db = createDb();
    insertSession(db, { id: 'ssss0000000000003', source: 'zcode', sourceSessionId: 's3', projectId: 'p', createdAt: '2026-08-01T00:00:00Z' });
    const abs = path.join(dir, 'src', 'here.ts').replace(/\\/g, '/');
    expect(replaceSessionMentionFiles(db, 'ssss0000000000003', [abs, 'src/gone.ts', './src/x.ts', '', 'README.md'], dir)).toBe(4);
    expect(db.prepare('SELECT path, file_exists FROM session_files ORDER BY path').all()).toEqual([
      { path: 'README.md', file_exists: null },      // 光文件名：判断不了在不在
      { path: 'src/gone.ts', file_exists: 0 },
      { path: 'src/here.ts', file_exists: 1 },       // 绝对路径 → 项目内相对
      { path: 'src/x.ts', file_exists: 0 },
    ]);
    expect(replaceSessionMentionFiles(db, 'ssss0000000000003', [], dir)).toBe(0);
    expect(db.prepare('SELECT COUNT(*) n FROM session_files').get()).toEqual({ n: 0 });
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('srelay reextract', () => {
  const RX = path.join(path.resolve('test/.tmp'), 'sfiles-rx');
  it('R1 只重跑有正文的会话：文件索引补上、状态不变；没有正文的 imported 会话的决策骨架不被清空', async () => {
    fs.rmSync(RX, { recursive: true, force: true });
    fs.mkdirSync(path.join(RX, 'src'), { recursive: true });
    fs.writeFileSync(path.join(RX, 'src', 'a.ts'), 'x');
    const { pid } = makeProject(RX);
    const cwd = process.cwd();
    process.chdir(RX);
    try {
      const db = createDb(dbFile(RX));
      insertSession(db, { id: 'rrrr0000000000001', source: 'zcode', sourceSessionId: 'r1', projectId: pid, createdAt: '2026-08-01T00:00:00Z', title: '有正文', state: 'confirmed' });
      insertMessage(db, { sessionId: 'rrrr0000000000001', role: 'user', content: '改 src/a.ts 修登录闪黑', seqNum: 1, createdAt: '2026-08-01T00:00:00Z' });
      insertMessage(db, { sessionId: 'rrrr0000000000001', role: 'assistant', content: '决定采用启动页延迟初始化', seqNum: 2, createdAt: '2026-08-01T00:01:00Z' });
      db.prepare('UPDATE sessions SET message_count = 2 WHERE id = ?').run('rrrr0000000000001');
      const imp = insertImportedSession(db, {
        source: 'zcode', sourceSessionId: 'r-imp', projectId: pid, title: '只带元数据的导入会话',
        createdAt: '2026-07-01T00:00:00Z', lastEventAt: '2026-07-02T00:00:00Z', messageCount: 0,
        topics: ['legacy'], decisions: [{ text: '决定采用旧方案', seq: 1 }], summaryRule: null, author: '张三',
        importedFrom: 'hop', originProject: 'other', contentHash: 'abc', sourceFile: null,
      });
      db.close();
      const { cmdReextract } = await import('../../src/cli/reextract.js');
      const r = await runCli(() => cmdReextract({ json: true }));
      expect(r.exitCode).toBeNull();
      const out = JSON.parse(r.cap.out.join('\n')) as { reextracted: number; failed: unknown[]; mentionRowsAdded: number };
      expect(out.reextracted).toBe(1);
      expect(out.failed).toEqual([]);
      expect(out.mentionRowsAdded).toBe(1);
      const db2 = openExisting(dbFile(RX));
      const s = db2.prepare("SELECT state, files_mentioned FROM sessions WHERE id = 'rrrr0000000000001'").get() as { state: string; files_mentioned: string };
      expect(s.state).toBe('confirmed');
      expect(JSON.parse(s.files_mentioned)).toEqual(['src/a.ts']);
      expect(db2.prepare("SELECT path, file_exists FROM session_files WHERE session_id = 'rrrr0000000000001'").all()).toEqual([{ path: 'src/a.ts', file_exists: 1 }]);
      const kept = db2.prepare('SELECT topics, decisions FROM sessions WHERE id = ?').get(imp.id) as { topics: string; decisions: string };
      expect(JSON.parse(kept.decisions)).toEqual([{ text: '决定采用旧方案', seq: 1 }]);
      expect(JSON.parse(kept.topics)).toEqual(['legacy']);
      // 按前缀只跑一个
      db2.close();
      const r2 = await runCli(() => cmdReextract({ id: 'rrrr', json: true }));
      expect((JSON.parse(r2.cap.out.join('\n')) as { reextracted: number }).reextracted).toBe(1);
    } finally {
      process.chdir(cwd);
      fs.rmSync(RX, { recursive: true, force: true });
    }
  });
});
