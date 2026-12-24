// 捕获同步引擎（技术方案 §5.1 / 改进方案 改动1 注册表化 + 改动3 compaction 警告）
import { createDb, upsertCapturedSession, insertMessage, rollbackSession,
         bumpMessageCount, getCursor, recordCursor, loadTombstones, upsertSessionToolFiles } from '../store/db.js';
import type { DB } from '../store/db.js';
import type { RelayConfig } from '../shared/config.js';
import { projectIdOf, dbFile, sessionIdOf } from '../shared/paths.js';
import { loadIgnoreRules, isSessionBlocked } from './ignore.js';
import { ensureRegistered, get, adapterConfig, list } from '../adapters/registry.js';
import type { DiscoveredSession } from '../adapters/types.js';
import type { StatsCounter } from '../core/stats/counter.js';
import { gitEnabled } from '../shared/config.js';
import { currentBranch } from '../core/git/bridge.js';

export interface SyncStats {
  mode: string;
  discovered: number;
  newSessions: number;
  newMessages: number;
  resumed: number;
  badLines: number;
  blocked: number;
  warnings: string[];  // 改动 3：compaction 丢数据警告等
}

export interface SyncOptions {
  projectRoot: string;
  config: RelayConfig;
  db?: DB;
  stats?: StatsCounter;
  now?: Date;
  backfillDays?: number;
}

function titleFromMessages(msgs: Array<{ role: string; content: string }>): string | null {
  const first = msgs.find((m) => m.role === 'user' && m.content.trim());
  if (!first) return null;
  return first.content.replace(/\s+/g, ' ').trim().slice(0, 60);
}

// [fork 0922] 会话水位线：内容签名未变 且 会话仍在库里 → 整跳过（discover 仍跑，ingestOne 清零）。
// 背景：N 个项目守护各自监听同一批源目录，源库任何写入都触发所有守护各跑一轮 cycle，
// 每个 cycle 又对每个已知会话跑 3-4 条查询——活跃时段单守护 7.5% 单核，守护越多放大越狠。
// 签名铁律：内容由 adapter.changeProbe（zcode=MAX(rowid) 聚合，每周期 2 条 SQL）决定；
// 文件型源退回 mtimeMs+sizeBytes。不得只用 mtime——内容变更未必 bump mtime（上游测试契约）。
// "仍在库里"缺一不可（上游测试抓出的真缺陷）：rebuild/forget/手动删行后库与签名脱钩，
// 没有它重建后的库永远收不到重摄。已知会话集=每周期一条本地聚合查询，代价毫秒级。
// 内存态即够：守护重启后首轮全量（本就是补账需求）；10 分钟一次全量清扫兜底一切"以为没变其实变了"。
const syncWatermark = new Map<string, string>();
let lastFullSweep = 0;

export async function runSync(opts: SyncOptions): Promise<SyncStats> {
  const root = opts.projectRoot;
  const cfg = opts.config;
  const mode = cfg.capture.mode;
  const result: SyncStats = { mode, discovered: 0, newSessions: 0, newMessages: 0, resumed: 0, badLines: 0, blocked: 0, warnings: [] };

  if (mode === 'off') return result;

  // [fork 0922] 10 分钟全量清扫：清水位线跑一轮完整 ingest，堵一切"以为没变其实变了"的边角
  if (Date.now() - lastFullSweep > 600_000) syncWatermark.clear();
  lastFullSweep = Date.now();

  // 改动 1：注册表初始化（含 custom adapter 加载）——[fork 56d54d0] 原本连调两次，
  // 第二次因 customLoaded 守卫恒返回空结果，custom adapter 的加载错误从未上报
  const customResult = ensureRegistered(root);
  for (const err of customResult.errors) result.warnings.push(`custom adapter 加载失败：${err}`);

  const own = !opts.db;
  const db = opts.db ?? createDb(dbFile(root));
  const projectId = cfg.identity.project_id ?? projectIdOf(root);
  // [fork 0922] 已知会话集：库里现存 (source, source_session_id)——水位线跳过的第二个必要条件
  const knownSessions = new Set<string>(
    (db.prepare("SELECT source || ':' || source_session_id AS k FROM sessions WHERE project_id = ?").all(projectId) as Array<{ k: string }>).map(r => r.k)
  );
  const ignoreRules = loadIgnoreRules(root);
  // forget 防复活次级防线（设计 v4 §3.2）：入口整表载入一次，ingest 内 Set 判定
  const tombstones = loadTombstones(db);
  const backfillCutoffMs = opts.backfillDays
    ? (opts.now ?? new Date()).getTime() - opts.backfillDays * 86400_000
    : -Infinity;
  // [recall 1202] 当前分支：新会话第一次入库时记一次（git 桥关着 / 不是仓库 → null），整轮最多问 git 一次
  let branchPromise: Promise<string | null> | null = null;
  const branch = gitEnabled(cfg) ? () => (branchPromise ??= currentBranch(root)) : undefined;

  try {
    for (const source of cfg.capture.sources) {
      // 改动 1：从注册表取 adapter（不再 if/else）
      const adapter = get(source);
      if (!adapter) {
        result.warnings.push(`未知会话源：${source}（可用：${list().map(a => a.id).join(', ')}）`);
        continue;
      }
      const aConfig = adapterConfig(cfg, source);
      const discovered = adapter.discover(root, aConfig);
      // [fork 0922] 内容签名探针：每源每周期一次聚合查询；无探针的源退回 mtime+size
      const probe = adapter.changeProbe?.(aConfig);

      for (const ds of discovered) {
        result.discovered++;
        if (ds.mtimeMs < backfillCutoffMs) continue;

        // 墓碑（forget 次级防线）：被遗忘会话的新字节直接丢弃，游标也不推进
        if (tombstones.has(`${ds.source}:${ds.sourceSessionId}`)) {
          result.blocked++;
          continue;
        }

        // 两层 ignore
        if (isSessionBlocked(ignoreRules, { source: ds.source, sourceSessionId: ds.sourceSessionId, title: ds.title ?? null, sourceFile: ds.sourceFile })) {
          result.blocked++;
          opts.stats?.increment('blocked_by_ignore');
          continue;
        }

        // [fork 0922] 水位线：内容签名未变 且 会话仍在库里 → 跳过（rebuild/forget/删行后自动失效）
        const wmKey = `${ds.source}:${ds.sourceSessionId}`;
        const sig = probe
          ? probe.get(ds.sourceSessionId)
          : (ds.mtimeMs !== undefined ? `${ds.mtimeMs}:${ds.sizeBytes}` : undefined);
        if (sig !== undefined && syncWatermark.get(wmKey) === sig && knownSessions.has(wmKey)) continue;

        await ingestOne(db, ds, { mode, projectId, cfg, result, stats: opts.stats, ignoreRules, tombstones, source, aConfig, root, branch });
        if (sig !== undefined) syncWatermark.set(wmKey, sig);
      }
    }
  } finally {
    if (own) db.close();
  }
  return result;
}

/** 供 save/CLI 使用的发现器（注册表版） */
export function discoverAll(root: string, cfg: RelayConfig): DiscoveredSession[] {
  ensureRegistered(root);
  const out: DiscoveredSession[] = [];
  for (const source of cfg.capture.sources) {
    const adapter = get(source);
    if (!adapter) continue;
    out.push(...adapter.discover(root, adapterConfig(cfg, source)));
  }
  return out;
}

/** 手动 save 专用（D2 并存范式） */
export async function captureSessions(opts: {
  projectRoot: string;
  config: RelayConfig;
  db: DB;
  sessions: DiscoveredSession[];
  stats?: StatsCounter;
}): Promise<SyncStats> {
  const cfg = opts.config;
  const result: SyncStats = { mode: 'manual', discovered: opts.sessions.length, newSessions: 0, newMessages: 0, resumed: 0, badLines: 0, blocked: 0, warnings: [] };
  const ignoreRules = loadIgnoreRules(opts.projectRoot);
  const tombstones = loadTombstones(opts.db);
  const projectId = cfg.identity.project_id ?? projectIdOf(opts.projectRoot);
  ensureRegistered(opts.projectRoot);

  for (const ds of opts.sessions) {
    if (tombstones.has(`${ds.source}:${ds.sourceSessionId}`)) {
      result.blocked++;
      // C7：save 命中遗忘闸必须非静默（用户在场）；自动守护路径（runSync）只计数防刷屏
      result.warnings.push(`会话「${ds.title ?? ds.sourceSessionId}」曾被 srelay forget，已拒绝重新收录（如确需恢复：删除墓碑表对应行与 .sessionrelayignore 的 session: 规则后 rebuild）`);
      continue;
    }
    if (isSessionBlocked(ignoreRules, { source: ds.source, sourceSessionId: ds.sourceSessionId, title: ds.title ?? null, sourceFile: ds.sourceFile })) {
      result.blocked++;
      opts.stats?.increment('blocked_by_ignore');
      result.warnings.push(`会话「${ds.title ?? ds.sourceSessionId}」被忽略规则拦截（.sessionrelayignore），未存储`);
      continue;
    }
    const adapter = get(ds.source);
    if (!adapter) { result.warnings.push(`未知源：${ds.source}`); continue; }
    await ingestOne(opts.db, ds, { mode: 'full', projectId, cfg, result, stats: opts.stats, ignoreRules, tombstones, source: ds.source, aConfig: adapterConfig(cfg, ds.source), origin: 'manual', root: opts.projectRoot,
      branch: gitEnabled(cfg) ? () => currentBranch(opts.projectRoot) : undefined });
  }
  return result;
}

/**
 * [recall 1202] 写事务重试。两个写进程撞车（守护的 30 秒周期 + 手动 `srelay sync`，后者还会顺手把守护拉起来）
 * 时 SQLite 抛 SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT；busy_timeout 管不到后者（读快照过期必须立刻报错）。
 * 此前 `srelay sync` 因此整个命令崩掉（实测）。短退避重试几轮即可——事务整体重跑，幂等。
 */
export async function writeTx<T>(run: () => T, attempts = 8, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return run();
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (i >= attempts || (code !== 'SQLITE_BUSY' && code !== 'SQLITE_BUSY_SNAPSHOT')) throw e;
      await sleep(30 * (i + 1));
    }
  }
}

async function ingestOne(
  db: DB,
  ds: DiscoveredSession,
  ctx: { mode: string; projectId: string; cfg: RelayConfig; result: SyncStats; stats?: StatsCounter; ignoreRules: string[]; tombstones: Set<string>; source: string; aConfig: import("../adapters/types.js").AdapterConfig; origin?: 'auto' | 'manual'; root: string; branch?: () => Promise<string | null> },
): Promise<void> {
  const adapter = get(ds.source);
  if (!adapter) return;

  // 墓碑（forget 次级防线）：读都不读，直接丢弃（主防线 session: ignore 在入口已挡）
  if (ctx.tombstones.has(`${ds.source}:${ds.sourceSessionId}`)) {
    ctx.result.blocked++;
    return;
  }

  const cursorBefore = getCursor(db, ds.source, ds.sourceFile);
  const read = await adapter.readNew(ds, cursorBefore, ctx.aConfig);
  ctx.result.badLines += read.badLines;

  // 改动 3：compaction 丢数据检测
  if (adapter.detectCompaction) {
    const compaction = adapter.detectCompaction(ds, ctx.aConfig);
    if (compaction && compaction.estimatedDeleted > 10) {
      const sessionRow = db.prepare(
        'SELECT id FROM sessions WHERE source = ? AND source_session_id = ?'
      ).get(ds.source, ds.sourceSessionId) as { id: string } | undefined;
      if (sessionRow) {
        const hasCompMsg = (db.prepare(
          "SELECT COUNT(*) n FROM messages WHERE session_id = ? AND role = 'system' AND content LIKE '[上下文压缩摘要]%'"
        ).get(sessionRow.id) as { n: number }).n > 0;
        if (!hasCompMsg) {
          ctx.result.warnings.push(
            `⚠️ 会话「${ds.title ?? ds.sourceSessionId}」检测到上下文压缩，约 ${compaction.estimatedDeleted} 条原始消息可能已丢失（建议开启守护 srelay watch --install-service）`
          );
        }
      }
    }
  }

  const firstUserTitle = titleFromMessages(read.messages);
  const lastEventAt = read.messages.length > 0
    ? (read.messages[read.messages.length - 1].createdAt ?? ds.updatedAt ?? new Date().toISOString())
    : ds.updatedAt ?? new Date().toISOString();

  // 两层 ignore：入库前 title 复查（用已导入的 isSessionBlocked，不用动态 import）
  if (isSessionBlocked(ctx.ignoreRules, { source: ds.source, sourceSessionId: ds.sourceSessionId, title: ds.title ?? firstUserTitle, sourceFile: ds.sourceFile })) {
    ctx.result.blocked++;
    ctx.stats?.increment('blocked_by_ignore');
    db.transaction(() => recordCursor(db, ds.source, ds.sourceFile, read.cursor, { badLines: read.badLines }))();
    return;
  }

  // [recall 1202] 新会话第一次入库时记下当前分支（每轮同步最多问一次 git，由 runSync 惰性缓存）；
  // 已在库里的会话不动——历史会话是在哪条分支上做的，不靠"现在的分支"去猜
  const known = db.prepare('SELECT 1 FROM sessions WHERE source = ? AND source_session_id = ?').get(ds.source, ds.sourceSessionId);
  const gitBranch = !known && ctx.branch ? await ctx.branch() : undefined;

  await writeTx(() => db.transaction(() => {
    const up = upsertCapturedSession(db, {
      source: ds.source,
      sourceSessionId: ds.sourceSessionId,
      projectId: ctx.projectId,
      title: ds.title ?? firstUserTitle,
      createdAt: ds.createdAt ?? lastEventAt,
      lastEventAt,
      sourceFile: ds.sourceFile,
      // [fork 0924] 适配器的来源提示（如 zcode 工作流子代理→workflow）优先于默认 auto
      origin: ds.originHint ?? ctx.origin,
      // [recall 1202] 谱系：父会话 id 是确定性的（源身份哈希），父行还没入库也能先记下，检索归组不依赖父行存在
      parentSessionId: ds.lineage?.parentSourceSessionId ? sessionIdOf(ds.source, ds.lineage.parentSourceSessionId) : undefined,
      sessionKind: ds.lineage?.kind,
      gitBranch,
    });
    if (up.isNew) ctx.result.newSessions++;

    if (!up.isNew && up.prevState !== 'active' && read.messages.length > 0) {
      rollbackSession(db, up.id);
      ctx.result.resumed++;
      ctx.stats?.increment('resumed');
    }

    // 会话复活：归档后新消息到达 → 清除 cleanup_at，回到 hot 层
    if (!up.isNew && read.messages.length > 0) {
      db.prepare('UPDATE sessions SET cleanup_at = NULL WHERE id = ? AND cleanup_at IS NOT NULL').run(up.id);
    }

    if (ctx.mode === 'full') {
      let inserted = 0;
      for (const m of read.messages) inserted += insertMessage(db, { sessionId: up.id, role: m.role, content: m.content, seqNum: m.seqNum, createdAt: m.createdAt });
      if (inserted > 0) bumpMessageCount(db, up.id, inserted);
      ctx.result.newMessages += inserted;
      // [recall 1202] 工具实际读写过的文件 → session_files(kind='tool')。只在 full 模式记：
      // meta 模式承诺"不存正文"，文件路径同样可能是敏感信息，不往里加。
      if (read.toolFiles && read.toolFiles.length > 0) upsertSessionToolFiles(db, up.id, read.toolFiles, ctx.root);
    } else {
      bumpMessageCount(db, up.id, read.messages.length);
      ctx.result.newMessages += read.messages.length;
    }

    recordCursor(db, ds.source, ds.sourceFile, read.cursor, {
      badLines: read.badLines,
      suspect: read.badLines > 50,
    });
  })());
}
