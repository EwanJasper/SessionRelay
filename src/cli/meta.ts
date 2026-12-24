// srelay decisions / history / unresolved（方针 §8.2；验收：决策列表含出处 D10）
import { loadConfig } from '../shared/config.js';
import { listDecisions, listUnresolved } from '../store/db.js';
import { fileHistory, commitsForFile } from '../search-svc/file-history.js';
import { requireRoot, openRelayDb, pc, fmtDate } from './ui.js';

export async function cmdDecisions(opts: { topic?: string; source?: string; limit?: number; json?: boolean }): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  try {
    // [fork] listDecisions 升序返回（全列表"按时间"语义）；但 limit 语义应取"最近 N 条"——
    // 原实现 slice(0, limit) 取的是最老的 N 条，简报/CLI 的"最近决策"永远显示陈年旧账
    const all = listDecisions(db, cfg.identity.project_id ?? root, { topic: opts.topic, source: opts.source });
    const rows = all.slice(-(opts.limit ?? 20)).reverse();
    if (opts.json) { console.log(JSON.stringify({ count: rows.length, decisions: rows }, null, 2)); return; }
    if (rows.length === 0) {
      console.log(pc.dim('（暂无已确认决策。会话 confirmed 后自动提取——见 srelay list --state pending）'));
      return;
    }
    console.log(`共 ${rows.length} 条决策（按时间）：\n`);
    for (const r of rows) {
      console.log(`${pc.dim(fmtDate(r.at))} [${r.source}] ${r.text}`);
      console.log(pc.dim(`        出处：「${(r.title ?? '').slice(0, 30)}」 ${r.sessionId} · msg#${r.seq} · srelay show ${r.sessionId} --range ${r.seq}:${r.seq}`));
    }
  } finally {
    db.close();
  }
}

export async function cmdUnresolved(opts: { limit?: number; json?: boolean }): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  try {
    // [fork 0922] 未解决有保质期：14 天自动淡出（老问题没被再问起就该沉底）
    // [staleness 1209] 这条口径收进 store（listUnresolved 默认 14 天）——MCP 与 hook 原先没有同一口径
    const rows = listUnresolved(db, cfg.identity.project_id ?? root, opts.limit ?? 20);
    if (opts.json) { console.log(JSON.stringify({ count: rows.length, unresolved: rows }, null, 2)); return; }
    if (rows.length === 0) { console.log(pc.dim('（暂无未决问题）')); return; }
    for (const r of rows) {
      console.log(`${pc.yellow('◻')} ${r.q}`);
      console.log(pc.dim(`   ${fmtDate(r.at)} [${r.source}] 「${(r.title ?? '').slice(0, 28)}」 ${r.sessionId}`));
    }
  } finally {
    db.close();
  }
}

const ACCESS_LABEL: Record<string, string> = { edit: '改过', read: '读过', mention: '提到', text: '全文' };

export async function cmdHistory(filePath: string, opts?: { json?: boolean; limit?: number }): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  try {
    // [recall 1202] 与 MCP get_file_history 同路（search-svc/file-history.ts）：结构化索引 ∪ 全文检索，谱系折叠
    const r = fileHistory(db, { root, cfg, project: cfg.identity.project_id ?? root, filePath, limit: opts?.limit });
    // 该文件最近 10 次提交（现场问 git；失败/超时只影响这一段）
    const commits = await commitsForFile(root, cfg, r.query.path, 10).catch((e: unknown) => ({ available: false as const, reason: `git 关联失败：${(e as Error).message}` }));
    if (opts?.json) { console.log(JSON.stringify({ ...r, commits }, null, 2)); return; }
    if (r.entries.length === 0 && !(commits.available && commits.commits.length > 0)) { console.log(pc.dim(`没有会话碰过 ${filePath}`)); return; }
    console.log(`${filePath} 出现在 ${r.entries.length} 个会话${r.total > r.entries.length ? `（共 ${r.total} 个，分叉副本已折并）` : ''}：\n`);
    for (const e of r.entries) {
      const kind = e.kind && e.kind !== 'interactive' ? ` ${pc.dim(`[${e.kind}]`)}` : '';
      const at = e.aroundMsg ? pc.dim(` 消息#${e.aroundMsg}`) : '';
      console.log(`${pc.dim(fmtDate(e.createdAt))} ${pc.green(ACCESS_LABEL[e.access] ?? e.access)} [${e.source}] 「${(e.title ?? '').slice(0, 32)}」${kind} ${pc.dim(e.sessionId)}${at}`);
      if (e.matchedPath) console.log(pc.dim(`   实际匹配：${e.matchedPath}`));
      if (e.snippet) console.log(pc.dim(`   ${e.snippet.slice(0, 90)}`));
      if (e.alsoIn?.length) console.log(pc.dim(`   同族另 ${e.alsoIn.length} 条也命中`));
    }
    if (commits.available) {
      if (commits.commits.length > 0) {
        console.log(`\n最近 ${commits.commits.length} 次提交：`);
        for (const c of commits.commits) console.log(`  ${pc.dim(c.at.slice(0, 10))} ${c.hash} ${c.branch ? pc.dim(`[${c.branch}] `) : ''}${c.subject}`);
      }
    } else {
      console.log(pc.dim(`（提交史不可用：${commits.reason}）`));
    }
  } finally {
    db.close();
  }
}
