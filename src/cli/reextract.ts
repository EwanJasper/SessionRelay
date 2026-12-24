// srelay reextract（design-recall §4）：按当前提取规则重跑会话的元数据提取。
// 提取规则变了（路径正则收紧、注入消息过滤、文件索引）之后，已确认的会话不会自己重算——
// judge 只在状态转换时提取一次。这个命令把它们批量刷一遍。
// 不用 srelay rebuild 代替：它只搬迁 imported 会话，手动笔记 / 标签 / 人工摘要都不会进新库。
// 清除历史注入消息的全文索引，保留原文。其余只动提取产物（topics / decisions / questions / files / summary_rule / meta_text + session_files 的 mention 行），
// 不改状态、不动 user_tags / user_summary、不碰工具调用索引（tool 行由 sync 从源端写）。
import { loadConfig } from '../shared/config.js';
import { findSessionByPrefix, refreshExtraction } from '../store/db.js';
import { requireRoot, openRelayDb, pc } from './ui.js';

export async function cmdReextract(opts: { id?: string; all?: boolean; json?: boolean; vectors?: boolean }): Promise<void> {
  const root = requireRoot();
  const cfg = loadConfig(root);
  const db = openRelayDb(root);
  const project = cfg.identity.project_id ?? root;
  const started = Date.now();
  try {
    let ids: string[];
    if (opts.id) {
      const s = findSessionByPrefix(db, opts.id, project);
      if (!s) { console.log(pc.red('✗ 未找到会话：') + opts.id); process.exitCode = 2; return; }
      ids = [s.id];
    } else {
      // 只跑还有消息正文的会话。归档（正文已释放，只留决策骨架）和只带元数据的 imported 会话
      // 没有正文可提取——跑一遍会把它们的 decisions / topics 清空
      ids = (db.prepare(
        `SELECT s.id FROM sessions s
         WHERE s.project_id = ? AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
         ORDER BY s.created_at`,
      ).all(project) as Array<{ id: string }>).map((r) => r.id);
    }
    const mentionBefore = (db.prepare("SELECT COUNT(*) AS n FROM session_files WHERE kind = 'mention'").get() as { n: number }).n;
    const failed: Array<{ id: string; error: string }> = [];
    let done = 0;
    const total = ids.length;
    for (const id of ids) {
      try {
        if (db.transaction(() => refreshExtraction(db, id, { root, cleanIndex: true }))()) done++;
      } catch (e) {
        failed.push({ id, error: (e as Error).message });
      }
      // jieba 分词是 CPU 活：大库一次要跑几十秒到几分钟，每 20 个报一次进度
      if (!opts.json && (done + failed.length) % 20 === 0 && done + failed.length < total) {
        console.log(pc.dim(`  … ${done + failed.length}/${total}`));
      }
    }
    const mentionAfter = (db.prepare("SELECT COUNT(*) AS n FROM session_files WHERE kind = 'mention'").get() as { n: number }).n;
    const elapsedMs = Date.now() - started;
    // --vectors：语义向量也按干净输入重算。此前向量把注入的 boilerplate（AGENTS.md 转储、工具回显）当成
    // 会话开头，各会话的向量因此高度相似；提取规则变干净后不重算，语义检索仍带着旧账
    let reembedded = 0;
    if (opts.vectors) {
      if (!cfg.semantic?.enabled) {
        if (!opts.json) console.log(pc.yellow('  语义检索未启用，跳过向量重算'));
      } else {
        const { digestSemantic } = await import('../search-svc/semantic.js');
        if (ids.length > 0) db.prepare(`DELETE FROM session_vectors WHERE session_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
        for (;;) {
          const r = await digestSemantic(db, cfg, { projectId: project, limit: 100 });
          reembedded += r.embedded;
          if (r.embedded === 0) break;
        }
      }
    }
    if (opts.json) {
      console.log(JSON.stringify({ reextracted: done, failed, mentionRowsAdded: Math.max(0, mentionAfter - mentionBefore), reembedded, elapsedMs }, null, 2));
      if (failed.length > 0) process.exitCode = 1;
      return;
    }
    console.log(pc.green('✓') + ` 重提取 ${done} 个会话 · 正文提及文件索引 ${mentionAfter} 行${reembedded > 0 ? ` · 重算向量 ${reembedded} 个` : ''} · ${Math.round((Date.now() - started) / 1000)}s`);
    if (failed.length > 0) {
      console.log(pc.yellow(`  ${failed.length} 个失败：`) + failed.slice(0, 5).map((f) => `${f.id}（${f.error}）`).join('；'));
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}
