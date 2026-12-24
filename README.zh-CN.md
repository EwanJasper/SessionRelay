![SessionRelay 会话接力，同一个项目里的编程助手共享记忆](assets/banner.svg)

[English](README.md) · **简体中文** · [快速开始](#快速开始) · [Codex 接入](docs/codex.md#中文操作步骤) · [路线图](ROADMAP.md)

[![CI](https://github.com/EwanJasper/SessionRelay/actions/workflows/ci.yml/badge.svg)](https://github.com/EwanJasper/SessionRelay/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ewanjasper/sessionrelay)](https://www.npmjs.com/package/@ewanjasper/sessionrelay)
[![downloads](https://img.shields.io/npm/dm/@ewanjasper/sessionrelay)](https://www.npmjs.com/package/@ewanjasper/sessionrelay)
[![MIT License](https://img.shields.io/badge/License-MIT-3B82F6)](LICENSE)
[![EwanJasper/SessionRelay MCP server](https://glama.ai/mcp/servers/EwanJasper/SessionRelay/badges/score.svg)](https://glama.ai/mcp/servers/EwanJasper/SessionRelay)<br>
[![Node.js ≥ 22](https://img.shields.io/badge/Node.js-%E2%89%A522-339933)](#快速开始)
[![MCP · 16 tools](https://img.shields.io/badge/MCP-16_Tools-6C5CE7)](#工作原理)
[![Windows, macOS, Linux](https://img.shields.io/badge/Platform-Windows_%7C_macOS_%7C_Linux-2D7DD2)](#快速开始)
[![Semantic search (optional)](https://img.shields.io/badge/Semantic_Search-Optional-8B5CF6)](docs/design-semantic.md)
[![Local-first](https://img.shields.io/badge/Local--First-Yes-0891B2)](#隐私与升级)

**昨天在 Claude Code 里定下的数据库方案，今天换到 Codex，还能查到当时为什么这样选。** SessionRelay 把同一项目的编程对话保存在本地 SQLite 数据库里。你可以从终端、浏览器或 MCP 客户端检索历史，沿着会话编号回到原文。

## 快速开始

支持 Windows、macOS 和 Linux，需要 Node.js 22 或更高版本。在项目根目录执行以下命令。记忆库可能包含私有对话，请先将 `.sessionrelay/` 加入 Git 忽略列表。

```sh
npm install -g @ewanjasper/sessionrelay
srelay init
srelay search "SQLite"
```

按提示选择会话来源，默认导入最近 30 天的记录。把 `SQLite` 换成你最近聊过的报错或技术名词。如果没有结果，先用 `srelay status` 核对来源，完成一次对话后再运行 `srelay sync`。

**接入编程助手** · [Codex 配置](docs/codex.md#中文操作步骤) · [Claude Code 和其他 MCP 客户端](docs/reference.zh-CN.md#mcp-接入指南)

让 MCP 客户端启动 `srelay serve`。写笔记前，先让助手调用 `get_stats` 核对项目根目录。需要持续采集时，另开终端运行 `srelay watch --foreground`。部分工具会在压缩上下文时删除旧消息，建议在长对话开始前就启动采集。

## 从 Claude Code 接力到 Codex

![Claude Code 保存离线使用 SQLite 的理由，Codex 检索笔记并核对原文](assets/handoff-zh.gif)

*18 秒流程示意，基于两次独立的 MCP 连接测试。笔记编号来自示例项目。* [查看原版长演示](assets/demo-zh.gif)

| 想做什么 | 可以直接这样问 |
| --- | --- |
| 接着上次的决定往下做 | “当时为什么选 SQLite？把原始笔记和会话编号给我。” |
| 排查再次出现的报错 | “查一下 Windows 自启动失败的记录。哪些会话改过服务文件？对话中明确提到了哪些提交？” |
| 更新已经过时的结论 | “分支已经合并了。保存最新状态，标记它取代之前那条笔记，保留原文。” |

## 工作原理

```mermaid
flowchart LR
  A[编程助手的本地记录] --> B[(项目 SQLite 库)]
  B --> C[命令行与仪表盘]
  B <--> D[MCP 客户端]
  E[本地 Git] --> D
```

| 来源 | 可读取的内容 |
| --- | --- |
| Claude Code、Codex、ZCode、Qoder | 本地会话记录，包括用户提问和 AI 回复 |
| Trae | 仅用户提问 |
| 其他工具 | [编写适配器](docs/adapters/README.md)采集记录，或通过 MCP 查询已有记忆 |

- **查原文**。支持中文分词与英文检索。同一会话的关联副本会折叠显示。用 `srelay show <id>` 查看详情，也可以运行 `srelay ui` 打开[本地仪表盘](docs/assets/dashboard-v1.png)。
- **追溯代码**。用 `srelay history src/cli/service.ts` 查相关会话。查询详情时传入 `include_code: true`，可以区分对话里明确提及的提交、文件匹配和仅时间相近的提交。
- **更新决定**。调用 `save_note` 时用 `supersedes` 指向旧笔记，默认检索优先展示新结论，旧编号仍可回查。系统自动提取的决策和未决问题可能有误，重要判断请核对原文。
- **换个说法搜索**。可选用 `srelay semantic --enable` 启用语义检索。模型安装后在本地运行。[语义检索的配置与限制](docs/design-semantic.md)
- **交接给同事**。按范围导出 [HOP 交接包](spec/hop-1.0.md)，分享前检查内容。导入的会话默认先隔离。[导入导出指南](docs/import-export-guide.md)

<details>
<summary><b>查看全部 16 个 MCP 工具</b></summary>

| 用途 | 工具 |
| --- | --- |
| 检索并阅读历史 | `search_sessions`、`list_sessions`、`get_session_detail`、`get_file_history` |
| 核对项目和检索范围 | `get_stats`、`get_decisions`、`get_unresolved`、`set_scope` |
| 追踪关联工作 | `suggest_related_sessions`、`get_linked_sessions`、`link_sessions` |
| 记笔记与补充说明 | `save_note`、`annotate_session` |
| 交接指定会话 | `export_handoff`、`import_handoff`、`release_quarantine` |

</details>

## 隐私与升级

接入的 AI 助手可能将检索片段发送给模型服务商。导入敏感项目前请检查采集模式和 `.sessionrelayignore`，妥善保管数据库与备份。[隐私与数据生命周期](docs/privacy-and-lifecycle-design.md)

**从旧版升级到 [v0.7.0](https://github.com/EwanJasper/SessionRelay/releases/tag/v0.7.0)** 时，先做 SQLite 一致性备份，再重启采集进程、重连 MCP。执行 `srelay reextract --all` 重算已有记录的元数据并清理全文索引中的已知系统注入。启用了语义检索时可加 `--vectors`。

## 延伸阅读

[技术参考](docs/reference.zh-CN.md) · [用户手册](docs/user-guide.md) · [参与贡献](CONTRIBUTING.md) · [提交反馈](https://github.com/EwanJasper/SessionRelay/issues/5)

DSH 用户可查看[独立维护的下游分支](https://github.com/rui08984-dot/SessionRelay)。v0.6.0 已纳入其 [PR #3](https://github.com/EwanJasper/SessionRelay/pull/3) 的首批 Windows 与采集修复。

[MIT](LICENSE) © 2026 EwanJasper
