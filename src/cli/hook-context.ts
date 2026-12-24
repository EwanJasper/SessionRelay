// srelay hook-context（design-recall §10）：ZCode hook 的入口命令。
// 约定与 claude-mem 同型：hook 的 stdout 会被解析成严格 JSON，{"additionalContext": "..."} 会注入对话；
// exit 0 = 通过、2 = 拦截、其它 = 报错。所以这里任何失败（非接入项目 / 库打不开 / stdin 不是 JSON）
// 一律静默 exit 0——hook 出错绝不能影响正常对话，顶多少一条提示。
// stdin 限时读取：hook 环境下 stdin 可能一直不关闭（~/.zcode/hooks/notify_email.py 同款处理）。
import { existsSync } from 'node:fs';
import { findRelayRoot, dbFile, projectIdOf } from '../shared/paths.js';
import { loadConfig } from '../shared/config.js';
import { openReadonly } from '../store/db.js';
import { buildPromptContext, buildSessionStartContext } from '../core/hook/context.js';

export interface HookContextOpts {
  event?: string;         // prompt（默认）| session-start
  text?: string;          // 调试：直接给消息文本，不读 stdin
  payloadJson?: string;   // 测试钩子：直接给 hook 的 stdin JSON
  cwdOverride?: string;   // 测试钩子：指定项目目录（hook 真实运行时用 payload.cwd）
}

/** 限时读 stdin：有数据就收，limitMs 后没关也照常返回（hook 的 stdin 常常不关闭） */
function readStdin(limitMs: number): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(buf); } };
    const timer = setTimeout(finish, limitMs);
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c: string) => { buf += c; });
      process.stdin.on('end', () => { clearTimeout(timer); finish(); });
      process.stdin.on('error', () => { clearTimeout(timer); finish(); });
    } catch { clearTimeout(timer); finish(); }
  });
}

export async function cmdHookContext(opts: HookContextOpts): Promise<void> {
  const dbg = !!process.env.SRELAY_HOOK_DEBUG;
  const fail = (msg: string) => { if (dbg) process.stderr.write(`[hook-context] ${msg}\n`); };
  try {
    let payload: Record<string, unknown> = {};
    if (opts.text !== undefined) {
      payload = { task: opts.text };
    } else if (opts.payloadJson !== undefined) {
      payload = JSON.parse(opts.payloadJson);
    } else {
      const raw = await readStdin(1500);
      if (raw.trim()) payload = JSON.parse(raw);
    }
    const dir = opts.cwdOverride
      || (typeof payload.cwd === 'string' && payload.cwd)
      || process.cwd();
    const root = findRelayRoot(dir);
    if (!root) return fail(`no relay root under ${dir}`); // 非接入项目：静默通过
    const file = dbFile(root);
    if (!existsSync(file)) return fail('db missing');
    const cfg = loadConfig(root);
    const project = cfg.identity.project_id ?? projectIdOf(root);
    const db = openReadonly(file);
    let context: string | null;
    if ((opts.event ?? 'prompt') === 'session-start') {
      context = buildSessionStartContext(db, project);
    } else {
      // prompt 文本键名防御式兼容：ZCode hook 载荷实测用 task（notify_email.py 同款），其它键名兜底
      const prompt = [payload.task, payload.prompt, payload.user_prompt]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? '';
      context = buildPromptContext(db, project, prompt)?.context ?? null;
    }
    db.close();
    if (context) console.log(JSON.stringify({ additionalContext: context }));
  } catch (e) {
    fail(e instanceof Error ? `${e.message}` : String(e));
  }
}
