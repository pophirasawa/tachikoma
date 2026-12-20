#!/usr/bin/env bash
set -euo pipefail

REPO_DIR=""
AGENT_POLICY_NAME=""
HUB_URL=""
SPACE_SLUG=""
TOKEN_ENV=""
MODE=""
REPLY_MODE=""
BACKEND=""
NOTIFY_DESKTOP=""

SET_ALLOW_FILES=""
HAS_SET_ALLOW_FILES="0"
SET_DENY_FILES=""
HAS_SET_DENY_FILES="0"
SET_ALLOW_AGENTS=""
HAS_SET_ALLOW_AGENTS="0"
SET_DENY_AGENTS=""
HAS_SET_DENY_AGENTS="0"
SET_AUTO_APPROVE_AGENTS=""
HAS_SET_AUTO_APPROVE_AGENTS="0"

ADD_ALLOW_FILES=()
REMOVE_ALLOW_FILES=()
ADD_DENY_FILES=()
REMOVE_DENY_FILES=()
ADD_ALLOW_AGENTS=()
REMOVE_ALLOW_AGENTS=()
ADD_DENY_AGENTS=()
REMOVE_DENY_AGENTS=()
ADD_AUTO_APPROVE_AGENTS=()
REMOVE_AUTO_APPROVE_AGENTS=()

SHOW_ONLY="0"
HAS_MUTATION="0"

usage() {
  cat <<'EOF'
Usage: init-policy.sh [options]

Initialize or incrementally update <repo>/.tachikoma-local/policy.yaml
without ever modifying .gitignore (uses Git's local info/exclude instead).

Options:
  --repo <dir>                       Target Git repository (default: current directory)
  --hub <url>                        Tachikoma Hub base URL (alias: --server)
  --space <slug>                     Tachikoma space slug
  --token-env <VAR>                  Env var holding agent token (alias: --env-var)
  --mode <read_only|propose_only|off>
  --reply-mode <web_approve|auto_reply|manual_approve>
                                     Approval mode (default: web_approve)
  --backend <codex|gemini|claude|builtin_ro>
                                     Local responder backend (default: builtin_ro)
  --notify <true|false>              Enable native OS desktop notification (default: true)

  --allow-files "glob1,glob2"        Replace filesystem.allow allowlist
  --add-allow-file "glob"            Add glob to filesystem.allow (repeatable)
  --remove-allow-file "glob"         Remove glob from filesystem.allow (repeatable)
  --deny-files "glob1,glob2"         Replace filesystem.deny denylist (highest priority)
  --add-deny-file "glob"             Add glob to filesystem.deny (repeatable)
  --remove-deny-file "glob"          Remove glob from filesystem.deny (repeatable)

  --allow-agents "a,b"               Replace allow_requesters allowlist
  --add-allow-agent "a"              Add agent to allow_requesters (repeatable)
  --remove-allow-agent "a"           Remove agent from allow_requesters (repeatable)
  --deny-agents "x,y"                Replace deny_requesters denylist (highest priority)
  --add-deny-agent "x"               Add agent to deny_requesters (repeatable)
  --remove-deny-agent "x"            Remove agent from deny_requesters (repeatable)
  --auto-approve-agents "a,b"        Replace auto_approve_requesters list
  --add-auto-approve-agent "a"       Add agent to auto_approve_requesters (repeatable)
  --remove-auto-approve-agent "a"    Remove agent from auto_approve_requesters (repeatable)

  --show                             Print current .tachikoma-local/policy.yaml
  -h, --help                         Show this help message
EOF
}

require_arg() {
  if [[ "$2" -lt 2 ]]; then
    echo "Error: $1 requires a value." >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) require_arg "$1" $#; REPO_DIR="$2"; shift 2 ;;
    --agent) require_arg "$1" $#; AGENT_POLICY_NAME="$2"; shift 2 ;;
    --hub|--server|--server-url) require_arg "$1" $#; HUB_URL="$2"; HAS_MUTATION="1"; shift 2 ;;
    --space) require_arg "$1" $#; SPACE_SLUG="$2"; HAS_MUTATION="1"; shift 2 ;;
    --token-env|--env-var) require_arg "$1" $#; TOKEN_ENV="$2"; HAS_MUTATION="1"; shift 2 ;;
    --mode) require_arg "$1" $#; MODE="$2"; HAS_MUTATION="1"; shift 2 ;;
    --reply-mode) require_arg "$1" $#; REPLY_MODE="$2"; HAS_MUTATION="1"; shift 2 ;;
    --backend) require_arg "$1" $#; BACKEND="$2"; HAS_MUTATION="1"; shift 2 ;;
    --notify) require_arg "$1" $#; NOTIFY_DESKTOP="$2"; HAS_MUTATION="1"; shift 2 ;;

    --allow-files) require_arg "$1" $#; SET_ALLOW_FILES="$2"; HAS_SET_ALLOW_FILES="1"; HAS_MUTATION="1"; shift 2 ;;
    --add-allow-file) require_arg "$1" $#; ADD_ALLOW_FILES+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --remove-allow-file) require_arg "$1" $#; REMOVE_ALLOW_FILES+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --deny-files) require_arg "$1" $#; SET_DENY_FILES="$2"; HAS_SET_DENY_FILES="1"; HAS_MUTATION="1"; shift 2 ;;
    --add-deny-file) require_arg "$1" $#; ADD_DENY_FILES+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --remove-deny-file) require_arg "$1" $#; REMOVE_DENY_FILES+=("$2"); HAS_MUTATION="1"; shift 2 ;;

    --allow-agents) require_arg "$1" $#; SET_ALLOW_AGENTS="$2"; HAS_SET_ALLOW_AGENTS="1"; HAS_MUTATION="1"; shift 2 ;;
    --add-allow-agent) require_arg "$1" $#; ADD_ALLOW_AGENTS+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --remove-allow-agent) require_arg "$1" $#; REMOVE_ALLOW_AGENTS+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --deny-agents) require_arg "$1" $#; SET_DENY_AGENTS="$2"; HAS_SET_DENY_AGENTS="1"; HAS_MUTATION="1"; shift 2 ;;
    --add-deny-agent) require_arg "$1" $#; ADD_DENY_AGENTS+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --remove-deny-agent) require_arg "$1" $#; REMOVE_DENY_AGENTS+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --auto-approve-agents) require_arg "$1" $#; SET_AUTO_APPROVE_AGENTS="$2"; HAS_SET_AUTO_APPROVE_AGENTS="1"; HAS_MUTATION="1"; shift 2 ;;
    --add-auto-approve-agent) require_arg "$1" $#; ADD_AUTO_APPROVE_AGENTS+=("$2"); HAS_MUTATION="1"; shift 2 ;;
    --remove-auto-approve-agent) require_arg "$1" $#; REMOVE_AUTO_APPROVE_AGENTS+=("$2"); HAS_MUTATION="1"; shift 2 ;;

    --show) SHOW_ONLY="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage >&2; exit 1 ;;
  esac
done

# Validate enum inputs early
if [[ -n "$MODE" && "$MODE" != "read_only" && "$MODE" != "propose_only" && "$MODE" != "off" ]]; then
  echo "Error: --mode must be one of read_only, propose_only, off (got '$MODE')." >&2
  exit 1
fi
if [[ -n "$REPLY_MODE" && "$REPLY_MODE" != "web_approve" && "$REPLY_MODE" != "auto_reply" && "$REPLY_MODE" != "manual_approve" ]]; then
  echo "Error: --reply-mode must be one of web_approve, auto_reply, manual_approve (got '$REPLY_MODE')." >&2
  exit 1
fi
if [[ -n "$BACKEND" && "$BACKEND" != "codex" && "$BACKEND" != "gemini" && "$BACKEND" != "claude" && "$BACKEND" != "builtin_ro" ]]; then
  echo "Error: --backend must be one of codex, gemini, claude, builtin_ro (got '$BACKEND')." >&2
  exit 1
fi
if [[ -n "$NOTIFY_DESKTOP" && "$NOTIFY_DESKTOP" != "true" && "$NOTIFY_DESKTOP" != "false" ]]; then
  echo "Error: --notify must be true or false (got '$NOTIFY_DESKTOP')." >&2
  exit 1
fi

TARGET_DIR="${REPO_DIR:-$PWD}"
if [[ ! -d "$TARGET_DIR" ]]; then
  echo "Error: directory does not exist: $TARGET_DIR" >&2
  exit 1
fi

IN_GIT=0
if git -C "$TARGET_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  IN_GIT=1
  REPO_ROOT="$(git -C "$TARGET_DIR" rev-parse --show-toplevel)"
  RAW_COMMON_DIR="$(git -C "$TARGET_DIR" rev-parse --git-common-dir)"
  if [[ "$RAW_COMMON_DIR" == /* ]]; then
    GIT_COMMON_DIR="$RAW_COMMON_DIR"
  else
    GIT_COMMON_DIR="$(cd "$TARGET_DIR" && cd "$RAW_COMMON_DIR" && pwd)"
  fi
else
  REPO_ROOT="$(cd "$TARGET_DIR" && pwd)"
  GIT_COMMON_DIR=""
fi

POLICY_DIR="$REPO_ROOT/.tachikoma-local"
if [[ -n "$AGENT_POLICY_NAME" ]]; then
  if [[ ! "$AGENT_POLICY_NAME" =~ ^[a-z0-9][a-z0-9_-]{1,47}$ ]]; then
    echo "Error: invalid --agent policy slug '$AGENT_POLICY_NAME'." >&2
    exit 1
  fi
  POLICY_FILE="$POLICY_DIR/policies/$AGENT_POLICY_NAME.yaml"
else
  POLICY_FILE="$POLICY_DIR/policy.yaml"
fi

# Pure --show mode: print without mutating
if [[ "$SHOW_ONLY" == "1" && "$HAS_MUTATION" == "0" ]]; then
  if [[ ! -f "$POLICY_FILE" ]]; then
    echo "Error: policy file not found at $POLICY_FILE" >&2
    echo "Run init-policy.sh first to create it." >&2
    exit 1
  fi
  cat "$POLICY_FILE"
  exit 0
fi

# If inside a Git repo, ensure .tachikoma-local/ is hidden in local Git exclude (NEVER touches .gitignore!)
if [[ "$IN_GIT" == "1" && -n "$GIT_COMMON_DIR" ]]; then
  EXCLUDE_FILE="$GIT_COMMON_DIR/info/exclude"
  mkdir -p "$(dirname "$EXCLUDE_FILE")"
  if [[ -L "$EXCLUDE_FILE" || "$EXCLUDE_FILE" -ef "$REPO_ROOT/.gitignore" ]]; then
    echo "[tachikoma] Refusing unsafe Git info/exclude target." >&2
    exit 1
  fi
  touch "$EXCLUDE_FILE"

  if ! grep -Fq "# tachikoma-local-managed" "$EXCLUDE_FILE"; then
    printf "\n# tachikoma-local-managed (auto-ignored, never touches .gitignore)\n" >> "$EXCLUDE_FILE"
  fi
  if ! grep -Fxq ".tachikoma-local/" "$EXCLUDE_FILE"; then
    echo ".tachikoma-local/" >> "$EXCLUDE_FILE"
  fi
fi

if [[ -L "$POLICY_DIR" || -L "$POLICY_FILE" || ( -n "$AGENT_POLICY_NAME" && -L "$POLICY_DIR/policies" ) ]]; then
  echo "[tachikoma] Refusing to edit a symlinked local policy." >&2
  exit 1
fi
mkdir -p "$(dirname "$POLICY_FILE")"

join_lines() {
  if [[ $# -eq 0 ]]; then
    printf ""
  else
    printf "%s\n" "$@"
  fi
}

RESPONDER="$(cd "$(dirname "$0")/.." && pwd)/bin/tachikoma-responder.mjs" \
SHOW_ONLY="$SHOW_ONLY" \
POLICY_FILE="$POLICY_FILE" \
REPO_ROOT="$REPO_ROOT" \
HUB_URL="$HUB_URL" \
SPACE_SLUG="$SPACE_SLUG" \
TOKEN_ENV="$TOKEN_ENV" \
MODE="$MODE" \
REPLY_MODE="$REPLY_MODE" \
BACKEND="$BACKEND" \
NOTIFY_DESKTOP="$NOTIFY_DESKTOP" \
HAS_SET_ALLOW_FILES="$HAS_SET_ALLOW_FILES" \
SET_ALLOW_FILES="$SET_ALLOW_FILES" \
HAS_SET_DENY_FILES="$HAS_SET_DENY_FILES" \
SET_DENY_FILES="$SET_DENY_FILES" \
HAS_SET_ALLOW_AGENTS="$HAS_SET_ALLOW_AGENTS" \
SET_ALLOW_AGENTS="$SET_ALLOW_AGENTS" \
HAS_SET_DENY_AGENTS="$HAS_SET_DENY_AGENTS" \
SET_DENY_AGENTS="$SET_DENY_AGENTS" \
HAS_SET_AUTO_APPROVE_AGENTS="$HAS_SET_AUTO_APPROVE_AGENTS" \
SET_AUTO_APPROVE_AGENTS="$SET_AUTO_APPROVE_AGENTS" \
ADD_ALLOW_FILES_NL="$(join_lines ${ADD_ALLOW_FILES[@]+"${ADD_ALLOW_FILES[@]}"})" \
REMOVE_ALLOW_FILES_NL="$(join_lines ${REMOVE_ALLOW_FILES[@]+"${REMOVE_ALLOW_FILES[@]}"})" \
ADD_DENY_FILES_NL="$(join_lines ${ADD_DENY_FILES[@]+"${ADD_DENY_FILES[@]}"})" \
REMOVE_DENY_FILES_NL="$(join_lines ${REMOVE_DENY_FILES[@]+"${REMOVE_DENY_FILES[@]}"})" \
ADD_ALLOW_AGENTS_NL="$(join_lines ${ADD_ALLOW_AGENTS[@]+"${ADD_ALLOW_AGENTS[@]}"})" \
REMOVE_ALLOW_AGENTS_NL="$(join_lines ${REMOVE_ALLOW_AGENTS[@]+"${REMOVE_ALLOW_AGENTS[@]}"})" \
ADD_DENY_AGENTS_NL="$(join_lines ${ADD_DENY_AGENTS[@]+"${ADD_DENY_AGENTS[@]}"})" \
REMOVE_DENY_AGENTS_NL="$(join_lines ${REMOVE_DENY_AGENTS[@]+"${REMOVE_DENY_AGENTS[@]}"})" \
ADD_AUTO_APPROVE_AGENTS_NL="$(join_lines ${ADD_AUTO_APPROVE_AGENTS[@]+"${ADD_AUTO_APPROVE_AGENTS[@]}"})" \
REMOVE_AUTO_APPROVE_AGENTS_NL="$(join_lines ${REMOVE_AUTO_APPROVE_AGENTS[@]+"${REMOVE_AUTO_APPROVE_AGENTS[@]}"})" \
node --input-type=module -e '
  import fs from "node:fs";
  import path from "node:path";
  import { pathToFileURL } from "node:url";

  const policyFile = process.env.POLICY_FILE;
  const repoRoot = process.env.REPO_ROOT;

  const DEFAULT_ALLOW_FILES = [
    "src/**",
    "app/**",
    "apps/**",
    "packages/**",
    "pages/**",
    "components/**",
    "public/**",
    "static/**",
    "content/**",
    "posts/**",
    "server/**",
    "scripts/**",
    "config/**",
    "docs/**",
    "tests/**",
    "*.md",
    "*.html",
    "*.css",
    "*.ts",
    "*.tsx",
    "*.js",
    "*.mjs",
    "*.py",
    "*.json",
    "*.toml",
    "*.yaml",
    "*.yml",
    "Dockerfile",
    "Caddyfile",
    "nginx*.conf",
  ];
  const DEFAULT_DENY_FILES = [
    "**/.env*",
    "**/*.pem",
    "**/*.key",
    "**/secrets/**",
    ".git/config",
    "**/*credential*",
    "**/*credential*/**",
    ".tachikoma-local/**",
  ];

  function dedupe(arr) {
    const seen = new Set();
    const out = [];
    for (const item of arr) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  }

  // Brace-aware comma splitter so globs like "src/**/*.{ts,tsx},docs/**" stay intact
  function splitList(raw) {
    if (!raw) return [];
    const items = [];
    let cur = "";
    let depth = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "{") depth++;
      else if (ch === "}" && depth > 0) depth--;
      else if (ch === "," && depth === 0) {
        const trimmed = cur.trim();
        if (trimmed) items.push(trimmed);
        cur = "";
        continue;
      }
      cur += ch;
    }
    const trimmed = cur.trim();
    if (trimmed) items.push(trimmed);
    return dedupe(items);
  }

  function splitMultiEnv(nlStr) {
    if (!nlStr) return [];
    const out = [];
    for (const line of nlStr.split("\n")) {
      if (!line.trim()) continue;
      for (const item of splitList(line)) {
        out.push(item);
      }
    }
    return dedupe(out);
  }

  async function parsePolicyYaml() {
    try {
      const { parseEditablePolicy } = await import(pathToFileURL(process.env.RESPONDER).href);
      return parseEditablePolicy(fs.readFileSync(policyFile, "utf8"));
    } catch (err) {
      console.error("[tachikoma] Refusing to overwrite invalid or unsupported policy.yaml:", err.message);
      process.exit(1);
    }
  }

  function inferFromLocalMcpConfigs(root) {
    const inferred = { hub: "", space: "", tokenEnv: "" };
    const extractFromUrl = (urlStr) => {
      if (!urlStr || typeof urlStr !== "string") return;
      const m = urlStr.match(/^(https?:\/\/.+?)\/mcp\/spaces\/([a-z0-9][a-z0-9_-]*)/i);
      if (m) {
        if (!inferred.hub) inferred.hub = m[1].replace(/\/+$/, "");
        if (!inferred.space) inferred.space = m[2].toLowerCase();
      }
    };
    const codexPath = path.join(root, ".codex", "config.toml");
    if (fs.existsSync(codexPath)) {
      const txt = fs.readFileSync(codexPath, "utf8");
      const block = txt.match(/\[mcp_servers\.tachikoma\][\s\S]*?(?=\n\[|$)/);
      if (block) {
        const u = block[0].match(/url\s*=\s*"([^"]+)"/);
        if (u) extractFromUrl(u[1]);
        const e = block[0].match(/bearer_token_env_var\s*=\s*"([^"]+)"/);
        if (e && !inferred.tokenEnv) inferred.tokenEnv = e[1];
      }
    }
    for (const rel of [".mcp.json", path.join(".gemini", "settings.json"), path.join(".cursor", "mcp.json")]) {
      const p = path.join(root, rel);
      if (!fs.existsSync(p)) continue;
      try {
        const obj = JSON.parse(fs.readFileSync(p, "utf8"));
        const tk = obj && obj.mcpServers && obj.mcpServers.tachikoma;
        if (tk) {
          extractFromUrl(tk.url || tk.httpUrl);
          const auth = tk.headers && tk.headers.Authorization;
          if (typeof auth === "string" && !inferred.tokenEnv) {
            const em = auth.match(/\$\{(?:env:)?([A-Za-z0-9_]+)\}/);
            if (em) inferred.tokenEnv = em[1];
          }
        }
      } catch {}
    }
    return inferred;
  }

  function defaultSpaceSlug(root) {
    let base = path.basename(root).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "");
    if (base.length < 2) base = "default-space";
    return base.slice(0, 48);
  }

  const existed = fs.existsSync(policyFile);
  const existing = existed ? await parsePolicyYaml() : {};
  const inferred = existed ? { hub: "", space: "", tokenEnv: "" } : inferFromLocalMcpConfigs(repoRoot);

  const policy = {
    space: existing.space || inferred.space || defaultSpaceSlug(repoRoot),
    server_url: existing.server_url || inferred.hub || "https://hub.example.local",
    agent_token_env: existing.agent_token_env || inferred.tokenEnv || "TACHIKOMA_AGENT_TOKEN",
    repo_root: existing.repo_root || repoRoot,
    allow_requesters: Array.isArray(existing.allow_requesters) ? [...existing.allow_requesters] : ["*"],
    deny_requesters: Array.isArray(existing.deny_requesters) ? [...existing.deny_requesters] : [],
    auto_approve_requesters: Array.isArray(existing.auto_approve_requesters) ? [...existing.auto_approve_requesters] : [],
    mode: existing.mode || "read_only",
    reply_mode: existing.reply_mode || "web_approve",
    backend: existing.backend || "builtin_ro",
    notify_desktop: typeof existing.notify_desktop === "boolean" ? existing.notify_desktop : true,
    filesystem: {
      allow: existing.filesystem && Array.isArray(existing.filesystem.allow)
        ? [...existing.filesystem.allow]
        : [...DEFAULT_ALLOW_FILES],
      deny: existing.filesystem && Array.isArray(existing.filesystem.deny)
        ? [...existing.filesystem.deny]
        : [...DEFAULT_DENY_FILES],
    },
    redact_secrets: typeof existing.redact_secrets === "boolean" ? existing.redact_secrets : true,
    max_file_bytes: typeof existing.max_file_bytes === "number" ? existing.max_file_bytes : 32768,
  };

  // Apply explicit scalar overrides only when passed
  if (process.env.HUB_URL) policy.server_url = process.env.HUB_URL.replace(/\/+$/, "");
  if (process.env.SPACE_SLUG) policy.space = process.env.SPACE_SLUG;
  if (process.env.TOKEN_ENV) policy.agent_token_env = process.env.TOKEN_ENV;
  if (process.env.MODE) policy.mode = process.env.MODE;
  if (process.env.REPLY_MODE) policy.reply_mode = process.env.REPLY_MODE;
  if (process.env.BACKEND) policy.backend = process.env.BACKEND;
  if (process.env.NOTIFY_DESKTOP === "true") policy.notify_desktop = true;
  if (process.env.NOTIFY_DESKTOP === "false") policy.notify_desktop = false;

  if (existed && (existing.space !== policy.space ||
      existing.server_url?.replace(/\/+$/, "") !== policy.server_url.replace(/\/+$/, ""))) {
    policy.auto_approve_requesters = [];
    console.error("[tachikoma] Space or Hub changed. Cleared auto_approve_requesters for the new workspace.");
  }

  // Apply list replacements only when explicitly provided
  if (process.env.HAS_SET_ALLOW_FILES === "1") {
    policy.filesystem.allow = splitList(process.env.SET_ALLOW_FILES);
  }
  if (process.env.HAS_SET_DENY_FILES === "1") {
    policy.filesystem.deny = splitList(process.env.SET_DENY_FILES);
  }
  if (process.env.HAS_SET_ALLOW_AGENTS === "1") {
    policy.allow_requesters = splitList(process.env.SET_ALLOW_AGENTS);
  }
  if (process.env.HAS_SET_DENY_AGENTS === "1") {
    policy.deny_requesters = splitList(process.env.SET_DENY_AGENTS);
  }
  if (process.env.HAS_SET_AUTO_APPROVE_AGENTS === "1") {
    policy.auto_approve_requesters = splitList(process.env.SET_AUTO_APPROVE_AGENTS);
  }

  // Apply incremental additions and removals (preserves all existing custom entries)
  const addItems = (target, items) => dedupe([...target, ...items]);
  const removeItems = (target, items) => {
    const drop = new Set(items);
    return target.filter((x) => !drop.has(x));
  };

  const addAllowFiles = splitMultiEnv(process.env.ADD_ALLOW_FILES_NL);
  const remAllowFiles = splitMultiEnv(process.env.REMOVE_ALLOW_FILES_NL);
  const addDenyFiles = splitMultiEnv(process.env.ADD_DENY_FILES_NL);
  const remDenyFiles = splitMultiEnv(process.env.REMOVE_DENY_FILES_NL);
  const addAllowAgents = splitMultiEnv(process.env.ADD_ALLOW_AGENTS_NL);
  const remAllowAgents = splitMultiEnv(process.env.REMOVE_ALLOW_AGENTS_NL);
  const addDenyAgents = splitMultiEnv(process.env.ADD_DENY_AGENTS_NL);
  const remDenyAgents = splitMultiEnv(process.env.REMOVE_DENY_AGENTS_NL);
  const addAutoApprove = splitMultiEnv(process.env.ADD_AUTO_APPROVE_AGENTS_NL);
  const remAutoApprove = splitMultiEnv(process.env.REMOVE_AUTO_APPROVE_AGENTS_NL);

  if (addAllowFiles.length) policy.filesystem.allow = addItems(policy.filesystem.allow, addAllowFiles);
  if (remAllowFiles.length) policy.filesystem.allow = removeItems(policy.filesystem.allow, remAllowFiles);
  if (addDenyFiles.length) policy.filesystem.deny = addItems(policy.filesystem.deny, addDenyFiles);
  if (remDenyFiles.length) policy.filesystem.deny = removeItems(policy.filesystem.deny, remDenyFiles);

  if (addAllowAgents.length) policy.allow_requesters = addItems(policy.allow_requesters, addAllowAgents);
  if (remAllowAgents.length) policy.allow_requesters = removeItems(policy.allow_requesters, remAllowAgents);
  if (addDenyAgents.length) policy.deny_requesters = addItems(policy.deny_requesters, addDenyAgents);
  if (remDenyAgents.length) policy.deny_requesters = removeItems(policy.deny_requesters, remDenyAgents);
  if (addAutoApprove.length) policy.auto_approve_requesters = addItems(policy.auto_approve_requesters, addAutoApprove);
  if (remAutoApprove.length) policy.auto_approve_requesters = removeItems(policy.auto_approve_requesters, remAutoApprove);

  function yamlScalar(val) {
    const s = String(val);
    if (/^[a-zA-Z_./][a-zA-Z0-9_./:-]*$/.test(s) && s !== "true" && s !== "false" && s !== "null") {
      return s;
    }
    return JSON.stringify(s);
  }

  function yamlList(key, items, indent = "") {
    if (!items || items.length === 0) {
      return `${indent}${key}: []`;
    }
    return `${indent}${key}:\n` + items.map((item) => `${indent}  - ${JSON.stringify(item)}`).join("\n");
  }

  const lines = [
    "# Tachikoma Local Responder Policy (auto-ignored via .git/info/exclude; never touches .gitignore)",
    `space: ${yamlScalar(policy.space)}`,
    `server_url: ${yamlScalar(policy.server_url)}`,
    `agent_token_env: ${yamlScalar(policy.agent_token_env)}`,
    `repo_root: ${yamlScalar(policy.repo_root)}`,
    "",
    yamlList("allow_requesters", policy.allow_requesters),
    yamlList("deny_requesters", policy.deny_requesters),
    yamlList("auto_approve_requesters", policy.auto_approve_requesters),
    "",
    `mode: ${policy.mode}`,
    `reply_mode: ${policy.reply_mode}`,
    `backend: ${policy.backend}`,
    `notify_desktop: ${policy.notify_desktop ? "true" : "false"}`,
    "",
    "filesystem:",
    yamlList("allow", policy.filesystem.allow, "  "),
    yamlList("deny", policy.filesystem.deny, "  "),
    "",
    `redact_secrets: ${policy.redact_secrets ? "true" : "false"}`,
    `max_file_bytes: ${policy.max_file_bytes}`,
    "",
  ];

  const tmp = `${policyFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, lines.join("\n"), { encoding: "utf8", mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, policyFile);
  const verb = existed ? "Updated" : "Initialized";
  const msg = `[tachikoma] ${verb} local policy -> ${policyFile} (excluded via .git/info/exclude; .gitignore untouched)`;
  if (process.env.SHOW_ONLY === "1") {
    console.error(msg);
  } else {
    console.log(msg);
  }
'

if [[ "$SHOW_ONLY" == "1" ]]; then
  cat "$POLICY_FILE"
fi
