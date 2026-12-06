# MCP-FS — shared context and artifact storage proposal

MCP-FS here means an MCP-accessible filesystem/context service. It is a proposed storage adapter, not a dependency added to the runner.

## Decision

Do not make MCP-FS a queue, lock service, source of truth, or mandatory runtime dependency yet.

The fleet has multiple independent machines. GitHub labels, claim comments with heartbeats, PRs, and issues are the cross-machine coordination protocol. Each machine's IMPS_HOME ledger and locks are local. Replacing that with a shared filesystem without leases, compare-and-swap, crash recovery, and partition semantics would introduce split-brain dispatch and duplicate work.

## Good uses

If a concrete MCP-FS server is selected and its security model is reviewed, it may hold:
- Large, redacted run artifacts and test logs that do not belong in GitHub comments.
- Searchable, distilled per-repo lessons and prior passing examples.
- AQE evidence packets and links to immutable CI artifacts.
- Cross-run summaries and compact handoff documents.

## Keep elsewhere

- GitHub: issue/PR state, labels, claims, review threads, merge authority and durable fleet-visible work identity.
- Local IMPS_HOME: locks, local run ledger, quota, process state and machine-specific configuration.
- MCP-FS: optional artifact/context index only. It must be reconstructable from GitHub and local logs, and losing it must not stop dispatch.

## Required adapter contract before implementation

1. Explicit server identity, version, transport and authentication method; no implicit discovery of arbitrary local MCP servers.
2. Namespaced paths by owner/repo/PR/head SHA/run ID; immutable run artifacts and content hashes.
3. Atomic write/rename semantics or a documented append-only protocol; no shared mutable lock files.
4. TTL/retention, size limits, redaction and secret scanning before upload.
5. Read/write allowlists; agents receive only the paths needed for the task.
6. Offline behavior: local operation continues, records a deferred artifact upload, and never changes queue/merge decisions.
7. Observability: latency, failures, bytes, cache hits, artifact age and missing-object rate.
8. A migration test proving the fleet behaves identically with MCP-FS unavailable.

## Rollout

Start with an optional artifact sink behind IMPS_MCPFS=0 by default. Do not share dispatch locks or mutable queue state. Choose a specific MCP-FS implementation and validate its protocol/security guarantees before adding a client or credentials to setup scripts.
