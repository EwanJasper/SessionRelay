# 召回可信改造 · 设计方案 v1（design-recall）

> 目标：让记忆层"像人一样回忆"——做过什么、在哪个文件、上次怎么改的，并且顺手就记下来。
> 定位：不改存储模型、不加 MCP 工具，把已有数据用准（谱系、工具调用、git、语义）。
> 依据：真实项目库（项目 B，226 个 zcode 会话 / 10.8 万条消息）实测；方针 §6.4 / §6.6；design-semantic §3.2；design-related §8。
> 实施日期：2026-12-02。schema v5 → v6（只加不改）。

---

## 1. 问题定义（实测）

| # | 困境 | 实测现状 | 后果 |
|---|---|---|---|
| P1 | 分叉副本被当成全新会话 | 224 个会话里 200 个带 `parent_id`（fork 37 / side chat 6 / 子代理 43 / 工作流 114）；最大的族 115 个成员，fork 整份复制父会话历史 | 同一句话在检索结果里出现 5-8 遍，真正的笔记被挤出前几名 |
| P2 | "涉及哪些文件"靠猜 | 正则从聊天文字里取**前 20 个**就停；164/223 个会话顶到上限；`/Android`、`/fail` 这类斜杠碎片占了一半（2522 条） | agent 实际改了什么文件根本没入库；`get_file_history` 只会全文搜路径 |
| P3 | 会话和 git 没打通 | `sessions.git_branch` 列零读零写；库里没有任何提交信息 | "改了什么代码"只能靠人回忆 |
| P4 | 换个说法就搜不到 | 语义检索未启用；开了也不管用（见 §3.4） | 根因笔记明明在库里，提问换个措辞就是 0 命中 |
| P5 | 系统注入混在"用户说的话"里 | 36k 条 user 消息里，TodoWrite 提醒 12263 条、工具入参回显 2252 条（每条 ~8KB）、AGENTS.md 转储 / git 快照 / 环境信息等十余种 | `role=user` 拿回一堆系统提醒；topics 被英文工具文档淹没；向量把 boilerplate 当会话开头 |
| P6 | `full` 模式丢掉调用参数 | `scope.json` 为 full 时，本次调用的 `since/until/source/tag/file/topic` 全部失效且无提示 | 筛选静默失灵 |

## 2. 目标与非目标

**目标**
1. 找得到：换说法能召回；字面全命中永远最前。
2. 不重复：同一谱系的命中合成一条。
3. 位置准：工具实际读写过的文件入索引，分"改过 / 读过 / 正文提到"。
4. 会话 ↔ git：能回答"这个会话期间仓库里有哪些提交，哪些是它做的"。
5. 注入消息不再污染提取、向量、"只看用户提问"。

**非目标**
- 不做物理去重（副本数据一份不删）；不加第 17 个 MCP 工具；不调 LLM；不手调搜索权重。

## 3. 架构设计

### 3.1 Scope `full` 口径（P6）

`assembleScope`：`scope.json` 为 `full` 时只解除**环境预设**（30 天窗、项目范围预设）和 scope.json 谓词；**本次调用自带的筛选参数始终生效**（除非调用自己声明 `mode:'full'`）。隐私 ignore 与之前一样不受影响。`AssembleResult.escaped` 的含义改为"环境预设是否已解除"。

### 3.2 谱系折叠（P1）

- **数据来源**：zcode `session.parent_id` + `session.task_type`（适配器 `discover` 读出，按连接缓存一次 PRAGMA 判断列是否存在——旧库和测试夹具没有这两列）。
- **存储**：`sessions.parent_session_id`（父会话的本库 id = 源身份哈希，父行还没入库也能先记）+ `sessions.session_kind`（interactive / fork / selection_side_chat / subagent_child / workflow_child）。**不写进 `session_links`**——那张表是"人或 AI 明确挂的关系"，混进去会把人工挂的延续当成分叉。
- **读取时折叠**（`search-svc/lineage.ts`）：`collapseLineage` 在截断**之前**把同一谱系根的命中合成一条。主条目：interactive 优先 → 同层里消息最多的副本（最完整的版本）→ 最近活跃；子代理 / 工作流子会话内容各不相同，层内保留原排序。其余成员挂 `alsoIn`（上限 8，超出标 `alsoInTruncated`），带类型、时间、消息数，可回跳。
- **MCP / CLI / UI 共用引擎**，一处改三处生效。`suggest_related_sessions` 排除锚会话自家谱系（副本不算"相关"）。`list_sessions` 每行多 `kind` / `parentId`，不折叠。
- **存量回填**：不需要专门命令，新进程首轮 sync 全量重入库即补齐。

### 3.3 注入消息识别（P5）

`isInjectedMessage(text)`：只认**已知开头**（消息前 200 字符），不做"< 开头即注入"的泛判——用户贴的 XML 布局 `<RelativeLayout>` 也是 `<` 开头。两轮实测补齐：

- 带标签的：`<system-reminder>`、`<task-notification>`、`<total_tokens>`、`<subagent-message>`、`<environment_context>`、`<command-*>`、`[SYSTEM NOTIFICATION`、`[Request interrupted`、TodoWrite 提醒、技能清单、Caveat。
- 不带标签的（把 36k 条 user 消息按开头聚合，看哪些在几十上百个会话里原样重复）：`Called the X tool with the following input:`（工具入参回显）、`Result of calling the X tool:`、`The user hasn't heard from you in a while`、`Available agent types`、`You are powered by the model named`、`# Environment …`、`Codebase and user instructions are shown below.`（AGENTS.md 转储）、`As you answer the user's questions, you can use the following context:`（含 git 状态快照）、fork 标记、plan 文件提醒、指令重读提醒、`Today's date is YYYY-MM-DD.`（整条只有这一句才算）。
- **故意不列入**：`This session is being continued from a previous conversation`——上下文压缩摘要是会话自己的记忆。

生效面：元数据提取（topics / decisions / files）、语义向量输入、`get_session_detail` 默认（`include_injected:true` 看原件）、git 桥的"提交号在对话里出现过"。原文保留。v0.7.0 起，已识别的注入消息不进入全文索引，旧库运行 `srelay reextract --all` 后生效。压缩摘要仍可检索，提取决策和问题时跳过。

### 3.4 语义融合位次（P4）

原规则"语义一律排在字面命中之后"在真实库上等于失效：大库的字面命中几乎总能填满 limit。实测换说法的查询"邮件一直显示等待中没发出去"，语义前几位正是根因笔记（余弦 0.6+），融合结果里一条都看不到。改为两条规则（`search-svc/engine.ts`）：

- **兜底模式**（没有会话覆盖全部关键词）：字面结果全是"只沾一个词"的弱命中 → **字面全命中 → 语义 → 弱字面**。
- **非兜底**：巨型会话靠跨消息凑齐常用词也算"全覆盖" → 字面命中之间相对顺序不变，但**语义保底占一半名额**（`floor(limit/2)`），插在前一半字面命中之后。
- 语义 top-K 在折叠谱系之后取；语义向量输入先过 §3.3；`getPipeline` 兼容 CJS 入口（此前 `semantic --enable` 在打包产物下报"模型不可用"，是 CJS 只导出 `default`）。

### 3.5 结构化文件索引 `session_files`（P2）

```sql
CREATE TABLE session_files (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL COLLATE NOCASE,   -- 项目内相对路径（posix），项目外保持绝对路径
  basename   TEXT NOT NULL,                  -- 笔记常只写文件名
  kind       TEXT NOT NULL,                  -- tool = 工具实际读写；mention = 正文提及
  op         TEXT,                           -- 仅 tool 行：edit / read
  first_seq  INTEGER,                        -- 第一次（改/读）它的消息序号，跳转现场用
  file_exists INTEGER,                       -- 入索引时是否还在：1/0/null（判断不了）
  PRIMARY KEY (session_id, path, kind)
);
```

- **工具调用文件**（zcode 适配器）：`part(type='tool').state.input`，独立游标 `toolRowid`（message 游标有"空正文宽限"会回停，工具 part 一落库入参就齐，不需要等）。只在 SQL 端取工具名和文件字段，不把带完整工具输出的 `data` 读进 JS（Read 一次几十 KB）。规则：`Edit/Write/MultiEdit/NotebookEdit` = 改过；其余带 `file_path` 的工具（Read、文档转换）= 读过；`codegraph_node` 的 `file` 只有带目录才记。**Bash 只有 `command`，里面改的文件拿不到**（已知局限）。
- **正文提及**：路径正则收紧为"必须以已知扩展名结尾"（斜杠碎片、URL 中段不再命中），路径段放行中文，全收集后按出现次数排序、上限 60（此前"取到 20 个就停"），噪声目录（node_modules、agent 工具自己的目录）过滤。`applyExtraction` 写 `mention` 行（整体替换）。
- **同一 (会话, 路径) 只留一行**：改过优先于读过（`first_seq` 记第一次改它的位置）；同为读过/改过保留最早那次。
- **为什么分 `op`**：实测 Read 调用（9087）是 Edit（4574）的两倍，不区分的话查常用文件时"改过它的会话"会被"只读过的会话"淹没。
- **只在 full 模式记工具文件**：meta 模式承诺"不存正文"，文件路径同样可能敏感。
- `refreshExtraction` / `confirmSession` / `createNoteSession` / `runJudge` 增加可选 `root`：给了才能把绝对路径转相对、标注文件是否还在。
- **`srelay reextract`**：按当前提取规则批量重跑（只跑还有正文的会话——归档会话只剩决策骨架、只带元数据的 imported 会话跑一遍会被清空）。`--vectors` 同时重算语义向量。不能用 `srelay rebuild` 代替：它只搬迁 imported 会话，手动笔记不进新库。

### 3.6 文件讨论史（`get_file_history` / `srelay history`）

实现在 `search-svc/file-history.ts`（MCP 与 CLI 共用）。两路取并集：① 结构化索引；② 全文检索（覆盖还没建索引的会话）。`access` 四级：`edit` > `read` > `mention` > `text`。按谱系折叠，主条目 = 组内动得最实的成员。查询口径：带目录 = 精确比 `path`（NOCASE）；光文件名 = 比 `basename`（别的目录的同名文件也算，标 `matchedPath`）。`aroundMsg` 可直接作 `get_session_detail` 的 `start_msg`。受 scope 约束。顺带返回该文件最近 10 次提交。

### 3.7 会话 ↔ git 桥（P3）

`core/git/bridge.ts`：只存指针不存内容，查询时现场问 git（`rev-parse` / `log` / `name-rev`；`execFile` 直调、不走 shell、`GIT_TERMINAL_PROMPT=0`、超时 8s、失败只影响这一段）。

- **候选提交**：`git log --all --no-merges --since=<会话创建> --until=<最后活动+1h>`（提交常在最后一句话之后）。
- **三档可信度**（输出时标明，不让 AI 高估）：
  - `mentioned`：提交号在会话**自己的**消息里出现过（≥7 位十六进制；注入消息与 `<system-reminder>` 块不计——git 状态快照里的 "Recent commits" 不是这个会话做的）。
  - `files`：提交改的文件 ∩ 会话工具读写过的文件 非空。
  - `window`：只落在时间窗内（并行开了多个会话时有噪音）。
- **分叉只认分叉之后**：复制来的消息保留原始时间戳（实测一个 7910 条的 fork 有 5330 条早于分叉时刻），所以 `mentioned` 只看 `created_at >= 会话创建时间` 的消息，时间窗也从分叉时刻起。
- **分支**：`git name-rev --refs=refs/heads/*` 一次调用；`main~3` 拆成 `branch=main` + `branchOffset=3`。
- **入库记分支**：`ingestOne` 对**新会话**记一次当前分支（整轮 sync 最多问 git 一次）；历史会话不猜，留空。
- 配置 `git.enabled`（缺省开）；不是 git 仓库 / git 不在 PATH / 超时 → `available:false` + 原因。项目根是仓库子目录时按 `prefix` 换算路径；`log` 在仓库根目录下跑（pathspec 相对当前目录解释）。
- 文件名以 `-` 开头的用 `--` 隔开。

### 3.8 决策去重与上限（P1 顺带）

`listDecisions` 按文本（前 40 字）去重、保留最早一条（分叉副本里的同一条决策不再重复出现）；`get_decisions` 增加可选 `since` / `limit`（默认 100，硬顶 500，输出 `total` / `truncated` / 提示）。**行为变化**：默认从全量变为最近 100 条。

### 3.9 写事务重试

守护的 30 秒周期 + 手动 `srelay sync`（还会顺手把守护拉起来）撞车时 SQLite 抛 `SQLITE_BUSY_SNAPSHOT`，`busy_timeout` 管不到（读快照过期必须立刻报错），此前整个 `srelay sync` 命令崩掉。`writeTx` 短退避重试几轮（事务整体重跑，幂等）。

## 4. 接口形态

| 接口 | 变化 |
|---|---|
| `search_sessions` | 每条命中多 `kind`（note / fork / subagent_child / workflow_child…）、`parentId`、`alsoIn[]`、`alsoInTruncated`；同谱系折并为一条 |
| `get_session_detail` | 默认跳过注入消息（`include_injected:true` 看原件）；新增 `include_code`（文件 + 提交，默认 10 条，`code_limit` 上限 100，`hint` 说明被截掉多少） |
| `get_file_history` | 重写：`sessions[]` 带 `access` / `aroundMsg` / `fileExists` / `matchedPath` / `alsoIn`；多 `total`、`query`、`commits`、`hint`；可选 `limit`（默认 20，上限 100） |
| `list_sessions` | 每行多 `kind` / `parentId`；full 模式下筛选参数生效 |
| `get_decisions` | 可选 `since` / `limit`；输出 `total` / `truncated`；同文本只出现一次 |
| CLI `srelay search/list` | 多 `kind` / `parentId` / `alsoIn`；表格里显示"同族另 N 条也命中" |
| CLI `srelay history` | 同 `get_file_history`；多 `--limit`，末尾列最近 10 次提交 |
| CLI `srelay reextract [idPrefix]` | **新增**：`--vectors` 重算向量，`--json` |
| config | `git: { enabled?: boolean }`（缺省开） |
| schema | v6：`sessions.parent_session_id` / `session_kind` 两列 + `session_files` 表 |

16 工具契约不变。

## 5. 兼容性与文档联动

- v5 库打开即迁移（`migrate()` 由 `createDb` / `openExisting` 共用），旧数据原样保留。
- 旧游标没有 `toolRowid` → 首轮按 0 全量扫一遍工具调用（实测 226 个会话 52s，之后每周期增量 0.17s）。
- 存量会话需要跑一次 `srelay sync` + `srelay reextract`（+ `--vectors`）才能拿到新规则的产物。
- 联动修订：design-related §8 R4、design-semantic §3.2 / §9.5、`docs/adapters/zcode-format.md`、方针 §6.4、技术方案 §7.2、README zh/en、user-guide、CHANGELOG。

## 6. 测试计划

| 层 | 用例 |
|---|---|
| 单元 | `scope/assemble.spec`（full + 调用筛选、ignore 仍生效）；`extract.spec`（注入识别 24 种 + 不误伤；路径正则收紧、中文文件名、噪声过滤、60 上限、次数排序）；`writeTx.spec` |
| 集成 | `lineage.spec`（适配器谱系、旧库无列、折叠规则、alsoIn 上限、孤儿/环、related 排除、决策去重）；`migration-v6.spec`；`injected.spec`；`session-files.spec`（工具调用入库、增量游标、mention 行、笔记、文件讨论史四级排序 + 折叠 + scope + 级联、存储规则、reextract 不清空无正文会话）；`git-bridge.spec`（临时 git 仓库：三档、分叉只认之后、文件提交史、子目录前缀、短横线文件名、超时、git 关闭、入库记分支） |
| 契约 | `contract/mcp.spec`（16 工具名单不变；full 模式筛选；注入跳过） |
| 语义 | `semantic.spec`（缓存目录隔离；融合位次三条：兜底、limit、非兜底保底） |
| 真库验收 | 见 §9 |

## 7. 不做什么

- 不做副本物理去重；不把分叉关系写进 `session_links`；不加 MCP 工具；不调 LLM；不手调 bm25 权重。
- 不解析 Bash 命令里的文件（`sed -i` 之类）；不做 worktree 归属（worktree 目录里的文件存成绝对路径，按相对路径查不到）；语义向量仍只代表会话开头。
- `get_decisions` / `get_unresolved` 仍不过 scope 预设（隐私 ignore 在入库时就挡住了，不是隐私洞，但口径不一致）。
- `srelay rebuild` 仍会丢手动笔记（只搬迁 imported 会话；旧库留 `.bak`）。

## 8. 评审记录（实现期三轮自审）

### 第一轮（对照真实数据）——4 项修订
| # | v1 缺陷 | 证据 | 修订 |
|---|---|---|---|
| 1 | 计划用标题正则识别分叉，谱系列名 `fork_parent_id` | 源库有 `session.task_type`，比标题可靠；side chat / 子代理也是副本或派生 | 用 `parent_id` + `task_type`；列名 `parent_session_id` / `session_kind` |
| 2 | 计划写 `stripInjected` 剥注入块 | 存储里的注入多数是**整条**消息，且不带标签 | 改为整条识别 `isInjectedMessage`（§3.3） |
| 3 | 计划只改兜底模式的语义位次 | 换说法的查询在大库里根本不进兜底模式（巨型会话覆盖全部词） | 两条规则（§3.4） |
| 4 | 文件索引不分读/改 | Read 9087 vs Edit 4574 | 加 `op` 列（§3.5） |

### 第二轮（实现中抓到）——4 项
| # | 问题 | 修订 |
|---|---|---|
| 5 | 带目录的查询做"以它结尾"匹配，会把别的仓库里路径尾巴相同的文件算进来 | 只精确比 `path`；光文件名才比 `basename` |
| 6 | 项目根是仓库子目录时，`git log -- app/a.kt` 在子目录下跑，pathspec 错位 | `log` 在仓库根目录下跑，按 `prefix` 换算 |
| 7 | `name-rev` 对非顶端提交给 `main~3`，当"分支名"输出会误导 | 拆成 `branch` + `branchOffset` |
| 8 | git 状态快照里的 "Recent commits" 被当成"会话提到的提交"（5 个假 mentioned） | `mentionedTokens` 跳过注入消息；`isInjectedMessage` 补全 13 种无标签注入 |
| 12 | 注入规则按"空白折叠后的样本"写成正则——真实消息里 `# Environment` 与后文之间是换行，规则没匹配上（演示现场抓到 4 种漏网） | 正则改用 `\s+`；补 `The date has changed. Today's date is now …` 和 `Note: … was read before the last conversation` |

### 第三轮（收尾扫描）——3 项
| # | 问题 | 修订 |
|---|---|---|
| 9 | `reextract` 对归档会话（正文已释放）和只带元数据的 imported 会话跑一遍会清空决策骨架 | 只跑还有消息正文的会话（测试 R1 钉死） |
| 10 | 向量是按旧的注入过滤算的，提取规则变干净后不重算，语义检索仍带旧账 | `reextract --vectors` |
| 11 | 长会话几十个提交，默认 10 条把 mentioned 截掉 | `code_limit` + `hint` 写明被截掉多少、各档多少 |

## §9 实现落地备注（2026-12-02，项目 B 真实库）

1. **实现面**：`src/core/git/bridge.ts`、`src/core/extract/paths.ts`、`src/search-svc/lineage.ts`、`src/search-svc/file-history.ts`、`src/cli/reextract.ts` 新增；`store/db.ts`（v6）、`capture/sync.ts`、`capture/judge.ts`、`adapters/zcode`、`search-svc/engine.ts` / `semantic.ts` / `related.ts`、`core/scope/assemble.ts`、`core/extract/extract.ts`、`mcp/server.ts`、CLI 若干改动。测试 260 → 315。
2. **谱系**：305 个会话（interactive 23 / fork 39 / side chat 6 / 子代理 43 / 工作流 114 / 笔记 80）。
3. **文件索引**：工具文件 13,661 行（改过 4,574 / 读过 9,087），正文提及 7,008 行；`files_mentioned` 里的斜杠碎片 2522 → 2，顶到上限的会话 164/223 → 62/305。
4. **文件讨论史**：`ShareSessionStore.kt` → 改过它的会话（可跳到第 371 条消息看现场）+ 引用它的笔记；`app/build.gradle.kts` → 74 个会话折成 13 条，改过的 4 个排最前，附最近 10 次提交。
5. **git 桥**：对做出 `81f4b55e` 的会话调 `get_session_detail(include_code)`，该提交以 `mentioned` 出现、6 个文件、分支 `feature/codex-share-iteration`；同一会话时间窗 76 个提交 = mentioned 2 / files 4 / window 70。
6. **检索**：「排队发送卡滞」前 3 = 会话 + 两条根因笔记；「登录闪黑」两条根因笔记在前 6；换说法的「邮件一直显示等待中没发出去」召回《排队发送卡滞诊断》《排队重稿批次状态》。
7. **决策**：去重后 268 条（此前 1012 条里大量是分叉副本的重复）。
8. **语义**：298 个向量按干净输入重算。
9. **性能**：工具调用增量扫描每周期 0.17s（226 个会话 / 61 万个 part）；`reextract --vectors` 全库 25s。

## §10 进场记忆提示（hook-context，2026-12-02 第二期）

### 问题

检索工具都是"被动"的：AI 只有被人提醒"去查查记忆"才会调 MCP。典型漏检：用户丢一个链接进来，
当年为它摸索出的访问方法（含凭据）早已 save_note 固化，但 AI 直接开始分析，根本不知道记忆库里有。

### 方案：实体即触发键

`UserPromptSubmit` hook → `srelay hook-context --event prompt`：从这句话里抽**通用实体**，
本地查库，命中就把"指针"注入对话（`{"additionalContext": ...}`）。关键取舍：

- **通用，不是名单**：抽取的是任意域名 / 工单号（`[A-Z]+-\d+`）/ 提交号（7-40 位十六进制）/ 文件路径
  （复用 `extractFiles` 的白名单与噪声规则）。新系统不用登记——"丢链接 → 摸出方法 → save_note 固化
  → 下次自动浮现"的积累循环自己转起来。
- **只注入指针**：标题 + 会话 id + 命中原因 + 两句行为引导（先 get_session_detail 再动手；凭据只取用
  不外传；新方法收尾 save_note）。**绝不注入内容摘要**——凭据只活在笔记正文里，按需读取。
- **静默失败**：非接入项目、库打不开、stdin 不是 JSON，一律 exit 0 且无输出——hook 出错不能影响对话。
- **覆盖度下限 0.5**：OR 兜底的沾边命中（如 `com*` 沾到 commit）不算数；笔记优先于原始会话。
- **session-start 开场简报**：最近在做什么（4 条）+ 最近结论（3 条决策）+ 未决问题数 + 使用习惯。

### 实现面

`src/core/hook/context.ts`（extractEntities / buildPromptContext / buildSessionStartContext）、
`src/cli/hook-context.ts`（stdin 限时读 1.5s——hook 的 stdin 可能一直不关闭）、`bin` 注册、
`~/.zcode/cli/config.json` 注册（UserPromptSubmit + SessionStart，process 类型，node 全路径，timeout 5s）。
实测真库单次 108-143ms（含 node 启动），每条消息都可承受。测试 315 → 326。

### 已知局限

- 只认带 `http(s)://` 的链接，裸域名不收（歧义太大）；提交号要求至少含一个数字（"feedback" 不误报）。
- 每个实体取 2 条、整条注入上限 3 个指针；实体总数上限 hosts 3 / tickets 3 / hashes 2 / paths 3。
- 写侧的 Stop-hook 积累检查（确认 save_note 是否补做）暂缓：Stop 的 additionalContext 语义未验证。
