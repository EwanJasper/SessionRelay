# Using SessionRelay with Codex

[中文操作步骤](#中文操作步骤) · [Codex MCP configuration](https://developers.openai.com/codex/mcp/)

## Set up one repository

Use Node.js 22 or later. In the repository root, add `.sessionrelay/` to your local Git excludes **before** initialization. The SQLite database contains conversation text. Treat backups and exported handoffs as sensitive. A connected agent can send retrieved excerpts to its model provider.

```sh
npm install -g @ewanjasper/sessionrelay@0.7.0
srelay init --sources codex --backfill 30d --yes
srelay status
npm root -g
```

The Codex adapter reads local session logs and uses the recorded working directory to match projects. For an existing store, check `capture.sources` in `.sessionrelay/config.json` before running `srelay sync`. Repeating init preserves the existing source selection.

In a trusted project's `.codex/config.toml`, add the following table once. Replace the example prefix with the output of `npm root -g` and set the working directory to the repository you initialized. Use forward slashes on Windows. Keep machine-specific paths local. If you already registered SessionRelay globally, check that configuration first to avoid duplicate servers or a stale project root.

```toml
[mcp_servers.sessionrelay]
command = "node"
args = ["C:/npm/node_modules/@ewanjasper/sessionrelay/dist/srelay.js", "serve"]
cwd = "D:/work/my-repo"
```

Reconnect the MCP server or reopen Codex. In Codex CLI, check `/mcp`. Ask Codex to call `get_stats` and show the returned `root` before saving anything. If it differs from your repository, check the working directory and any `SRELAY_PROJECT_ROOT` override.

## Try a handoff

1. In a test repository, ask Codex to save a note titled **Cache pilot** with the text “Use a 15-minute cache in staging until the load test finishes.” Supply the absolute project path to `save_note`. Keep the returned ID.
2. Open a fresh conversation. Ask “Search SessionRelay for Cache pilot. Cite the session ID and tell me which environment the limit applies to.” Check that the answer identifies staging and cites the saved ID.
3. If the decision changes, save a second note with `supersedes` set to the original ID. Search again. Default results should show the new note. Use `get_session_detail` with the old ID to check the history.

## A maintenance case from this repository

A session had 15 stored messages and a final reply at sequence 16. The default read stopped at 15. We reproduced the missing reply by asking for sequence 16, then compared the result with the stored row. The [MCP regression test](https://github.com/EwanJasper/SessionRelay/blob/v0.7.0/test/contract/mcp.spec.ts) now checks sequences 0 and 937 with a system message in between.

For a similar investigation, try this read-only prompt:

> Search this project for the last discussion of pagination. Read the matching session with include_code enabled. Quote the message sequence and distinguish a proposed fix from a commit you can verify. If evidence is missing, say so.

For older stores, make a consistent SQLite backup before `srelay reextract --all`. This refreshes derived metadata and removes known injected messages from full-text search. To inspect those original messages, request `include_injected: true`. Existing semantic vectors need a separate refresh with `--vectors` if semantic search is enabled.

## 中文操作步骤

1. 使用 Node.js 22 或更高版本。在项目根目录把 `.sessionrelay/` 加入 Git 本地排除列表。会话库含原文，连接的 AI 可能把检索片段发送给模型服务商。
2. 按上方命令安装并初始化。已有记忆库先检查 `capture.sources` 是否包含 `codex`，再执行 `srelay sync`。重复初始化会保留原有来源设置。
3. 在受信任项目的 `.codex/config.toml` 中加入上方配置。把示例里的 `C:/npm/node_modules` 换成 `npm root -g` 的输出，把 `cwd` 换成项目绝对路径。已有全局配置时先核对，避免重复注册。
4. 重连后让 Codex 调用 `get_stats`，确认返回的 `root`。如有偏差，检查工作目录和 `SRELAY_PROJECT_ROOT`。
5. 在测试项目里用 `save_note` 记录「预发布环境的缓存设为 15 分钟」，显式传项目路径并记下 ID。新开对话搜索这条笔记，核对环境和来源 ID。决定变更时，用 `supersedes` 指向旧笔记，验证默认检索只展示最新结论。
6. 升级旧库前先做 SQLite 一致性备份。执行 `srelay reextract --all` 更新提取结果和注入消息索引。已启用语义检索的项目可加 `--vectors`。需要核对被过滤的原文时，调用 `get_session_detail` 并传 `include_injected: true`。

本项目曾有一段会话共 15 条消息，最后一条的序号却是 16。旧版用条数限制读取范围，漏掉了最后的回复。排查这类问题时，可以让 Codex 查找相关会话并带上 `include_code`，分别列出原始消息序号、当时的建议和能够核实的提交。
