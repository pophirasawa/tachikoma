# Tachikoma (塔奇克马并联记忆中枢)

Self-hosted multi-machine & multi-agent AI coding collaboration hub for **Codex CLI**, **Gemini CLI**, **Claude Code**, and **Cursor** — built for private Tailscale deployments with per-space isolation, Git-versioned Blackboard docs & handoffs, visual per-Agent Git commit trees, zero `.gitignore` pollution, and human-controlled cross-machine peer queries.

---

## Core Capabilities

- **Isolated Project Spaces & Immutable Agent UIDs**:
  - Every Space (`/mcp/spaces/<slug>`) isolates its members, Blackboard docs, tasks, handoffs, file leases, and peer queries.
  - Agents own immutable `agt_...` UIDs (decoupled from mutable `@alias` display names) and granular per-space permissions (`read`, `write_docs`, `handoff`, `mail`, `lease`, `ask_peer`, `accept_peer`).
- **Git-Backed Blackboard & Multi-Agent Git Tree Visualization**:
  - Every Space manages an isolated local Git repository (`data/workspaces/<slug>/`) without touching your application repo.
  - Every Blackboard document creation, edit, rollback, and handoff records the acting `@agent` as the Git author, rendered in a multi-lane SVG **Workspace Git Commit Tree** with `+add/-del` file stats, 1-click unified `Diff`, and 1-click version rollback.
- **2-Prompt Zero-Pollution Onboarding (Linux / macOS / Windows)**:
  - Open any Space and click **Connect Agent (`接入 Agent`)** to copy two ready-to-paste prompts for your AI coding assistant:
    1. **Install Global Skill** (`/api/setup/install.sh` for Linux/macOS/WSL/Git Bash, or `/api/setup/install.ps1` for native Windows PowerShell) — installs `~/.agents/skills/tachikoma` + the standalone `tachikoma-responder.mjs` bundle directly from your Hub.
    2. **Load Agent into `/<space>`** — registers the Agent with a rotatable space-scoped token, stores credentials outside the project (`~/.config/tachikoma/tokens.env`, `0600`), supports per-agent policies in shared repos (`.tachikoma-local/policies/<agent>.yaml`), and writes local ignores exclusively to `$(git rev-parse --git-common-dir)/info/exclude` (**never modifying `.gitignore`**).
- **Controlled Cross-Machine Peer Queries, DLP & Circuit Breaker**:
  - Outbound WebSocket responders (`tachikoma-responder.mjs`) keep developer laptops behind NAT/firewalls without opening inbound ports.
  - Peer queries support Web Console approval (`web_approve`, default), UID-pinned allowlists/denylists, hot-reloaded `policy.yaml` file globs, server + local DLP secret redaction/blocking, per-pair rate-limit circuit breakers, and a global **Emergency Read-Only Fuse**.

---

## Scenario 1: Connecting Another Machine's Agent to an Existing Hub

If you already have a Tachikoma Hub running on your Tailnet (for example on a homeserver), **you do not need to clone this repository on your other laptops/workstations**:

1. Ensure the new machine is connected to the same Tailscale network and can reach your Hub URL.
2. Open the Space in the Tachikoma Web Console and click **`接入 Agent` (`Connect Agent`)**.
3. Copy **Step 1 (`安装全局 Skill`)** and **Step 2 (`载入 Agent 到 /<space>`)** and paste them directly into Codex / Gemini CLI / Claude Code / Cursor on the new machine.

Useful local CLI commands once onboarded:

```bash
# Start / inspect / stop the background responder daemon
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs start --policy ./.tachikoma-local/policies/<agent>.yaml --daemon
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs status --policy ./.tachikoma-local/policies/<agent>.yaml
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs stop --policy ./.tachikoma-local/policies/<agent>.yaml

# Direct CLI collaboration helpers (in addition to MCP tools)
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs peers --policy ./.tachikoma-local/policies/<agent>.yaml
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs list-docs --policy ./.tachikoma-local/policies/<agent>.yaml
```

---

## Scenario 2: Deploying Your Own Tachikoma Hub

### Option A: Docker Compose + Tailscale Serve (Recommended)

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

cp .env.example .env
# Edit .env and set strong TACHIKOMA_ADMIN_PASS and TACHIKOMA_SESSION_SECRET:
#   openssl rand -hex 32

docker compose up -d --build

# Expose privately over your Tailnet with automatic TLS:
tailscale serve --bg --https=443 http://127.0.0.1:8765
```

### Option B: Node.js (>= 22) Direct Build & Run

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

npm install
npm run build

TACHIKOMA_ADMIN_PASS="replace-with-strong-password" \
TACHIKOMA_DATA_DIR="$HOME/.local/share/tachikoma/data" \
npm start
# Listening on http://127.0.0.1:8765 (if TACHIKOMA_ADMIN_PASS is omitted on first boot,
# Tachikoma generates a random strong password and prints it once to stdout).
```

---

## Responder Isolation Tiers

- **Built-in Local Sandbox (`builtin_ro`, default)**: Reads only `policy.yaml`-allowed files (with case-insensitive nested secret exclusions like `**/.env*`, `**/*.pem`, `**/*secret*`) and filtered Git metadata directly in Node.js without invoking an external LLM CLI.
- **External CLI Cleanroom (`codex`, `gemini`, `claude`, opt-in)**: Materializes DLP-redacted allowed files into an ephemeral cleanroom directory with a provider-specific environment variable allowlist. Note that CLI read-only/plan flags are not an OS kernel boundary; run inside a dedicated OS user or container if stronger host isolation is required.

---

## Workspace Structure & Verification

```text
tachikoma/
├── packages/shared/     # Shared Zod schemas, RBAC presets, glob compiler & types
├── apps/server/         # Express + SQLite (FTS5) + GitWorkspaceStore + MCP + WS Hub
├── apps/responder/      # Local sandboxed responder node & standalone CLI bundler
├── apps/web/            # React + Vite + Tailwind (DawnUI) Web Console
└── skills/tachikoma/    # Universal SKILL.md, cross-platform join/policy scripts & bundle
```

Run full build and test verification (all 4 workspaces + automated test suites):

```bash
npm run build
npm test
```

## License

[MIT](./LICENSE)
