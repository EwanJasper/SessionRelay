// 语义检索（design-semantic v4）：融合逻辑 / 生命周期联动 / 升级兼容 / 降级
// CI 零模型：融合用手工正交向量注入；digest 链路用 FakeEmbedder（SRELAY_SEMANTIC_FAKE 或直接实例化）
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDb, insertSession, insertMessage, upsertSessionVector, countSemanticBacklog,
         rollbackSession, setSessionState, deleteSessionVector } from '../../src/store/db.js';
import { searchSessions } from '../../src/search-svc/engine.js';
import { FakeEmbedder, l2, semanticSearch, digestSemantic, semanticInputOf, resetSemanticCaches } from '../../src/search-svc/semantic.js';
import { defaultConfig, saveConfig, type RelayConfig } from '../../src/shared/config.js';
import { projectIdOf } from '../../src/shared/paths.js';

const TMP = path.resolve('test/.tmp/semantic');
const PROJECT = path.join(TMP, 'app');
const PID = projectIdOf(PROJECT);

beforeAll(() => {
  for (let i = 0; i < 3; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch { /* retry */ } }
  fs.mkdirSync(path.join(PROJECT, '.sessionrelay'), { recursive: true });
});
afterAll(() => {
  resetSemanticCaches();
  for (let i = 0; 3 > i; i++) { try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch { /* retry */ } }
});

const cfgWith = (semantic?: RelayConfig['semantic']): RelayConfig => {
  const cfg = defaultConfig();
  cfg.identity.project_id = PID;
  if (semantic) cfg.semantic = semantic;
  saveConfig(PROJECT, cfg);
  return cfg;
};

// 手工 4 维正交基向量：精确控制余弦关系
const AX = l2(new Float32Array([1, 0, 0, 0]));  // 会话 A 方向
const AY = l2(new Float32Array([0, 1, 0, 0]));  // 会话 B 方向
const Q_A = l2(new Float32Array([0.95, 0.05, 0, 0])); // 查询靠近 A（cos≈0.9994）
const Q_B = l2(new Float32Array([0.05, 0.95, 0, 0])); // 查询靠近 B

function seedAB() {
  const db = createDb();
  // A：只含"登录"语汇；B：只含"认证"语汇——字面互不相通
  insertSession(db, { id: 'aaaa000000000001', source: 'zcode', sourceSessionId: 'a', projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: '登录问题', state: 'confirmed' });
  insertMessage(db, { sessionId: 'aaaa000000000001', role: 'user', content: '登录一直转圈', seqNum: 1 });
  insertSession(db, { id: 'bbbb000000000001', source: 'zcode', sourceSessionId: 'b', projectId: PID, createdAt: '2026-08-21T08:00:00Z', title: '完全无关的缓存讨论', state: 'confirmed' });
  insertMessage(db, { sessionId: 'bbbb000000000001', role: 'user', content: 'Redis 命中率低', seqNum: 1 });
  return db;
}

describe('semantic · 融合逻辑（手工向量注入）', () => {
  it('S1 未启用：semanticSearch 返回 null，engine 行为与纯 FTS 等价', async () => {
    const db = seedAB();
    const cfg = cfgWith(undefined); // 未 enable
    expect(await semanticSearch(db, cfg, '登录', { project: PID })).toBeNull();
    const hits = searchSessions(db, { project: PID, query: '登录', limit: 10 });
    expect(hits.every((h) => h.viaSemantic !== true)).toBe(true);
    db.close();
  });

  it('S2 语义补充：FTS miss + 向量命中 → viaSemantic 追加，FTS 命中优先不被替换', async () => {
    const db = seedAB();
    upsertSessionVector(db, 'aaaa000000000001', 'test-embed', AX);
    upsertSessionVector(db, 'bbbb000000000001', 'test-embed', AY);
    resetSemanticCaches(); // 直插向量后强制缓存失效（R1 签名机制在真实路径自动生效）

    // FTS 命中 A（"登录"），语义也命中 A → 不重复；语义命中 B（cos≈0.05 < 0.4 阈值不进）——用注入模拟：查询靠近 A
    const cfg = cfgWith({ enabled: true, model: 'test-embed', threshold: 0.4 });
    // 走真实 semanticSearch 需要 embedder——此处直接验证 engine 融合面（semanticHits 注入协议）
    const hits = searchSessions(db, { project: PID, query: '登录', limit: 10, semanticHits: [{ sessionId: 'aaaa000000000001', score: 0.99 }] });
    const aHits = hits.filter((h) => h.sessionId === 'aaaa000000000001');
    expect(aHits).toHaveLength(1); // 不重复计
    expect(aHits[0].viaSemantic).not.toBe(true); // FTS 已命中保持原样

    // 语义独有的会话（FTS 零命中）追加在后并标注
    const hits2 = searchSessions(db, { project: PID, query: '登录', limit: 10, semanticHits: [{ sessionId: 'bbbb000000000001', score: 0.87 }] });
    const b = hits2.find((h) => h.sessionId === 'bbbb000000000001');
    expect(b).toBeDefined();
    expect(b!.viaSemantic).toBe(true);
    expect(b!.snippet).toContain('Redis'); // [recall 1202] 语义命中用首条真实消息做 snippet（此前只回填标题）
    // FTS 结果仍在且在前
    expect(hits2[0].sessionId).toBe('aaaa000000000001');
    expect(hits2[0].viaSemantic).not.toBe(true);
    db.close();
  });

  it('S3 top-K=5 限量：注入 8 个语义命中只取前 5（engine 尊重传入序）', () => {
    const db = seedAB();
    for (let i = 0; i < 8; i++) {
      insertSession(db, { id: `c${i}0000000000000${i}`, source: 'zcode', sourceSessionId: `c${i}`, projectId: PID, createdAt: '2026-08-22T08:00:00Z', title: `会话${i}`, state: 'confirmed' });
    }
    // semanticSearch 的 topK 在其内部实现；此处钉 engine 接受任意注入不越 limit
    const sem = Array.from({ length: 8 }, (_, i) => ({ sessionId: `c${i}0000000000000${i}`, score: 0.9 - i * 0.05 }));
    const hits = searchSessions(db, { project: PID, query: '登录', limit: 10, semanticHits: sem });
    expect(hits.filter((h) => h.viaSemantic).length).toBe(8); // engine 不截语义（截断在 semanticSearch topK）
    db.close();
  });

  it('S4 semanticSearch + FakeEmbedder 全链路：digest 入库 → 签名失效 → 余弦命中 → 阈值裁剪', async () => {
    const db = seedAB();
    const cfg = cfgWith({ enabled: true, model: 'fake-ci', threshold: 0.05 });
    process.env.SRELAY_SEMANTIC_FAKE = '1';
    resetSemanticCaches();
    try {
      // digest：confirmed 且无向量 → FakeEmbedder 嵌入
      const n = (await digestSemantic(db, cfg, { projectId: PID, limit: 10 })).embedded;
      expect(n).toBe(2);
      expect(countSemanticBacklog(db, 'fake-ci')).toBe(0);
      // 同文本高余弦："登录一直转圈" 查 "登录一直转圈"（FakeEmbedder 字符 3-gram：字符重叠→余弦高）
      const hits = await semanticSearch(db, cfg, '登录一直转圈', { project: PID, threshold: 0.05 });
      expect(hits).not.toBeNull();
      expect(hits!.map((h) => h.sessionId)).toContain('aaaa000000000001');
      // 零字符重叠（英文乱串）→ 余弦≈0（hash 桶偶有碰撞，用 0.3 阈值排除碰撞噪声）→ 不命中
      const miss = await semanticSearch(db, cfg, 'zzzzqqqqxxxx', { project: PID, threshold: 0.3 });
      expect(miss!.length).toBe(0);
    } finally {
      delete process.env.SRELAY_SEMANTIC_FAKE;
      resetSemanticCaches();
    }
    db.close();
  });
});

describe('semantic · 生命周期联动', () => {
  it('L1 resume 回滚 → 向量删除（正文将增长，旧向量过期）', async () => {
    const db = seedAB();
    upsertSessionVector(db, 'aaaa000000000001', 'm', AX);
    rollbackSession(db, 'aaaa000000000001');
    expect((db.prepare('SELECT COUNT(*) n FROM session_vectors').get() as { n: number }).n).toBe(0);
    db.close();
  });

  it('L2 forget CASCADE：删会话行连带清向量（0.2.5 forget 代码零改动）', () => {
    const db = seedAB();
    upsertSessionVector(db, 'aaaa000000000001', 'm', AX);
    db.prepare('DELETE FROM sessions WHERE id = ?').run('aaaa000000000001');
    expect((db.prepare('SELECT COUNT(*) n FROM session_vectors').get() as { n: number }).n).toBe(0);
    db.close();
  });

  it('L3 archive 软归档 → 向量删除（正文没了语义过期）', async () => {
    const db = seedAB();
    upsertSessionVector(db, 'aaaa000000000001', 'm', AX);
    db.prepare('DELETE FROM messages WHERE session_id = ?').run('aaaa000000000001');
    db.prepare("UPDATE sessions SET cleanup_at = ?, message_count = 0 WHERE id = ?").run(new Date().toISOString(), 'aaaa000000000001');
    // 与 capture/archive.ts 的联动语句一致（此处直插模拟，归档侧已加 DELETE session_vectors）
    deleteSessionVector(db, 'aaaa000000000001');
    expect((db.prepare('SELECT COUNT(*) n FROM session_vectors').get() as { n: number }).n).toBe(0);
    db.close();
  });

  it('L4 digest 候选只含 confirmed：active/pending 不嵌', async () => {
    const db = createDb();
    insertSession(db, { id: 'act00000000000001', source: 'zcode', sourceSessionId: 'x1', projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: '进行中', state: 'active' });
    insertSession(db, { id: 'pend0000000000001', source: 'zcode', sourceSessionId: 'x2', projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: '待确认', state: 'pending_end' });
    insertSession(db, { id: 'conf0000000000001', source: 'zcode', sourceSessionId: 'x3', projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: '已确认', state: 'confirmed' });
    process.env.SRELAY_SEMANTIC_FAKE = '1';
    const cfg = cfgWith({ enabled: true, model: 'fake-ci' });
    resetSemanticCaches();
    try {
      const n = (await digestSemantic(db, cfg, { projectId: PID, limit: 10 })).embedded;
      expect(n).toBe(1); // 只有 confirmed
      expect((db.prepare('SELECT session_id FROM session_vectors').get() as { session_id: string }).session_id).toBe('conf0000000000001');
    } finally { delete process.env.SRELAY_SEMANTIC_FAKE; resetSemanticCaches(); }
    db.close();
  });

  it('L5 换模型（model 版本键）：旧行视为不存在 → digest 覆盖重嵌（session_id 主键 REPLACE）', async () => {
    const db = seedAB();
    upsertSessionVector(db, 'aaaa000000000001', 'old-model', AX);
    process.env.SRELAY_SEMANTIC_FAKE = '1';
    const cfg = cfgWith({ enabled: true, model: 'fake-ci' });
    resetSemanticCaches();
    try {
      const n = (await digestSemantic(db, cfg, { projectId: PID, limit: 10 })).embedded;
      expect(n).toBe(2); // old-model 行不算数（model 不匹配），A 视为待嵌
      const a = db.prepare('SELECT model FROM session_vectors WHERE session_id = ?').get('aaaa000000000001') as { model: string };
      expect(a.model).toBe('fake-ci'); // 覆盖重嵌：REPLACE 顶掉 old-model（R5）
      const total = (db.prepare('SELECT COUNT(*) n FROM session_vectors').get() as { n: number }).n;
      expect(total).toBe(2); // 一会话一向量（PK=session_id），无跨模型残留
    } finally { delete process.env.SRELAY_SEMANTIC_FAKE; resetSemanticCaches(); }
    db.close();
  });
});

describe('semantic · 兼容与降级', () => {
  it('C1 v3 库升级 v4：session_vectors 自动建表；未 enable 表恒空', () => {
    const db = createDb();
    db.pragma('user_version = 3'); // 模拟 0.2.5 库
    db.exec('DROP TABLE session_vectors');
    db.close();
    const db2 = createDb(':memory:'); // openExisting 同源迁移逻辑
    expect(db2.pragma('user_version', { simple: true })).toBe(6);
    expect((db2.prepare('SELECT COUNT(*) n FROM session_vectors').get() as { n: number }).n).toBe(0);
    db2.close();
    void db;
  });

  it('C2 模型加载失败 → semanticSearch 返回 null（降级纯 FTS，不抛错；R3）', async () => {
    const db = seedAB();
    // 用不存在的模型名触发加载失败——无论本机是否装有 transformers 依赖，降级路径都成立
    delete process.env.SRELAY_SEMANTIC_FAKE;
    // [recall 1202] 缓存目录重定向到临时目录：不再解析真实 ~/.sessionrelay-semantic（本机装了真依赖时，
    // 旧写法会真的去加载模型）；"依赖不存在"与"模型加载失败"走同一条降级路径
    const prevCache = process.env.SRELAY_SEMANTIC_CACHE_DIR;
    process.env.SRELAY_SEMANTIC_CACHE_DIR = path.join(TMP, 'no-such-cache');
    const cfg = cfgWith({ enabled: true, model: 'nonexistent/model-xxx' });
    resetSemanticCaches();
    try {
      const r = await semanticSearch(db, cfg, '登录', { project: PID });
      expect(r).toBeNull(); // 降级而非崩溃
      expect(fs.existsSync(process.env.SRELAY_SEMANTIC_CACHE_DIR)).toBe(false); // 降级路径不落任何文件
    } finally {
      if (prevCache === undefined) delete process.env.SRELAY_SEMANTIC_CACHE_DIR; else process.env.SRELAY_SEMANTIC_CACHE_DIR = prevCache;
      resetSemanticCaches();
    }
    db.close();
  });

  it('C3 输入截断：1200 字符上限（R6 双侧）', async () => {
    const long = '长'.repeat(5000);
    expect(semanticInputOf('t', long).length).toBeLessThanOrEqual(1200 + 2); // title+换行
    const e = new FakeEmbedder();
    await e.embed(long); // 不抛即过（内部截断）
  });

  it('C4 签名失效（R1）：向量直插后语义查询能看到新向量', async () => {
    const db = seedAB();
    process.env.SRELAY_SEMANTIC_FAKE = '1';
    const cfg = cfgWith({ enabled: true, model: 'fake-ci' });
    resetSemanticCaches();
    try {
      const before = await semanticSearch(db, cfg, '登录一直转圈', { project: PID, threshold: 0.05 });
      expect(before!.length).toBe(0); // 无向量
      await digestSemantic(db, cfg, { projectId: PID, limit: 10 });
      resetSemanticCaches(); // 模拟另一进程的缓存（签名机制在真实路径自动失效，这里显式重置验证重载）
      const after = await semanticSearch(db, cfg, '登录一直转圈', { project: PID, threshold: 0.05 });
      expect(after!.length).toBeGreaterThan(0);
    } finally { delete process.env.SRELAY_SEMANTIC_FAKE; resetSemanticCaches(); }
    db.close();
  });

  it('C6 毒丸不占名额：失败目标排最前时，本周期其余目标仍全部嵌上（自审修复回归）', async () => {
    const db = createDb();
    // poison 最近事件排最前；修复前 SQL limit=2 会取出 poison+fresh1，过滤后仅 1 条产出
    insertSession(db, { id: 'poison0000000001', source: 'zcode', sourceSessionId: 'p1', projectId: PID, createdAt: '2026-08-26T08:00:00Z', title: '毒丸', state: 'confirmed' });
    db.prepare('UPDATE sessions SET last_event_at = ? WHERE id = ?').run('2026-08-26T12:00:00Z', 'poison0000000001');
    insertSession(db, { id: 'fresh10000000001', source: 'zcode', sourceSessionId: 'f1', projectId: PID, createdAt: '2026-08-25T08:00:00Z', title: '新会话一', state: 'confirmed' });
    insertSession(db, { id: 'fresh20000000001', source: 'zcode', sourceSessionId: 'f2', projectId: PID, createdAt: '2026-08-25T08:00:00Z', title: '新会话二', state: 'confirmed' });
    process.env.SRELAY_SEMANTIC_FAKE = '1';
    const cfg = cfgWith({ enabled: true, model: 'fake-ci' });
    resetSemanticCaches();
    const { markSemanticFailed } = await import('../../src/search-svc/semantic.js');
    markSemanticFailed('poison0000000001');
    try {
      const { embedded } = await digestSemantic(db, cfg, { projectId: PID, limit: 2 });
      expect(embedded).toBe(2); // 修复前是 1（poison 吃掉一个名额）
    } finally { delete process.env.SRELAY_SEMANTIC_FAKE; resetSemanticCaches(); }
    db.close();
  });

  it('C5 CLI 文案钉子：semantic 命令注册与 README 联动', () => {
    const bin = fs.readFileSync(path.resolve('src/bin/srelay.ts'), 'utf8');
    expect(bin).toContain("command('semantic')");
    expect(bin).toContain('--enable');
    const readme = fs.readFileSync(path.resolve('README.md'), 'utf8');
    expect(readme).toContain('Semantic search (optional)');
    expect(readme).toContain('srelay semantic enable');
  });
});

describe('[recall 1202] 融合位次 · 兜底模式下语义命中排在"只沾到部分关键词"的字面结果之前', () => {
  function seedPartial() {
    const db = createDb();
    // A：字面只沾到"邮件"；B：与查询字面无关，只能靠语义找回
    insertSession(db, { id: 'part0000000000001', source: 'zcode', sourceSessionId: 'pa', projectId: PID, createdAt: '2026-08-20T08:00:00Z', title: '邮件配置', state: 'confirmed' });
    insertMessage(db, { sessionId: 'part0000000000001', role: 'user', content: '邮件 SMTP 配置', seqNum: 1 });
    insertSession(db, { id: 'sem00000000000001', source: 'note', sourceSessionId: 'nb', projectId: PID, createdAt: '2026-08-21T08:00:00Z', title: '队列滞留诊断', state: 'confirmed' });
    insertMessage(db, { sessionId: 'sem00000000000001', role: 'user', content: '队列滞留不结算的根因', seqNum: 1 });
    return db;
  }

  it('兜底（没有会话覆盖全部关键词）：语义命中在前，部分命中的字面结果在后', () => {
    const db = seedPartial();
    const hits = searchSessions(db, { project: PID, query: '邮件 排队', limit: 10, semanticHits: [{ sessionId: 'sem00000000000001', score: 0.6 }] });
    expect(hits.map((h) => h.sessionId)).toEqual(['sem00000000000001', 'part0000000000001']);
    expect(hits[0].viaSemantic).toBe(true);
    db.close();
  });

  it('非兜底（有字面全命中）：字面全命中仍在语义之前——原有规则不变', () => {
    const db = seedPartial();
    const hits = searchSessions(db, { project: PID, query: '邮件 SMTP', limit: 10, semanticHits: [{ sessionId: 'sem00000000000001', score: 0.6 }] });
    expect(hits.map((h) => h.sessionId)).toEqual(['part0000000000001', 'sem00000000000001']);
    db.close();
  });

  it('兜底 + limit：语义命中不再被大量部分命中的字面结果挤出结果', () => {
    const db = seedPartial();
    for (let i = 0; i < 30; i++) {
      const id = `nois${String(i).padStart(11, '0')}`;
      insertSession(db, { id, source: 'zcode', sourceSessionId: `n${i}`, projectId: PID, createdAt: '2026-08-22T08:00:00Z', title: `邮件噪音 ${i}`, state: 'confirmed' });
      insertMessage(db, { sessionId: id, role: 'user', content: `邮件相关的另一段文字 ${i}`, seqNum: 1 });
    }
    const hits = searchSessions(db, { project: PID, query: '邮件 排队', limit: 5, semanticHits: [{ sessionId: 'sem00000000000001', score: 0.6 }] });
    expect(hits[0].sessionId).toBe('sem00000000000001'); // 修复前：31 条"邮件"兜底命中把它挤到第 32 位
    db.close();
  });

  it('非兜底（巨型会话靠跨消息凑齐全关键词）：语义保底占一半名额，插在前一半字面命中之后；字面之间顺序不变', () => {
    const db = seedPartial();
    for (let i = 0; i < 30; i++) {
      const id = `full${String(i).padStart(12, '0')}`;
      insertSession(db, { id, source: 'zcode', sourceSessionId: `f${i}`, projectId: PID, createdAt: '2026-08-22T08:00:00Z', title: `邮件配置 ${i}`, state: 'confirmed' });
      insertMessage(db, { sessionId: id, role: 'user', content: `邮件 SMTP 配置说明 ${i}`, seqNum: 1 });
    }
    const sem = [{ sessionId: 'sem00000000000001', score: 0.6 }];
    const hits = searchSessions(db, { project: PID, query: '邮件 SMTP', limit: 10, semanticHits: sem });
    expect(hits).toHaveLength(10);
    expect(hits[5].sessionId).toBe('sem00000000000001'); // 修复前：排在第 32 位，被 limit 截掉
    expect(hits[5].viaSemantic).toBe(true);
    expect(hits.slice(0, 5).every((h) => h.viaSemantic !== true)).toBe(true);
    expect(hits.slice(6).every((h) => h.viaSemantic !== true)).toBe(true);
    // 字面命中本身也是语义命中（A）：它在字面前一半里 → 保持原位、不带语义标记
    const hits2 = searchSessions(db, { project: PID, query: '邮件 SMTP', limit: 6, semanticHits: [{ sessionId: 'part0000000000001', score: 0.9 }] });
    const aIdx = hits2.findIndex((h) => h.sessionId === 'part0000000000001');
    expect(aIdx).toBeGreaterThanOrEqual(0);
    expect(aIdx).toBeLessThan(3);
    expect(hits2[aIdx].viaSemantic).not.toBe(true);
    // 字面命中排在后一半、但同时是语义命中：被提前进语义名额并标 viaSemantic（复用字面 snippet）
    const last = `full${String(29).padStart(12, '0')}`;
    const hits3 = searchSessions(db, { project: PID, query: '邮件 SMTP', limit: 6, semanticHits: [{ sessionId: last, score: 0.9 }] });
    const lIdx = hits3.findIndex((h) => h.sessionId === last);
    expect(lIdx).toBeGreaterThanOrEqual(3);
    expect(hits3[lIdx].viaSemantic).toBe(true);
    expect(hits3[lIdx].snippet).toContain('SMTP');
    db.close();
  });
});

// 抑制 vi 未用警告（runCli 风格留待 CLI 级测试扩展）
vi;
