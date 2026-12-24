// 会话 ↔ git 桥（design-recall §5）。"为什么这么改"归会话，"改了什么"归 git：
// 这里不存提交内容，只在查询时现场问 git（rev-parse / log / name-rev；execFile 直调、不走 shell、不联网）。
// 关联可信度分三档，输出时标明——不让 AI 把"时间上撞得到"当成"这个会话改的"：
//   mentioned：提交号在会话自己的消息里出现过（最准）；
//   files：    提交改的文件 ∩ 会话工具读写过的文件 非空；
//   window：   只落在会话时间窗内（并行开了多个会话时有噪音）。
// 分叉会话只认"分叉之后"：ZCode 的 fork 把父会话历史整份复制，复制来的消息保留原始时间戳
//（实测一个 7910 条的 fork 有 5330 条早于分叉时刻），所以按时间切，不必比对正文。
import { execFile } from 'node:child_process';
import path from 'node:path';
import type { DB } from '../../store/db.js';
import { isInjectedMessage } from '../extract/extract.js';

export interface GitCommit {
  hash: string;          // 短哈希
  subject: string;
  author: string;
  at: string;            // 作者时间（ISO）
  files: string[];       // 改动文件（相对项目根）
  branch: string | null; // 现在所在的本地分支（git name-rev；只在远端 / 已删分支上时为 null）
  branchOffset?: number; // 离该分支顶端第几代（0 = 就是顶端；认不出分支时无此字段）
}
export type CodeConfidence = 'mentioned' | 'files' | 'window';
export interface SessionCommit extends GitCommit { confidence: CodeConfidence }
export interface GitUnavailable { available: false; reason: string }

// 超时：git 卡住（大仓库、网络盘、凭据提示）不能拖垮整个工具调用。测试用环境变量调短
const GIT_TIMEOUT_MS = Number(process.env.SRELAY_GIT_TIMEOUT_MS) > 0 ? Number(process.env.SRELAY_GIT_TIMEOUT_MS) : 8000;
const MAX_BUFFER = 32 * 1024 * 1024;
const MAX_COMMITS = 2000;
const END_MARGIN_MS = 60 * 60_000; // 提交常在会话最后一句话之后
const CONF_ORDER: Record<CodeConfidence, number> = { mentioned: 0, files: 1, window: 2 };

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: root, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: 'utf8',
      // 不交互（凭据缺失时直接失败而不是挂住等输入）；不刷新索引（只读查询不该抢 index.lock）
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** git 调用失败的原因（给 AI 看的一句话：超时 / 没装 / git 自己报的错） */
export function gitFailureReason(e: unknown): string {
  const err = e as { killed?: boolean; signal?: string; code?: string | number; message?: string };
  if (err?.killed || err?.signal === 'SIGTERM') return `git 超时（${GIT_TIMEOUT_MS / 1000}s）`;
  if (err?.code === 'ENOENT') return 'git 不在 PATH 里';
  return `git 调用失败：${String(err?.message ?? e).split('\n')[0].slice(0, 160)}`;
}
const reasonOf = gitFailureReason;

export interface RepoInfo { toplevel: string; prefix: string }

/** 项目根对应的仓库信息；不是 git 仓库 / git 不可用 → null。按项目根缓存（进程生命周期内仓库位置不变） */
const repoCache = new Map<string, Promise<RepoInfo | null>>();

export function repoInfo(root: string): Promise<RepoInfo | null> {
  let p = repoCache.get(root);
  if (!p) {
    p = git(root, ['rev-parse', '--show-toplevel'])
      .then((out) => {
        const toplevel = out.trim().replace(/\\/g, '/');
        if (!toplevel) return null;
        const prefix = path.relative(toplevel, path.resolve(root).replace(/\\/g, '/')).replace(/\\/g, '/');
        return { toplevel, prefix: prefix === '' || prefix.startsWith('..') ? '' : prefix };
      })
      .catch(() => null);
    repoCache.set(root, p);
  }
  return p;
}

/** 仅测试用：清缓存 */
export function resetGitCache(): void {
  repoCache.clear();
}

// 记录分隔 \x01，字段分隔 \x02——提交标题里什么字符都可能有，控制字符不会
const PRETTY = '%x01%H%x02%h%x02%an%x02%aI%x02%s';

/** 解析出的提交（带全长哈希，给 name-rev 用；对外输出前剥掉） */
type RawCommit = GitCommit & { fullHash: string };

async function logCommits(root: string, repo: RepoInfo, args: string[]): Promise<RawCommit[]> {
  // 在仓库根目录下跑：pathspec 相对当前目录解释，项目根是仓库子目录时才不会错位
  const out = await git(repo.toplevel, ['-c', 'core.quotepath=off', 'log', '--no-merges', `--pretty=format:${PRETTY}`, '--name-only', ...args]);
  const commits: RawCommit[] = [];
  for (const chunk of out.split('\x01')) {
    if (!chunk) continue;
    const lines = chunk.split('\n');
    const [full, hash, author, at, subject] = lines[0].split('\x02');
    if (!hash) continue;
    const files: string[] = [];
    for (const l of lines.slice(1)) {
      const f = l.trim().replace(/\\/g, '/');
      if (!f) continue;
      // 提交路径相对仓库根；项目根是仓库子目录时去掉前缀，项目外的文件不进 files
      const rel = repo.prefix ? (f.startsWith(`${repo.prefix}/`) ? f.slice(repo.prefix.length + 1) : null) : f;
      if (rel) files.push(rel);
    }
    commits.push({ hash, fullHash: full, subject, author, at, files, branch: null, branchOffset: 0 });
  }
  return commits;
}

/** 给一批提交补"现在在哪个本地分支上"：name-rev 一次调用，输出与入参同序；认不出为 null。
 *  name-rev 对不在分支顶端的提交给的是 main~3（离顶端 3 代）——拆成 branch=main + branchOffset=3 */
async function attachBranches(root: string, commits: RawCommit[]): Promise<void> {
  if (commits.length === 0) return;
  for (let i = 0; i < commits.length; i += 200) {
    const slice = commits.slice(i, i + 200);
    let lines: string[] = [];
    try {
      lines = (await git(root, ['name-rev', '--name-only', '--refs=refs/heads/*', ...slice.map((c) => c.fullHash)])).trim().split('\n');
    } catch { lines = []; }
    slice.forEach((c, j) => {
      const n = (lines[j] ?? '').trim();
      if (!n || n === 'undefined') { c.branch = null; c.branchOffset = undefined; return; }
      // name-rev 的写法：main / main~3 / feature/x^2~1——第一个 ^ 或 ~ 之前是分支名
      const cut = [n.indexOf('~'), n.indexOf('^')].filter((i) => i > 0);
      c.branch = cut.length > 0 ? n.slice(0, Math.min(...cut)) : n;
      const digits = cut.length > 0 ? /^\d+/.exec(n.slice(Math.min(...cut) + 1)) : null;
      c.branchOffset = digits ? Number(digits[0]) : 0;
    });
  }
}

/** 注入块（Claude Code / ZCode 的 system-reminder、environment_context）。
 *  里面常有"Recent commits: 36cbe358 …"这样的 git 状态快照——那是环境注入，不是这个会话做的提交 */
const INJECTED_BLOCK = /<(system-reminder|environment_context)\b[^>]*>[\s\S]*?<\/\1>/g;

/** 会话自己的消息里出现过的十六进制串（≥7 位）——提交号在对话里通常写作 7~10 位短哈希 */
function mentionedTokens(db: DB, s: SessionSpan): Set<string> {
  const tokens = new Set<string>();
  const re = /\b[0-9a-f]{7,40}\b/gi;
  // fork / side chat：复制来的消息早于分叉时刻，不算"这个会话说的"
  const forked = s.session_kind === 'fork' || s.session_kind === 'selection_side_chat';
  const sql = forked ? 'SELECT content FROM messages WHERE session_id = ? AND created_at >= ?' : 'SELECT content FROM messages WHERE session_id = ?';
  const params = forked ? [s.id, s.created_at] : [s.id];
  for (const row of db.prepare(sql).iterate(...params) as Iterable<{ content: string }>) {
    // 整条是注入的（TodoWrite 提醒 / git 状态快照 / AGENTS.md 转储…）跳过；夹在正文中间的注入块剥掉
    if (isInjectedMessage(row.content)) continue;
    for (const m of row.content.replace(INJECTED_BLOCK, '').matchAll(re)) tokens.add(m[0].toLowerCase());
  }
  return tokens;
}

export interface SessionSpan { id: string; created_at: string; last_event_at: string | null; session_kind?: string | null }

export interface SessionCommitsResult {
  available: true;
  commits: SessionCommit[];
  total: number;
  counts: Record<CodeConfidence, number>;
  truncated: boolean;
  window: { since: string; until: string };
}

/** 会话时间窗内的提交 + 三档可信度。默认最多返回 10 条（mentioned → files → window，各按时间倒序） */
export async function sessionCommits(db: DB, root: string, s: SessionSpan, opts?: { limit?: number }): Promise<SessionCommitsResult | GitUnavailable> {
  const limit = Math.max(1, Math.min(opts?.limit ?? 10, 200));
  const repo = await repoInfo(root);
  if (!repo) return { available: false, reason: '项目不是 git 仓库，或 git 不可用' };
  const since = s.created_at;
  const until = new Date(new Date(s.last_event_at ?? s.created_at).getTime() + END_MARGIN_MS).toISOString();
  let all: RawCommit[];
  try {
    all = await logCommits(root, repo, ['--all', `--since=${since}`, `--until=${until}`, '-n', String(MAX_COMMITS)]);
  } catch (e) {
    return { available: false, reason: reasonOf(e) };
  }
  const tokens = mentionedTokens(db, s);
  const toolFiles = new Set((db.prepare("SELECT path FROM session_files WHERE session_id = ? AND kind = 'tool'").all(s.id) as Array<{ path: string }>).map((r) => r.path));
  const counts: Record<CodeConfidence, number> = { mentioned: 0, files: 0, window: 0 };
  const ranked = all.map((c) => {
    let confidence: CodeConfidence = 'window';
    for (let len = 7; len <= 40; len++) {
      if (tokens.has(c.fullHash.slice(0, len))) { confidence = 'mentioned'; break; }
    }
    if (confidence !== 'mentioned' && c.files.some((f) => toolFiles.has(f))) confidence = 'files';
    counts[confidence]++;
    return { ...c, confidence };
  });
  ranked.sort((a, b) => CONF_ORDER[a.confidence] - CONF_ORDER[b.confidence] || b.at.localeCompare(a.at));
  const top = ranked.slice(0, limit);
  try {
    await attachBranches(root, top);
  } catch { /* 分支名是锦上添花，拿不到就留空 */ }
  const commits: SessionCommit[] = top.map(({ fullHash: _drop, ...c }) => c);
  return { available: true, commits, total: ranked.length, counts, truncated: ranked.length > commits.length, window: { since, until } };
}

/** 某文件最近 N 次提交（相对项目根 / 绝对路径都行；不在仓库里 → available:false） */
export async function fileCommits(root: string, filePath: string, limit = 10): Promise<{ available: true; commits: GitCommit[] } | GitUnavailable> {
  const n = Math.max(1, Math.min(limit, 50));
  const repo = await repoInfo(root);
  if (!repo) return { available: false, reason: '项目不是 git 仓库，或 git 不可用' };
  const p = filePath.replace(/\\/g, '/');
  let relToRepo: string;
  if (/^[A-Za-z]:\//.test(p) || p.startsWith('/')) {
    const r = path.relative(repo.toplevel, p).replace(/\\/g, '/');
    if (!r || r.startsWith('..')) return { available: false, reason: '文件不在仓库里' };
    relToRepo = r;
  } else {
    const stripped = p.replace(/^\.\//, '');
    relToRepo = repo.prefix ? (stripped.startsWith(`${repo.prefix}/`) ? stripped : `${repo.prefix}/${stripped}`) : stripped;
  }
  try {
    const commits = await logCommits(root, repo, ['-n', String(n), '--', relToRepo]);
    await attachBranches(root, commits);
    return { available: true, commits: commits.map(({ fullHash: _drop, ...c }) => c) };
  } catch (e) {
    return { available: false, reason: reasonOf(e) };
  }
}

/** 当前分支（入库时记一次用）；detached HEAD / 不是仓库 → null */
export async function currentBranch(root: string): Promise<string | null> {
  try {
    const out = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return out && out !== 'HEAD' ? out : null;
  } catch {
    return null;
  }
}
