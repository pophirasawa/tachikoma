import { z } from "zod";

export const RESERVED_AGENT_NAMES = new Set([
  "admin",
  "system",
  "root",
  "all",
  "any",
  "unknown",
  "tachikoma",
]);

export function isReservedAgentName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized.startsWith("agt_") || RESERVED_AGENT_NAMES.has(normalized);
}

export const slugSchema = z
  .string()
  .min(2)
  .max(48)
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "Lowercase alphanumeric, hyphens and underscores only");

export const agentUidSchema = z.string().regex(/^agt_[0-9a-f]{16}$/, "Invalid agent UID");

export const agentSlugSchema = slugSchema.refine(
  (v) => !isReservedAgentName(v),
  "This identifier is reserved by Tachikoma"
);

export const agentRefSchema = z.union([agentUidSchema, agentSlugSchema]);

export const updateAgentSchema = z.object({
  name: agentSlugSchema.optional(),
  display_name: z.string().min(1).max(80).optional(),
  machine_label: z.string().max(80).optional(),
});

export function matchesRequesterPattern(name: string, patterns: string[], uid?: string): boolean {
  return patterns.some((pattern) => {
    if (!pattern.endsWith("*")) return pattern === name || pattern === uid;
    const prefix = pattern.slice(0, -1);
    return name.startsWith(prefix) || Boolean(uid?.startsWith(prefix));
  });
}

export function normalizeDocPathKey(raw: string): string {
  const collapsed = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
  if (!collapsed) {
    throw new Error("Document path_key cannot be empty");
  }
  const parts = collapsed.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Invalid document path_key: ${raw}`);
    }
  }
  const joined = parts.join("/");
  return joined.toLowerCase().endsWith(".md")
    ? joined.slice(0, -3) + ".md"
    : `${joined}.md`;
}

function compileGlobSegmentBody(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith("**/", i)) {
      out += "(?:.+/)?";
      i += 3;
      continue;
    }
    if (glob.startsWith("/**", i) && i + 3 === glob.length) {
      out += "/.*";
      i += 3;
      continue;
    }
    if (glob.startsWith("**", i)) {
      out += ".*";
      i += 2;
      continue;
    }
    const ch = glob[i]!;
    if (ch === "*") {
      out += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (ch === "{") {
      let depth = 0;
      let closeIdx = -1;
      for (let j = i; j < glob.length; j++) {
        if (glob[j] === "{") depth++;
        else if (glob[j] === "}") {
          depth--;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx > i + 1) {
        const inner = glob.slice(i + 1, closeIdx);
        const alts: string[] = [];
        let cur = "";
        let subDepth = 0;
        for (let k = 0; k < inner.length; k++) {
          const c = inner[k]!;
          if (c === "{") subDepth++;
          else if (c === "}" && subDepth > 0) subDepth--;
          else if (c === "," && subDepth === 0) {
            alts.push(cur);
            cur = "";
            continue;
          }
          cur += c;
        }
        alts.push(cur);
        if (alts.length > 1) {
          out += `(?:${alts.map((a) => compileGlobSegmentBody(a)).join("|")})`;
          i = closeIdx + 1;
          continue;
        }
      }
      out += "\\{";
      i++;
      continue;
    }
    if (/[.+^$()|[\]\\}]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i++;
  }
  return out;
}

export function compileGlobToRegex(rawGlob: string, options?: { caseInsensitive?: boolean }): RegExp {
  let clean = rawGlob
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  if (!clean) {
    return /^$/;
  }
  if (clean.endsWith("/")) {
    clean = `${clean}**`;
  }
  return new RegExp(`^${compileGlobSegmentBody(clean)}$`, options?.caseInsensitive ? "i" : "");
}

export const DEFAULT_POLICY_ALLOW_FILES = [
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

export const DEFAULT_POLICY_DENY_FILES = [
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/secrets/**",
  ".git/config",
  "**/*credential*",
  "**/*credential*/**",
  ".tachikoma-local/**",
];

export const bindingPermissionsSchema = z.object({
  read: z.boolean().default(true),
  write_docs: z.boolean().default(false),
  handoff: z.boolean().default(false),
  mail: z.boolean().default(false),
  lease: z.boolean().default(false),
  ask_peer: z.boolean().default(false),
  accept_peer: z.boolean().default(false),
});

export const agentToolTypeSchema = z.enum([
  "claude-code",
  "codex",
  "gemini-cli",
  "cursor",
  "custom",
]);

export const createSpaceSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional().default(""),
  git_remote_url: z.string().max(300).optional().default(""),
});

export const createAgentSchema = z.object({
  name: agentSlugSchema,
  display_name: z.string().min(1).max(80),
  tool_type: agentToolTypeSchema.default("codex"),
  machine_label: z.string().max(80).optional().default(""),
  owner_label: z.string().max(60).optional().default("me"),
});

export const upsertBindingSchema = z.object({
  expected_updated_at: z.string().min(1).nullable().optional(),
  space_slug: slugSchema,
  agent_id: z.number().int().positive(),
  enabled: z.boolean().default(true),
  permissions: bindingPermissionsSchema,
});

export const invitePresetSchema = z.enum([
  "dev",
  "contributor_no_peer",
  "no_peer",
  "reviewer",
  "readonly",
]);

export const createSpaceInviteSchema = z.object({
  label: z.string().max(80).optional().default(""),
  preset: invitePresetSchema.optional().default("contributor_no_peer"),
  permissions: bindingPermissionsSchema.optional(),
  max_uses: z.number().int().min(1).max(50).optional().default(5),
  ttl_hours: z.number().min(0.25).max(720).optional().default(24),
});

export const joinSpaceWithInviteSchema = z.object({
  invite_token: z.string().min(16).max(200),
  agent_name: z.string().max(64).optional(),
  display_name: z.string().max(80).optional(),
  tool_type: agentToolTypeSchema.optional().default("codex"),
  machine_label: z.string().max(80).optional().default(""),
  existing_agent_token: z.string().max(200).optional(),
});

export const taskStatusSchema = z.enum(["open", "in_progress", "blocked", "done"]);

export const upsertTaskSchema = z.object({
  slug: slugSchema,
  title: z.string().min(1).max(160),
  status: taskStatusSchema.default("open"),
  owner_agent: agentRefSchema.optional(),
  git_branch: z.string().max(120).optional(),
  summary: z.string().max(4000).optional().default(""),
});

export const docTypeSchema = z.enum([
  "spec",
  "contract",
  "decision",
  "pitfall",
  "note",
]);

export const docStatusSchema = z.enum(["active", "superseded", "archived"]);

export const putDocSchema = z.object({
  path_key: z
    .string()
    .min(1)
    .max(160)
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/,
      "Relative path key without '..' or leading slash"
    )
    .refine((v) => !v.includes(".."), "Path traversal is forbidden")
    .transform((v) => normalizeDocPathKey(v)),
  doc_type: docTypeSchema.default("note"),
  title: z.string().min(1).max(160),
  content_md: z.string().max(131072),
  task_slug: slugSchema.optional(),
  git_ref: z.string().max(120).optional(),
  expected_version: z.number().int().positive().optional(),
  status: docStatusSchema.optional().default("active"),
});

export const createHandoffSchema = z.object({
  title: z.string().min(1).max(160).optional(),
  to_agent: z.union([z.literal("any"), agentRefSchema]).default("any"),
  task_slug: slugSchema.optional(),
  git_branch: z.string().min(1).max(120),
  git_commit: z.string().min(4).max(64),
  pr_url: z
    .string()
    .max(300)
    .optional()
    .default("")
    .refine(
      (v) => v === "" || /^https?:\/\//i.test(v),
      "PR URL must start with http:// or https://"
    ),
  done_summary: z.string().min(1).max(8000),
  verification_status: z.string().min(1).max(2000),
  key_decisions: z.array(z.string().max(1000)).default([]),
  dead_ends: z.array(z.string().max(1000)).default([]),
  risks: z.array(z.string().max(1000)).default([]),
  next_entry_points: z.array(z.string().max(500)).default([]),
});

export const messageKindSchema = z.enum(["note", "question", "answer", "alert"]);

export const sendMessageSchema = z.object({
  to_agent: z.union([z.literal("all"), agentRefSchema]).default("all"),
  kind: messageKindSchema.default("note"),
  subject: z.string().min(1).max(200),
  body_md: z.string().min(1).max(32768),
  thread_id: z.string().max(80).optional(),
  task_slug: slugSchema.optional(),
  git_commit: z.string().max(64).optional(),
});

export const claimLeaseSchema = z.object({
  resource_patterns: z.array(z.string().min(1).max(200)).min(1).max(20),
  ttl_minutes: z.number().int().min(5).max(480).default(120),
  task_slug: slugSchema.optional(),
  note: z.string().max(500).optional().default(""),
});

export const askPeerSchema = z.object({
  target_agent: agentRefSchema,
  question: z.string().min(1).max(4000),
  context_hint: z.string().max(4000).optional().default(""),
  timeout_seconds: z.number().int().min(10).max(180).default(60),
});

export const responderFilesystemSchema = z.object({
  allow: z.array(z.string()).default([...DEFAULT_POLICY_ALLOW_FILES]),
  deny: z.array(z.string()).default([...DEFAULT_POLICY_DENY_FILES]),
});

export const responderPolicySchema = z.object({
  space: slugSchema,
  server_url: z.string().url(),
  agent_token_env: z.string().min(1).default("TACHIKOMA_AGENT_TOKEN"),
  repo_root: z.string().min(1),
  allow_requesters: z.array(z.string()).default(["*"]),
  deny_requesters: z.array(z.string()).default([]),
  auto_approve_requesters: z.array(z.string()).default([]),
  notify_desktop: z.boolean().default(true),
  mode: z.enum(["off", "read_only", "propose_only"]).default("read_only"),
  reply_mode: z
    .enum(["web_approve", "manual_approve", "auto_reply"])
    .default("web_approve"),
  backend: z
    .enum(["codex", "gemini", "claude", "builtin_ro"])
    .default("builtin_ro"),
  filesystem: responderFilesystemSchema.default({}),
  redact_secrets: z.boolean().default(true),
  auto_update: z.boolean().default(true),
  max_file_bytes: z.number().int().min(1024).max(262144).default(32768),
});

export type ResponderPolicy = z.infer<typeof responderPolicySchema>;
