// [hook 1202] 实体抽取单测（design-recall §10）：四类通用触发键，无固定名单
import { describe, it, expect } from 'vitest';
import { extractEntities, dayLabel, isStaleStatus, STALE_STATUS_DAYS } from '../../src/core/hook/context.js';

describe('[staleness 1209] 时间标注与陈旧判定（简报/指针共用）', () => {
  const now = new Date(2026, 11, 9, 10, 0, 0); // 2026-12-09 本地时间
  const local = (y: number, m: number, d: number, h = 10) => new Date(y, m - 1, d, h).toISOString();

  it('dayLabel：今天 / 昨天 / N 天前 / 更早只留日期 / 跨年带年份', () => {
    expect(dayLabel(local(2026, 12, 9, 0), now)).toBe('12-09(今天)');
    expect(dayLabel(local(2026, 12, 8), now)).toBe('12-08(昨天)');
    expect(dayLabel(local(2026, 12, 6), now)).toBe('12-06(3天前)');
    expect(dayLabel(local(2026, 10, 30), now)).toBe('10-30');
    expect(dayLabel(local(2025, 11, 4), now)).toBe('2025-11-04');
    expect(dayLabel('not-a-date', now)).toBe('');
  });

  it('isStaleStatus：够久 且 是状态类措辞；新近的、或不含状态词的不算', () => {
    expect(isStaleStatus(local(2026, 11, 19), '集成分支已推送，未建 PR', now)).toBe(true);
    expect(isStaleStatus(local(2026, 11, 19), '接口改造进行中', now)).toBe(true);
    // 同义说法：不建 PR / 还没合并 / 尚未推送 / 没定 / 待审核（测试实测漏掉的一类）
    for (const t of ['决定先不建 PR，等对方合完再说', '分支还没合并', '改动尚未推送', '方案没定', 'PR 待审核']) {
      expect(isStaleStatus(local(2026, 11, 19), t, now), t).toBe(true);
    }
    expect(isStaleStatus(local(2026, 12, 7), '集成分支已推送，未建 PR', now)).toBe(false); // 才 2 天
    expect(isStaleStatus(local(2026, 11, 19), '决定采用 SQLite 作为本地索引', now)).toBe(false); // 不是状态描述
    expect(isStaleStatus(undefined, '分支未合并', now)).toBe(false);
    expect(STALE_STATUS_DAYS).toBe(7);
  });
});

describe('[hook 1202] extractEntities 通用实体抽取', () => {
  it('URL → 域名：去 www.、小写归一、去重；尾部贴中文不破坏解析', () => {
    const e = extractEntities('分析 https://Dev-Plane.Example.org/browse/DEVICE-56这个 和 https://www.example.com/a');
    // 只认带 http(s):// 的链接：裸 www.example.com 歧义太大（目录名/邮箱都可能），v1 不收
    expect(e.hosts).toEqual(['dev-plane.example.org', 'example.com']);
    expect(e.tickets).toEqual(['DEVICE-56']);
  });

  it('工单号：大写字母开头-数字', () => {
    const e = extractEntities('先看 PLANE-1234 和 DEVICE-56，abc-99 不算');
    expect(e.tickets).toEqual(['PLANE-1234', 'DEVICE-56']);
    expect(e.hosts).toHaveLength(0);
  });

  it('提交号：7-40 位十六进制且至少含一个数字（feedback 这类纯字母词不误报）', () => {
    const e = extractEntities('这个 81f4b55e 和 daf7203bd 是提交，feedback 这类词不算');
    expect(e.hashes).toEqual(['81f4b55e', 'daf7203bd']);
  });

  it('文件路径：复用正文提取规则；URL 里的路径不当项目文件', () => {
    const e = extractEntities('改一下 app/src/main/kotlin/Store.kt，参考 https://docs.example.com/guide/setup.md');
    expect(e.paths).toEqual(['app/src/main/kotlin/Store.kt']);
    expect(e.hosts).toEqual(['docs.example.com']);
  });

  it('纯中文闲聊：抽不出任何实体（快速短路，不查库）', () => {
    const e = extractEntities('把这个功能的逻辑再讲一遍');
    expect(e.hosts).toHaveLength(0);
    expect(e.tickets).toHaveLength(0);
    expect(e.hashes).toHaveLength(0);
    expect(e.paths).toHaveLength(0);
  });
});
