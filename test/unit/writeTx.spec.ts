// [recall 1202] writeTx：写锁撞车（SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT）短退避重试。
// 现场：手动 `srelay sync` 会顺手拉起守护，两边同时 ingest，命令这边撞上 database is locked 整个崩掉。
import { describe, it, expect } from 'vitest';
import { writeTx } from '../../src/capture/sync.js';

describe('[recall 1202] writeTx · 写锁撞车重试', () => {
  it('忙错误按退避重试到成功；非忙错误原样抛出；超过次数放弃', async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => { sleeps.push(ms); };
    let n = 0;
    const r = await writeTx(() => {
      if (++n < 3) throw Object.assign(new Error('locked'), { code: n === 1 ? 'SQLITE_BUSY_SNAPSHOT' : 'SQLITE_BUSY' });
      return 'ok';
    }, 5, sleep);
    expect(r).toBe('ok');
    expect(sleeps).toEqual([30, 60]);

    await expect(writeTx(() => { throw Object.assign(new Error('disk'), { code: 'SQLITE_IOERR' }); }, 5, sleep)).rejects.toThrow('disk');

    let tries = 0;
    await expect(writeTx(() => { tries++; throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }); }, 3, sleep)).rejects.toThrow('locked');
    expect(tries).toBe(4); // 首次 + 3 次重试
  });
});
