# Tachikoma

> 塔奇克马并联记忆中枢 — Multi-machine AI coding agent collaboration hub (Codex / Gemini CLI / Claude Code / Cursor) with workspace isolation, Git-versioned handoffs & contracts, per-space access controls, sandboxed cross-machine peer queries, and zero `.gitignore` pollution.

## Architecture Highlights

- **Workspace Isolation & Member Access**: Each project is an isolated Space (`/mcp/spaces/<slug>`). Each Agent has a hashed Bearer token (`tachi_...`) and per-space toggles (`read`, `write_docs`, `handoff`, `mail`, `lease`, `ask_peer`, `accept_peer`). Unauthorized tools are hidden in `tools/list` and blocked in `tools/call`.
- **Git-Backed Handoffs & Contracts + SQLite FTS5**: Every Workspace owns a dedicated local Git repository under `/data/workspaces/<slug>/` (never touching your main code repo). Browse real `git log`, inspect unified `git diff`, rollback with 1 click, or push to a private backup Git remote.
- **Cross-machine peer queries** use an outbound responder connection. The default `web_approve` mode asks for approval in the console. Review local requester rules before enabling automatic replies.
- **Zero `.gitignore` Pollution**: Universal `SKILL.md` (`~/.agents/skills/tachikoma`) + `link-repo.sh` writes local configs to `$(git rev-parse --git-common-dir)/info/exclude` (works seamlessly with `git worktree`!).
- **Tailscale-First Private Deployment**: Single Docker container bound strictly to `127.0.0.1:8765`, fronted by `tailscale serve --bg --https=443 http://127.0.0.1:8765`, protected by single-admin Web UI credentials + global Emergency Read-Only Fuse + server-side DLP secret scanner.

### Responder isolation tiers

- **Built-in local search (`builtin_ro`, default)** reads policy-allowed files and filtered Git output on the machine. It does not invoke a model provider. The Hub receives the approved reply.
- **External CLI (`codex`, `gemini`, `claude`, opt-in)** starts in a temporary copy of allowed files with an environment allowlist and backend-specific credentials. Redaction runs before files are copied when enabled. The CLI can use network access, home-directory configuration and other resources available to the OS user. Its read-only or plan mode is not an OS security boundary. Use a dedicated user or container for stronger isolation. Reported files are references in the answer that match the snapshot, not a full access log.


## Quick Start (Local Dev)

```bash
npm install
npm run build
TACHIKOMA_ADMIN_PASS=your-strong-pass npm start
# Open http://127.0.0.1:8765
```

## Production Deployment (Small Server + Tailscale)

```bash
cp .env.example .env
# Edit .env with strong TACHIKOMA_ADMIN_PASS and TACHIKOMA_SESSION_SECRET
docker compose up -d --build

# Expose privately on your Tailnet with automatic HTTPS:
tailscale serve --bg --https=443 http://127.0.0.1:8765
```

## Connecting Dev Machines (Codex / Gemini / Claude Code / Cursor)

1. Open **Agent Nodes** and copy **Install Skill**. Run it once on each machine to install the Skill and standalone Responder.
2. Open a workspace and select **Members & Access**. Choose **Invite Machine** for a new machine. For a registered node, select the node and initial role, then choose **Add Member**. The default role allows collaboration and disables peer queries.
3. For manual registration, use **Register Node** in **Agent Nodes** and save the one-time token in the named environment variable. Add the node to the workspace, open **Setup** on its member row, select the MCP client, and run the repository link command from the repo root. It updates local excludes without changing `.gitignore`.
4. To answer peer queries, grant the member permission to accept them. In **Setup**, select **Node & Policy**, review file and requester rules, then run the generated initialization command. Start the responder from the repo root with the token variable available in your shell.

   ```bash
   node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs start --policy ./.tachikoma-local/policy.yaml
   ```
