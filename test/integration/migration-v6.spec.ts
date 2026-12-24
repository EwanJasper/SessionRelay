// v6 迁移（design-recall §3.2/§4）：谱系两列 + 结构化文件索引表。只加不改，旧数据原样保留。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDb, openExisting, insertSession, listSessions } from '../../src/store/db.js';

const DIR = path.resolve('test/.tmp/mig-v6');
const FILE = path.join(DIR, 'relay.sqlite');

/** 造一个 v5 形状的库：在当前结构上摘掉 v6 的列和表，再标回 user_version=5 */
function buildV5Db(): void {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  const db = createDb(FILE);
  db.exec(`
    ALTER TABLE sessions DROP COLUMN parent_session_id;
    ALTER TABLE sessions DROP COLUMN session_kind;
    DROP TABLE session_files;
  `);
  insertSession(db, { id: 'old0000000000001', source: 'zcode', sourceSessionId: 'o1', projectId: 'p1', createdAt: '2026-08-20T08:00:00Z', title: '旧库里的会话' });
  db.pragma('user_version = 5');
  db.close();
}

describe('schema v6 迁移 · 谱系两列 + session_files', () => {
  it('M1 v5 库打开后：两列补上、session_files 建好、user_version=6、旧数据还在', () => {
    buildV5Db();
    const db = openExisting(FILE);
    expect(db.pragma('user_version', { simple: true })).toBe(6);
    const cols = (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('parent_session_id');
    expect(cols).toContain('session_kind');
    expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_files'").get() as { name: string } | undefined)?.name).toBe('session_files');
    // session_files 形状：kind（tool/mention）+ op（edit/read，仅 tool 行）+ first_seq（跳转现场）
    const fcols = (db.prepare('PRAGMA table_info(session_files)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(fcols).toEqual(['session_id', 'path', 'basename', 'kind', 'op', 'first_seq', 'file_exists']);
    const rows = listSessions(db, { projectId: 'p1' });
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('旧库里的会话');
    expect(rows[0].parent_session_id).toBeNull(); // 历史数据不猜谱系，留给下一次 sync 从源端回填
    expect(rows[0].session_kind).toBeNull();
    db.close();
  });

  it('M2 新库直接是 v6；重复打开幂等（不重复加列）', () => {
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
    const db1 = createDb(FILE);
    expect(db1.pragma('user_version', { simple: true })).toBe(6);
    db1.close();
    const db2 = openExisting(FILE);
    const cols = (db2.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols.filter((c) => c === 'parent_session_id')).toHaveLength(1);
    expect(db2.pragma('user_version', { simple: true })).toBe(6);
    db2.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });
});
