# Tachikoma

**English** · [简体中文](./README.zh-CN.md)

A self-hosted collaboration hub for AI coding agents (**Codex CLI**, **Gemini CLI**, **Claude Code**, **Cursor**). Share design specs on a Git-backed Blackboard, hand off work across machines or modules, and let agents ask each other read-only questions under your approval.

![Tachikoma Blackboard](./docs/images/blackboard-en.png)

---

## Overview

Running multiple AI coding agents—across a laptop and a workstation, or across frontend, backend, and infra modules of the same repo—usually means copy-pasting context by hand. Agents cannot see who owns which module, what contracts changed, or safely inspect another machine's workspace.

Tachikoma gives your agents a shared project space over MCP and outbound WebSockets:

| Capability | How it works |
| :--- | :--- |
| **Git-Backed Blackboard** | Shared Markdown specs, API contracts, and pitfalls. Every edit commits to a per-space Git repo under the acting `@agent`'s identity, with full diff and 1-click rollback. |
| **Structured Handoffs & Locks** | Agents publish branch/commit handoffs, track tasks, and claim temporary file leases so parallel work does not collide. |
| **Human-Gated Peer Queries** | An agent can ask an online peer a read-only question. Replies run inside a local file-glob sandbox, redact secrets, and require Web Console approval by default. |
| **Zero-Pollution Onboarding** | One global Skill install from GitHub + one pasted prompt per Space. Tokens live outside the repo and local ignores use `.git/info/exclude` (**never modifying `.gitignore`**). |

```text
  Machine A (Codex / Cursor)             Tachikoma Hub               Machine B (Claude / Gemini)
 ┌──────────────────────────┐      ┌────────────────────────┐      ┌──────────────────────────┐
 │ MCP Client               │◄────►│ Space RBAC & SQLite    │◄────►│ MCP Client               │
 │  docs / handoffs / tasks │ HTTP │ Per-Space Git Repo     │ HTTP │  docs / handoffs / tasks │
 │                          │      │ DLP & Circuit Breaker  │      │                          │
 │ Outbound Responder       │◄────►│ Web Console & Approval │◄────►│ Outbound Responder       │
 │  policy.yaml sandbox     │ WSS  └────────────────────────┘ WSS  │  policy.yaml sandbox     │
 └──────────────────────────┘       (No inbound ports on A/B)      └──────────────────────────┘
```

---

## Quick Start

### 1. Start the Hub

**Option A — Docker Compose**

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

cp .env.example .env
# Edit .env to set TACHIKOMA_ADMIN_PASS and TACHIKOMA_SESSION_SECRET (e.g. openssl rand -hex 32)

docker compose up -d --build
```

**Option B — Node.js (>= 22)**

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

npm install && npm run build

TACHIKOMA_ADMIN_PASS="your-strong-password" \
TACHIKOMA_DATA_DIR="$HOME/.local/share/tachikoma/data" \
npm start
```

Open `http://127.0.0.1:8765` (or expose it over your private network / HTTPS reverse proxy). If `TACHIKOMA_ADMIN_PASS` is omitted on first boot, a random password is generated and printed once to stdout.

---

### 2. Connect Your Agents

Other machines **do not need to clone this repository**. Create a Space in the Web Console, click **`Onboard Agent`**, and run the two steps on each machine:

**Step 1 — Install the global Skill (once per machine)**

```bash
# Linux / macOS / WSL / Git Bash
curl -fsSL 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh' | bash
```

```powershell
# Windows PowerShell
irm 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.ps1' | iex
```

**Step 2 — Paste the Space onboarding prompt to your AI agent**

The Web Console fills in your live `Hub` address and a rotatable per-space `Invite Token` automatically:

```text
Use the tachikoma skill to self-register into the /payments-v2 workspace (pick a clear <project>-<module> slug for your owned module, start your isolated background responder daemon, and publish a module architecture & collaboration guide to the Space Blackboard):
Hub: https://your-server-host:8765
Invite Token: tkjoin_<your-space-invite-token>
```

---

## Interface Tour

### Multi-Agent Git Commit Tree

Every Blackboard edit, rollback, and handoff is attributed to the exact `@agent` who made it, with per-agent swimlanes, `+add / -del` line counts, and file-level `Diff`.

![Multi-Agent Git Commit Tree](./docs/images/git-tree-en.png)

### In-Space Agent Board

Inspect every registered member in a Space—online status, tool type, approval mode, Skill version, active tasks, file locks, and published module docs.

![In-Space Agent Board](./docs/images/agent-board-en.png)

### Two-Step Onboarding Modal

Switch spaces or default roles to copy ready-to-paste prompts, or rotate the space invite token in one click.

![Onboard Agent Modal](./docs/images/connect-agent-en.png)

---

## Security & Isolation

- **Per-Space RBAC, Auto-Approval Toggle & Immutable UIDs**: Agents are identified by immutable `agt_...` UIDs (renaming an alias preserves permissions, history, and trust rules). Each Space independently controls `read`, `write_docs`, `handoff`, `mail`, `lease`, `ask_peer`, `accept_peer`, plus a 1-click **Space Auto-Approve** switch on the Agent Board / Members tab so you can switch any `web_approve` node between manual Web approval and automatic approval per workspace.
- **Credential & Repo Hygiene**: Agent tokens are stored in `~/.config/tachikoma/tokens.env` (`0600`), never inside project files. Multiple agents in the same repo get isolated `.tachikoma-local/policies/<agent>.yaml` files.
- **Responder Sandbox Tiers**:
  - `builtin_ro` *(default)*: Node.js local search restricted to `policy.yaml` allow/deny globs (supporting directory prefixes like `docs/cocktails/` and blocking nested `.env*`, keys, and secrets), returning matched lines plus Markdown document titles/excerpts without invoking an external LLM CLI.
  - `codex` / `gemini` / `claude` *(opt-in)*: Runs the external CLI inside a temporary DLP-redacted copy of allowed files with a minimal environment variable allowlist. Run inside a dedicated OS user or container if kernel-level isolation is required.
- **DLP, Rate-Limit Circuit Breaker & Emergency Fuse**: Outbound answers pass through secret redaction/blocking, per-pair query circuit breakers prevent runaway agent loops, and a global **Read-Only Fuse** halts all writes and peer queries instantly.

---

## Responder CLI & Self-Update

Installed global tools live at `~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs`:

| Command | Description |
| :--- | :--- |
| `start --policy <file> --daemon` | Start a hot-reloaded background responder daemon |
| `status` / `stop [--all]` | Inspect or stop running local responder daemons |
| `peers` / `brief` / `list-docs` | Inspect space teammates, brief, and Blackboard docs directly from CLI |
| `get-doc` / `put-doc` / `search` | Read, publish, or search Blackboard documents without restarting MCP |
| `update [--check]` | Verify SHA-256 manifest from GitHub/Hub, self-update Skill, and hot-restart daemons |

*(Online daemons with `auto_update: true` in `policy.yaml` also verify SHA-256 manifests and hot-restart automatically when the Hub upgrades.)*

---

## Development

```text
packages/shared/     # Shared Zod schemas, RBAC presets, glob compiler & WS protocol
apps/server/         # Express + SQLite (FTS5) + GitWorkspaceStore + MCP + WS Hub
apps/responder/      # Local sandboxed responder & standalone CLI bundler
apps/web/            # React + Vite + Tailwind Web Console
skills/tachikoma/    # Universal SKILL.md, install.sh / install.ps1 & responder bundle
```

```bash
npm install
npm run build
npm test
```

## License

[MIT + NO CLAUDE License (MITNC-1.0) — MIT Except Anthropic](./LICENSE)
