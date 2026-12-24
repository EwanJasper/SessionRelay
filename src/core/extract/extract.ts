// 元数据提取器（方针 §6.6，规则为主，零 LLM）
// 五件套：files / topics / decisions / key_questions / code_changes
// 已知简化（诚实登记）：topics 为 TF+停用词+用户加权（无跨会话 IDF）；unresolved 为启发式
import { segment } from '../tokenize/tokenizer.js';

export interface Msg {
  role: 'user' | 'assistant';
  content: string;
  seqNum: number;
  createdAt?: string | null;
}

export interface ExtractedMeta {
  files: string[];
  topics: string[];
  decisions: Array<{ text: string; seq: number; at?: string }>;
  questions: Array<{ q: string; seq: number; at?: string; unresolved: boolean }>;
  codeBlockCount: number;
  keyExchanges: Array<{ userText: string; aiText: string; userSeq: number; reason: string }>;
}

// ── 注入消息识别（design-recall §3.3）──
// [recall 1202] ZCode 把系统提醒当 user 角色消息存进会话中段。实测一个 223 会话的项目：
// <total_tokens> 4484 条、<task-notification> 796 条、TodoWrite 提醒 4000+ 条、技能清单 198 条——全是 user 角色。
// 后果：topics 被工具文档的英文词淹没（if / tool / working / todowrite），files_mentioned 被
// C:/Users/…/.zcode/skills/*.md 占满，"只看用户提问"拿回的全是系统提醒。
// 提取、语义向量输入、get_session_detail 默认都整条跳过；存储与全文索引不动（原件可回跳）。
// 只认已知标签/开头，不做 "< 开头即注入" 的泛判——用户贴的 XML 布局（<RelativeLayout>）也是 < 开头。
// [recall 1202b] 第二轮实测（把 36k 条 user 消息按开头聚合，看哪些开头在几十上百个会话里原样重复）：
// ZCode 还有一批不带标签的注入——工具入参回显、AGENTS.md 全文转储、git 状态快照、环境信息、模型名、日期。
// 它们让"只看用户提问"混进 8KB 的工具回显，让 files 提取拿到 AGENTS.md 里的路径，
// 让语义向量把 boilerplate 当成会话开头（各会话的向量因此长得都差不多），让 git 桥把快照里的
// "Recent commits" 当成"这个会话提到的提交"。
// "This session is being continued from a previous conversation"（上下文压缩摘要）故意不列入：它是会话自己的记忆。
const CONTINUATION = /^This session is being continued from a previous conversation\b/;
const INJECTED_HEAD: RegExp[] = [
  /^(?:SessionStart|UserPromptSubmit) hook additional context:/,
  /^The following is the Codex agent history added since your last approval\b/,
  /^&lt;system-reminder\b/i,
  /^<system-reminder\b/i,
  /^<task-notification\b/i,
  /^<total_tokens\b/i,
  /^<subagent-message\b/i,
  /^<environment_context\b/i,
  /^<command-(?:name|message|args)>/,
  /^<local-command-/,
  /^\[SYSTEM NOTIFICATION\b/,
  /^\[Request interrupted/,
  /^The TodoWrite tool/,
  /^The following skills are available/,
  /^Caveat: The messages below/,
  /^Called the [\w.-]+ tool with the following input:/,
  /^Result of calling the [\w.-]+ tool:/,
  /^The user hasn't heard from you in a while\b/,
  /^Available agent types for the Agent tool:/,
  /^You are powered by the model named /,
  // 注意 \s+：真实消息里 "# Environment" 与后文之间是换行（样本曾被空白折叠误导成空格）
  /^# Environment\s+You have been invoked in the following environment/,
  /^# Environment\s+update\b/,
  /^Codebase and user instructions are shown below\./,
  /^As you answer the user's questions, you can use the following context:/,
  /^This session was forked from a previous session message\./,
  /^A plan file exists from plan mode at:/,
  /^Instruction files were re-read when this session started/,
  /^Today's date is \d{4}-\d{2}-\d{2}\.?\s*$/,
  /^The date has changed\. Today's date is now \d{4}-\d{2}-\d{2}/,
  /^Note: [^\n]{0,190}\bwas read before the last conversation/,
];

export function isInjectedMessage(text: string): boolean {
  const head = text.trimStart().slice(0, 200);
  return INJECTED_HEAD.some((re) => re.test(head));
}

// ── files_mentioned：路径正则 ──
// [recall 1202] 收紧：必须以已知扩展名结尾。旧正则的"斜杠开头的任意词"分支把 /Android、/fail、/n1. 这类
// 碎片都当成路径——实测 223 个会话里这类碎片 2522 条、占一半，还把真正的项目文件挤出了"前 20 个"的名额。
// 前置断言排除 / \ . : @ - 和字母数字：URL 中段、路径的后半截不会被单独截出来。
// 路径段里放行中文：docs/需求说明.md 这类文件名不能漏。
const FILE_EXT = 'ts|tsx|js|jsx|mjs|cjs|py|java|kt|kts|go|rs|sql|md|json|ya?ml|toml|xml|css|scss|html|vue|cs|sh|ps1|bat|cmd'
  + '|c|cpp|h|hpp|proto|gradle|rb|php|swift|m|plist|properties|cfg|ini|txt|csv'
  + '|pdf|png|jpg|jpeg|gif|svg|webp|onnx|ttf|otf|so|aar|jar|keystore|jks|zip|apk|cunesaver';
const SEG = '\\w.\\-@+\\u4e00-\\u9fff';
const PATH_RE = new RegExp(
  `(?<![\\\\/\\w.:@\\-])(?:[A-Za-z]:[\\\\/]|~[\\\\/]|\\.\\.?[\\\\/]|[\\\\/])?(?:[${SEG}]+[\\\\/])*[${SEG}]+\\.(?:${FILE_EXT})\\b`,
  'g',
);

const FILE_NOISE = /^(?:v\d+\.\d+.*|\d+\.\d+.*|node_modules.*)$/;
// 依赖 / agent 工具自己的目录不是项目文件：技能清单、插件缓存、构建缓存——实测几乎每个会话都带几十个
const DIR_NOISE = /(?:^|\/)(?:node_modules|\.zcode|\.claude|\.codex|\.cursor|\.vscode|\.git|AppData|\.cache|\.npm|\.gradle|\.idea)(?:\/|$)/i;

/** 不是项目文件的路径：依赖目录、agent 工具自己的目录、版本号碎片、不带协议头的网址。正文提取和工具调用索引共用。 */
export function isNoiseFilePath(p: string): boolean {
  const base = p.slice(p.lastIndexOf('/') + 1);
  return FILE_NOISE.test(base) || DIR_NOISE.test(p) || /^www\./i.test(p);
}

const FILES_CAP = 60;

/**
 * 正文里提到的文件路径。全收集后按出现次数排序（次数相同保持首次出现的顺序），上限 FILES_CAP。
 * 此前"取到 20 个就停"：开场几条消息先把名额占满，后面真正改的文件进不来（实测 164/223 个会话顶到上限）。
 */
export function extractFiles(texts: string[]): string[] {
  const freq = new Map<string, number>();
  for (const t of texts) {
    for (const m of t.match(PATH_RE) ?? []) {
      const p = m.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
      if (p.length < 4 || p.length > 200 || isNoiseFilePath(p)) continue;
      freq.set(p, (freq.get(p) ?? 0) + 1);
    }
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, FILES_CAP).map(([k]) => k);
}

// ── topics：TF + 停用词 + 用户消息双倍权重 ──
const STOPWORDS = new Set([
  '我们', '你们', '他们', '这个', '那个', '什么', '怎么', '为什么', '可以', '应该', '就是',
  '还是', '然后', '以及', '但是', '如果', '因为', '所以', '现在', '已经', '可能', '需要',
  '使用', '进行', '讨论', '一下', '一个', '一些', '或者', '这些', '那些', '自己', '里面',
  '上面', '下面', '直接', '基本', '时候', '地方', '东西', '问题', '方案', '看看', '出来',
  'the', 'a', 'an', 'is', 'are', 'to', 'for', 'of', 'and', 'or', 'in', 'on', 'with',
  'this', 'that', 'you', 'i', 'we', 'it', 'be', 'as', 'at', 'by', 'from', 'not', 'will',
]);

export function extractTopics(msgs: Msg[]): string[] {
  const freq = new Map<string, number>();
  for (const m of msgs) {
    for (const t of segment(m.content, { keepSingles: false })) {
      if (t.length < 2 || STOPWORDS.has(t) || /^\d+$/.test(t)) continue;
      freq.set(t, (freq.get(t) ?? 0) + (m.role === 'user' ? 2 : 1));
    }
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k]) => k);
}

// ── decisions：句式匹配（方针 §6.6："决定/选择/采用/放弃/最终用"） ──
// [fork 0924] 弱触发词（不用/直接用/优先用/统一用）只认句首附近——它们是高频连接词，
// 句中出现时多为普通叙述（mc整合包实测：71% 决策碎片来自这类误命中）
const DECISION_STRONG = /(决定|选择|采用|最终用|最终选|定下|敲定|改为|改用|换成|切换到|升级到|切换成|放弃|弃用)[^。！？!?\n]{2,80}/;
const DECISION_WEAK_ANCHORED = /^[^。！？!?\n]{0,4}(?:不用|直接用|优先用|统一用|改为使用)[^。！？!?\n]{2,80}/;
const DECISION_RES: RegExp[] = [
  DECISION_STRONG,
  DECISION_WEAK_ANCHORED,
  /([^。！？!?\n]{2,30}(?:方案|选型|策略|架构|库|协议|格式|命名|引擎|分词|存储|模式)(?:定为|确定为|选定为|采用|敲定))[^。！？!?\n]{0,40}/,
];
/** 便宜的前置过滤：消息里连触发词的字都没有，就不必切句跑三条正则 */
const DECISION_PRE = /决定|选择|采用|最终|定下|敲定|改为|改用|换成|切换|升级|放弃|弃用|不用|直接用|优先用|统一用|定为/;

// Markdown 块级开头：下一行若是这些，换行就是边界而不是段内软换行
const BLOCK_START = /^\s{0,3}(?:#{1,6}\s|[-*+]\s|\d{1,3}[.、)]\s|```|\|)/;
const HEADING_LINE = /^\s{0,3}#{1,6}\s/;

function sentences(text: string): string[] {
  // [fork 0924] 软换行合并：Markdown 段内硬换行不再腰斩句子——
  // 只有"上一行以句末标点收尾"或"下一行是空行"时换行才是切分点
  // [staleness 1209] 再加两条边界：下一行是块级开头（标题/列表/表格/围栏），或上一行是标题。
  // 实测（项目 A 库 1369 个决策候选）："修复：\n- 改用 X" 这类列表项被粘进上一行后，
  // 从句中截出的半句带上了下一项的开头（"…；- 后端 `pageRestore`"），标题行里的动词也被当成了决策
  // （"## 三、请在正式库执行的 SQL（…换成该单位编号）"）。
  const merged: string[] = [];
  for (const line of text.split('\n')) {
    const prev = merged[merged.length - 1];
    const joinable = prev !== undefined && prev !== '' && line !== ''
      && !/[。！？!?]$/.test(prev) && !BLOCK_START.test(line) && !HEADING_LINE.test(prev);
    if (joinable) merged[merged.length - 1] = prev + line;
    else merged.push(line);
  }
  return merged.join('\n').split(/(?<=[。！？!?]|\n)/).map((s) => s.trim()).filter(Boolean);
}

// [fork 0922] 决策合理性守卫：正则只管"句首有触发词"，不管句子长什么样——
// 实测垃圾三来源：看板表格行（| 分隔）、Markdown 粗体残片（**）、消息内嵌 JSON 转义串。
// 在抽取端拒收，比事后清洗数据治本。
function plausibleDecision(text: string): boolean {
  const t = text.trim();
  if (t.length < 6) return false; // 纯碎片（"决定装哪些："）
  if (/[:：|]\s*$/.test(t)) return false; // 半句：以冒号/竖线收尾
  if (/\*\*\s*$/.test(t) || /^\*\*/.test(t)) return false; // Markdown 粗体残片
  if ((t.match(/\|/g) ?? []).length >= 2) return false; // 表格行
  if (/"(?:confirmed|title|session_id)"\s*:/.test(t) || /\}\s*,\s*\{/.test(t)) return false; // 内嵌 JSON 残片
  if (/^[）)】」"'、，。]/.test(t)) return false; // [fork 0924] 以闭括号/标点开头=句子中段截出的残片
  if (/\*\*/.test(t)) return false; // [fork 0924] 任意位置的粗体残片（mid-text ** 也是格式污染）
  const pairs = (t.match(/[（(「『【]/g) ?? []).length - (t.match(/[）)】」』】]/g) ?? []).length;
  if (pairs !== 0) return false; // [fork 0924] 括号不配对=腰斩碎片
  return true;
}

/** 每个会话保留的决策条数：取最新的 N 条（此前取最早的 10 条，长会话的决策永远停在开头） */
export const DECISIONS_CAP = 10;

/** 去重（键 = 前 20 字，留首现）后保留最新 N 条，时间顺序不变。全量提取与增量刷新共用，两条路径口径一致 */
export function keepLatestDecisions<T extends { text: string }>(list: T[], cap = DECISIONS_CAP): T[] {
  const seen = new Set<string>();
  const uniq: T[] = [];
  for (const d of list) {
    const key = (d.text ?? '').slice(0, 20);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniq.push(d);
  }
  return uniq.length > cap ? uniq.slice(-cap) : uniq;
}

// ── [staleness 1209] 决策守卫 ──
// 规则不是凭想象写的：对真实记忆库的全量候选做过归类抽样（项目 A 1369 条 / 项目 B 804 条），
// 噪音大头是下面这几类。每条只拒收"几乎不可能是决策"的形态，拿不准的一律放行——漏掉一条真决策比留一条噪音代价大。
const BLOCK_MARKER = /^(?:#{1,6}|[-*+]|\d{1,3}[.、)])\s+/; // 句首的 Markdown 列表/标题标记
const TODO_ITEM = /^\s*(?:[-*+]\s*)?\[[ xX~-]\]/; // 待办清单项（任务名，不是决策）
// 问句：以问号或"吗/呢"收尾，或以疑问词开头（"是否采用 JWT 还需要讨论"）
const QUESTION_END = /(?:[？?]|[吗呢])\s*$/;
const QUESTION_START = /^(?:是否|要不要|能否|能不能|可不可以|可否|为什么|为啥|为何|怎么|如何|哪个|哪些|哪种|谁|何时|什么时候)/;
// 待定事项被写成了决策句："决定是否…""决定要不要…""决定怎么…""采用 A 还是 B"——恰恰是制造错误记忆的那一类
const PENDING_CHOICE = /(?:决定|选择|采用)[^，。；]{0,16}(?:是否|要不要|会不会|能否|能不能|可不可以|可否|怎么|如何|为什么)/;
// "定下来再谈""等定下后再说"：事情还没定
const PENDING_SETTLE = /^定下(?:来)?(?:再|后|前)/;
// "还是"两义：二选一（待定）vs "决定还是用 X"（已定）
const DECIDED_STILL = /(?:决定|选择|最终)还是(?:用|采用|选|保留|保持|沿用|走|不|先|按|以|继续|使用)/;
// 碎片：制表符画出的框线 / 注释定界符 / 盘符绝对路径 / SQL 转储
const FRAGMENT_MARK = /[│┃┌┐└┘├┤┬┴┼═║╔╗╚╝]|-->|<!--|\]\]>|[A-Za-z]:[\\/]|union\s+all|count\s*\(\s*\*\s*\)|\bgroup\s+by\b|\b(?:left|right|inner|outer)\s+join\b|select\s+[\w.*\s,`]{1,60}\sfrom\s/i;
// "决定"作"取决于"讲时，它前面是指出主语的词（这决定…/用来决定…/会决定…），或是"影响：决定…"这类小标题
const DETERMINER_BEFORE = /(?:这|此|那|由|用来|用以|能|会|将|可以|要|得)$/;
const LABEL_BEFORE = /(?:影响|后果|原因|结果|作用|效果|意味着|说明|表明|证明|关键|前提|本质)[：:]?\s*$/;
// 弱触发词前面带情态词 = 叙述将来/过去（"中台会直接用这个值"），不是拍板
const WEAK_MODAL = /^[^。！？!?\n]{0,4}(?:会|将|曾)(?:不用|直接用|优先用|统一用|改为使用)/;

/** 触发词自身的歧义用法：决定性 / 选择框 / "查询、选择、打印" / 替换成 / 表格单元格外溢 */
function triggerMisuse(text: string, before: string): boolean {
  if (/^决定[性权论书因]/.test(text)) return true;
  if (/^最终用户/.test(text)) return true; // "最终用"户
  if (/^定下的/.test(text)) return true; // "昨天定下的技术方案"是名词修饰
  // "选择"当名词/UI 术语讲：查询、选择、打印 / 选择框 / 选择器 / 选择模式 / "选择的优先级" / "明确的选择，…" / "显式选择后…" / "选择：A 或 B"
  if (/^选择[、和与及或见框器题性栏/,，：:后模式的态]/.test(text)) return true;
  if (/^采用率/.test(text)) return true;
  if (/^采用/.test(text) && /[中里]$/.test(before)) return true; // "…的用法已在其他方法中采用"
  if (/^[弃放]弃的/.test(text)) return true; // "已弃用的 AC57 表"是名词修饰，不是拍板
  if (/^换成/.test(text) && /[替转调交互]$/.test(before)) return true;
  if (/^切换到.{0,20}(?:分支|branch|目录|标签|窗口|页面)/i.test(text)) return true; // 切分支/切目录是操作步骤
  if (/^(?:决定|选择)\s*\|/.test(text)) return true;
  if (/^决定/.test(text)) {
    if (before.length > 16) return true; // "决定"离句首很远：主语是一整句（"…——这决定全表扫描时每行付出多大代价"）
    if (DETERMINER_BEFORE.test(before) || LABEL_BEFORE.test(before)) return true;
  }
  return WEAK_MODAL.test(text);
}

interface DecisionCandidate {
  text: string;   // 截断对齐后的决策文本
  s: string;      // 剥掉列表/标题标记后的整句（问句、待办项按整句判）
  before: string; // 触发词之前的半句（判"决定"是不是"取决于"用）
  atStart: boolean; // 触发词是否在句首
  heading: boolean; // 这一句是不是 Markdown 标题行
}

/** 一句 → 决策候选（未过守卫）。不是决策句返回 null */
function decisionCandidate(raw: string): DecisionCandidate | null {
  const heading = HEADING_LINE.test(raw);
  const s = raw.replace(BLOCK_MARKER, '').trim();
  if (!s) return null;
  for (const re of DECISION_RES) {
    const hit = s.match(re);
    if (!hit) continue;
    // [fork 0924] 截断对齐（mc整合包反馈）：超长时在最近的停顿处切，再剥尾部括号/引号残片；
    // 原 90 字符硬切会产生"石头船放大时质量爆炸增长"这类半句
    let text = hit[0].replace(/\s+/g, ' ').trim();
    // 粘连进来的下一项（"；- 后端…"）与代码围栏之后的内容不属于这句
    const cut = text.search(/\s+-\s|(?<=[；：:，,）)])-\s|```/);
    if (cut > 0) text = text.slice(0, cut);
    if (text.length > 90) {
      const w = text.slice(0, 90);
      const i = Math.max(
        w.lastIndexOf('，'), w.lastIndexOf('、'), w.lastIndexOf('；'),
        w.lastIndexOf(','), w.lastIndexOf(';'), w.lastIndexOf(' '),
      );
      text = i > 40 ? w.slice(0, i) : w;
    }
    text = text.replace(/[）)】」"'、，]+$/u, '').trim();
    return { text, s, before: s.slice(0, hit.index), atStart: hit.index === 0, heading };
  }
  return null;
}

/**
 * 决策守卫：返回拒收原因（null = 通过）。原因码留着不合并——调规则时对真实库跑一遍，
 * 就能看到每一类各拒了多少、样本长什么样。
 */
function decisionReject(c: DecisionCandidate): string | null {
  if (/(?:建议|推荐|不妨|可以考虑)(?:你|先|直接)?\s*[：:]?\s*$|(?:如果|若要|若想|如需)[^。！？；]{0,48}[，,]\s*(?:可|可以)?\s*$/.test(c.before)) return 'proposal';
  if (/^(?:决定|选择)[、，]|^决定了(?:哪些|什么|如何)|…{2,}$/.test(c.text)) return 'fragment';
  if (/(?:无法确定|不能确定|尚不确定|可能是|，还是)[^。！？；]{0,40}$/.test(c.before)) return 'uncertain';
  if (/^采用了/.test(c.text) && /(?:源码|代码|文件|实现|\.ts\W*).*明确$/.test(c.before)) return 'description';
  if (TODO_ITEM.test(c.s)) return 'todo';
  // 问句判整句；收尾的后引号/括号先剥掉（"…我说的对吗”"）
  const bare = c.s.replace(/[”’"'」』）)\]\s]+$/, '');
  if (QUESTION_END.test(bare) || QUESTION_START.test(bare)) return 'question';
  // 标题行只认"标题本身就是决策句"（"## 决定改用 pnpm"）；标题中段冒出的动词（"## …已按你的决定处理完毕"）不算
  if (c.heading && !c.atStart) return 'heading';
  if (triggerMisuse(c.text, c.before)) return 'trigger';
  if (PENDING_CHOICE.test(c.text) || PENDING_SETTLE.test(c.text)) return 'pending';
  if (/还是/.test(c.text) && !DECIDED_STILL.test(c.text)) return 'pending';
  if (FRAGMENT_MARK.test(c.text)) return 'fragment';
  if (!plausibleDecision(c.text)) return 'implausible'; // [fork 0922] 残片拒收
  return null;
}

// 历史引用和示例代码中的问号、决策词不代表本轮发言。
function originalProse(content: string): string {
  let fence = '';
  return content.split('\n').map(line => {
    if (/^\s*>/.test(line)) return '';
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence && marker) { fence = marker; return ''; }
    if (!fence) return line;
    if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
    return '';
  }).join('\n');
}

/** 一条消息里的决策句（已过守卫，未去重） */
function extractDecisionTexts(content: string): string[] {
  const out: string[] = [];
  for (const raw of sentences(originalProse(content))) {
    const c = decisionCandidate(raw);
    if (c && !decisionReject(c)) out.push(c.text);
  }
  return out;
}

export function extractDecisions(msgs: Msg[]): ExtractedMeta['decisions'] {
  const out: ExtractedMeta['decisions'] = [];
  for (const m of msgs) {
    // 便宜的前置过滤：消息里连触发词的字都没有就不必切句（全量扫描后这是主要耗时）
    if (!DECISION_PRE.test(m.content) || isInjectedMessage(m.content) || CONTINUATION.test(m.content.trimStart())) continue;
    for (const text of extractDecisionTexts(m.content)) out.push({ text, seq: m.seqNum, at: m.createdAt ?? undefined });
  }
  // [staleness 1209] 此前"凑满 10 条就停"——留下的是最早的 10 条。改为全量去重后取最新的 N 条：
  // 实测 1661 条消息的会话，10 条决策全部来自前 20 条消息；后续推翻它们的结论一条都没进库
  return keepLatestDecisions(out);
}

// ── key_questions：用户问句 + 未决启发式 ──
const Q_MARK = /[？?]/;
const Q_HINT = /(为什么|怎么|是否|要不要|还是|吗|什么|哪个|哪些|如何|多久|how|what|why|whether|which)/i;
const UNRESOLVED_HINT = /(还没|尚未|待定|再定|不确定|没定|没有结论|后续|以后再)/;

export function extractQuestions(msgs: Msg[]): ExtractedMeta['questions'] {
  // 摘要可搜索，但引用的历史提问不能重新计入尾部问题。
  msgs = msgs.filter(m => !isInjectedMessage(m.content) && !CONTINUATION.test(m.content.trimStart()));
  const total = msgs.length;
  const out: ExtractedMeta['questions'] = [];
  msgs.forEach((m, idx) => {
    if (m.role !== 'user') return;
    for (const s of sentences(originalProse(m.content))) {
      if (!Q_MARK.test(s) || s.length < 8 || !Q_HINT.test(s)) continue;
      // [fork 0924] 问题也要过碎片守卫：列表项/表格行/粗体残片不是真问题（mc 整合包反馈同族）
      if (/^\s*([-*#>）)」]|&&)/.test(s) || /\|\s*-{2,}/.test(s) || /\*\*/.test(s)) continue;
      const tailAsked = idx >= Math.floor(total * 0.7); // 会话尾部提问，大概率未被回答
      out.push({
        q: s.replace(/\s+/g, ' ').trim().slice(0, 90),
        seq: m.seqNum,
        at: m.createdAt ?? undefined,
        unresolved: tailAsked || UNRESOLVED_HINT.test(s),
      });
      if (out.length >= 10) return;
    }
  });
  return out;
}

// ── code_changes：围栏代码块计数（轻量代理指标） ──
export function countCodeBlocks(texts: string[]): number {
  let n = 0;
  for (const t of texts) n += (t.match(/```/g) ?? []).length;
  return Math.floor(n / 2);
}

// ── key_exchanges：关键往返提取（归档后推导过程的中间粒度） ──
// 规则优先级：含决策句的往返 > 含未决问题的提问 > 用户消息最长前 3 条。上限 8 组。
export interface KeyExchange { userText: string; aiText: string; userSeq: number; reason: string }

export function extractKeyExchanges(msgs: Msg[]): KeyExchange[] {
  // 配对：每条 user 消息找它后面最近的一条 assistant 回复
  const pairs: Array<{ user: Msg; ai: Msg | null }> = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role !== 'user') continue;
    const userText = msgs[i].content.trim();
    if (userText.length < 8) continue; // 太短的（"好的""重启"）不算往返
    let ai: Msg | null = null;
    for (let j = i + 1; j < msgs.length; j++) {
      if (msgs[j].role === 'assistant') { ai = msgs[j]; break; }
      if (msgs[j].role === 'user') break; // 连续两条 user，前者无回复
    }
    pairs.push({ user: msgs[i], ai });
  }

  const scored = pairs.map(({ user, ai }) => {
    let score = 0;
    let reason = '';
    const userText = user.content.replace(/\s+/g, ' ').trim();
    // 过滤系统注入的伪用户消息（TodoWrite reminder / system-reminder / command 输出等）
    if (/^(The TodoWrite tool|<system-reminder|<command-|<local-command|\[Request interrupted)/.test(userText)) {
      return { userText, aiText: ai?.content ?? '', userSeq: user.seqNum, score: -1, reason: '系统消息' };
    }
    // 1) 含决策句
    const decisionHit = DECISION_RES.some(re => re.test(user.content) || (ai ? re.test(ai.content) : false));
    if (decisionHit) { score += 3; reason = '含决策'; }
    // 2) 含未决问题
    if (Q_MARK.test(user.content) && Q_HINT.test(user.content)) { score += 2; reason = reason || '关键提问'; }
    // 3) 用户消息长（核心需求陈述）
    if (user.content.length > 100) { score += 1; reason = reason || '需求陈述'; }
    return { userText, aiText: ai?.content ?? '', userSeq: user.seqNum, score, reason };
  }).filter(p => p.score > 0); // 过滤系统消息(score=-1)

  scored.sort((a, b) => b.score - a.score || b.userText.length - a.userText.length);
  return scored.slice(0, 8).map(p => ({
    userText: p.userText.slice(0, 200),
    aiText: p.aiText.replace(/\s+/g, ' ').trim().slice(0, 200),
    userSeq: p.userSeq,
    reason: p.reason,
  }));
}

export function extractMessages(msgs: Msg[]): ExtractedMeta {
  const texts = msgs.map((m) => m.content);
  return {
    files: extractFiles(texts),
    topics: extractTopics(msgs),
    decisions: extractDecisions(msgs),
    questions: extractQuestions(msgs),
    codeBlockCount: countCodeBlocks(texts),
    keyExchanges: extractKeyExchanges(msgs),
  };
}

// ── summary_rule：免费规则摘要（confirmed 时生成，方针 §6.6 表） ──
export function summaryRule(
  title: string | null,
  meta: ExtractedMeta,
  info: { messageCount: number; source: string; firstAt: string; lastAt: string | null },
): string {
  const lines: string[] = [title ?? '（无标题）'];
  if (meta.decisions.length > 0) {
    lines.push(`决策（${meta.decisions.length}）：` + meta.decisions.slice(0, 5).map((d, i) => `${i + 1}) ${d.text.slice(0, 60)}`).join(' '));
  }
  const unresolved = meta.questions.filter((q) => q.unresolved);
  if (unresolved.length > 0) {
    lines.push(`未决（${unresolved.length}）：` + unresolved.slice(0, 3).map((q) => q.q.slice(0, 50)).join(' / '));
  }
  if (meta.topics.length > 0) lines.push(`话题：${meta.topics.join('、')}`);
  lines.push(`数据：${info.messageCount} 消息 · ${info.source} · ${info.firstAt.slice(0, 10)} → ${(info.lastAt ?? info.firstAt).slice(0, 10)}`);
  return lines.join('\n');
}
