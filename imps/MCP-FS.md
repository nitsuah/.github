# MCP-FS — decision: reuse the existing Stash/Obsidian knowledge plane

## Decision

Do not add a separate MCP-FS server or shared filesystem to the current Imp fleet. Stash already provides much of the local knowledge functionality that motivated the proposal:

- Obsidian vault under \`stash/agent/\`, with repo hubs, daily/weekly notes, topic indexes and project playbooks.
- Local REST API + Obsidian MCP tools for interactive sessions.
- Smart Connections / Lookup / Context for local semantic search.
- Nexus workspace memory.
- A privacy boundary in which raw local state stays local and only sanitized public-safe synthesis is committed.

PR #620 adds the missing low-risk bridge: a bounded, freshness-checked digest from \`agent/repos/<repo>.md\` into the matching Imp prompt. It does not connect headless workers to the local MCP endpoint or expose raw vault state.

## System boundaries

| Concern | System of record |
|---|---|
| Human knowledge, navigation and local semantic search | Stash/Obsidian |
| Public-safe repo context consumed by remote/multi-machine imps | Fresh \`agent/repos/<repo>.md\` hub digest plus kit memory |
| Distributed queue, claims, PRs, reviews and merge authority | GitHub |
| Machine-local locks, quota, run ledger and process state | \`IMPS_HOME\` |

Obsidian MCP is loopback-only and machine-local. Every agent may use the MCP tools available in its own runtime, but must detect capability rather than assume it. Lookup failure is non-fatal: fall back to repo docs, kit memory and GitHub. Never try to tunnel into another machine's MCP endpoint. GitHub remains the cross-machine coordination protocol.

## When to revisit MCP-FS

Only revisit a separate MCP-FS adapter if a concrete gap remains after the hub bridge and optional Obsidian MCP retrieval work. A candidate must identify an actual server implementation and prove:

1. Explicit server identity, version, transport and authentication; no arbitrary MCP discovery.
2. Namespaced, immutable artifacts keyed by owner/repo/PR/head SHA/run ID, with content hashes.
3. Retention, size limits, redaction and secret scanning.
4. Read/write allowlists and per-agent access boundaries.
5. Offline behavior: local operation continues; unavailable storage never changes dispatch or merge decisions.
6. No shared queue, lock, lease or mutable work-state storage.
7. A parity test showing the fleet behaves identically when the adapter is unavailable.

Until those conditions are met, MCP-FS is deferred. Do not add a client, credentials, containers or another memory database merely to duplicate Obsidian/Nexus.
