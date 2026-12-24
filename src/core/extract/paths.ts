// 文件路径规范化（docs/design-recall.md §4）。
// session_files.path 统一成"项目内相对路径，否则绝对路径"，一律 / 分隔——和 git 的路径写法一致，
// 查询时传全路径、相对路径或只传文件名都能命中（全路径比对 path 列，文件名比对 basename 列）。
import fs from 'node:fs';
import path from 'node:path';

export function fileBasename(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** 入库用：反斜杠归一、去掉开头的 ./；在项目根下的绝对路径转成相对路径 */
export function normalizeFilePath(p: string, root?: string): string {
  let q = p.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (q && root && path.isAbsolute(q)) {
    const rel = path.relative(root, q);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) q = rel.replace(/\\/g, '/');
  }
  return q;
}

/** 查询用：把用户/Agent 传进来的路径变成能和 path 列比对的形式（同样处理项目根前缀） */
export function normalizePathQuery(p: string, root?: string): { path: string; basename: string } {
  const cleaned = p.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^file:\/\/\/?/i, '');
  const n = normalizeFilePath(cleaned, root);
  return { path: n, basename: fileBasename(n) };
}

/**
 * 提取时文件是否还在（1/0）；判断不了返回 null（只有文件名没有目录、或没给项目根）。
 * 只标注不丢弃——历史会话提到的已删文件仍是有效线索（"上次改的那个文件后来删了"本身是信息）。
 * bareIsRootRelative：工具入参里的相对路径（含光文件名，如 ".gitignore"）就是相对项目根的，照此判断；
 * 正文里提取出来的光文件名不知道在哪个目录，保持 null（硬按根目录去找会把"在子目录里"误标成"已删"）。
 */
export function fileExistsUnder(root: string | undefined, p: string, bareIsRootRelative = false): number | null {
  if (!root) return null;
  try {
    const abs = path.isAbsolute(p) ? p : p.includes('/') || bareIsRootRelative ? path.join(root, p) : null;
    if (!abs) return null;
    return fs.existsSync(abs) ? 1 : 0;
  } catch {
    return null;
  }
}
