# SessionRelay technical reference

[Home](../README.md) · [Codex setup](codex.md) · [User guide in Chinese](user-guide.md)

## MCP integration

Initialize the repository before connecting a client. When SessionRelay infers the project from the registry or you switch projects, pass an absolute `project` path to `save_note`.

### Claude Code (one command)

```bash
claude mcp add sessionrelay --scope user -- srelay serve
```

Run `/mcp` in Claude Code — `sessionrelay` should show as connected with 16 tools ready.

### ZCode / other MCP clients

Add to your project's MCP config (`.mcp.json` or client settings):

```json
{
  "mcpServers": {
    "sessionrelay": { "command": "srelay", "args": ["serve"] }
  }
}
```

> **Qoder users**: Qoder launches MCP subprocesses without setting the working directory to the project root. **Since 0.5.0 this needs no config**: serve tries the MCP roots protocol (asks the client "which workspace") first, then the global project registry (auto-selects when exactly one project is alive); if neither resolves, the connection stays up and the first tool call returns a candidate list — the AI passes `project` once to pick (remembered for the connection). The env var below remains the most robust explicit pin.

### Pin a repository and use an absolute executable path

`SRELAY_PROJECT_ROOT` pins the project root regardless of the subprocess working directory — it saves you when PATH cannot resolve `srelay` or when the client does not set cwd (Qoder, in practice).

```json
{
  "mcpServers": {
    "sessionrelay": {
      "command": "node",
      "args": ["/your/install/path/SessionRelay/dist/srelay.js", "serve"],
      "env": { "SRELAY_PROJECT_ROOT": "/your/project/path" }
    }
  }
}
```

### Troubleshooting

Check `get_stats` for the active root and `list_sessions` for imported history. Check capture sources, scope and keywords if a search is empty. For connection errors run `srelay doctor`.

### Reading long sessions

- `get_session_detail` defaults to 20 messages × 1,000 chars ≈ 20KB, hard-capped at 50KB; injected system messages don't count against the 20
- `include_code` returns at most 40 files + 10 commits (`code_limit` up to 100); when commits are truncated the hint says how many of each confidence were cut
- When truncated, responses carry `truncated: true` plus actionable hints (`role="user"` to see only your prompts / `get_decisions()` for conclusions / paginate)
- More requires explicit parameters — safe by default, no trust in model restraint

### Claude Code lifecycle hook (optional, speeds up session confirmation)

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "srelay hook session-end --id $CLAUDE_SESSION_ID" }] }]
  }
}
```

## Architecture overview

```mermaid
graph TB
    subgraph Sources["🖥️ Your AI coding tools (each in its own silo)"]
        CC["Claude Code<br/>JSONL files"]
        ZC["ZCode<br/>SQLite database"]
        CX["Codex<br/>JSONL files"]
        QD["Qoder<br/>JSONL files"]
        TR["Trae<br/>partial*"]
    end

    subgraph Relay["🧠 SessionRelay (local memory layer)"]
        DAEMON["daemon (watch)<br/>auto-sync every 30s"]
        DB[("relay.sqlite<br/>unified memory")]
        EXTRACT["structured extractors<br/>decisions · topics · summaries · key exchanges"]
    end

    subgraph Consumers["👥 Who queries the memory"]
        YOU["You (CLI)<br/>search · decisions · history"]
        AGENT["AI agents (MCP)<br/>16 tools"]
        TEAM["Teammates (.hop handoff)<br/>export → import"]
    end

    CC -->|adapter| DAEMON
    ZC -->|adapter| DAEMON
    CX -->|adapter| DAEMON
    QD -->|adapter| DAEMON
    TR -.->|user prompts only| DAEMON
    DAEMON --> DB
    DB --> EXTRACT
    DB --> YOU
    DB --> AGENT
    DB --> TEAM

    style Relay fill:#1a1a2e,color:#e94560
    style Sources fill:#16213e,color:#fff
    style Consumers fill:#0f3460,color:#fff
```

> \* Trae encrypts assistant replies end-to-end; only user prompts are readable. Tool not on the list? Write a [custom adapter](adapters/README.md) — zero core changes.

## Memory lifecycle

Every session passes through a two-phase verdict. **Better to wait than to crystallize an unfinished conversation:**

```mermaid
stateDiagram-v2
    [*] --> active: conversation starts / daemon captures
    active --> pending_end: 10 min without new messages
    pending_end --> active: you resume (revival)
    pending_end --> confirmed: 6 h of silence
    active --> active: new messages appended
    confirmed --> active: new message (rollback + re-extraction)
    confirmed --> archived: srelay archive
    archived --> active: new message arrives (revival)

    confirmed: ✅ Confirmed
    confirmed: decisions/topics extracted

    archived: 📦 Archived
    archived: skeleton kept (decisions/topics)
    archived: bodies released
```

Capture and confirmation are separate. Active sessions can already be searched. Archiving releases message bodies. Back up the database before rebuilding, as original logs may have been compacted and manual notes may be lost.

## Local operations

### 🖥️ Local dashboard (`srelay ui`, new in 0.6.0)

A third thin presentation layer: CLI, MCP, and the browser share the same query functions — zero core changes, zero new dependencies.

- **Registry overview**: cards for every registered project — session composition, source distribution, disk usage, daemon liveness
- **Project detail**: interactive growth chart (messages + active-sessions dual metric, click a bar to drill into that day), full-text filter, health cards with the daemon log tail
- **Session drill-down**: metadata, decisions, open questions, paged message flow, and **in-session keyword search** — click a hit or a decision to jump to that message, highlighted
- **First write op — session forget**: the exact same core as CLI `srelay forget` (transactional delete + tombstone + ignore-rule anti-resurrection + audit), behind a confirmation dialog; message-level deletion deliberately not offered (sessions are immutable, forgetting is session-granular)
- **Security model**: off by default · binds `127.0.0.1` only · one-time token + Host validation (anti DNS-rebinding) · never returns CORS headers · foreground lifecycle (Ctrl-C stops it)

```bash
srelay ui    # start the local dashboard (random port + one-time token, opens the browser)
```

### 🎯 Scope: retrieval boundaries
- **Tier B**: `scope.json` project contract (shared by CLI and MCP), intersection semantics — can only narrow
- **Tier A**: auto-scope backstop (MCP-side, recent-30-days configurable) against context pollution
- **attach**: mount specific historical sessions before starting new work (highest-priority predicate)
- **Hot reload**: scope changes take effect on the next call

### 🧹 Right to be forgotten (`srelay forget`)
Deletion belongs to humans — **AI / MCP tools have zero delete power**:

```bash
srelay forget a3f8c2d1        # preview (what gets removed vs kept)
srelay forget a3f8c2d1 --yes  # execute (irreversible)
srelay forget --history       # audit of what was forgotten when
```

- Rule of thumb: aging & disk space → `archive`; make one conversation disappear forever → `forget`
- Dual anti-resurrection barriers: a precise `.sessionrelayignore` rule (survives rebuild) + a tombstone table — the raw file stays on disk but is never re-ingested
- Prefix ambiguity guard: multiple matches are listed and rejected, never silently picking one

### 📦 HOP handoff protocol (`hop/1.0`, open format)
- [Standalone protocol spec](../spec/hop-1.0.md) (MIT, vendor-neutral, third-party readers welcome)
- Per-file sha256 integrity (any tampering rejects the whole package)
- **Default secret redaction**: AWS keys / private keys / Bearer tokens / password assignments / DB connection strings, with a redaction report
- **Quarantined import**: metadata and summaries first; bodies released one by one — a structural defense against prompt injection
- HANDOFF.md generated automatically (decision table / files involved / open questions / timeline / signature footer)
- **Cross-project import**: packages land in any project path or name (auto-normalized, `origin_project` kept for provenance)

### Team handoff

```bash
srelay export --all      # handoff package (redacted by default) → send to a teammate
# The teammate, in any project root:
srelay import xxx.hop --from your-name
```

👉 Full walkthrough (five scenarios: project handoff / onboarding / safe import / cross-project migration / periodic archiving): [Import & Export Guide](import-export-guide.md)

## Custom adapters (adding a new agent)

SessionRelay's adapters are pluggable — **adding a new AI tool = zero core changes**:

```
.sessionrelay/adapters/my-agent.js   ← just drop in a JS file
```

```javascript
// minimal implementation
module.exports = {
  id: 'my-agent',
  displayName: 'My Agent',
  discover(projectRoot, config) {
    // return the sessions belonging to this project
    return [{ source: 'my-agent', sourceSessionId: 'xxx', sourceFile: '...', sizeBytes: 1024, mtimeMs: Date.now() }];
  },
  async readNew(ds, cursor, config) {
    // incrementally read new messages (the cursor is your own watermark object)
    return { messages: [{ role: 'user', content: '...', seqNum: 1 }], badLines: 0, cursor: { offset: 100 } };
  },
};
```

Full interface and more capabilities (watchRoots / healthCheck / detectCompaction) in the [Adapter SDK docs](adapters/README.md).
