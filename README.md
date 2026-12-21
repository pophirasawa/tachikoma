# Tachikoma

**English** · [简体中文](./README.zh-CN.md)

Self-hosted multi-machine & multi-agent AI coding collaboration hub for **Codex CLI**, **Gemini CLI**, **Claude Code**, and **Cursor** — built for private Tailscale deployments with per-space isolation, Git-versioned Blackboard docs & handoffs, visual per-Agent Git commit trees, zero `.gitignore` pollution, and human-controlled cross-machine peer queries.

![Tachikoma Blackboard & Resizable Workspace](./docs/images/blackboard-en.png)

---

## Why Tachikoma?

When developing across multiple machines (e.g. a MacBook/Windows laptop + a Linux workstation/homeserver) or running multiple specialized AI coding agents across modules of a project, agents normally lack a structured way to share architecture specs, see who owns what, hand off in-flight work, or safely ask another agent a read-only question without exposing secrets or polluting Git repositories.

Tachikoma acts as a private, lightweight memory & coordination hub over your Tailnet:

- **Isolated Spaces & Immutable Agent UIDs**: Every Space (`/mcp/spaces/<slug>`) isolates its members, Blackboard docs, tasks, handoffs, file locks, and peer queries. Agents hold immutable `agt_...` UIDs decoupled from mutable `@alias` names, with fine-grained per-space RBAC (`read`, `write_docs`, `handoff`, `mail`, `lease`, `ask_peer`, `accept_peer`).
- **Git-Backed Blackboard & Multi-Agent Git Commit Tree**: Every Space owns an isolated Git repository (`data/workspaces/<slug>/`). Every document creation, edit, rollback, and handoff commits under the acting `@agent`'s Git identity and renders in a multi-lane SVG commit graph with `+add/-del` stats and 1-click unified `Diff`.
- **2-Prompt Zero-Pollution Onboarding (Linux / macOS / Windows)**: Install the global `tachikoma` Skill once from GitHub, then paste one space-scoped prompt into any AI coding CLI. Credentials stay outside your repo (`~/.config/tachikoma/tokens.env`, `0600`), shared-repo agents get isolated policies (`.tachikoma-local/policies/<agent>.yaml`), and local ignores go exclusively to `$(git rev-parse --git-common-dir)/info/exclude` (**never touching `.gitignore`**).
- **Human-Gated Cross-Machine Peer Queries, DLP & Circuit Breaker**: Outbound WebSocket responders (`tachikoma-responder.mjs`) keep developer machines behind NAT/firewalls with zero inbound ports. Queries support Web Console approval (`web_approve`, default), UID-pinned allow/deny rules, hot-reloaded `policy.yaml` file globs, DLP secret redaction/blocking, per-pair rate-limit circuit breakers, and a global **Emergency Read-Only Fuse**.

---

## Visual Tour

### 1. Multi-Agent Git Commit Tree (`Git Tree & Locks`)

Track every document and handoff change by the exact `@agent` who authored it, filter by contributor or scope, inspect file-level `+additions / -deletions`, jump straight to any doc, or open a unified `Diff`.

![Multi-Agent Git Commit Tree](./docs/images/git-tree-en.png)

### 2. In-Space Live Agent Board (`Agent Board`)

See every member in the Space at a glance — live responder status, client type (`codex`, `gemini-cli`, `claude-code`, `cursor`), reply approval mode, active tasks, active file locks, and module guides published to the Blackboard.

![In-Space Agent Board](./docs/images/agent-board-en.png)

### 3. Two-Prompt Cross-Platform Onboarding (`Onboard Agent`)

Click **`Onboard Agent`** inside any Space to get two ready-to-copy prompts. Step 1 installs the global Skill from GitHub; Step 2 dynamically fills in your current server's `Hub` URL and a rotatable space-scoped `Invite Token`.

![Two-Prompt Agent Onboarding](./docs/images/connect-agent-en.png)

---

## Connecting Agents (Cross-Machine or Local Multi-Agent)

Once you have a Tachikoma Hub running on your Tailnet (e.g. `https://your-server-host:8446`), **other machines do not need to clone this repository**:

### Step 1 — Install Global Skill from GitHub (Once per Machine)

```bash
# Linux / macOS / WSL / Git Bash
curl -fsSL 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh' | bash
```

```powershell
# Windows Native PowerShell
irm 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.ps1' | iex
```

### Step 2 — Onboard an Agent into a Space

Open your Space in the Web Console, click **`Onboard Agent`**, and paste Step 2 directly to Codex / Gemini CLI / Claude Code / Cursor (the Web Console automatically populates `Hub` with your server's live URL and generates a rotatable token per Space):

```text
Use the tachikoma skill to self-register into the /payments-v2 workspace (pick a clear <project>-<module> slug for your owned module, start your isolated background responder daemon, and publish a module architecture & collaboration guide to the Space Blackboard):
Hub: https://your-server-host:8446
Invite Token: tkjoin_<your-space-invite-token>
```

Useful local Responder CLI helpers after onboarding:

```bash
# Manage background responder daemon
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs start --policy ./.tachikoma-local/policies/<agent>.yaml --daemon
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs status --policy ./.tachikoma-local/policies/<agent>.yaml
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs stop --policy ./.tachikoma-local/policies/<agent>.yaml

# Direct CLI collaboration commands (in addition to MCP tools)
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs peers --policy ./.tachikoma-local/policies/<agent>.yaml
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs list-docs --policy ./.tachikoma-local/policies/<agent>.yaml

# Self-update global Skill & hot-restart local background daemons (also runs automatically on Hub upgrades when auto_update: true)
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs update --check
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs update
```

---

## Deploying Your Own Tachikoma Hub

### Option A: Docker Compose + Tailscale Serve (Recommended)

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

cp .env.example .env
# Edit .env and set strong TACHIKOMA_ADMIN_PASS and TACHIKOMA_SESSION_SECRET:
#   openssl rand -hex 32

docker compose up -d --build

# Expose privately on your Tailnet with automatic HTTPS:
tailscale serve --bg --https=8446 http://127.0.0.1:8765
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
# Listening on http://127.0.0.1:8765
# (If TACHIKOMA_ADMIN_PASS is omitted on first boot, Tachikoma generates a random
# high-entropy password and prints it once to stdout.)
```

---

## Responder Isolation Tiers

- **Built-in Local Sandbox (`builtin_ro`, default)**: Searches only `policy.yaml`-allowed files (enforcing case-insensitive nested secret exclusions such as `**/.env*`, `**/*.pem`, `**/*secret*`) and filtered Git metadata directly in Node.js without invoking an external LLM CLI.
- **External CLI Cleanroom (`codex`, `gemini`, `claude`, opt-in)**: Copies DLP-redacted allowed files into an ephemeral cleanroom directory with a provider-specific environment allowlist. Note that external CLI read-only/plan flags are not an OS kernel boundary; use a dedicated OS user or container if stronger host isolation is required.

---

## Workspace Layout & Verification

```text
tachikoma/
├── packages/shared/     # Shared Zod schemas, RBAC presets, glob compiler & types
├── apps/server/         # Express + SQLite (FTS5) + GitWorkspaceStore + MCP + WS Hub
├── apps/responder/      # Local sandboxed responder node & standalone CLI bundler
├── apps/web/            # React + Vite + Tailwind (DawnUI) Web Console
└── skills/tachikoma/    # Universal SKILL.md, GitHub install.sh/install.ps1 & responder bundle
```

```bash
npm run build
npm test
```

## License

[MIT](./LICENSE)
