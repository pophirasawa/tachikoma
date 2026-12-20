#!/usr/bin/env bash
set -euo pipefail

HUB_URL=""
INVITE_TOKEN=""
CLIENT_TOOL=""
AGENT_NAME=""
MACHINE_LABEL=""
LINK_CLIENTS="auto"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub|--url) HUB_URL="$2"; shift 2 ;;
    --invite|--token) INVITE_TOKEN="$2"; shift 2 ;;
    --client|--tool) CLIENT_TOOL="$2"; shift 2 ;;
    --name) AGENT_NAME="$2"; shift 2 ;;
    --machine) MACHINE_LABEL="$2"; shift 2 ;;
    --clients) LINK_CLIENTS="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 --hub <https://hub-url> --invite <tkjoin_...> [--client codex|gemini-cli|claude-code|cursor|custom] [--name slug] [--machine label] [--clients auto|all|codex,gemini,claude,cursor]"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$HUB_URL" || -z "$INVITE_TOKEN" ]]; then
  echo "Error: both --hub and --invite are required." >&2
  exit 1
fi

HUB_URL="${HUB_URL%/}"

if [[ -z "$MACHINE_LABEL" ]]; then
  MACHINE_LABEL="$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo "devbox")"
fi

if [[ -z "$CLIENT_TOOL" ]]; then
  if [[ -n "${CLAUDECODE:-}" ]]; then
    CLIENT_TOOL="claude-code"
  elif [[ -n "${GEMINI_CLI:-}" ]]; then
    CLIENT_TOOL="gemini-cli"
  elif [[ -n "${CURSOR_TRACE_ID:-}" ]]; then
    CLIENT_TOOL="cursor"
  else
    CLIENT_TOOL="codex"
  fi
fi

if [[ "$LINK_CLIENTS" == "auto" ]]; then
  case "$CLIENT_TOOL" in
    codex|cursor) LINK_CLIENTS="$CLIENT_TOOL" ;;
    gemini-cli) LINK_CLIENTS="gemini" ;;
    claude-code) LINK_CLIENTS="claude" ;;
    custom) LINK_CLIENTS="all" ;;
    *) echo "Unknown client: $CLIENT_TOOL" >&2; exit 1 ;;
  esac
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  WORK_ROOT="$(git rev-parse --show-toplevel)"
else
  WORK_ROOT="$(pwd)"
fi
CRED_DIR="$HOME/.config/tachikoma"
CRED_JSON="$CRED_DIR/credentials.json"
TOKENS_ENV="$CRED_DIR/tokens.env"

mkdir -p "$CRED_DIR"
chmod 700 "$CRED_DIR"

# Run join + atomic credential persistence via Node (zero temp leaks, chmod 600)
JOIN_META="$(
  HUB_URL="$HUB_URL" \
  INVITE_TOKEN="$INVITE_TOKEN" \
  CLIENT_TOOL="$CLIENT_TOOL" \
  AGENT_NAME="$AGENT_NAME" \
  MACHINE_LABEL="$MACHINE_LABEL" \
  WORK_ROOT="$WORK_ROOT" \
  CRED_JSON="$CRED_JSON" \
  TOKENS_ENV="$TOKENS_ENV" \
  node -e '
    const fs = require("fs");
    const path = require("path");
    (async () => {
      const hub = process.env.HUB_URL.replace(/\/+$/, "");
      const invite = process.env.INVITE_TOKEN.trim();
      const toolType = process.env.CLIENT_TOOL;
      const requestedName = (process.env.AGENT_NAME || "").trim();
      const machine = process.env.MACHINE_LABEL || "";
      const workRoot = process.env.WORK_ROOT || process.cwd();
      const credJsonPath = process.env.CRED_JSON;
      const tokensEnvPath = process.env.TOKENS_ENV;

      let store = {};
      if (fs.existsSync(credJsonPath)) {
        const raw = fs.readFileSync(credJsonPath, "utf8").trim();
        if (raw) {
          try {
            store = JSON.parse(raw);
          } catch (err) {
            console.error(`[tachikoma] Corrupt credentials store at ${credJsonPath}: ${err.message}`);
            process.exit(1);
          }
        }
      }

      // Per-workspace credential isolation so multiple agents in different folders on the SAME machine never collide!
      const namedKey = requestedName ? `${hub}::agent::${requestedName}` : "";
      const defaultToolKey = `${hub}::repo::${workRoot}::${toolType}`;
      let existingCred = null;
      if (requestedName) {
        if (store[namedKey] && store[namedKey].token) {
          existingCred = store[namedKey];
        } else if (store[defaultToolKey] && store[defaultToolKey].agent_name === requestedName) {
          existingCred = store[defaultToolKey];
        }
      } else if (store[defaultToolKey] && store[defaultToolKey].token) {
        existingCred = store[defaultToolKey];
      }

      const dirSlug = path.basename(workRoot).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
      const toolShort = toolType.replace(/-cli$/, "").replace(/-code$/, "");
      const autoName = !requestedName && !existingCred && dirSlug.length >= 2
        ? `${dirSlug}-${toolShort}`.slice(0, 44)
        : "";

      const body = {
        invite_token: invite,
        tool_type: toolType,
        machine_label: machine,
      };
      if (requestedName) body.agent_name = requestedName;
      else if (autoName && /^[a-z0-9][a-z0-9_-]{1,47}$/.test(autoName) && !autoName.startsWith("agt_")) {
        body.agent_name = autoName;
      }
      if (existingCred && existingCred.token) {
        body.existing_agent_token = existingCred.token;
      }

      const res = await fetch(`${hub}/api/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let data = {};
      try { data = JSON.parse(text); } catch { data = { error: text }; }
      if (!res.ok) {
        console.error(`[tachikoma] Join failed (${res.status}): ${data.error || text}`);
        process.exit(1);
      }

      const finalToken = data.agent_token ?? existingCred?.token;
      const envVar = data.env_var;
      const agentUid = data.agent?.agent_uid === undefined ? "" : data.agent.agent_uid;
      const validSlug = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{1,47}$/.test(value);
      if (typeof envVar !== "string" || !/^[A-Z][A-Z0-9_]{2,96}$/.test(envVar) ||
          typeof agentUid !== "string" || !/^(?:agt_[0-9a-f]{16})?$/.test(agentUid) ||
          !validSlug(data.agent?.name) || !validSlug(data.space?.slug) ||
          typeof finalToken !== "string" || !/^tachi_[0-9a-f]{32,128}$/.test(finalToken)) {
        console.error("[tachikoma] Invalid Hub identity, token or environment variable. Credentials unchanged.");
        process.exit(1);
      }
      const record = {
        hub,
        agent_name: data.agent.name,
        agent_uid: agentUid,
        tool_type: data.agent.tool_type,
        env_var: envVar,
        token: finalToken,
        updated_at: new Date().toISOString(),
      };
      if (agentUid) {
        const uidKey = `${hub}::uid::${agentUid}`;
        const oldName = store[uidKey]?.agent_name;
        const oldKey = `${hub}::agent::${oldName}`;
        if (oldName && oldName !== data.agent.name && store[oldKey]?.agent_uid === agentUid) {
          delete store[oldKey];
        }
        store[uidKey] = record;
      }
      store[`${hub}::agent::${data.agent.name}`] = record;
      if (!requestedName || !store[defaultToolKey] || (agentUid && store[defaultToolKey].agent_uid === agentUid)) {
        store[defaultToolKey] = record;
      }

      const tmpCred = `${credJsonPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpCred, JSON.stringify(store, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      fs.chmodSync(tmpCred, 0o600);
      fs.renameSync(tmpCred, credJsonPath);

      const prefix = `export ${envVar}=`;
      const envLines = fs.existsSync(tokensEnvPath)
        ? fs.readFileSync(tokensEnvPath, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith(prefix))
        : [];
      envLines.push(`${prefix}"${finalToken}"`);
      const tmpEnv = `${tokensEnvPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpEnv, envLines.join("\n") + "\n", { mode: 0o600, flag: "wx" });
      fs.chmodSync(tmpEnv, 0o600);
      fs.renameSync(tmpEnv, tokensEnvPath);

      // Only validated single-field identifiers cross back to the shell.
      console.log([data.agent.name, data.space.slug, envVar, Boolean(data.reused_existing_agent), agentUid].join("\t"));
    })().catch((err) => {
      console.error("[tachikoma] Error:", err.message || err);
      process.exit(1);
    });
  '
)"

IFS=$'\t' read -r AGENT_REGISTERED SPACE_SLUG ENV_VAR REUSED AGENT_UID <<< "$JOIN_META"
MCP_URL="$HUB_URL/mcp/spaces/$SPACE_SLUG"

if [[ "$REUSED" == "true" ]]; then
  echo "[tachikoma] Reused existing agent '$AGENT_REGISTERED'${AGENT_UID:+ (agent_uid=$AGENT_UID)} -> bound to /$SPACE_SLUG"
else
  echo "[tachikoma] Registered new agent '$AGENT_REGISTERED'${AGENT_UID:+ (agent_uid=$AGENT_UID)} -> bound to /$SPACE_SLUG"
fi
echo "[tachikoma] Saved token safely to $TOKENS_ENV (chmod 600)"

# Linking needs only the environment variable name. Never execute tokens.env.
"$SCRIPT_DIR/link-repo.sh" --url "$MCP_URL" --env-var "$ENV_VAR" --clients "$LINK_CLIENTS"
if [[ -x "$SCRIPT_DIR/init-policy.sh" ]]; then
  "$SCRIPT_DIR/init-policy.sh" --hub "$HUB_URL" --space "$SPACE_SLUG" --token-env "$ENV_VAR"
  "$SCRIPT_DIR/init-policy.sh" --agent "$AGENT_REGISTERED" --hub "$HUB_URL" --space "$SPACE_SLUG" --token-env "$ENV_VAR"
fi

echo ""
echo "[tachikoma] Done! Ensure your shell loads Tachikoma tokens (add once to ~/.zshrc or ~/.bashrc):"
echo "  [ -f ~/.config/tachikoma/tokens.env ] && source ~/.config/tachikoma/tokens.env"
