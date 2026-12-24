![SessionRelay — One project. Multiple agents. Shared memory.](assets/banner.svg)

**English** · [简体中文](README.zh-CN.md) · [Quick start](#quick-start) · [Codex guide](docs/codex.md) · [Roadmap](ROADMAP.md)

[![CI](https://github.com/EwanJasper/SessionRelay/actions/workflows/ci.yml/badge.svg)](https://github.com/EwanJasper/SessionRelay/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ewanjasper/sessionrelay)](https://www.npmjs.com/package/@ewanjasper/sessionrelay)
[![downloads](https://img.shields.io/npm/dm/@ewanjasper/sessionrelay)](https://www.npmjs.com/package/@ewanjasper/sessionrelay)
[![MIT License](https://img.shields.io/badge/License-MIT-3B82F6)](LICENSE)
[![EwanJasper/SessionRelay MCP server](https://glama.ai/mcp/servers/EwanJasper/SessionRelay/badges/score.svg)](https://glama.ai/mcp/servers/EwanJasper/SessionRelay)<br>
[![Node.js ≥ 22](https://img.shields.io/badge/Node.js-%E2%89%A522-339933)](#quick-start)
[![MCP · 16 tools](https://img.shields.io/badge/MCP-16_Tools-6C5CE7)](#how-it-works)
[![Windows, macOS, Linux](https://img.shields.io/badge/Platform-Windows_%7C_macOS_%7C_Linux-2D7DD2)](#quick-start)
[![Semantic search (optional)](https://img.shields.io/badge/Semantic_Search-Optional-8B5CF6)](docs/design-semantic.md)
[![Local-first](https://img.shields.io/badge/Local--First-Yes-0891B2)](#privacy-and-upgrades)

**SessionRelay gives coding agents a shared, searchable history for each project.** Ask Codex why you chose SQLite in Claude Code and follow the answer back to the original message. Conversations stay in a local SQLite database that you can query from the terminal, a browser or an MCP client.

## Quick start

Use Node.js 22+ on Windows, macOS or Linux. Run these commands in your project root. Add `.sessionrelay/` to your Git excludes first, since the database can contain private conversations.

```sh
npm install -g @ewanjasper/sessionrelay
srelay init
srelay search "SQLite"
```

Choose the agents to import when prompted. The default window is 30 days. Replace `SQLite` with something you discussed recently. If you have no matching history, run `srelay status` to check the sources, then `srelay sync` after a conversation.

**Connect an agent** · [Codex setup](docs/codex.md) · [Claude Code and other MCP clients](docs/reference.md#mcp-integration)

Run `srelay serve` through your MCP client. Ask it to call `get_stats` and verify the project root before saving a note. For continuous capture, run `srelay watch --foreground` in a separate terminal. Capture early if your agent removes messages during compaction.

## From Claude Code to Codex

![A note saved in Claude Code is found in Codex and traced to its original message](assets/handoff-en.gif)

*18-second illustration based on a two-client MCP test. The example note ID belongs to the test project.* [Watch the longer demo](assets/demo-en.gif)

| In your project | Try asking your agent |
| --- | --- |
| Pick up a decision | “Why did we choose SQLite? Show me the original note and the session ID.” |
| Investigate a recurring failure | “Find the Windows startup issue. Which sessions edited the service file? Which commits were actually mentioned?” |
| Correct an outdated note | “The branch has merged. Save the new status and mark the earlier note as superseded. Keep its history.” |

## How it works

```mermaid
flowchart LR
  A[Agent logs] --> B[(Project SQLite)]
  B --> C[CLI and dashboard]
  B <--> D[MCP clients]
  E[Local Git] --> D
```

| Source | What SessionRelay can read |
| --- | --- |
| Claude Code, Codex, ZCode, Qoder | Local conversation history, including user prompts and assistant replies |
| Trae | User prompts only |
| Other tools | [Write an adapter](docs/adapters/README.md) or connect an MCP client to query existing history |

- **Find the source.** Search indexes Chinese and English text. Related copies of a session are grouped. Open a result with `srelay show <id>` or browse the [local dashboard](docs/assets/dashboard-v1.png) with `srelay ui`.
- **Check what changed.** `srelay history src/cli/service.ts` finds sessions about a file. With `include_code: true`, MCP distinguishes commits mentioned in the conversation from matches based on files or time alone.
- **Keep decisions current.** Use `save_note` with `supersedes` to replace an outdated note in default results. The old ID still opens the original. Automatic decisions and open questions are estimates. Check their sources before acting.
- **Semantic search (optional)** runs locally after model setup. Use `srelay semantic --enable` to find related wording. [Setup and limitations](docs/design-semantic.md)
- **Hand off to a teammate.** Export a scoped [HOP package](spec/hop-1.0.md). Review it before sharing. Imported conversations start in quarantine. [Handoff guide](docs/import-export-guide.md)

<details>
<summary><b>All 16 MCP tools</b></summary>

| Task | Tools |
| --- | --- |
| Find and read history | `search_sessions`, `list_sessions`, `get_session_detail`, `get_file_history` |
| Check project context | `get_stats`, `get_decisions`, `get_unresolved`, `set_scope` |
| Follow related work | `suggest_related_sessions`, `get_linked_sessions`, `link_sessions` |
| Record a correction | `save_note`, `annotate_session` |
| Transfer selected history | `export_handoff`, `import_handoff`, `release_quarantine` |

</details>

## Privacy and upgrades

Connected agents may send retrieved text to their model provider. Check your capture mode and `.sessionrelayignore` before importing sensitive work. Keep databases and backups private. [Privacy and retention](docs/privacy-and-lifecycle-design.md)

**Upgrading to [v0.7.0](https://github.com/EwanJasper/SessionRelay/releases/tag/v0.7.0)?** Back up the SQLite store, restart watchers and reconnect MCP clients. Run `srelay reextract --all` to refresh existing metadata and remove recognized system injections from full-text search. Add `--vectors` if semantic search is enabled. If an older guide shows `srelay semantic enable`, use the flag form `srelay semantic --enable` in v0.7.0.

## Learn more

[Technical reference](docs/reference.md) · [User guide (中文)](docs/user-guide.md) · [Contributing](CONTRIBUTING.md) · [Share feedback](https://github.com/EwanJasper/SessionRelay/issues/5)

For DSH integrations, see the [independently maintained fork](https://github.com/rui08984-dot/SessionRelay). Its [Windows and capture fixes](https://github.com/EwanJasper/SessionRelay/pull/3) helped shape v0.6.0.

[MIT](LICENSE) © 2026 EwanJasper
