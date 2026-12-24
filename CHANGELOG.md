# Changelog

所有显著变更将记录在此文件中。
格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.7.0] - 2026-12-24

### 升级提示
- [Codex 接入指南](docs/codex.md) 提供跨会话验证步骤。更新后重启采集进程并重连 MCP 客户端。
- 旧库先做 SQLite 一致性备份，再执行 `srelay reextract --all` 清理旧索引并重算元数据。已启用语义检索时可加 `--vectors`。
- 注册表推断项目或跨项目切换后，`save_note` 需要显式指定绝对路径 `project`。笔记和目标审计信息在同一事务内写入。

### 新增
- **进场记忆提示 `srelay hook-context`（design-recall §10）**：ZCode `UserPromptSubmit` / `SessionStart` hook。从用户消息里抽通用实体（任意域名 / 工单号 / 提交号 / 文件路径，无固定名单），本地查库后把记忆**指针**（标题 + 会话 id + 命中原因 + 行为引导，绝不含凭据本体）以 `additionalContext` 注入对话——AI 不用等人说"查查记忆"，丢个链接进来当年固化过的访问方法自动浮现；`--event session-start` 输出开场简报（最近在做 / 最近结论 / 未决数）。非接入项目或任何失败一律静默 exit 0。实测单次 108-143ms
- **召回可信改造（[design-recall](docs/design-recall.md)，schema v5 → v6，只加不改）**：
  - **谱系折并**：ZCode 的 fork / selection_side_chat 把父会话历史整份复制（实测一个项目 224 个会话里 200 个带 `parent_id`），此前被当成全新会话，同一句话在检索结果里出现 5-8 遍。现在读 `parent_id` + `task_type` 入 `sessions.parent_session_id` / `session_kind`，检索在截断前把同一谱系合成一条（其余挂 `alsoIn`，带类型与时间）；`suggest_related_sessions` 排除锚会话自家谱系；`list_sessions` 每行多 `kind` / `parentId`
  - **结构化文件索引 `session_files`**：agent 工具实际读写过的文件（`Edit/Write` = 改过、`Read` 等 = 读过，独立游标 `toolRowid`）与正文提及分别入索引，带第一次动它的消息序号和"入索引时是否还在"。`get_file_history` / `srelay history` 重写：改过 > 读过 > 正文提到 > 仅全文匹配，按谱系折并，光文件名也能查，受 scope 约束
  - **会话 ↔ git 桥**（`core/git/bridge.ts`，只存指针、查询时现问 git、不走 shell、超时 8s）：`get_session_detail(include_code:true)` 返回会话动过的文件 + 会话时间窗内的提交，三档可信度 `mentioned`（提交号在对话里出现过）> `files`（改了会话动过的文件）> `window`（只在时间窗内）；分叉会话只认分叉之后。`get_file_history` 顺带最近 10 次提交。新会话首次入库记当前分支（填上一直空着的 `git_branch`）。配置 `git.enabled`（缺省开，非 git 仓库自动失效）
  - `srelay reextract [idPrefix]`：按当前提取规则批量重跑元数据提取（只跑还有正文的会话——归档会话与只带元数据的 imported 会话跑一遍会被清空）；`--vectors` 同时重算语义向量
  - `get_session_detail` 新增 `include_injected`（默认跳过系统注入消息）、`include_code` / `code_limit`；`get_file_history` 新增 `limit`；`get_decisions` 新增 `since` / `limit`（默认最近 100 条，硬顶 500，输出 `total` / `truncated`）
- `writeTx`：写事务撞车（守护周期 + 手动 `srelay sync`）时对 `SQLITE_BUSY` / `SQLITE_BUSY_SNAPSHOT` 短退避重试
- **记忆取代关系——记忆会过期，旧笔记让位**：实测 项目 B 的集成分支 12-09 已合并（PR #25），记忆库里 5 条笔记仍写着"未推送 / 未建 PR"，检索原样返回、没有任何过期标记。旧会话内容不可变（D21），所以不改写它，而是让新会话声明"我取代它"：
  - `save_note` 新增 `supersedes`（被取代的旧笔记 ID，支持前缀，须是笔记）；`link_sessions` 的 `kind` 新增 `supersedes`（逐条校验，失败原因放进 `rejected`）。关系存在 `session_links`（kind='supersedes'，新 → 旧），不需要迁移 schema
  - 被取代的会话默认不出现在 `search_sessions` / `list_sessions` / `get_decisions` / `get_unresolved` / `get_file_history` / `suggest_related_sessions` / 进场指针 / 开场简报 / `srelay search|list|history` / 交接包导出。`get_session_detail` 与 `srelay show` 仍可取，但带 `supersededBy` 和"已被取代、以新条为准"的提示；`search_sessions` / `list_sessions` 与 CLI 的 `--include-superseded` 可把它们带出来（每条带 `supersededBy`）
  - 校验在写入之前（不合法时库里不多出半条笔记）：`save_note` 路径只能取代笔记、不能取代自己、一个会话只被取代一次（重复同一条幂等）、已被取代的会话不能再取代别人。撤销 = 删掉新会话（`srelay forget`），外键级联清掉关系，旧会话自动恢复可见
  - 开场简报与进场指针**带日期**（`12-06(3天前)`，跨年带年份），"…"只在真被截断时出现；≥ 7 天的**状态类记录**（未合并 / 不建 PR / 待审核 / 进行中…）标 ⚠，并提示"以仓库与系统现状为准，确认已变的用 `save_note(supersedes=旧条 id)` 更新"。开场简报的未决数改为"近 14 天"

### 修复
- MCP、CLI 与网页按实际序号读取消息，支持从 0 开始和中间跳号。网页按记录数分页。
- 已识别的 Hook 与审批历史保留原文，退出全文索引。上下文压缩摘要仍可搜索，提取问题与决策时跳过。过滤引用、围栏代码和部分条件建议。开场摘要减少子代理重复项。
- **`full` 模式丢掉调用参数**：`scope.json` 为 full 时本次调用的 `since/until/source/tag/file/topic` 被静默丢弃。现在 full 只解除环境预设（30 天窗、scope.json 谓词），调用参数始终生效（方针 §6.4 已澄清）
- **系统注入混在"用户说的话"里**：ZCode 把 TodoWrite 提醒（12k 条）、工具入参回显（每条 ~8KB）、AGENTS.md 转储、git 状态快照、环境信息等十几种系统消息存成 user 角色。新增 `isInjectedMessage`（按已知开头识别），提取、语义向量输入、`get_session_detail` 默认、git 桥统一跳过；原文保留，可用 `include_injected: true` 查看
- **`files_mentioned` 靠猜且取前 20 个就停**：路径正则收紧为必须以已知扩展名结尾（`/Android`、`/fail` 这类斜杠碎片此前占一半），路径段放行中文，全收集后按出现次数排序、上限 60，过滤 node_modules / agent 工具自己的目录。实测碎片 2522 → 2
- **语义融合位次**：此前语义命中一律排在字面命中之后，大库的字面命中总能填满 limit——换说法的查询里根因笔记（余弦 0.6+）一条都看不到。改为：兜底模式字面全命中 → 语义 → 弱字面；非兜底语义保底占一半名额。字面全命中永远最前不变
- **语义模型在打包产物下报"不可用"**：transformers.js 的 CJS 入口只导出 `default`，`getPipeline` 现在两种入口都认；语义向量输入先跳过注入消息
- **决策列表重复且无上限**：分叉副本里的同一条决策重复出现（1012 → 268）；`get_decisions` 默认最多 100 条
- `srelay sync` 因 `SQLITE_BUSY_SNAPSHOT` 整个命令崩掉（见 `writeTx`）
- **决策永远停在会话开头**：`extractDecisions` 凑满 10 条就停，留下的是**最早**的 10 条。实测 1661 条消息的会话，10 条决策全部来自前 20 条消息，后续推翻它们的结论一条没进库。改为全量去重后保留**最新**的 10 条；增量刷新（`refreshDecisionsIncremental`）与 confirm 的全量重算同一口径——此前增量追加的决策在 confirm 时被整个覆盖回最早的 10 条
- **决策里混着"不是决策"的句子**：对真实库的全量候选归类抽样后定了守卫——问句（含没有问号的"…吗"）、待定事项（"决定是否…""决定要不要…""采用 A 还是 B"，恰恰是制造错误记忆的那类）、Markdown 标题中段冒出的动词、触发词歧义（决定性 / 选择器 / "查询、选择、打印" / "替换成"里的"换成" / "决定"="取决于"）、切分支切目录这类操作步骤、待办清单项、表格与 SQL 转储碎片。切句时把 Markdown 块级开头（标题 / 列表 / 表格 / 围栏）当边界，列表项不再粘进上一句后从句中截出半句。四个真实库对比：抽样目测精度约五成 → 八成以上；拿不准的形态一律放行。提取规则变了，存量会话要 `srelay reextract` 重跑才生效
- **未决问题在 MCP 与 hook 里只增不减**：未决从不自动关闭（实测一个项目 618 条问题、158 条挂着未决），CLI 早就按 14 天淡出，`get_unresolved` 与开场简报没有同一口径。淡出口径收进 `listUnresolved`（默认 14 天；`get_unresolved` 新增 `max_age_days`，传 0 不限）；按提问时间倒序取最近 N 条——此前按会话创建时间排，长活会话里今天刚问的问题排在最后被截掉

### 测试
- 本版包含 350 个测试，覆盖 MCP 握手、项目切换、稀疏序号分页、记忆取代、Git 关联、系统注入过滤和历史索引清理。

## [0.6.0] - 2026-10-26

### 新增
- **本地记忆仪表盘 `srelay ui`（design-dashboard v1-v1.4）**：第三个薄呈现层（CLI / MCP / 浏览器共用同一批查询函数，核心域零改动）。总览（注册表全项目卡片：会话构成/来源分布/磁盘/守护存活）→ 项目详情（可交互增长图：悬停浮层/网格线/消息·新会话双指标/点柱下钻当天会话；FTS 全文过滤；健康卡片含守护日志尾部）→ **会话详情下钻**（元信息/决策/关键问题/分页消息流/**会话内关键词搜索**——点击命中或决策直接跳到对应消息并高亮）。安全模型（U13/U14）：默认关闭、仅绑 127.0.0.1、一次性令牌 + Host 校验（防 DNS rebinding）+ 永不 CORS + root 注册表白名单 + 前台生命周期；HTML 外壳免令牌（刷新/收藏可用）。**首个写口「会话遗忘」**：与 CLI `srelay forget` 同一核心（core/forget：事务删除 + 墓碑 + ignore 双防复活闸 + 审计，触发者 `ui:forget`），确认弹窗防误触；消息级删除明确不做（会话不可变，遗忘权粒度是会话级）。零新增依赖，npm 发布面零变化
- `store` 层新增只读查询：`openReadonly` / `growthByDay`（消息 + 活跃会话双序列）/ `projectSummary` / `searchInSession`（字面 LIKE，`% _` 转义）/ `listSessions` 支持 OFFSET（真分页）

### 修复（PR #3 批一，贡献者 @rui08984-dot，已逐项独立复核后摘取）
- **#1 Windows 自启链静默失效**：`windowsRunScript` 的 nodeAbs 裸拼（含空格路径开机即 `'C:\Program' 不是内部或外部命令`）加引号；cmd 首行 `chcp 65001`（OEM 码页 vs UTF-8 落盘，中文路径腐蚀 cd/重定向）；vbs 改写 UTF-16LE+BOM（wscript 不认 UTF-8）
- **#2 守护单实例锁失效**：文件锁先查后写非原子、并发同秒全过 → 每项目**命名管道锁**（内核对象随进程死亡自动消失，EADDRINUSE 即活实例；非 Windows 平台不变）
- **#2 句柄/内存泄漏根因**：zcode `detectCompaction` 每会话每周期新开 better-sqlite3 连接且从不关闭（实测定位：句柄斜率 ~378/h、内存 1GB 锯齿）→ 复用 `getConn` 缓存连接
- **跨项目污染（CRITICAL）**：discover 缓存键补项目根——多项目共享同一源库时 B/C 项目会收到 A 的会话列表并错误入库（实测 music 42→559）
- **捕获水位线**：`adapter.changeProbe` 内容签名（zcode = MAX(rowid) 聚合，每周期 2 条 SQL）+ "仍在库中"守卫 + 10 分钟全量兜底——空闲守护 CPU 7.5% → ~0.1%；`ensureRegistered` 双调吞掉 custom adapter 加载错误一并修复
- 捕获正确性一组：决策/未决提取合理性守卫（表格行、Markdown 残片、JSON 残渣、语音填充词拒收）；`decisions --limit` 取最新 N（原是最旧 N）；`unresolved --json` 真正输出 JSON；增量决策刷新（seq 水位，长会话周期性 CPU/内存脉冲根治）+ workflow 子代理会话排除；`meta_text` 重写时 user_tags 三处补全；未决问题跨会话去重；弱动词锚定句首；claude-code watcher 补 error 监听（被删目录不再杀死守护）
- forget A1 测试时间炸弹拆除（绝对日期 + "天前"断言，30 天边界一过套件永久变红——主干 9 月 19 日起已红）
- S7/S9 dist 存在性断言改为双构建态诚实（按上游评审意见，贡献者修复）

### 测试
- 套件 224 → 260 条：新增 test/ui（数据装配/安全矩阵/会话详情/遗忘写路由）与 test/fork 回归锁（origin=workflow 排除、增量刷新幂等）

## [0.5.1] - 2026-09-18

### 修复
- **测试套件污染真实注册表**：dist 冒烟测试以生产环境子进程跑真实 `srelay init`，而 init 的登记（0.5.0 新增）会把项目根写进全局注册表——实测三次全量测试留下三条 Temp 垃圾条目。修复：测试子进程统一以 `SRELAY_REGISTRY_DIR` 重定向到临时目录（读侧剪枝本就会剔除已消失路径，现在从源头不写）
- serve 根解析诊断补一行：deferred 模式下把 roots 回报数/有效数落到 stderr（本机验证 roots 链路时发现排障缺现场）

## [0.5.0] - 2026-09-18

### 新增
- **serve 根解析信号链（design-serve-resolve，0.5.0）**：环境变量 → cwd 向上探测 → **MCP roots 协议**（自动问客户端"工作区在哪"；仅当客户端声明 roots 能力才发请求，避免超时挂起）→ **全局项目注册表**（`~/.sessionrelay-registry/projects.json`，恰好一个存活守护时自动选中）。新信号只插在原有"找不到项目即退出"的失败路径上——现有 env / cwd 行为零改动（回归用例钉死）
- **解析失败不再 exit(1)**：MCP 连接照常建立、16 工具照常列出，工具调用返回 `unresolved_project` 指导载荷（各信号下场 tried + 候选项目列表 + howTo）。红线不变：候选多个时绝不静默猜项目（串库比连不上更糟），AI 带 `project` 参数选一次、本连接记住、可随时切换
- 全部 16 个工具新增可选 `project` 参数（项目根绝对路径），用于未解析 / 多项目场景的显式选择与连接内切换
- 全局项目注册表：`srelay init` 登记、守护每 10 分钟心跳、serve 任何成功解析也登记（目录名刻意避开 `~/.sessionrelay`——findRelayRoot 向上探测的就是该名字，语义目录 `~/.sessionrelay-semantic` 同款规避）；测试用 `SRELAY_REGISTRY_DIR` 重定向
- `srelay doctor` 新增"项目注册表"检查项：预先回答"无配置时 serve 会自动选中谁"

### 修复
- **Qoder 连 MCP 报 `MCP_STDIO_PROCESS_EXITED_BEFORE_READY · exit 1`**（用户实报，Qoder 侧 AI 交叉诊断、我方源码核实）：根因是 Qoder 启动 MCP 子进程不把 cwd 设为项目根，serve 找不到 `.sessionrelay` 起手退出且 GUI 客户端不透传 stderr。现按上述信号链 + deferred 模式根治；README（中/英）与 user-guide 接入文档同步
- `SRELAY_PROJECT_ROOT` 指向打不开的库：从未捕获异常堆栈改为干净 stderr 报错 + exit 1（退出时机与非零码不变）
- R3 测试抓出并修复：客户端真实能力在 MCP initialize 握手完成后才可查，connect 返回后立即读恒为 undefined——生产上 roots 会永远被判"不支持"

### 测试
- 新增 serve 根解析回归 9 例（R1/R2 钉死 env/cwd 旧行为、R3 roots 自动选中、R4 注册表单存活自动选中、R5 多候选指导+选择+记住+切换、R6 零候选指导、R7 注册表损坏降级、R1b 坏库干净报错、R9 显式切换），含"仓库根自带 .sessionrelay（dogfood）导致仓库内 cwd 全部误命中"的环境预检；全量 222 例

## [0.4.5] - 2026-09-13

### 修复
- **assistant 消息整批丢失（用户实报，另一 AI 交叉诊断确认）**：ZCode 先写 message 行、正文 part 流式后到；守护同步恰逢窗口期读到"无正文"行时跳过该行、游标却照常越过——正文落库后永久失扫。实测某会话 2167 条 assistant 全部丢失（user 完好：user 消息原子写入不踩竞态）。修复：宽限期（10 分钟）内游标停在空正文行之前，下轮重扫追回（seq_num 唯一键幂等）；过宽限的空行不拖死游标
- **历史缺口自愈**：schema v5 迁移自动清空 zcode 源游标，升级后首次 sync 全量重扫，丢失的 assistant 消息自动补回（已捕获的不重复）；claude-code 源不受影响（JSONL 行内原子写入无此竞态）

### 测试
- 新增竞态回归 4 例（R1 跳过不越界/追回、R2 幂等、R3 宽限防停滞、R4 全周期）+ v5 迁移 1 例，破坏性验证通过（回退修复 R1 即红）

## [0.4.4] - 2026-09-07

### 修复
- **npm 页面 License 显示 "Proprietary"**：package.json 缺 license 字段（npm 缺省行为），而 LICENSE 文件实为 MIT——显式声明，npm 页面现已正确显示

### 文档
- README（中/英）头部新增 shields.io 徽章行：CI 实时状态 / npm 版本 / 月下载量（实时）+ Node ≥22 / MCP 16 工具 / 三平台 / 语义检索可选 / MIT

## [0.4.3] - 2026-09-07

### 修复（内存评估驱动）
- **watch --status / doctor 不再全量读日志**：此前 readFileSync 整文件进堆再取尾部，大日志=内存尖峰；现 readLogTail 只 seek 读尾部（实测 5MB 日志堆增量 0.01MB）
- **轮转周期化**：此前仅守护启动时轮转，开机到关机不重启则持续堆积（实测本机增速约 60KB/小时 ≈ 1.4MB/天）；现守护内每小时检查一次，文件稳定在 1.1MB 峰值→截断保留尾部 100KB

## [0.4.2] - 2026-09-07

### 新增
- **守护日志落盘与可诊断性**（0.4.1 静默启动的补全——用户反馈："下次报错我可能都看不到了"）：
  - 三平台服务化运行输出统一落 `.sessionrelay/watch.log`（cmd 重定向 / launchd StandardOut-ErrorPath / systemd append）
  - 日志自轮转：超 1MB 启动时截断保留尾部 100KB，不自转就会慢慢吃盘
  - `srelay watch --status` 直接展示日志尾部；`srelay doctor` 在"服务已注册但守护未运行 + 日志含错误"时提示疑似异常退出
- 原则落定：静默启动换来的不是"没有信号"，而是"信号换了个地方"——平时零打扰，出错必有处可查

## [0.4.1] - 2026-09-07

### 修复
- **Windows 开机守护脚本失效（用户实报）**：服务注册此前把带 hash 的 chunk 文件名写死进启动脚本，srelay 升级重建 dist 后旧 chunk 消失，开机即报 `Cannot find module`。现解析稳定入口 `dist/srelay.js`，并在安装时预检入口存在性
- **开机闪黑框**：注册表 Run 键现指向 wscript 静默启动器（.vbs 隐藏窗口运行）——登录不再弹出 cmd 窗口
- **Windows 用户需重装一次服务**：`srelay watch --uninstall && srelay watch --install-service`

## [0.4.0] - 2026-09-06

### 新增
- **相关会话推荐 `suggest_related_sessions`（MCP 第 16 个工具）+ `srelay related <id>`**：搜索是你带着词去找，推荐是库主动告诉你"这几个和手头这个是一伙的"——记不清关键词时以会话为锚找线索
  - 双轨：语义向量相似（semantic 已启用时，active 锚即时嵌入不入库）+ 话题/标签/文件重叠打分（未启用语义时的降级），融合输出且每条带**可解释理由**（`向量相似 0.72` / `共享话题：数据库`）
  - 完全无状态：无新表无新配置；推荐不写入 session_links（防 A→B→A 回音室固化）
  - 导航辅助定位：不过 scope 契约（条目仅 brief 元数据）；输出明示"内容以 get_session_detail 为准"
  - 真模型验收 4/4（top1 合理性）；小语料下 bge 短文本 cos 挤在 0.6-0.7 的 tail 噪音如实登记于设计文档 §9
- **MCP 契约不变量升级**："恒 15 工具"（现为 16）的真正意图是删除类工具永远为 0——契约测试新增**名称黑名单扫描**（工具名含 delete/remove/forget/purge 即 fail），比计数更强且不随工具数增长失效
- **守护服务注册覆盖三平台**：`srelay watch --install-service` 此前仅 Windows（注册表 Run 键），现新增 macOS（launchd LaunchAgent）与 Linux（systemd user unit，附带 linger 尝试）——三平台同为"登录自启动"，卸载/状态对称（`--uninstall` / `--status`）
  - CI 验证策略：macOS runner 真装真卸（已注册→卸载→文件移除断言），Linux 因 runner 用户 systemd 不可靠只做内容断言，欢迎实机反馈
  - 行为对齐：不做崩溃自动重启（KeepAlive/Restart 关闭）——守护自带 30s 周期与懒启动兜底
- **产物断言脚本（`npm run check:artifacts`，已挂 CI 与 prepublishOnly）**：MCP 工具名在文档全覆盖、无旧工具计数残留、CHANGELOG 顶部版本与 package.json 一致——固化发版审核两轮事故（文档静默漏改 / 包体积膨胀）的防线

### 变更
- 服务注册实现收敛到 `cli/service.ts`（Windows 原逻辑不变），`watch.ts` 只保留守护入口

## [0.3.1] - 2026-09-05

### 修复
- **npm 包体积事故（发版审核抓出）**：`dist/` 中累积了历次构建的孤儿 chunk（tsup 只清理它认识的文件，模块改名后旧 hash 文件静默残留），0.3.0 及更早版本的包携带了最多 94 个死代码文件。`build` 脚本现先清空 `dist/` 再构建——0.3.1 包 142 → 46 文件（99.5KB）。功能无影响（孤儿文件无人引用），但请从 0.3.1 起使用

## [0.3.0] - 2026-09-05

### 新增
- **语义检索（可选，`srelay semantic`）**：换一种说法也能命中——"登录"↔"认证"、"很卡"↔"性能"这类换词查询不再落空
  - 实测依据：12 个真实感技术会话语料上，同义查询 miss 率 33% → **0%**（12/12），字面命中不劣化（5/5）
  - 本地 CPU 推理（bge-small-zh-v1.5，Q8 约 35MB），零云端依赖；依赖与模型装在用户缓存目录 `~/.sessionrelay-semantic`，npm 包体积不变
  - `srelay semantic enable` 一条命令：自动装依赖（国内走 npmmirror）+ 模型就绪（`HF_ENDPOINT=https://hf-mirror.com`）+ 存量回填；`disable` / `status` / `test "查询"` 对比 FTS 与融合效果
  - **融合原则：字面优先、语义补充**——FTS 命中永不被替换，语义命中以 `viaSemantic` 标注追加在后（top-5 限量 + 余弦阈值 0.4 可调）
  - 检索性能：5000 会话级全量余弦 2.6ms/查询（暴力扫描，无 ANN 依赖）；嵌入约 20ms/条，守护每周期限量补嵌不抢 CPU
  - 未启用时行为与 0.2.5 完全一致（可选参数注入，MCP 恒 15 工具）；schema v3→v4 自动迁移（`session_vectors` 表，启用前恒空）
- 生命周期联动：resume 回滚/归档时删向量（正文变了语义即过期），forget 的 CASCADE 自动清向量，换模型自动全量重嵌
- `srelay doctor` 新增语义检查项；`srelay status` 面板新增语义状态行

### 修复
- digest 正文拼接改为 SQLite 端限量截断（前 30 条 × 200 字）——大会话不再全量拼接
- 嵌入失败的目标自动跳过并计数（防毒丸阻塞队列），进程重启后自动重试；enable 回填循环加双轮零产出退出保护

## [0.2.5] - 2026-09-03

### 新增
- **遗忘权 `srelay forget`**：删除权交还给人——整条会话（含决策）从本库彻底消失，AI/MCP 保持零删除能力（工具恒 15 个）
  - 两阶段确认：无 `--yes` 仅预览（年龄/移除/保留/双向链接对方/imported 警示），`--yes` 单事务执行
  - **双防复活闸**：`.sessionrelayignore` 新增 `session:<source>/<sid>` 精确规则（主防线，跨 rebuild 存活）+ 墓碑表（次级防线）——原始文件还在磁盘，但本库永不重新收录
  - 前缀歧义防护：多命中时列出候选表格拒绝执行，绝不静默猜一个
  - 乐观锁：预览到执行之间数据变化（如守护新捕消息）→ 重统计 diff 拒绝执行
  - `--all` 整库重置：守护运行中拒绝 + `--confirm <projectId>` 逐字确认 + `forgot-at-<ts>.txt` 库外摘要
  - `--history` / `--history --verbose`：遗忘审计永久可查
- schema v3：`forget_tombstones` / `forget_log` / `forget_detail`（旧库打开自动迁移，降级打开明确报错）

### 变更
- `save_note` 返回话术补充"可由用户以 srelay forget 移除"；`archive --hard` 帮助引导 forget（防复活缺口明示）
- README 新增「遗忘权」小节（含 archive 与 forget 选型口诀）
- `srelay save` 命中遗忘闸时给出非静默提示（曾被 forget 的会话不会被静默吞掉）

### 测试
- 新增 `test/forget/` 43 用例（按三轮迭代的测试用例集 v3）：功能/检索不命中/误用防护/并发乐观锁/整库重置，以及**防复活对抗**——用真实源文件（JSONL 字节游标 + SQLite rowid 游标双源型）验证删后增量 sync、rebuild、手动 save 三条路径均不复活

## [0.2.4] - 2026-09-01

### 测试
- 新增发布产物冒烟套件：直接测试 `dist/srelay.js`（用户实际运行的文件），覆盖 `--version`/`init`/MCP 握手，断言版本与 `package.json` 一致（运行时无变更）
- 新增 `npm run e2e:pack`：npm pack → 全新目录真实安装 → bin → init/status → MCP 握手的端到端验证
- CI 三平台（ubuntu/windows/macos）挂载 pack-e2e，并修正 test/build 顺序使产物冒烟真正生效

## [0.2.3] - 2026-08-31

### 修复
- MCP 握手 `serverInfo.version` 与 `srelay --version` 改为读取 `package.json`（此前硬编码 `0.1.0` / `0.2.0`，与实际版本脱节，误导排障）
- `srelay doctor` 的 Node 版本检查从 ≥18 对齐为 ≥22（与 engines 声明一致；better-sqlite3 / jieba 预编译按新 ABI 分发，旧版 Node 会以难排查的方式失败）

## [0.2.2] - 2026-08-31

### 文档
- README 新增 4 张架构/流程图：架构总览（全景）、记忆生命周期（状态机）、HOP 交接时序图、守护进程对比（timeline）
- README 修正过时信息：五源适配现状、125 测试数、路线图清理（移除已完成项）
- 文档区精简为用户视角 5 条；设计决策文档入口移至 CONTRIBUTING
- 过程性内部资料（阶段报告 P0-P3.5、第三方存储格式逆向笔记）移出公开仓库（本地保留）

## [0.2.1] - 2026-08-30

### 变更
- npm 包精简：813 → 39 文件（1.3MB → 79KB），移除内部文档与 sourcemap

## [0.2.0] - 2026-08-29

### 新增
- **归档机制**（`srelay archive`）：按时间/体积归档旧会话，保留决策骨架释放 99.4% 空间；硬删除模式；归档审计日志（`--history --verbose`）
- **MCP 写域 7 工具**（总计 15 工具）：`annotate_session` / `save_note` / `export_handoff` / `import_handoff` / `release_quarantine` / `link_sessions` / `get_linked_sessions`
- **关键往返提取**：confirmed 时自动提取"用户提问+AI 结论对"（`include_exchanges`），归档后推导过程的中间粒度
- **五源适配**：新增 Codex + Qoder + Trae（部分）适配器，加上原有 Claude Code / ZCode 共五源
- **适配器注册表**：统一 `SessionSourceAdapter` 接口 + `.sessionrelay/adapters/*.js` custom 通道，加新 agent 零改核心
- **init 源选择**：检测已安装 AI 工具，交互勾选或 `--sources` 参数指定
- **守护懒启动**：任何 CLI 命令或 MCP serve 发现守护不在 → 自动后台拉起
- **`watch --install-service`**：Windows 注册表 Run 键（无需管理员）
- **MCP 上下文安全护栏**：get_session_detail 默认 20 条 × 1000 字 + 50KB 硬顶 + estimated_tokens + 省 token 路径引导
- **`srelay doctor` 扩展至 14 项检查**（含五源可达性/归档表/custom 适配器）
- **comaction 摘要捕获**：ZCode 压缩时 AI 生成的摘要存为 system 消息（不丢推导过程）
- **`srelay export --format markdown|summary`**：HANDOFF.md 直出

### 修复
- full 模式和 save_note 维护 message_count
- HOP 导入归化（project_id 重写，原值存 origin_project）
- ignore 谓词按排除语义编译（NOT OR）
- sessions_fts 补 INSERT/DELETE 触发器（meta 模式检索修复）
- rebuild 后状态从事实推导（超冷却期直接 confirm）
- 守护三项泄漏（合并去抖/连接缓存/重复 watcher）

### 变更
- **自动捕获与手动 save 并存**（D2）：mode off 时 save 是唯一入口
- **Scope 交集语义**（D5）：只能互相收窄，`set_scope({mode:'full'})` 逃生口
- **出处块 100% 强制**（D10）：所有检索结果携带来源标注
- **命名统一**：SessionGraph → 会话接力 / SessionRelay（D1）
- 包名改为 `@ewanjasper/sessionrelay`
- 移除 `purge` 命令（归档替代）

## [0.1.0] - 2026-08-28

### 新增
- 首个公开发布：MVP Phase 0-3.5 全量交付
- 双源适配（Claude Code JSONL + ZCode SQLite）
- 中文检索（jieba + FTS5，C1-C6 验收用例）
- MCP Server 8 个只读工具（stdio，契约测试真握手）
- Scope 检索边界（A/B/C 三档 + 交集语义）
- HOP 交接包协议（hop/1.0，sha256 完整性 + 默认脱敏 + 隔离导入）
- 三档隐私模式 + .sessionrelayignore 硬边界
- 两阶段会话结束判定（active → pending → confirmed）+ resume 自动回滚
