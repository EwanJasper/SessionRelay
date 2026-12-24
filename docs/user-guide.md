# 会话接力 SessionRelay — 用户手册

> **属于项目、不属于任何厂商的本地记忆层。**
> 本手册面向所有用户——从第一次安装到高级配置，全程图文引导。

---

## 全景：这个工具在做什么

```mermaid
graph TB
    subgraph Sources["🖥️ 你的 AI 编程工具（各聊各的）"]
        CC["Claude Code<br/>JSONL 文件"]
        ZC["ZCode<br/>SQLite 数据库"]
        CX["Codex<br/>JSONL 文件"]
        QD["Qoder<br/>JSONL 文件"]
    end

    subgraph Relay["🧠 会话接力（本地记忆层）"]
        DAEMON["守护进程 watch<br/>每 30 秒自动同步"]
        DB[("relay.sqlite<br/>统一记忆库")]
        EXTRACT["结构化提取器<br/>决策 · 话题 · 摘要 · 关键往返"]
    end

    subgraph Consumers["👥 谁来查询记忆"]
        YOU["你（CLI）<br/>search · decisions · history"]
        AGENT["AI Agent（MCP）<br/>16 个工具"]
        TEAM["同事（HOP 交接包）<br/>export → import"]
    end

    CC -->|adapter| DAEMON
    ZC -->|adapter| DAEMON
    CX -->|adapter| DAEMON
    QD -->|adapter| DAEMON
    DAEMON --> DB
    DB --> EXTRACT
    DB --> YOU
    DB --> AGENT
    DB --> TEAM

    style Relay fill:#1a1a2e,color:#e94560
    style Sources fill:#16213e,color:#fff
    style Consumers fill:#0f3460,color:#fff
```

**一句话**：你和任何 AI 工具聊的内容，被统一收进一个项目级数据库；你、AI、同事都能查；换工具不丢记忆，换人可交接。

---

## 目录

1. [安装](#一安装)
2. [初始化项目](#二初始化项目)
3. [记忆的生命周期](#三记忆的生命周期)
4. [日常使用](#四日常使用)
5. [搜索：找回任何一段讨论](#五搜索)
6. [守护进程](#六守护进程)
7. [AI Agent 接入（MCP）](#七ai-agent-接入mcp)
8. [团队交接](#八团队交接)
9. [归档与数据生命周期](#九归档与数据生命周期)
10. [隐私控制](#十隐私控制)
11. [自定义适配器](#十一自定义适配器)
12. [常见问题](#十二常见问题)
13. [快速参考卡](#十三快速参考卡)

---

## 一、安装

### 要求

- **Node.js ≥ 22**（Windows / macOS / Linux）
- 至少一个支持的 AI 编程工具

### npm 安装（推荐）

```bash
npm install -g @ewanjasper/sessionrelay

# 或零安装试用
npx @ewanjasper/sessionrelay init
```

### 从源码安装

```bash
git clone https://github.com/EwanJasper/SessionRelay.git
cd SessionRelay
npm install
npm run build
npm link          # 之后全局可用 srelay 命令
```

### 验证

```bash
srelay --version   # 0.1.0
srelay doctor      # 环境自检（含语义检索、守护日志等条件项）
```

doctor 检查项：Node 版本 · FTS5 可用 · 中文分词 · 五个 AI 工具的源目录 · config · 数据库完整性 · 归档表 · 自定义适配器 · 守护进程（含守护日志异常检测）· 语义检索（启用后查依赖）。任何 ❌ 都带修复建议。

---

## 二、初始化项目

```bash
cd /你的项目
srelay init
```

### 初始化流程

```mermaid
flowchart TD
    A["srelay init"] --> B{"检测本机已安装<br/>的 AI 工具"}
    B --> C["✅ Claude Code<br/>✅ ZCode<br/>⬜ Codex（未检测到）"]
    C --> D{"选择要捕获的来源"}
    D -->|"回车 / A"| E["全选已安装的"]
    D -->|"zcode,claude-code"| F["只选指定的"]
    E --> G["创建 .sessionrelay/<br/>数据库 + 配置 + ignore 模板"]
    F --> G
    G --> H["回填最近 30 天历史会话"]
    H --> I{"邀请试搜<br/>输入一个记得的关键词"}
    I -->|"命中"| J["🎉 啊哈时刻<br/>看到出处块 = 价值第一次呈现"]
    I -->|"未命中"| K["换个词 / 跳过"]
    J --> L["建议注册守护进程"]
    K --> L

    style J fill:#2d6a4f,color:#fff
```

### 来源选择

| 方式 | 命令 | 场景 |
|------|------|------|
| 交互勾选 | `srelay init` | 首次使用（推荐） |
| 指定来源 | `srelay init --sources zcode,claude-code` | 明确知道要什么 |
| 自动全选 | `srelay init --yes` | 脚本/CI 环境 |

**跨平台检测**：Claude Code / ZCode / Codex / Qoder 的家目录结构三平台一致；Trae 按平台分别检测（Windows `AppData/Roaming`、macOS `Library/Application Support`、Linux `.config`）。

**已安装但没检测到？** 两条出路：
1. 编辑 `.sessionrelay/config.json` 的 `capture.sources`
2. 设置环境变量覆盖路径（`CODEX_DIR` / `ZCODE_DB_PATH` / `CLAUDE_PROJECTS_DIR`）

---

## 三、记忆的生命周期

理解这个流程，你就理解了产品的核心机制：

```mermaid
stateDiagram-v2
    [*] --> active: 对话开始/守护捕获
    active --> pending_end: 超过10分钟没新消息
    pending_end --> active: 你回来继续聊（复活）
    pending_end --> confirmed: 安静超过6小时
    active --> active: 新消息追加
    confirmed --> active: 追加新消息（回滚+摘要重算）
    confirmed --> archived: srelay archive（归档）
    archived --> active: 新消息到达（复活）

    confirmed: ✅ 已固化
    confirmed: 提取决策/话题/摘要
    confirmed: 进入全文搜索主索引

    archived: 📦 已归档
    archived: 骨架保留（决策/话题）
    archived: 正文已释放（99.4%空间）
```

**为什么需要中间的 pending 状态**：ZCode 的对话可以复活（第二天 --resume 继续）。如果直接固化，提取的决策就是残缺的。pending 是 6 小时缓冲带——**宁可多等，不固化没聊完的对话**。

**消息在哪一层**：

| 状态 | 你问"为什么选 PG" | 检索质量 |
|------|------------------|---------|
| confirmed | 决策 + 原文 + 关键往返全可查 | 完整 |
| archived | 决策 + 话题 + 摘要（正文已释放） | 骨架完整 |

---

## 四、日常使用

### 查看记忆库

```bash
srelay status             # 总览面板
srelay list               # 列出所有会话
srelay list --source zcode     # 只看 ZCode 的
srelay list --source note      # 只看 AI 笔记
```

status 面板示例：

```
会话接力 · myapp   模式: full
──────────────────────────────────────────
守护    ● running (pid 1234) · 服务: 已注册
会话    active 1 · pending 0 · confirmed 2 + 1 条 AI 笔记
来源    zcode 2
拦截    ignore 规则累计拦截 0 次
体积    relay.sqlite 1.8 MB
最近
   08-29 09:44  zcode  「深入理解会话接力产品需求」 active
```

### 查看对话内容

```bash
srelay show <ID前缀>              # 全部消息（20KB 预算保护）
srelay show <ID> --range 10:20    # 只看第 10-20 条
```

### 手动保存

```bash
srelay save <ID>                          # 手动保存（origin=manual）
srelay save --recent 7d                   # 保存最近 7 天
srelay save --interactive                 # 交互勾选
srelay save <ID> --tag "重要" --summary "定了JWT"  # 附加标签
```

---

## 五、搜索

### 三种深度，按需选择

```mermaid
flowchart LR
    Q["用户提问"] --> R["① 搜索定位<br/>search --limit 5<br/>≈ 2KB"]
    R -->|"知道是哪个会话了"| D["② 拿结论<br/>decisions<br/>≈ 1KB"]
    R -->|"想理解为什么"| K["③ 关键往返<br/>MCP include_exchanges<br/>≈ 3KB"]
    D --> P["④ 逐字还原<br/>show --range<br/>按需分段"]
    K --> P

    style R fill:#1d3557,color:#fff
    style D fill:#2a9d8f,color:#fff
    style K fill:#e9c46a,color:#000
    style P fill:#6d597a,color:#fff
```

**省 token 的原则**：先用便宜的查询定位，再按需深入。大部分问题在①②就能回答。

### 搜索命令

```bash
srelay search "数据库索引"                # 中文全文
srelay search "认证" --source zcode       # 按来源过滤
srelay search "部署" --since 2026-08-01   # 按时间过滤
srelay search "JWT" --json               # 机器输出
```

**每条结果都带出处**：来源 agent、日期、会话 ID、消息序号——随时 `srelay show <id>` 跳回原文核验。这是产品的反幻觉承诺：AI 说的每句话都可追溯。

### 决策与未决问题

```bash
srelay decisions                # 全部已确认决策（带出处）
srelay decisions --topic "数据库" # 按话题过滤
srelay unresolved               # 讨论过但没定论的
srelay history src/db/schema.sql # 某文件谁改过 / 读过 / 提到过（工具调用索引 + 正文，附最近提交）
```

`srelay unresolved` 只看近 14 天的问题：未决不会自动关闭，老问题没被再问起就该淡出。

### 记忆会过期：让旧笔记让位

笔记写下的那天是真的，之后会变——"分支未合并"后来合并了，"方案待定"后来定了。SessionRelay 不改写旧笔记（会话内容不可变），而是让新笔记声明"我取代它"：

- **AI 侧**：`save_note(supersedes=<旧笔记 id>)`，写新笔记时带上被取代的旧笔记。旧笔记随即从 `search_sessions` / `list_sessions` / `get_decisions` / `get_unresolved` / 开场简报里消失；仍可用 `get_session_detail` 回看，结果里带 `supersededBy`。想恢复旧笔记：删掉新笔记（`srelay forget <新笔记 id>`）。
- **开场简报与进场指针带日期**：≥ 7 天的状态类记录（未合并 / 待审核 / 进行中…）会标 ⚠，并提示以仓库与系统现状为准。
- **人这边**：`srelay search` / `srelay list` / `srelay history` 默认同样不列被取代的笔记。

```bash
srelay list --include-superseded                  # 连已被取代的旧笔记一起列，逐条注明被谁取代
srelay search "集成分支" --include-superseded
srelay show <id>                                  # 被取代的会话首行提示"已被「…」取代"
```

> 提取规则升级后（例如决策提取改为保留最新 10 条），存量会话不会自己重算，需要 `srelay reextract` 批量刷新。

### 找文件、找提交（[design-recall](design-recall.md)）

"这个文件上次是谁在哪个会话里改的、为什么这么改"——`history` 按 agent **实际工具调用**回答，比从聊天文字里猜准得多：

```bash
srelay history app/src/main/java/Foo.kt       # 改过 > 读过 > 正文提到；分叉副本折并；末尾列最近 10 次提交
srelay history Foo.kt                        # 光文件名也行（同名不同目录的都列出，matchedPath 标实际路径）
srelay history app/Foo.kt --limit 5 --json   # 机器格式
```

每条带 `aroundMsg`（第一次动它的消息序号），可以直接 `srelay show <id> --range N:` 跳到现场；MCP 里对应 `get_session_detail(start_msg=N)`、`get_session_detail(include_code:true)`（会话动过的文件 + 时间窗内的提交，提交带可信度 `mentioned` > `files` > `window`）。

git 关联是查询时现场问 git（不走 shell、8 秒超时），不想要在 `.sessionrelay/config.json` 里加 `"git": { "enabled": false }`。

提取规则升级后（或从旧版本升级后）跑一次，把存量会话的元数据、文件索引刷成新规则：

```bash
srelay sync                   # 先把工具调用文件补进索引（首轮全量扫一遍，之后增量）
srelay reextract --vectors    # 重跑提取；--vectors 同时按干净输入重算语义向量
srelay reextract <id前缀>     # 只跑一个会话
```

`srelay reextract` 只动提取产物（话题 / 决策 / 文件索引 / 规则摘要），不改状态、不动标签和人工摘要；只跑还有正文的会话（归档会话只剩决策骨架，不会被清空）。

### 语义检索（可选增强）

字面检索搜不到换过说法的讨论——搜「认证」找不到只说了「登录」的会话。语义检索补上这条路：把每个已确认会话嵌入成向量，查询时按语义相似度**补充**召回（本地 CPU 推理，零云端依赖）。

```bash
srelay semantic enable                 # 一键启用：装依赖 + 下载模型 + 存量回填
srelay semantic test "换一种说法的查询"  # 对比：纯字面 vs 字面+语义 的命中差异
srelay semantic status                 # 向量数 / 待嵌积压 / 模型状态
srelay semantic disable                # 停用（向量保留，检索立即回退纯字面）
```

**启用前你需要知道的**：

- 依赖（transformers.js）与模型（bge-small-zh，Q8 约 35MB）装在用户目录 `~/.sessionrelay-semantic`，**不进 npm 包**；模型下载国内可设 `HF_ENDPOINT=https://hf-mirror.com`
- **未启用 = 行为与过去版本完全一致**（MCP 只读工具集不受影响，删除类工具恒为 0）；启用后也只是补充——字面命中永远优先且不被替换，语义命中以 `viaSemantic: true` 标注、限量 top-5、余弦阈值默认 0.40（`config.json` 的 `semantic.threshold` 可调）
- 何时嵌入：只嵌 confirmed 会话（记忆层服务"过去的会话"）；resume 回滚 / 归档 / forget 会自动清理对应向量；新确认的会话由守护周期自动补嵌（每周期限量，不抢 CPU）
- 实测开销：5000 会话级全量相似度扫描 2.6ms/查询；嵌入约 20ms/条；模型常驻内存约 50MB（enable 后的守护进程）
- 实测效果（12 个技术会话语料）：换词查询的未命中率从 33% 降到 **0%**（12/12），字面命中不劣化

---

## 六、守护进程

### 为什么必须有

**ZCode 在上下文压缩时会物理删除旧消息**（实测：一个 500 条会话压缩后被删 3976 条）。守护每 30 秒同步，确保消息在被删之前入库。

```mermaid
timeline
    title 不开守护 vs 开守护
    不开守护 : 你聊天（消息进 ZCode 库） : AI 触发上下文压缩 : 💥 消息被 ZCode 物理删除 : 你想起来跑 sync : ❌ 只能拿到压缩摘要，原文永久丢失
    开守护 : 你聊天（消息进 ZCode 库） : 守护 30 秒内自动入库 : AI 触发压缩 : ZCode 删除消息 : 😌 没关系，原文已在记忆库 : 压缩摘要也被捕获
```

### 安装与日志

服务化运行时守护输出全部落盘到 `.sessionrelay/watch.log`（三平台一致，自动轮转防膨胀）。**开机静默无窗口，出错看日志**：

```bash
srelay watch --status    # 显示守护/服务状态 + 日志尾部
srelay doctor            # 服务在但守护死了 + 日志有错 → 提示疑似异常退出
```

### 安装

```bash
srelay watch --install-service   # 注册登录自启动（Windows 注册表 / macOS launchd / Linux systemd user）
srelay watch --foreground        # 前台运行（调试或不想注册服务时）
```

### 资源开销（实测）

| 资源 | 消耗 |
|------|------|
| CPU | 空闲 ≈ 0%，事件驱动 |
| 内存 | ~80MB 稳定 |
| 网络 | **零外呼** |
| 磁盘 | 增量极低 |

### 懒启动

任何 `srelay` 命令执行时、MCP serve 启动时——守护不在就自动拉起。**你永远不需要想"守护在不在"**。

---

## 七、AI Agent 接入（MCP）

### 接入方式

```bash
# Claude Code（一条命令）
claude mcp add sessionrelay --scope user -- srelay serve

# 其他 MCP 客户端（JSON 配置）
```

```json
{
  "mcpServers": {
    "sessionrelay": { "command": "srelay", "args": ["serve"] }
  }
}
```

> **提示**：极简配置依赖客户端把子进程工作目录设在项目根（Claude Code / ZCode 都是这么做的）。**0.5.0 起 Qoder 等不设 cwd 的客户端也免配置**：serve 依次尝试 MCP roots 协议（问客户端"工作区在哪"）→ 全局项目注册表（恰好一个活跃项目时自动选中，`srelay doctor` 的"项目注册表"项可预演会选中谁）；都无法确定时连接照常保持，首次工具调用返回候选列表，AI 带 `project` 参数选一次即可。多项目并行想钉死某一个时，`"env": { "SRELAY_PROJECT_ROOT": "D:\\你的项目路径" }` 仍是最稳做法。

### AI 什么时候会调用记忆？

AI 依据**工具描述**和**响应提示**决策。推荐把下面这段加进你 agent 的 CLAUDE.md / AGENTS.md（复制即用）：

```markdown
## 项目记忆（sessionrelay MCP）

本项目接入了会话接力记忆库。处理任务时遵循以下规则：

1. **开始新任务前**：先调用 `get_stats` 了解记忆库规模；
   涉及既有模块时用 `search_sessions` 查相关历史。
2. **用户问"之前/上次/为什么当时"**：必须查记忆，
   优先 `get_decisions`（结论）→ `get_session_detail(include_exchanges:true)`（推导过程）。
3. **接手一个文件、或问"上次怎么改的"**：先 `get_file_history(文件路径)`（谁改过 / 读过 / 提到过，
   带 `aroundMsg` 可跳转），再对目标会话调 `get_session_detail(include_code:true)`（动过的文件 + 时间窗内的提交；
   提交可信度 `mentioned` > `files` > `window`，`window` 只是时间上撞得到，别当成它做的）。
4. **实现前**：确认是否已有相关决策，避免推翻已定的方案。
5. **引用记忆时**：必须说明出处（"根据 8 月 20 日在 ZCode 中的讨论"）。
6. **得出重要结论时**：调用 `save_note` 记入记忆，供后续会话使用。
7. **省 token**：先 search 定位 → 再按需深入。响应里有 estimated_tokens 和 hint 跟随引导。
```

### 进场记忆提示（hook，可选）

上面靠 AI 自觉调工具；hook 则是**自动**的：每次你发消息，`srelay hook-context` 先从这句话里抽通用实体
（任意链接域名 / 工单号 / 提交号 / 文件路径，不维护任何名单），本地查一遍记忆库，命中就把"指针"
（哪条记忆、因什么命中、先读再动手）注入给 AI。效果：丢一个以前折腾过的链接进来，当年
`save_note` 固化的访问方法自动浮现，不用你喊"去查查记忆"。

```json
// ~/.zcode/cli/config.json（ZCode；hooks.enabled 需为 true）
{
  "hooks": {
    "enabled": true,
    "events": {
      "UserPromptSubmit": [{ "hooks": [{ "type": "process", "command": "node",
        "args": ["/path/to/sessionrelay/dist/srelay.js", "hook-context", "--event", "prompt"], "timeoutMs": 5000 }] }],
      "SessionStart":    [{ "hooks": [{ "type": "process", "command": "node",
        "args": ["/path/to/sessionrelay/dist/srelay.js", "hook-context", "--event", "session-start"], "timeoutMs": 5000 }] }]
    }
  }
}
```

- **只注入指针**（标题 + 会话 id + 命中原因），凭据本体绝不出现在注入里——AI 按需 `get_session_detail` 读取。
- **session-start** 额外给开场简报：最近在做什么、最近结论、未决问题数。
- 非接入项目 / 库打不开 / 输入不是 JSON，一律静默 exit 0，不影响正常对话。实测单次约 100-150ms。
- 手工预演：在项目目录跑 `node dist/srelay.js hook-context --text "分析 https://某链接"`。

### 16 个工具速览

<details>
<summary><b>读工具（9 个）</b></summary>

| 工具 | 何时用 |
|------|--------|
| `search_sessions` | 找相关历史讨论（出处块强制；分叉副本折并，`kind` / `parentId` / `alsoIn`） |
| `get_session_detail` | 查看对话内容（role 过滤 / 分页 / 20KB 预算；默认跳过系统注入消息；`include_code` 附带动过的文件 + 提交） |
| `list_sessions` | 浏览所有会话 |
| `get_decisions` | 拿技术决策（去重；默认最近 100 条，`since` / `limit` 可调） |
| `get_file_history` | 某文件谁改过 / 读过 / 提到过（工具调用索引，改过 > 读过 > 提到，附最近提交） |
| `get_unresolved` | 未决问题清单（默认只看近 14 天；`max_age_days: 0` 看全部） |
| `get_stats` | 记忆库规模 |
| `suggest_related_sessions` | 以会话为锚找相关讨论（导航线索，不过 scope） |
| `set_scope` | 检索边界逃生口 |

</details>

<details>
<summary><b>写域工具（7 个）</b></summary>

| 工具 | 能力 | 边界 |
|------|------|------|
| `annotate_session` | 打标签/写摘要 | 只改元数据 |
| `save_note` | 结论入记忆；`supersedes` 指明被本笔记取代的旧笔记 | 可识别可审计；取代关系可撤销（删新笔记即可） |
| `export_handoff` | 导出交接包 | 只读 |
| `import_handoff` | 导入交接包 | 默认隔离 |
| `release_quarantine` | 放行隔离正文 | 显式调用 |
| `link_sessions` | 建立会话关联（`supersedes` = 取代，被取代方从检索出口让位） | 可撤销 |
| `get_linked_sessions` | 查询关联 | 只读 |

</details>

---

## 八、团队交接

### 交接流程

```mermaid
sequenceDiagram
    participant 张三 as 张三（离开）
    participant 包 as .hop 交接包
    participant 小王 as 小王（接手）
    participant AI as 小王的 AI

    张三->>包: srelay export --all
    Note over 包: 自动：脱敏密钥<br/>生成 HANDOFF.md<br/>逐文件 sha256
    包->>小王: 发送文件（微信/邮件均可）
    小王->>包: srelay import xxx.hop --from 张三
    Note over 小王: 自动：校验完整性<br/>归化 project_id<br/>记入审计
    小王->>AI: "为什么数据库选了 PG？"
    AI->>包: get_decisions()
    包-->>AI: "决定采用 PostgreSQL（出处：张三 08-20 会话）"
    AI-->>小王: 带出处的完整回答
```

### 五个真实场景

> 完整命令见[导入导出实操指南](import-export-guide.md)

| 场景 | 关键命令 |
|------|---------|
| 项目交接 | `export --all` → `import` |
| 新人入职 | `export --decisions-only`（轻量包）|
| 不信任来源 | `import --quarantine` → 审查 → `release` |
| 项目搬迁 | 旧路径 export → 新路径 import |
| 定期归档 | `export --all --output backup/月度.hop` |

---

## 九、归档与数据生命周期

### 什么时候归档

| 库大小 | 使用时长 | 建议 |
|--------|---------|------|
| < 100MB | < 1 年 | 不需要 |
| 100-500MB | 1-3 年 | 归档半年前的 |
| 500MB+ | 3 年+ | 归档 + 考虑 `--hard` 清理无关内容 |

### 归档操作

```bash
srelay archive --days 90 --dry-run    # 先预览
srelay archive --days 90              # 执行（决策保留，正文释放 99.4%）
srelay archive --days 90 --hard       # 彻底删除（含决策）
srelay archive --history              # 查看归档审计
srelay archive --history --verbose    # 逐会话明细
```

### 保护规则（这些永远不被归档）

- 正在进行的对话（active）
- 交接包导入的（imported）——源文件不在本机，删了真没了
- AI 笔记（note）
- 标签含"保留"的

### 恢复

```bash
srelay rebuild --force    # 从源文件重建（归档/删除的数据恢复）
```

### 遗忘权（srelay forget）——与 archive 的分工

一句话选型：**空间与老化用 `archive`；让一条对话彻底消失、永不回来，用 `forget`。**

| | `archive` | `archive --hard` | `forget` |
|---|---|---|---|
| 意图 | 降级省空间 | 批量清理 | **抹除**（隐私/纠错/单点） |
| 结果 | 决策/话题/标题保留，正文清空 | 全部删除 | **整条会话消失（含决策）** |
| 防复活 | 不需要 | 无 | **双闸**（ignore 精确规则 + 墓碑），原始文件不再被收录 |
| 粒度 | 按时间/体积批量 | 批量 | 单会话 / 单笔记 / 整库 |

```bash
srelay forget a3f8c2d1        # 预览（将删什么/保留什么/年龄/链接对方）
srelay forget a3f8c2d1 --yes  # 执行（不可逆）
srelay forget --history       # 遗忘审计（何时删了什么）
srelay forget --all --confirm <projectId>   # 整库重置（守护运行中会拒绝）
```

要点：删除权只在人手里——**AI/MCP 永远没有删除工具**（删除类工具恒为 0，数量只增不减）；前缀命中多个会话时会列出候选拒绝执行，绝不静默猜一个；预览后数据有变化（如守护新捕消息）会拒绝执行并要求重新预览；forget 是项目级操作，已随 `.hop` 交接包交出的记忆不在管辖内。

---

## 十、隐私控制

### 三层防线

```mermaid
flowchart TD
    DATA["你与 AI 的对话"] --> L1

    subgraph L1["第一层：预防（捕获前）"]
        I1[".sessionrelayignore<br/>title:薪资 / source:trae"]
        I2["mode off<br/>关闭自动捕获"]
        I3["mode meta<br/>只存元数据"]
    end

    L1 -->|"敏感的拦在门外"| OUT1["❌ 不入库"]
    L1 -->|"其余正常入库"| DB[(记忆库)]

    DB --> L2

    subgraph L2["第二层：归档（入库后）"]
        A1["srelay archive<br/>保留决策骨架<br/>释放 99.4% 正文"]
    end

    L2 --> WARM["📦 骨架保留<br/>可搜索 · 可 rebuild 恢复"]

    DB --> L3

    subgraph L3["第三层：删除（彻底抹掉）"]
        H1["archive --hard<br/>含决策彻底删除"]
    end

    L3 --> GONE["❌ 不可恢复<br/>（除非源文件还在）"]

    style L1 fill:#264653,color:#fff
    style L2 fill:#2a9d8f,color:#fff
    style L3 fill:#e76f51,color:#fff
```

| 层 | 时机 | 决策 | 可恢复 | 审计 |
|---|------|------|--------|------|
| 预防 | 捕获前 | 没入库 | — | — |
| 归档 | 入库后 | ✅ 保留 | rebuild --force | cleanup_log |
| 删除 | 入库后 | ❌ 删除 | 需源文件 | cleanup_log |

---

## 十一、自定义适配器

新 AI 工具 = 一个 JS 文件，零改核心：

```
.sessionrelay/adapters/my-agent.js
```

```javascript
module.exports = {
  id: 'my-agent',
  displayName: 'My Agent',
  discover(projectRoot, config) {
    return [{ source: 'my-agent', sourceSessionId: 'x1',
              sourceFile: '/path/to/session', sizeBytes: 1024, mtimeMs: Date.now() }];
  },
  async readNew(ds, cursor, config) {
    return { messages: [{ role: 'user', content: '...', seqNum: 1 }],
             badLines: 0, cursor: {} };
  },
};
```

> 完整接口与水位契约：[Adapter SDK](adapters/README.md)

---

## 十二、常见问题

<details>
<summary><b>多次 init 会怎样？</b></summary>

安全。检测到已初始化后只做增量同步，幂等设计保证不产生重复。
</details>

<details>
<summary><b>导入别人的会话会和我自己的冲突吗？</b></summary>

不会。会话身份是 (来源, 会话ID)，不同用户的 UUID 永远不同。同一包导入两次会幂等跳过。
</details>

<details>
<summary><b>ZCode 压缩上下文后消息丢了？</b></summary>

开守护（30 秒窗口）。已丢的不可恢复（源文件被 ZCode 删了），但压缩摘要会被捕获。
</details>

<details>
<summary><b>数据会上传吗？</b></summary>

不会。零网络外呼，遥测仅为本地计数器（<code>srelay stats</code>）。
</details>

<details>
<summary><b>AI 什么时候该查记忆 vs 用自己的上下文？</b></summary>

当前对话刚说的 → 用上下文；涉及"之前/历史/为什么当时" → 查 MCP。手册第七章有可复制进 CLAUDE.md 的引导文案。
</details>

<details>
<summary><b>搜索结果太多会不会撑爆 AI 上下文？</b></summary>

不会。三层护栏：搜索只返回摘要（2KB）、detail 默认 20 条×1000 字+50KB 硬顶、响应带 estimated_tokens 让 AI 感知消耗。
</details>

---

## 十三、快速参考卡

```bash
# ═══ 初始化 ═══
srelay init                              # 交互式初始化
srelay init --sources zcode,claude-code  # 指定来源
srelay sync --backfill all               # 全量回填

# ═══ 查询 ═══
srelay search <关键词>                    # 中文搜索
srelay decisions [--topic T]             # 决策列表
srelay unresolved                        # 未决问题
srelay history <文件路径> [--limit N]     # 文件谁改过/读过/提到过（附最近提交）
srelay list [--source S] [--json]        # 列出会话
srelay show <ID> [--range a:b]           # 查看对话
srelay status [--json]                   # 总览面板
srelay doctor                            # 环境自检

# ═══ 守护 ═══
srelay watch --install-service           # 注册自启动
srelay watch --status                    # 状态 + 守护日志尾部

# ═══ 交接 ═══
srelay export --all                      # 导出交接包
srelay export --format markdown          # HANDOFF.md
srelay import <file>.hop --from 名字     # 导入
srelay team status                       # 贡献统计

# ═══ 归档 ═══
srelay archive --days 90 --dry-run       # 预览
srelay archive --days 90                 # 归档
srelay archive --history --verbose       # 审计历史
srelay rebuild --force                   # 从源恢复
srelay reextract [--vectors] [id前缀]     # 按当前规则重跑提取（升级后跑一次；--vectors 重算向量）

# ═══ 遗忘（删除权在人，AI 无删除工具） ═══
srelay forget <id|前缀>                  # 预览
srelay forget <id|前缀> --yes            # 执行（不可逆）
srelay forget --history                  # 遗忘审计
srelay forget --all --confirm <项目id>   # 整库重置

# ═══ 相关推荐 ═══
srelay related <id|前缀>                  # 以会话为锚找相关讨论

# ═══ 语义检索（可选） ═══
srelay semantic enable                   # 启用（装依赖+模型+回填）
srelay semantic test "查询"              # 对比效果
srelay semantic status                   # 状态

# ═══ 隐私 ═══
srelay mode <full|meta|off>              # 捕获模式
# .sessionrelayignore                    # 排除规则
```

---

*相关文档：[导入导出指南](import-export-guide.md) · [Adapter SDK](adapters/README.md) · [HOP 协议规格](../spec/hop-1.0.md) · [隐私与数据生命周期设计](privacy-and-lifecycle-design.md)*
