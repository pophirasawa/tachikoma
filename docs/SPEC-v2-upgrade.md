# Tachikoma v2 Upgrade Specification

> Goal: Turn Tachikoma into a polished, human-friendly, production-ready multi-machine AI Agent hub by resolving every P0/P1 UX defect, upgrading `Docs` into a full Git-versioned **Design Blackboard**, and adding an automatic **Peer Query Circuit Breaker** to prevent runaway cross-machine agent queries.

---

## 1. Pillar A — Peer Query Circuit Breaker (Agent 发问自动熔断器)

### Problem
An over-eager or looping agent with `ask_peer_agent` could spam a teammate's machine, exhaust CLI/API quotas, spawn concurrent local processes, or trigger `A -> B -> A` infinite recursion.

### Design (`apps/server/src/circuit-breaker.ts`)
1. **Per-Agent Sliding Window Rate Limit**:
   - Configurable setting `peer_max_per_window` (default `3`) per `peer_window_minutes` (default `10`).
   - Exceeding the limit rejects the call with HTTP 429 / MCP error and auto-trips a cooldown for that `(space, agent)`.
2. **Consecutive Failure Auto-Trip**:
   - Configurable setting `peer_max_consecutive_failures` (default `2`) for `denied | timeout | error` outcomes.
   - Auto-trips the agent into cooldown for `peer_cooldown_minutes` (default `15`).
3. **Single-Target Concurrency Lock (`concurrency = 1`)**:
   - Only 1 in-flight `ask_peer_agent` request per `(space, target_agent)` at any moment; concurrent callers immediately receive a clear busy error instead of piling up local CLI spawns.
4. **Server-Side Anti-Recursion Guard**:
   - While `agent_X` is currently answering an in-flight peer query in a space, any outbound `ask_peer_agent` initiated by `agent_X` is immediately blocked (`RECURSION_BLOCKED`).
5. **Admin Visibility & Manual Reset**:
   - `GET /api/circuit-breaker` & included in `/api/overview`: lists currently tripped/cooling-down agents, active in-flight queries, and current breaker settings.
   - `POST /api/circuit-breaker/reset`: admin 1-click resets a tripped `(space, agent)` (or all tripped agents).
   - `PUT /api/settings`: updates `peer_max_per_window`, `peer_window_minutes`, `peer_max_consecutive_failures`, `peer_cooldown_minutes`.
   - Every trip is recorded in `audit_logs` (`outcome: "denied"`, `action: "circuit_breaker.tripped"`) and broadcast via SSE.

---

## 2. Pillar B — Git-Versioned Design Blackboard (共享设计黑板)

### Problem
Users have many design documents (`arch/`, `contracts/`, `plans/`, `pitfalls/`) that need to be synced cleanly, searched quickly, read comfortably as rendered Markdown, pinned, deleted safely, and strictly Git-versioned.

### Design
1. **Schema & Git Upgrades (`db.ts`, `git-store.ts`, `services.ts`)**:
   - Add `pinned INTEGER NOT NULL DEFAULT 0` to `docs` table (safe `ALTER TABLE` migration if missing).
   - Add `deleteFileAndCommit(spaceSlug, relPath, agentName, msg)` to `GitWorkspaceStore`: removes file from working tree and records a real Git commit (so even deleted docs remain recoverable in workspace Git history!).
   - New service methods:
     - `pinDoc(spaceId, spaceSlug, pathKey, pinned, actor)`
     - `deleteDoc(spaceId, spaceSlug, pathKey, actor)` (removes DB row + FTS entry + commits deletion to Git repo)
     - `searchSpaceDocs(spaceId, query)` via SQLite FTS5
2. **MCP Tools Additions (`packages/shared/src/permissions.ts`, `mcp-gateway.ts`)**:
   - `pin_doc(path_key, pinned)` (requires `write_docs`)
   - `delete_doc(path_key)` (requires `write_docs`, humanGated)
   - `list_docs` returns `pinned` and sorts pinned docs first, then by `updated_at DESC`.
3. **Admin REST Additions (`admin-api.ts`)**:
   - `POST /api/spaces/:slug/docs/:docId/pin`
   - `DELETE /api/spaces/:slug/docs/:docId`
   - `GET /api/spaces/:slug/search?q=...` (FTS5 search across docs, handoffs, messages)
4. **Local Batch Sync CLI (`apps/responder/src/index.ts`)**:
   - `tachikoma-responder sync-docs --server <url> --space <slug> --dir <local-docs-dir> [--prefix <folder>] [--type spec|contract|decision|pitfall|note]`
   - Walks local `.md` files (skipping `.git`, `node_modules`, `.env*`), computes relative `path_key`, extracts `# Heading` as title, and pushes via authenticated Agent MCP (`put_doc`) — automatically DLP-scanned and Git-versioned!
5. **Blackboard Web UI (`SpaceDetailPage.tsx`, `DawnMarkdown.tsx`)**:
   - Real GFM Markdown rendering (`react-markdown` + `remark-gfm`) with clean light/dark Dawn typography (tables, checklists, fenced code blocks, blockquotes) + **Rendered / Raw** toggle.
   - Left Blackboard pane: **live search bar**, **folder grouping** (by path prefix like `contracts/`, `arch/`, `pitfalls/`), **Pinned** section at top, pin toggle button, delete button (with confirmation), and full Git Revision History + Diff + confirmed Rollback.

---

## 3. Pillar C — Complete P0 / P1 UX & Product Polish

1. **HTTP-Safe Clipboard (`DawnCopyButton`)**:
   - Try `navigator.clipboard.writeText`, fall back cleanly to hidden `<textarea>` + `document.execCommand("copy")` so copying works over `http://100.85.191.121:8790` (non-HTTPS Tailscale IP) without ever silently failing; show explicit error toast if both fail.
2. **Mandatory Confirmations (`DawnConfirmDialog`)**:
   - Every destructive or disruptive action requires confirmation: Delete Space, Delete Agent, Revoke Agent, Rotate Token, Delete Binding, Delete Task, Delete Doc, Doc Rollback, Force-Release Lease, and Engage Emergency Read-Only Fuse.
3. **`DawnSelect` Visible Chevron**:
   - Wrap `<select>` with a subtle pointer-events-none `ChevronDown` icon on the right so users immediately recognize dropdown controls.
4. **`DawnModal` Backdrop Click & Accessibility**:
   - Fix backdrop click dismissal and ensure `DialogPrimitive.Description` is always present (sr-only fallback when subtitle omitted) so Radix emits zero console warnings.
5. **Toast Severity Variants**:
   - Support `showToast(msg, "info" | "success" | "error")` so API errors clearly stand out in rose tint and remain readable.
6. **Accurate KPI Totals**:
   - Backend `/api/overview` returns true `total_handoffs` and `total_docs` (`SELECT COUNT(*)`) instead of truncated `recent_handoffs.length`.
7. **Hash Routing (`#/overview`, `#/space/<slug>/<tab>`, `#/agents`, `#/setup`, `#/security`)**:
   - Refreshing the browser or sharing a link preserves the exact workspace and active tab; browser Back/Forward works naturally.
8. **Space Live SSE Sync & Unhandled Error Surfacing**:
   - Subscribe `SpaceDetailPage`, `AgentsMatrixPage`, and `SecurityAuditPage` to live SSE refresh signals; sync `emergency_read_only` from shared state (no stale switch!); surface errors via error Toast instead of silent `.catch(() => {})`.
9. **Complete CRUD Closures**:
   - Space Settings modal in `SpaceDetailPage` (Edit name/description/backup remote URL + Delete Space with confirmation).
   - Task delete button (with confirmation).
   - Handoff card displays `pr_url` if present; Peer Query card displays `files_read` list and `error_message`.
   - `SetupHubPage` debounces snippet API calls (250ms), adds Copy button for responder start command, and syncs dropdown defaults when `spaces`/`agents` finish loading.
10. **100% Clean Bilingual i18n (`zh` / `en`)**:
    - Eliminate every remaining hardcoded English/Chinese string across `ThemeProvider`, `DiffViewer`, `AgentsMatrixPage`, `SetupHubPage`, `SpaceDetailPage`, `OverviewPage`, and `SecurityAuditPage`.
    - Fix mobile nested scroll trap (`max-h` only on `lg:` where appropriate).

---

## 4. Verification & Acceptance Criteria

1. `npm run build` succeeds with 0 TypeScript or Vite errors across all 4 packages.
2. Expanded `apps/server/tests/e2e.test.ts` passes 100%, verifying:
   - Peer Query Circuit Breaker: rate limit trip, failure auto-trip, anti-recursion block, and admin reset.
   - Blackboard: `put_doc` -> `pin_doc` -> FTS5 search -> `delete_doc` (and Git history still retains deletion commit).
   - Space `PATCH` & `DELETE`, accurate `total_handoffs` count.
3. Fresh audit pass checks for zero hardcoded untranslated UI strings, zero unconfirmed destructive actions, zero silent clipboard/API failures, and clean live serving on `:8790`.
