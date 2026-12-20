import { DEFAULT_POLICY_ALLOW_FILES, DEFAULT_POLICY_DENY_FILES } from "@tachikoma/shared";

export const clients = {
  codex: { path: ".codex/config.toml", key: "codex_toml" },
  gemini: { path: ".gemini/settings.json", key: "gemini_json" },
  claude: { path: ".mcp.json", key: "claude_json" },
  cursor: { path: ".cursor/mcp.json", key: "cursor_json" },
} as const;

export type Client = keyof typeof clients;
export type Snippets = Record<(typeof clients)[Client]["key"] | "repo_link_cmd" | "env_var", string>;

export function clientFor(tool: string): Client {
  if (tool === "gemini-cli" || tool === "gemini") return "gemini";
  if (tool === "claude-code" || tool === "claude") return "claude";
  return tool === "cursor" ? "cursor" : "codex";
}

export const defaultPolicy = {
  repo: ".",
  mode: "read_only",
  reply_mode: "web_approve",
  backend: "builtin_ro",
  notify_desktop: true,
  allow: DEFAULT_POLICY_ALLOW_FILES.join("\n"),
  deny: DEFAULT_POLICY_DENY_FILES.join("\n"),
  allow_requesters: "*",
  deny_requesters: "",
  auto_approve_requesters: "",
};

// Match init-policy.sh list parsing, preserving brace globs such as src/**/*.{ts,tsx}.
export function splitRules(raw: string) {
  const rules = new Set<string>();
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= raw.length; i++) {
    const char = raw[i];
    if (char === "{") depth++;
    if (char === "}" && depth) depth--;
    if (i === raw.length || char === "\n" || (char === "," && !depth)) {
      const rule = raw.slice(start, i).trim();
      if (rule) rules.add(rule);
      start = i + 1;
    }
  }
  return [...rules];
}

export function toggleRequester(raw: string, uid: string) {
  const rules = splitRules(raw);
  return (rules.includes(uid) ? rules.filter((rule) => rule !== uid) : [...rules, uid]).join(", ");
}

// Values also end up in double-quoted URLs in the server's shell and TOML snippets.
export function hubUrl(input: string): string {
  try {
    const url = new URL(input.trim());
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "";
    return (url.origin + url.pathname).replace(/\/+$/, "").replaceAll("$", "%24");
  } catch {
    return "";
  }
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function policyOutput(policy: typeof defaultPolicy, hub: string, slug: string, env: string) {
  const { mode, reply_mode, backend, notify_desktop } = policy;
  const repo = policy.repo.trim() || ".";
  const allow = splitRules(policy.allow);
  const deny = splitRules(policy.deny);
  const allowed = splitRules(policy.allow_requesters);
  const denied = splitRules(policy.deny_requesters);
  const trusted = splitRules(policy.auto_approve_requesters);
  const list = (key: string, items: string[], indent = "") => items.length
    ? `${indent}${key}:\n${items.map((item) => `${indent}  - ${JSON.stringify(item)}`).join("\n")}`
    : `${indent}${key}: []`;

  const command = [
    "~/.agents/skills/tachikoma/scripts/init-policy.sh",
    `--repo ${quote(repo)} --hub ${quote(hub)} --space ${quote(slug)} --token-env ${quote(env)}`,
    `--mode ${mode} --reply-mode ${reply_mode} --backend ${backend} --notify ${notify_desktop}`,
    `--allow-files ${quote(allow.join(","))} --deny-files ${quote(deny.join(","))}`,
    `--allow-agents ${quote(allowed.join(","))} --deny-agents ${quote(denied.join(","))}`,
    `--auto-approve-agents ${quote(trusted.join(","))}`,
  ].join(" ");
  const yaml = `space: ${JSON.stringify(slug)}
server_url: ${JSON.stringify(hub)}
agent_token_env: ${env}
repo_root: ${JSON.stringify(repo)}

${list("allow_requesters", allowed)}
${list("deny_requesters", denied)}
${list("auto_approve_requesters", trusted)}

mode: ${mode}
reply_mode: ${reply_mode}
backend: ${backend}
notify_desktop: ${notify_desktop}

filesystem:
${list("allow", allow, "  ")}
${list("deny", deny, "  ")}

redact_secrets: true
max_file_bytes: 32768
`;
  return { command, yaml };
}
