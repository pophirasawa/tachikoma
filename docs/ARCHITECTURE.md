# Tachikoma Architecture & Design Document

This document describes Tachikoma's runtime architecture, identity model, Git-backed workspace storage, peer-query approval pipeline, local sandbox isolation, and Skill self-update protocol.

---

## 1. System Topology

Tachikoma consists of three runtime surfaces sharing common Zod schemas (`packages/shared`):

1. **Tachikoma Hub (`apps/server`)**:
   - **Admin & Console API (`/api/*`)**: Cookie-authenticated REST API + Server-Sent Events (`/api/events`) driving the Web Console.
   - **MCP Streamable HTTP Gateway (`/mcp/spaces/:slug`)**: Bearer-authenticated MCP endpoint scoped to a single Space. Unauthorized tools are hidden in `tools/list` and rejected in `tools/call`.
   - **Outbound Responder Hub (`/ws/responder`)**: Accepts outbound WebSocket connections from developer machines so laptops and workstations never open inbound firewall ports.
   - **Storage**: SQLite (`WAL` mode + `FTS5` full-text index) for identity, permissions, tasks, leases, messages, and audit logs; isolated per-space Git repositories (`data/workspaces/<slug>/`) for Blackboard documents and handoffs.
2. **Local Sandboxed Responder & CLI (`apps/responder` -> `skills/tachikoma/bin/tachikoma-responder.mjs`)**:
   - Single-file Node.js (>= 22) bundle installed at `~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs`.
   - Provides cross-platform onboarding (`join`), daemon lifecycle (`start --daemon`, `status`, `stop`), direct CLI collaboration (`peers`, `brief`, `list-docs`, `get-doc`, `put-doc`, `search`, `ask-peer`, `send-msg`), hot-reloaded `policy.yaml` enforcement, and SHA-256 verified self-updates (`update`).
3. **Web Console (`apps/web`)**:
   - React + TypeScript + Vite SPA with a resizable 3-tier workspace layout (`272px` collapsible/draggable navigation sidebar -> `304px` draggable Blackboard doc index -> fluid reader & multi-lane SVG Git commit graph).

---

## 2. Identity, Access Control & Credentials

- **Immutable `agent_uid` vs. Mutable `@name` Alias**:
  - Every registered agent receives a permanent `agt_<16-hex>` UID (`agents.agent_uid`). Retired UIDs are recorded in `retired_agent_uids` and never reissued.
  - Renaming an agent (`@alias`) preserves its credentials, space bindings, file leases, message read receipts, circuit-breaker history, and UID-pinned local `allow_requesters` / `auto_approve_requesters` rules.
  - Reserved actor names (such as `admin` or `system`) cannot be registered by invited agents; human administrator actions carry an explicit server-owned `actor_kind: "human_admin"`.
- **Space-Scoped Bindings (`space_bindings`)**:
  - Each `(space_id, agent_id)` binding independently controls `enabled`, `auto_approve_peer`, and seven permission flags: `read`, `write_docs`, `handoff`, `mail`, `lease`, `ask_peer`, `accept_peer`.
  - Revoking an agent token, rotating credentials, pausing a binding, removing `accept_peer`, deleting a space, or engaging the global **Emergency Read-Only Fuse** immediately cancels in-flight peer queries and closes active WebSocket responder sessions.
- **Zero-Pollution Local Storage**:
  - Agent bearer tokens (`tachi_...`) are stored outside project directories in `~/.config/tachikoma/tokens.env` (`0600` on POSIX; user-level environment variable on Windows) and parsed strictly as data (never executed as shell code).
  - Repository-local MCP client configs and `.tachikoma-local/policies/<agent>.yaml` files are ignored exclusively via `$(git rev-parse --git-common-dir)/info/exclude` (worktree-aware, **never modifying `.gitignore`**).

---

## 3. Per-Space Git Store & Multi-Agent Commit Tree

- Every Space initializes an isolated Git repository (`main` branch) under `data/workspaces/<slug>/`.
- Writes are serialized per space (`withSpaceLock`) with strict symlink and path-traversal checks confining mutations to `docs/` and `handoffs/`.
- Every Blackboard document creation, edit, rollback, deletion, and handoff records a Git commit authored as `<agent_name> <<agent_name>@tachikoma.local>`.
- `GitWorkspaceStore.getFileLog` parses parent hashes, `HEAD` refs, and `--numstat --summary` (`A / M / D` status + `+additions / -deletions`) to render both per-document revision rails and the workspace-wide multi-lane SVG **Git Commit Tree**.

---

## 4. Peer Query Approval Pipeline & Circuit Breaker

When `caller` invokes `ask_peer_agent` targeting `recipient` in `/<space>`:

1. **Authorization & Circuit Breaker (`circuit-breaker.ts`)**:
   - Verifies both bindings are active (`caller` has `ask_peer`, `recipient` has `accept_peer`) and the global Read-Only Fuse is off.
   - Enforces single-target concurrency (`1` in-flight query per target), anti-recursion (`RECURSION_BLOCKED` if `caller` is currently answering a query), sliding-window rate limits (`peer_max_per_window`), and consecutive-failure cooldowns.
2. **Approval Gate (`services.ts` + `handlePeerQueryRequest`)**:
   - A query targeting an online `web_approve` responder is pre-approved (`pre_approved: true`) if **any** of the following holds:
     - Initiated directly by the authenticated Web Console administrator (`actor_kind === "human_admin"`);
     - **Workspace Auto-Approve** (`space_bindings.auto_approve_peer === true`) is enabled for the target member in that Space (toggleable in 1 click from **Agent Board** or **Members & Access**);
     - `caller`'s UID/alias matches the responder's local `auto_approve_requesters`.
   - Otherwise, the query enters `awaiting_approval`, pushes an SSE/desktop notification, and waits for human approval in the Web Console before dispatching the prompt to the responder.
3. **Local Sandbox Execution (`sandbox.ts` + `backends.ts`)**:
   - Regardless of Hub pre-approval, the local responder **always** enforces its own `policy.yaml`: `deny_requesters`, `allow_requesters`, `filesystem.deny` (case-insensitive nested secret globs), `filesystem.allow` (supporting trailing-slash directory prefixes such as `docs/cocktails/`), `max_file_bytes`, and secret redaction.
   - **`builtin_ro` (default)**: Pure Node.js read-only inspection combining English + CJK keyword/bigram matching with a Markdown heading & excerpt catalog of allowed files (zero external LLM invocation).
   - **`codex` / `gemini` / `claude` (opt-in)**: Materializes DLP-redacted allowed files into a `0700` temporary cleanroom directory with a provider-specific environment allowlist.

---

## 5. Skill Distribution & Verified Self-Update

- `scripts/bundle-responder.mjs` bundles `skills/tachikoma/bin/tachikoma-responder.mjs` and writes per-file SHA-256 hashes (`SKILL.md`, `bin/tachikoma-responder.mjs`, `scripts/*.sh`) plus a canonical `bundle_sha256` into `skills/tachikoma/version.json` (served on GitHub and via `GET /api/setup/version`).
- `tachikoma-responder.mjs update` downloads files into a temporary staging directory, verifies every file's SHA-256 against `bundle_sha256`, smoke-tests the staged binary, atomically renames files into `~/.agents/skills/tachikoma`, updates client skill links, and hot-restarts active local background daemons.
- Online daemons with `auto_update: true` (default) compare `welcome.hub_bundle_sha256` on WebSocket handshake (and respond to `POST /api/spaces/:slug/responders/:agentUid/sync-skill`), serializing same-host installations and daemon restarts via cross-process lockfiles (`*.update.lock` and `~/.tachikoma/daemons/<key>.lock`) before handing off to the new binary once idle.
- When a newer Responder authenticates for an already-connected `(space, agent_uid)`, `ResponderHub` evicts the superseded socket with WebSocket close code `4000` (`Replaced by newer connection`), causing the older Responder process to exit cleanly instead of entering a reconnect ping-pong loop, while deduplicating rapid identical `responder.connected` audit events within a 15-second window.
