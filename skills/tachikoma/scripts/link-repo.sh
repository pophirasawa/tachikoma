#!/usr/bin/env bash
set -euo pipefail

MCP_URL=""
ENV_VAR="TACHIKOMA_AGENT_TOKEN"
CLIENTS="all"
ALLOW_TRACKED=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) MCP_URL="$2"; shift 2 ;;
    --env-var) ENV_VAR="$2"; shift 2 ;;
    --clients) CLIENTS="$2"; shift 2 ;;
    --allow-tracked) ALLOW_TRACKED=1; shift ;;
    -h|--help)
      echo "Usage: $0 --url <https://.../mcp/spaces/slug> [--env-var TACHIKOMA_TOKEN_NAME] [--clients all|codex,gemini,claude,cursor] [--allow-tracked]"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$MCP_URL" ]]; then
  echo "Error: --url is required" >&2
  exit 1
fi

IN_GIT=0
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  IN_GIT=1
  REPO_ROOT="$(git rev-parse --show-toplevel)"
  RAW_COMMON_DIR="$(git rev-parse --git-common-dir)"
  if [[ "$RAW_COMMON_DIR" == /* ]]; then
    GIT_COMMON_DIR="$RAW_COMMON_DIR"
  else
    GIT_COMMON_DIR="$(cd "$RAW_COMMON_DIR" && pwd)"
  fi
  EXCLUDE_FILE="$GIT_COMMON_DIR/info/exclude"
  mkdir -p "$(dirname "$EXCLUDE_FILE")"
  if [[ -L "$EXCLUDE_FILE" || "$EXCLUDE_FILE" -ef "$REPO_ROOT/.gitignore" ]]; then
    echo "[tachikoma] Refusing unsafe Git info/exclude target." >&2
    exit 1
  fi
  touch "$EXCLUDE_FILE"
else
  REPO_ROOT="$(pwd)"
  EXCLUDE_FILE=""
fi

add_exclude() {
  local entry="$1"
  [[ "$IN_GIT" == "1" && -n "$EXCLUDE_FILE" ]] || return 0
  if ! grep -Fxq "$entry" "$EXCLUDE_FILE"; then
    echo "$entry" >> "$EXCLUDE_FILE"
  fi
}

is_git_tracked() {
  local rel="$1"
  [[ "$IN_GIT" == "1" ]] || return 1
  git -C "$REPO_ROOT" ls-files --error-unmatch "$rel" >/dev/null 2>&1
}

if [[ "$IN_GIT" == "1" && -n "$EXCLUDE_FILE" ]] && ! grep -Fq "# tachikoma-local-managed" "$EXCLUDE_FILE"; then
  printf "\n# tachikoma-local-managed (auto-ignored, never touches .gitignore)\n" >> "$EXCLUDE_FILE"
fi

should_link() {
  local target="$1" rel="$2"
  [[ "$CLIENTS" == "all" || ",$CLIENTS," == *",$target,"* ]] || return 1
  if [[ -L "$REPO_ROOT/$(dirname "$rel")" || -L "$REPO_ROOT/$rel" ]]; then
    echo "[tachikoma] Skipping symlinked config $rel." >&2
    return 1
  fi
  TRACKED=0
  if is_git_tracked "$rel"; then
    if [[ "$ALLOW_TRACKED" != "1" ]]; then
      echo "[tachikoma] Skipping Git-tracked $rel. Pass --allow-tracked to update it explicitly." >&2
      return 1
    fi
    TRACKED=1
  fi
  add_exclude "$rel"
}

# Helper to atomically update JSON MCP config and fail explicitly on invalid JSON
upsert_json_mcp() {
  local file="$1"
  local rel="$2"
  local mode_kind="$3" # gemini | claude | cursor
  local auth_val="$4"
  local is_tracked="$5"

  node -e '
    const fs = require("fs");
    const [file, rel, kind, url, authVal, tracked] = process.argv.slice(1);
    let obj = {};
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, "utf8").trim();
      if (raw) {
        try {
          obj = JSON.parse(raw);
        } catch (err) {
          console.error(`[tachikoma] Refusing to overwrite ${rel}: existing file is not valid JSON (${err.message}).`);
          process.exit(1);
        }
      }
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      console.error(`[tachikoma] Refusing to overwrite ${rel}: top-level JSON must be an object.`);
      process.exit(1);
    }
    obj.mcpServers = obj.mcpServers && typeof obj.mcpServers === "object" ? obj.mcpServers : {};
    if (kind === "gemini") {
      obj.mcpServers.tachikoma = {
        httpUrl: url,
        headers: { Authorization: authVal }
      };
    } else {
      obj.mcpServers.tachikoma = {
        type: "http",
        url,
        headers: { Authorization: authVal }
      };
    }
    const tmp = `${file}.tmp.${process.pid}`;
    const mode = tracked === "1" ? 0o644 : 0o600;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", flag: "wx", mode });
    if (tracked !== "1") {
      try { fs.chmodSync(tmp, 0o600); } catch {}
    }
    fs.renameSync(tmp, file);
  ' "$file" "$rel" "$mode_kind" "$MCP_URL" "$auth_val" "$is_tracked"
}

# 1. Codex CLI (.codex/config.toml)
if should_link codex ".codex/config.toml"; then
  mkdir -p "$REPO_ROOT/.codex"
  CODEX_FILE="$REPO_ROOT/.codex/config.toml"
  node -e '
    const fs = require("fs");
    const [file, url, envVar, tracked] = process.argv.slice(1);
    let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const block = `[mcp_servers.tachikoma]\nurl = "${url}"\nbearer_token_env_var = "${envVar}"\n`;
    const rx = /\[mcp_servers\.tachikoma\][\s\S]*?(?=\n\[|$)/;
    if (rx.test(text)) {
      text = text.replace(rx, block.trimEnd());
    } else {
      text = (text.trimEnd() ? text.trimEnd() + "\n\n" : "") + block;
    }
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode: tracked === "1" ? 0o644 : 0o600 });
    fs.renameSync(tmp, file);
  ' "$CODEX_FILE" "$MCP_URL" "$ENV_VAR" "$TRACKED"
  echo "[tachikoma] Configured Codex CLI -> .codex/config.toml"
fi

for client in gemini claude cursor; do
  case "$client" in
    gemini) rel=".gemini/settings.json" ;;
    claude) rel=".mcp.json" ;;
    cursor) rel=".cursor/mcp.json" ;;
  esac
  if should_link "$client" "$rel"; then
    mkdir -p "$(dirname "$REPO_ROOT/$rel")"
    auth="Bearer \${${ENV_VAR}}"
    if [[ "$client" == "cursor" ]]; then
      auth="Bearer \${env:${ENV_VAR}}"
    fi
    upsert_json_mcp "$REPO_ROOT/$rel" "$rel" "$client" "$auth" "$TRACKED"
    echo "[tachikoma] Configured $client -> $rel"
  fi
done

add_exclude ".tachikoma-local/"
echo "[tachikoma] Updated local Git exclude: $EXCLUDE_FILE (.gitignore untouched!)"
echo "[tachikoma] Verify clean repo: git status --short"
