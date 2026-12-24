// Scope 装配（方针 §6.4 交集语义 / 技术方案 §3.4）：
// CLI：B ∩ call（人自己管时间窗）；MCP：B ∩ call ∩ A（auto-scope 兜底）
// 逃生口：scope.json 的 mode:'full' 解除环境预设 A/B（30 天窗 + 项目契约）；
// 调用时参数是"这一次要什么"，不随环境预设一起解除（ignore 永在，由捕获层硬边界执行）。
// 详见 docs/design-recall.md §3.1
import type { RelayConfig } from '../../shared/config.js';
import type { ScopePredicate, ScopedWhere } from './evaluator.js';
import { buildScopeFilter } from './evaluator.js';
import { loadScopeFile, type ScopeFile } from './scopeFile.js';

export function autoPredicate(cfg: RelayConfig, now = new Date()): ScopePredicate | null {
  if (cfg.search.auto_days <= 0) return null;
  return { since: new Date(now.getTime() - cfg.search.auto_days * 86400_000).toISOString() };
}

export interface AssembleResult {
  where: ScopedWhere | null;
  scopeFile: ScopeFile | null;
  escaped: boolean; // 环境预设（A/B）是否已解除；为 true 时 where 只可能剩调用参数
  auto: ScopePredicate | null;
}

export function assembleScope(i: {
  root: string;
  cfg: RelayConfig;
  callPred?: ScopePredicate | null;
  includeAuto: boolean; // MCP=true, CLI=false
  now?: Date;
}): AssembleResult {
  const sf = loadScopeFile(i.root);
  // [recall 1202] 原实现：任一档 full → 连调用参数一起丢。实测后果：scope.json 一旦 full，
  // since/until/source/tag/file/topic 全部静默失效（list_sessions 传了筛选和不传一样，且无提示）。
  // 方针 §6.4：调用参数"只能互相收窄"；full 是"收太紧时的逃生口"，放的是环境预设，不是本次请求。
  // 调用谓词自己声明 mode:'full'（内部逃生口）时，仍由 buildScopeFilter 整体放行。
  const escaped = sf?.mode === 'full' || i.callPred?.mode === 'full';
  const b = escaped || !sf ? null : sf.filters;
  const a = escaped || !i.includeAuto ? null : autoPredicate(i.cfg, i.now);
  const where = buildScopeFilter({ b, call: i.callPred ?? null, a });
  return { where, scopeFile: sf, escaped, auto: a };
}
