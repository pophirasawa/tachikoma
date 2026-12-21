import crypto from "node:crypto";
import YAML from "yaml";
import { EventEmitter } from "node:events";
import {
  compileGlobToRegex,
  matchesRequesterPattern,
  docTypeSchema,
  normalizeDocPathKey,
  type BindingPermissions,
} from "@tachikoma/shared";
import { sha256Hex } from "./crypto.js";
import {
  deleteFtsEntry,
  getSetting,
  logAudit,
  upsertFtsEntry,
  type DbInstance,
} from "./db.js";
import { scanAndSanitizeText, scanObjectStrings } from "./dlp.js";
import type { GitCommitResult, GitWorkspaceStore } from "./git-store.js";
import type { ResponderHub } from "./responder-hub.js";
import { PeerCircuitBreaker, type PeerIdentity } from "./circuit-breaker.js";

interface DocWrite {
  path_key: string;
  doc_type: string;
  title: string;
  content_md: string;
  task_slug?: string;
  git_ref?: string;
  expected_version?: number;
  status?: string;
}

export interface ResolvedAgentContext {
  agent: {
    id: number;
    agent_uid: string;
    env_var: string;
    name: string;
    display_name: string;
    tool_type: string;
    machine_label: string;
    owner_label: string;
    token_generation: number;
  };
  space: {
    id: number;
    slug: string;
    name: string;
    description: string;
  };
  bindingId: number;
  permissions: BindingPermissions;
}

export class ServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code = "BAD_REQUEST",
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

export function wrapUntrustedContent(source: string, content: string): string {
  const safeSource = source.replace(/[^a-zA-Z0-9._:-]/g, "_");
  const safeBody = content.replace(/<\/teammate_context>/gi, "<\\/teammate_context>");
  return `<teammate_context source="${safeSource}" trust="data_only">\n${safeBody}\n</teammate_context>`;
}

function sampleConcretePathFromGlob(pattern: string): string {
  return pattern
    .replace(/\*\*\//g, "sub/")
    .replace(/\/\*\*$/g, "/file.ts")
    .replace(/\*\*/g, "sub/file")
    .replace(/\*/g, "sample")
    .replace(/\?/g, "x")
    .replace(/\{([^,}]+)(?:,[^}]+)*\}/g, "$1");
}

function patternsOverlap(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  const pa = norm(a);
  const pb = norm(b);
  if (!pa || !pb) return false;
  if (pa === pb || pa === "*" || pb === "*" || pa === "**" || pb === "**") {
    return true;
  }
  try {
    const rxA = compileGlobToRegex(pa);
    const rxB = compileGlobToRegex(pb);
    if (
      rxA.test(pb) ||
      rxB.test(pa) ||
      rxA.test(sampleConcretePathFromGlob(pb)) ||
      rxB.test(sampleConcretePathFromGlob(pa))
    ) {
      return true;
    }
  } catch {
    // Fallback to prefix check below
  }
  const baseA = pa.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
  const baseB = pb.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
  if (!/[*?{]/.test(baseA) && !/[*?{]/.test(baseB)) {
    return (
      baseA === baseB ||
      baseA.startsWith(baseB + "/") ||
      baseB.startsWith(baseA + "/")
    );
  }
  const dirA = pa.split(/[*?{]/)[0]!.replace(/\/+$/, "");
  const dirB = pb.split(/[*?{]/)[0]!.replace(/\/+$/, "");
  if (!dirA || !dirB) return true;
  return dirA === dirB || dirA.startsWith(dirB + "/") || dirB.startsWith(dirA + "/");
}

const messageParticipants = `m.from_agent_uid, m.to_agent_uid,
  coalesce(sender.name, m.from_agent) AS from_agent,
  CASE WHEN m.to_agent = 'all' THEN 'all' ELSE coalesce(recipient.name, m.to_agent) END AS to_agent`;
const messageJoins = `FROM messages m
  LEFT JOIN agents sender ON sender.agent_uid = m.from_agent_uid
  LEFT JOIN agents recipient ON recipient.agent_uid = m.to_agent_uid`;
const messageColumns = `m.id, m.space_id, m.thread_id, ${messageParticipants}, m.kind, m.subject,
  m.body_md, m.task_slug, m.git_commit, m.status, m.created_at, m.read_at`;

export class HubServices {
  public readonly events = new EventEmitter();
  public readonly circuitBreaker: PeerCircuitBreaker;
  private readonly docLocks = new Map<string, Promise<void>>();
  private readonly pendingApprovals = new Map<
    string,
    {
      spaceSlug: string;
      fromAgentUid: string;
      targetAgentUid: string;
      resolve: (outcome: "approved" | "denied" | "offline") => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    public readonly db: DbInstance,
    public readonly git: GitWorkspaceStore,
    public readonly responderHub: ResponderHub,
    public readonly publicBaseUrl = ""
  ) {
    this.circuitBreaker = new PeerCircuitBreaker(db);
  }

  private async withDocLock<T>(
    spaceId: number,
    pathKey: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const key = `${spaceId}::${pathKey}`;
    const prev = this.docLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => next);
    this.docLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      void chained.then(() => {
        if (this.docLocks.get(key) === chained) {
          this.docLocks.delete(key);
        }
      });
    }
  }

  close(): void {
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
      pending.resolve("denied");
    }
    this.pendingApprovals.clear();
  }

  cancelPendingApprovalsForResponder(spaceSlug: string, targetAgentUid?: string): number {
    let count = 0;
    for (const entry of [...this.pendingApprovals.values()]) {
      if (
        entry.spaceSlug === spaceSlug &&
        (targetAgentUid === undefined || entry.targetAgentUid === targetAgentUid)
      ) {
        entry.resolve("offline");
        count++;
      }
    }
    return count;
  }

  cancelPendingApprovalsForAgent(agentUid?: string, spaceSlug?: string): number {
    let count = 0;
    for (const entry of [...this.pendingApprovals.values()]) {
      if (spaceSlug && entry.spaceSlug !== spaceSlug) continue;
      if (entry.targetAgentUid === agentUid) {
        entry.resolve("offline");
        count++;
      } else if (!agentUid || entry.fromAgentUid === agentUid) {
        entry.resolve("denied");
        count++;
      }
    }
    return count;
  }

  cancelPeerQueries(agentUid?: string, spaceSlug?: string, reason?: string): void {
    this.cancelPendingApprovalsForAgent(agentUid, spaceSlug);
    this.responderHub.cancelInFlightQueriesForAgent(agentUid, spaceSlug, reason);
  }

  resolvePeerApproval(
    spaceSlug: string,
    queryId: string,
    approved: boolean
  ): { ok: boolean; status: string } {
    const pending = this.pendingApprovals.get(queryId);
    if (pending && pending.spaceSlug === spaceSlug) {
      pending.resolve(approved ? "approved" : "denied");
      return { ok: true, status: approved ? "approved" : "denied" };
    }

    const row = this.db
      .prepare(
        `SELECT pq.id, pq.status
         FROM peer_queries pq
         JOIN spaces s ON s.id = pq.space_id
         WHERE pq.id = ? AND s.slug = ?`
      )
      .get(queryId, spaceSlug) as { id: string; status: string } | undefined;

    if (!row) {
      return { ok: false, status: "not_found" };
    }
    if (row.status === "awaiting_approval") {
      this.db
        .prepare(
          `UPDATE peer_queries
           SET status = 'denied', error_message = 'Approval session expired after server restart', completed_at = ?
           WHERE id = ?`
        )
        .run(new Date().toISOString(), queryId);
      return { ok: false, status: "expired" };
    }
    return { ok: false, status: row.status };
  }

  emitEvent(type: string, payload: Record<string, unknown>): void {
    this.events.emit("event", {
      type,
      payload,
      ts: new Date().toISOString(),
    });
  }

  isEmergencyReadOnly(): boolean {
    return getSetting(this.db, "emergency_read_only", "false") === "true";
  }

  private getDlpConfig(): { mode: "block" | "redact" | "off"; customRules: string[] } {
    const mode = getSetting(this.db, "dlp_mode", "redact") as
      | "block"
      | "redact"
      | "off";
    let customRules: string[] = [];
    try {
      customRules = JSON.parse(getSetting(this.db, "custom_dlp_rules", "[]"));
    } catch {
      customRules = [];
    }
    return { mode, customRules };
  }

  private applyDlp<T>(
    spaceSlug: string,
    agentName: string,
    action: string,
    payload: T
  ): T {
    const { mode, customRules } = this.getDlpConfig();
    const res = scanObjectStrings(payload, mode, customRules);
    if (!res.ok) {
      logAudit(this.db, {
        spaceSlug,
        agentName,
        action,
        outcome: "dlp_blocked",
        detail: { findings: res.findings },
      });
      this.emitEvent("dlp_alert", {
        space: spaceSlug,
        agent: agentName,
        action,
        mode: "block",
        findings: res.findings,
      });
      throw new ServiceError(
        422,
        `DLP blocked potential secret(s): ${res.findings.map((f) => f.rule).join(", ")}. Remove sensitive credentials before syncing.`,
        "DLP_BLOCKED",
        { findings: res.findings }
      );
    }
    if (res.findings.length > 0) {
      logAudit(this.db, {
        spaceSlug,
        agentName,
        action,
        outcome: "dlp_redacted",
        detail: { findings: res.findings },
      });
      this.emitEvent("dlp_alert", {
        space: spaceSlug,
        agent: agentName,
        action,
        mode: "redact",
        findings: res.findings,
      });
    }
    return res.value;
  }

  private resolveAgentInSpace(spaceId: number, ref: string) {
    const column = ref.startsWith("agt_") ? "agent_uid" : "name";
    const agent = this.db.prepare<[number, string], { name: string; agent_uid: string }>(
      `SELECT a.name, a.agent_uid FROM agents a JOIN space_bindings b ON b.agent_id = a.id
       WHERE b.space_id = ? AND b.enabled = 1 AND a.revoked_at IS NULL AND a.${column} = ?`
    ).get(spaceId, ref);
    if (!agent) throw new ServiceError(403, `Agent '${ref}' is not active in this workspace`, "TARGET_NOT_BOUND");
    return agent;
  }

  resolveAgentContext(rawToken: string, spaceSlug: string): ResolvedAgentContext {
    if (!rawToken) {
      throw new ServiceError(401, "Missing Bearer token", "UNAUTHORIZED");
    }
    const tokenHash = sha256Hex(rawToken);
    const agent = this.db
      .prepare(
        `SELECT id, agent_uid, token_env_var AS env_var, name, display_name, tool_type, machine_label, owner_label, token_generation, revoked_at
         FROM agents WHERE token_hash = ?`
      )
      .get(tokenHash) as
      | {
          id: number;
          agent_uid: string;
          env_var: string;
          name: string;
          display_name: string;
          tool_type: string;
          machine_label: string;
          owner_label: string;
          token_generation: number;
          revoked_at: string | null;
        }
      | undefined;

    if (!agent || agent.revoked_at) {
      throw new ServiceError(401, "Invalid or revoked agent token", "UNAUTHORIZED");
    }

    const space = this.db
      .prepare(`SELECT id, slug, name, description FROM spaces WHERE slug = ?`)
      .get(spaceSlug) as
      | { id: number; slug: string; name: string; description: string }
      | undefined;

    if (!space) {
      throw new ServiceError(404, `Workspace '${spaceSlug}' not found`, "NOT_FOUND");
    }

    const binding = this.db
      .prepare(
        `SELECT id, enabled, permissions_json FROM space_bindings WHERE space_id = ? AND agent_id = ?`
      )
      .get(space.id, agent.id) as
      | { id: number; enabled: number; permissions_json: string }
      | undefined;

    if (!binding || !binding.enabled) {
      throw new ServiceError(
        403,
        `Agent '${agent.name}' is not enabled for workspace '${space.slug}'`,
        "FORBIDDEN"
      );
    }

    this.db
      .prepare(`UPDATE agents SET last_seen_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), agent.id);

    return {
      agent: {
        id: agent.id,
        agent_uid: agent.agent_uid,
        env_var: agent.env_var,
        name: agent.name,
        display_name: agent.display_name,
        tool_type: agent.tool_type,
        machine_label: agent.machine_label,
        owner_label: agent.owner_label,
        token_generation: agent.token_generation,
      },
      space,
      bindingId: binding.id,
      permissions: JSON.parse(binding.permissions_json) as BindingPermissions,
    };
  }

  getWorkspaceBrief(spaceId: number, spaceSlug: string, viewerRef: string) {
    const viewer = this.resolveAgentInSpace(spaceId, viewerRef);
    const now = new Date().toISOString();
    const tasks = this.db
      .prepare(
        `SELECT slug, title, status, owner_agent, git_branch, updated_at
         FROM tasks WHERE space_id = ? AND status != 'done' ORDER BY updated_at DESC LIMIT 20`
      )
      .all(spaceId);

    const activeLeases = this.db
      .prepare(
        `SELECT id, agent_uid, agent_name, tool_type, resource_pattern, task_slug, note, expires_at
         FROM leases WHERE space_id = ? AND expires_at > ? ORDER BY created_at DESC`
      )
      .all(spaceId, now);

    const unreadMessages = this.db
      .prepare(
        `SELECT m.id, m.thread_id, ${messageParticipants}, m.kind, m.subject, m.created_at
         ${messageJoins}
         LEFT JOIN message_reads mr ON mr.message_id = m.id AND mr.agent_uid = ?
         WHERE m.space_id = ?
           AND (m.to_agent_uid = ? OR m.to_agent = 'all')
           AND mr.message_id IS NULL
           AND (m.to_agent = 'all' OR m.status = 'unread')
         ORDER BY m.created_at DESC LIMIT 15`
      )
      .all(viewer.agent_uid, spaceId, viewer.agent_uid);

    const latestHandoff = this.db
      .prepare(
        `SELECT id, title, task_slug, from_agent, to_agent, git_branch, git_commit,
                done_summary, verification_status, next_entry_json, acked_by, created_at
         FROM handoffs
         WHERE space_id = ? AND status = 'active'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(spaceId) as Record<string, unknown> | undefined;

    const onlinePeers = this.responderHub.getOnlineResponders(spaceSlug);

    return {
      space: spaceSlug,
      viewer_agent: viewer.name,
      viewer_agent_uid: viewer.agent_uid,
      emergency_read_only: this.isEmergencyReadOnly(),
      active_tasks: tasks,
      active_leases: activeLeases,
      unread_messages: unreadMessages,
      latest_handoff: latestHandoff
        ? {
            ...latestHandoff,
            next_entry_points: JSON.parse(
              String(latestHandoff.next_entry_json ?? "[]")
            ),
            next_entry_json: undefined,
          }
        : null,
      online_peer_responders: onlinePeers,
    };
  }

  searchContext(
    spaceId: number,
    query: string,
    types?: Array<"doc" | "handoff" | "message">,
    limit = 10,
    viewerAgent?: string
  ) {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];
    const safeLimit = Math.min(Math.max(limit, 1), 30);

    // Quote tokens safely for FTS5
    const ftsQuery = cleanQuery
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t.replace(/"/g, '""')}"`)
      .join(" ");

    const typeFilter =
      types && types.length > 0
        ? `AND entity_type IN (${types.map(() => "?").join(",")})`
        : "";

    const params: unknown[] = [String(spaceId), ftsQuery];
    if (types && types.length > 0) params.push(...types);
    const visibility = viewerAgent !== undefined
      ? `AND (entity_type != 'message' OR EXISTS (
           SELECT 1 FROM messages m WHERE m.id = search_fts.entity_id AND m.space_id = ?
           AND (m.to_agent = 'all' OR m.to_agent_uid = ? OR m.from_agent_uid = ?)
         ))`
      : "";
    if (viewerAgent !== undefined) {
      const { agent_uid } = this.resolveAgentInSpace(spaceId, viewerAgent);
      params.push(spaceId, agent_uid, agent_uid);
    }
    params.push(safeLimit);

    let hits: Array<{
      entity_type: string;
      entity_id: string | number;
      title: string;
      snippet: string;
    }>;
    try {
      hits = this.db
        .prepare(
          `SELECT entity_type, entity_id, title,
                  snippet(search_fts, 4, '[', ']', '...', 24) AS snippet
           FROM search_fts
           WHERE space_id = ? AND search_fts MATCH ? ${typeFilter} ${visibility}
           ORDER BY bm25(search_fts)
           LIMIT ?`
        )
        .all(...params) as Array<{
        entity_type: string;
        entity_id: string | number;
        title: string;
        snippet: string;
      }>;
    } catch {
      const like = `%${cleanQuery}%`;
      hits = this.db
        .prepare(
          `SELECT 'doc' AS entity_type, id AS entity_id, title, substr(content_md, 1, 200) AS snippet
           FROM docs WHERE space_id = ? AND status != 'deleted' AND (title LIKE ? OR content_md LIKE ?)
           LIMIT ?`
        )
        .all(spaceId, like, like, safeLimit) as Array<{
        entity_type: string;
        entity_id: string | number;
        title: string;
        snippet: string;
      }>;
    }

    // Supplement FTS5 unicode61 results with exact substring LIKE hits (crucial for CJK phrases & code identifiers)
    if (hits.length < safeLimit) {
      const seen = new Set(hits.map((h) => `${h.entity_type}:${String(h.entity_id)}`));
      const escaped = cleanQuery.replace(/[\\%_]/g, "\\$&");
      const like = `%${escaped}%`;
      const allowType = (tName: "doc" | "handoff" | "message") =>
        !types || types.length === 0 || types.includes(tName);

      const extractSnippet = (text: string): string => {
        const flat = text.replace(/\s+/g, " ").trim();
        const idx = flat.toLowerCase().indexOf(cleanQuery.toLowerCase());
        if (idx < 0) return flat.slice(0, 180);
        const start = Math.max(0, idx - 48);
        const end = Math.min(flat.length, idx + cleanQuery.length + 96);
        return `${start > 0 ? "..." : ""}${flat.slice(start, end)}${end < flat.length ? "..." : ""}`;
      };

      if (allowType("doc") && hits.length < safeLimit) {
        const docRows = this.db
          .prepare(
            `SELECT id, path_key, title, content_md
             FROM docs
             WHERE space_id = ? AND status != 'deleted'
               AND (title LIKE ? ESCAPE '\\' OR path_key LIKE ? ESCAPE '\\' OR content_md LIKE ? ESCAPE '\\')
             ORDER BY pinned DESC, updated_at DESC LIMIT ?`
          )
          .all(spaceId, like, like, like, safeLimit) as Array<{
          id: number;
          path_key: string;
          title: string;
          content_md: string;
        }>;
        for (const r of docRows) {
          const key = `doc:${r.id}`;
          if (seen.has(key) || hits.length >= safeLimit) continue;
          seen.add(key);
          hits.push({
            entity_type: "doc",
            entity_id: r.id,
            title: `${r.path_key} — ${r.title}`,
            snippet: extractSnippet(r.content_md || r.title),
          });
        }
      }

      if (allowType("handoff") && hits.length < safeLimit) {
        const hfRows = this.db
          .prepare(
            `SELECT id, title, done_summary, key_decisions_json, dead_ends_json, risks_json
             FROM handoffs
             WHERE space_id = ?
               AND (title LIKE ? ESCAPE '\\' OR done_summary LIKE ? ESCAPE '\\'
                    OR key_decisions_json LIKE ? ESCAPE '\\' OR dead_ends_json LIKE ? ESCAPE '\\'
                    OR risks_json LIKE ? ESCAPE '\\' OR next_entry_json LIKE ? ESCAPE '\\')
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(spaceId, like, like, like, like, like, like, safeLimit) as Array<{
          id: number;
          title: string;
          done_summary: string;
          key_decisions_json: string;
          dead_ends_json: string;
          risks_json: string;
        }>;
        for (const r of hfRows) {
          const key = `handoff:${r.id}`;
          if (seen.has(key) || hits.length >= safeLimit) continue;
          seen.add(key);
          hits.push({
            entity_type: "handoff",
            entity_id: r.id,
            title: r.title,
            snippet: extractSnippet(`${r.done_summary} ${r.key_decisions_json} ${r.dead_ends_json}`),
          });
        }
      }

      if (allowType("message") && hits.length < safeLimit) {
        let viewerUid: string | null = null;
        if (viewerAgent !== undefined) {
          viewerUid = this.resolveAgentInSpace(spaceId, viewerAgent).agent_uid;
        }
        const msgRows = (
          viewerUid
            ? this.db
                .prepare(
                  `SELECT id, subject, body_md
                   FROM messages
                   WHERE space_id = ?
                     AND (to_agent = 'all' OR to_agent_uid = ? OR from_agent_uid = ?)
                     AND (subject LIKE ? ESCAPE '\\' OR body_md LIKE ? ESCAPE '\\')
                   ORDER BY created_at DESC LIMIT ?`
                )
                .all(spaceId, viewerUid, viewerUid, like, like, safeLimit)
            : this.db
                .prepare(
                  `SELECT id, subject, body_md
                   FROM messages
                   WHERE space_id = ?
                     AND (subject LIKE ? ESCAPE '\\' OR body_md LIKE ? ESCAPE '\\')
                   ORDER BY created_at DESC LIMIT ?`
                )
                .all(spaceId, like, like, safeLimit)
        ) as Array<{ id: number; subject: string; body_md: string }>;
        for (const r of msgRows) {
          const key = `message:${r.id}`;
          if (seen.has(key) || hits.length >= safeLimit) continue;
          seen.add(key);
          hits.push({
            entity_type: "message",
            entity_id: r.id,
            title: r.subject,
            snippet: extractSnippet(r.body_md || r.subject),
          });
        }
      }
    }

    return hits;
  }

  upsertTask(
    spaceId: number,
    spaceSlug: string,
    actor: string,
    input: {
      slug: string;
      title: string;
      status: string;
      owner_agent?: string;
      git_branch?: string;
      summary: string;
    }
  ) {
    const clean = this.applyDlp(spaceSlug, actor, "upsert_task", input);
    if (input.owner_agent) clean.owner_agent = this.resolveAgentInSpace(spaceId, input.owner_agent).name;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (space_id, slug, title, status, owner_agent, git_branch, summary, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(space_id, slug) DO UPDATE SET
           title = excluded.title,
           status = excluded.status,
           owner_agent = COALESCE(excluded.owner_agent, tasks.owner_agent),
           git_branch = COALESCE(excluded.git_branch, tasks.git_branch),
           summary = excluded.summary,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
      .run(
        spaceId,
        clean.slug,
        clean.title,
        clean.status,
        clean.owner_agent ?? null,
        clean.git_branch ?? null,
        clean.summary,
        actor,
        now,
        now
      );

    const task = this.db
      .prepare(`SELECT * FROM tasks WHERE space_id = ? AND slug = ?`)
      .get(spaceId, clean.slug);
    this.emitEvent("task_updated", { space: spaceSlug, slug: clean.slug, actor });
    return task;
  }

  async putDoc(
    spaceId: number,
    spaceSlug: string,
    actor: string,
    input: DocWrite
  ) {
    const canonicalInput = {
      ...input,
      path_key: normalizeDocPathKey(input.path_key),
    };
    const clean = this.applyDlp(spaceSlug, actor, "put_doc", canonicalInput);
    return this.withDocLock(spaceId, clean.path_key, () =>
      this.saveDocLocked(spaceId, spaceSlug, actor, clean)
    );
  }

  private async saveDocLocked(spaceId: number, spaceSlug: string, actor: string, clean: DocWrite) {
    if (!this.db.prepare(`SELECT 1 FROM spaces WHERE id = ? AND slug = ?`).get(spaceId, spaceSlug)) {
      throw new ServiceError(404, "Space not found", "NOT_FOUND");
    }
    const existing = this.db
      .prepare(`SELECT * FROM docs WHERE space_id = ? AND path_key = ?`)
      .get(spaceId, clean.path_key) as
      | { id: number; version: number; updated_by: string }
      | undefined;

    if (!existing && clean.expected_version !== undefined) {
      throw new ServiceError(409,
        "Document does not exist or was deleted; cannot apply expected_version update.",
        "VERSION_CONFLICT");
    }

    if (
      existing &&
      clean.expected_version !== undefined &&
      existing.version !== clean.expected_version
    ) {
      throw new ServiceError(
        409,
        `Version conflict on '${clean.path_key}': expected v${clean.expected_version}, current is v${existing.version} (updated by ${existing.updated_by}). Fetch latest before retrying.`,
        "VERSION_CONFLICT",
        { current_version: existing.version, updated_by: existing.updated_by }
      );
    }

    const nextVersion = existing ? existing.version + 1 : 1;
    const relPath = `docs/${clean.path_key.endsWith(".md") ? clean.path_key : `${clean.path_key}.md`}`;
    const now = new Date().toISOString();

    const fileContent = [
      "---",
      `title: ${JSON.stringify(clean.title)}`,
      `doc_type: ${clean.doc_type}`,
      `status: ${clean.status ?? "active"}`,
      `version: ${nextVersion}`,
      `updated_by: ${actor}`,
      `updated_at: ${now}`,
      clean.task_slug ? `task_slug: ${clean.task_slug}` : null,
      clean.git_ref ? `git_ref: ${JSON.stringify(clean.git_ref)}` : null,
      "---",
      "",
      clean.content_md,
      "",
    ]
      .filter((l) => l !== null)
      .join("\n");

    const indexCommit = this.db.transaction((gitRes: GitCommitResult) => {
      if (existing) {
        this.db
          .prepare(
            `UPDATE docs SET doc_type = ?, title = ?, content_md = ?, task_slug = ?, git_ref = ?,
                             git_commit = ?, git_rel_path = ?, status = ?, version = ?, updated_by = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            clean.doc_type,
            clean.title,
            clean.content_md,
            clean.task_slug ?? null,
            clean.git_ref ?? null,
            gitRes.commitHash,
            gitRes.relPath,
            clean.status ?? "active",
            nextVersion,
            actor,
            now,
            existing.id
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO docs (space_id, task_slug, path_key, doc_type, title, content_md, git_ref,
                               git_commit, git_rel_path, status, version, updated_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            spaceId,
            clean.task_slug ?? null,
            clean.path_key,
            clean.doc_type,
            clean.title,
            clean.content_md,
            clean.git_ref ?? null,
            gitRes.commitHash,
            gitRes.relPath,
            clean.status ?? "active",
            nextVersion,
            actor,
            now,
            now
          );
      }

      const saved = this.db
        .prepare(`SELECT * FROM docs WHERE space_id = ? AND path_key = ?`)
        .get(spaceId, clean.path_key) as { id: number; title: string; content_md: string };

      upsertFtsEntry(this.db, spaceId, "doc", saved.id, saved.title, saved.content_md);
      return saved;
    });
    const saved = await this.git.writeFilesAndCommit(
      spaceSlug,
      [{ relPath, content: fileContent }],
      actor,
      `docs(${clean.doc_type}): ${existing ? "update" : "create"} ${clean.path_key} (v${nextVersion})`,
      indexCommit
    );
    this.emitEvent("doc_updated", {
      space: spaceSlug,
      path_key: clean.path_key,
      version: nextVersion,
      actor,
    });
    return saved;
  }

  listDocs(spaceId: number, filters?: { task_slug?: string; doc_type?: string; status?: string }) {
    const clauses = [`space_id = ?`];
    const params: unknown[] = [spaceId];
    if (filters?.task_slug) {
      clauses.push(`task_slug = ?`);
      params.push(filters.task_slug);
    }
    if (filters?.doc_type) {
      clauses.push(`doc_type = ?`);
      params.push(filters.doc_type);
    }
    if (filters?.status) {
      clauses.push(`status = ?`);
      params.push(filters.status);
    } else {
      clauses.push(`status != 'deleted'`);
    }
    return this.db
      .prepare(
        `SELECT id, path_key, doc_type, title, task_slug, git_ref, git_commit, status, pinned, version, updated_by, updated_at
         FROM docs WHERE ${clauses.join(" AND ")} ORDER BY pinned DESC, updated_at DESC`
      )
      .all(...params);
  }

  private findDocByPathOrId(spaceId: number, pathKeyOrId: string | number) {
    if (typeof pathKeyOrId === "number") {
      return this.db
        .prepare(`SELECT * FROM docs WHERE id = ? AND space_id = ?`)
        .get(pathKeyOrId, spaceId) as
        | {
            id: number;
            path_key: string;
            doc_type: string;
            title: string;
            content_md: string;
            task_slug: string | null;
            git_ref: string | null;
            git_rel_path: string;
            status: string;
            version: number;
          }
        | undefined;
    }
    let normalized = pathKeyOrId;
    try {
      normalized = normalizeDocPathKey(pathKeyOrId);
    } catch {
      // fall back to raw lookup
    }
    return (this.db
      .prepare(`SELECT * FROM docs WHERE path_key = ? AND space_id = ?`)
      .get(normalized, spaceId) ??
      this.db
        .prepare(`SELECT * FROM docs WHERE path_key = ? AND space_id = ?`)
        .get(pathKeyOrId, spaceId)) as
      | {
          id: number;
          path_key: string;
          doc_type: string;
          title: string;
          content_md: string;
          task_slug: string | null;
          git_ref: string | null;
          git_rel_path: string;
          status: string;
          version: number;
        }
      | undefined;
  }

  pinDoc(
    spaceId: number,
    spaceSlug: string,
    pathKeyOrId: string | number,
    pinned: boolean,
    actor: string
  ) {
    const doc = this.findDocByPathOrId(spaceId, pathKeyOrId);
    if (!doc) {
      throw new ServiceError(404, `Doc not found`, "NOT_FOUND");
    }

    this.db
      .prepare(`UPDATE docs SET pinned = ? WHERE id = ?`)
      .run(pinned ? 1 : 0, doc.id);

    this.emitEvent("doc_pinned", {
      space: spaceSlug,
      path_key: doc.path_key,
      pinned,
      actor,
    });
    return this.db.prepare(`SELECT * FROM docs WHERE id = ?`).get(doc.id);
  }

  async deleteDoc(
    spaceId: number,
    spaceSlug: string,
    pathKeyOrId: string | number,
    actor: string
  ) {
    const lookup = this.findDocByPathOrId(spaceId, pathKeyOrId);
    if (!lookup) {
      throw new ServiceError(404, `Doc not found`, "NOT_FOUND");
    }

    return this.withDocLock(spaceId, lookup.path_key, async () => {
      const doc = this.db
        .prepare(`SELECT * FROM docs WHERE id = ? AND space_id = ?`)
        .get(lookup.id, spaceId) as
        | { id: number; path_key: string; git_rel_path: string }
        | undefined;

      if (!doc) {
        throw new ServiceError(404, `Doc not found`, "NOT_FOUND");
      }

      const indexCommit = this.db.transaction((gitRes: GitCommitResult) => {
        this.db.prepare(`DELETE FROM docs WHERE id = ?`).run(doc.id);
        deleteFtsEntry(this.db, spaceId, "doc", doc.id);

        logAudit(this.db, {
          spaceSlug,
          agentName: actor,
          action: "doc.deleted",
          outcome: "ok",
          detail: { path_key: doc.path_key, git_commit: gitRes.commitHash },
        });
        return gitRes;
      });
      const gitRes = await this.git.writeFilesAndCommit(
        spaceSlug,
        [{ relPath: doc.git_rel_path, content: null }],
        actor,
        `docs: delete ${doc.path_key}`,
        indexCommit
      );
      this.emitEvent("doc_deleted", {
        space: spaceSlug,
        path_key: doc.path_key,
        actor,
      });
      return { deleted: true, path_key: doc.path_key, git_commit: gitRes.commitHash };
    });
  }

  async rollbackDoc(
    spaceId: number,
    spaceSlug: string,
    docId: number,
    commitHash: string,
    actor: string
  ) {
    const lookup = this.findDocByPathOrId(spaceId, docId);
    if (!lookup) {
      throw new ServiceError(404, "Doc not found", "NOT_FOUND");
    }

    return this.withDocLock(spaceId, lookup.path_key, async () => {
      const current = this.findDocByPathOrId(spaceId, docId);
      if (!current) throw new ServiceError(404, "Doc not found", "NOT_FOUND");
      if (current.version !== lookup.version) {
        throw new ServiceError(409, "Document changed before rollback. Review its history again.", "VERSION_CONFLICT");
      }
      const raw = await this.git.getFileAtCommit(spaceSlug, commitHash, current.git_rel_path);
      let title = current.title;
      let docType = current.doc_type;
      let body = raw;
      const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);
      if (header) {
        const fields: unknown = YAML.parse(header[1], { maxAliasCount: 0 });
        if (fields && typeof fields === "object") {
          if ("title" in fields && typeof fields.title === "string") title = fields.title;
          if ("doc_type" in fields) docType = docTypeSchema.parse(fields.doc_type);
        }
        // Invert saveDocLocked's single blank separator and final newline exactly.
        body = raw.slice(header[0].length).replace(/^\r?\n/, "").replace(/\n$/, "");
      }
      const clean = this.applyDlp(spaceSlug, actor, "rollback_doc", {
        path_key: current.path_key,
        doc_type: docType,
        title,
        content_md: body,
        task_slug: current.task_slug ?? undefined,
        git_ref: current.git_ref ?? undefined,
        status: current.status,
        expected_version: current.version,
      });
      const saved = await this.saveDocLocked(spaceId, spaceSlug, actor, clean);
      logAudit(this.db, {
        spaceSlug,
        agentName: actor,
        action: "doc.rollback",
        outcome: "ok",
        detail: { path_key: current.path_key, to_commit: commitHash },
      });
      this.emitEvent("doc_rollback", {
        space: spaceSlug,
        path_key: current.path_key,
        to_commit: commitHash,
      });
      return saved;
    });
  }

  getDoc(spaceId: number, pathKey: string) {
    const doc = this.findDocByPathOrId(spaceId, pathKey);
    if (!doc) {
      throw new ServiceError(404, `Doc '${pathKey}' not found`, "NOT_FOUND");
    }
    return doc;
  }

  async createHandoff(
    spaceId: number,
    spaceSlug: string,
    fromAgent: string,
    input: {
      title?: string;
      to_agent: string;
      task_slug?: string;
      git_branch: string;
      git_commit: string;
      pr_url: string;
      done_summary: string;
      verification_status: string;
      key_decisions: string[];
      dead_ends: string[];
      risks: string[];
      next_entry_points: string[];
    }
  ) {
    const clean = this.applyDlp(spaceSlug, fromAgent, "create_handoff", input);
    clean.to_agent = input.to_agent === "any" ? "any" : this.resolveAgentInSpace(spaceId, input.to_agent).name;
    const now = new Date().toISOString();
    const title =
      clean.title ??
      `Handoff from ${fromAgent} (${clean.git_branch}@${clean.git_commit.slice(0, 7)})`;
    const stamp = now.replace(/[:.]/g, "-").slice(0, 23);
    const rand = crypto.randomBytes(3).toString("hex");
    const safeFrom = fromAgent.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "agent";
    const safeTask = clean.task_slug
      ? `_${clean.task_slug.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`
      : "";
    const relPath = `handoffs/${stamp}_${rand}_${safeFrom}${safeTask}.md`;

    const md = [
      "---",
      `title: ${JSON.stringify(title)}`,
      `from_agent: ${fromAgent}`,
      `to_agent: ${clean.to_agent}`,
      `git_branch: ${clean.git_branch}`,
      `git_commit: ${clean.git_commit}`,
      clean.task_slug ? `task_slug: ${clean.task_slug}` : null,
      clean.pr_url ? `pr_url: ${clean.pr_url}` : null,
      `created_at: ${now}`,
      "---",
      "",
      `# ${title}`,
      "",
      "## Done Summary",
      clean.done_summary,
      "",
      "## Verification Status",
      clean.verification_status,
      "",
      "## Key Decisions",
      ...(clean.key_decisions.length ? clean.key_decisions.map((d) => `- ${d}`) : ["- (none)"]),
      "",
      "## Dead Ends / Rejected Approaches",
      ...(clean.dead_ends.length ? clean.dead_ends.map((d) => `- ${d}`) : ["- (none)"]),
      "",
      "## Known Risks & Watchouts",
      ...(clean.risks.length ? clean.risks.map((r) => `- ${r}`) : ["- (none)"]),
      "",
      "## Suggested Next Entry Points",
      ...(clean.next_entry_points.length
        ? clean.next_entry_points.map((n) => `- ${n}`)
        : ["- (none)"]),
      "",
    ]
      .filter((l) => l !== null)
      .join("\n");

    const indexCommit = this.db.transaction((gitRes: GitCommitResult) => {
      // Mark previous active handoffs for the same task as superseded
      if (clean.task_slug) {
        this.db
          .prepare(
            `UPDATE handoffs SET status = 'superseded' WHERE space_id = ? AND task_slug = ? AND status = 'active'`
          )
          .run(spaceId, clean.task_slug);
      }

      const info = this.db
        .prepare(
          `INSERT INTO handoffs (
            space_id, task_slug, title, from_agent, to_agent, git_branch, git_commit, pr_url,
            done_summary, verification_status, key_decisions_json, dead_ends_json, risks_json,
            next_entry_json, repo_commit, git_rel_path, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
        )
        .run(
          spaceId,
          clean.task_slug ?? null,
          title,
          fromAgent,
          clean.to_agent,
          clean.git_branch,
          clean.git_commit,
          clean.pr_url,
          clean.done_summary,
          clean.verification_status,
          JSON.stringify(clean.key_decisions),
          JSON.stringify(clean.dead_ends),
          JSON.stringify(clean.risks),
          JSON.stringify(clean.next_entry_points),
          gitRes.commitHash,
          gitRes.relPath,
          now
        );

      const id = Number(info.lastInsertRowid);
      upsertFtsEntry(
        this.db,
        spaceId,
        "handoff",
        id,
        title,
        [
          clean.done_summary,
          clean.verification_status,
          ...clean.key_decisions,
          ...clean.dead_ends,
          ...clean.risks,
          ...clean.next_entry_points,
        ].join("\n")
      );
      return this.formatHandoffRow(
        this.db.prepare(`SELECT * FROM handoffs WHERE id = ?`).get(id) as Record<string, unknown>
      );
    });
    const saved = await this.git.writeFilesAndCommit(
      spaceSlug,
      [{ relPath, content: md }, { relPath: "handoffs/LATEST.md", content: md }],
      fromAgent,
      `handoff: ${title}`,
      indexCommit
    );
    this.emitEvent("handoff_created", { space: spaceSlug, id: saved.id, from_agent: fromAgent, title });
    return saved;
  }

  formatHandoffRow(row: Record<string, unknown>) {
    return {
      ...row,
      id: Number(row.id),
      key_decisions: JSON.parse(String(row.key_decisions_json ?? "[]")),
      dead_ends: JSON.parse(String(row.dead_ends_json ?? "[]")),
      risks: JSON.parse(String(row.risks_json ?? "[]")),
      next_entry_points: JSON.parse(String(row.next_entry_json ?? "[]")),
      key_decisions_json: undefined,
      dead_ends_json: undefined,
      risks_json: undefined,
      next_entry_json: undefined,
    };
  }

  getLatestHandoff(
    spaceId: number,
    options?: { task_slug?: string; include_acked?: boolean }
  ) {
    const clauses = [`space_id = ?`, `status != 'archived'`];
    const params: unknown[] = [spaceId];
    if (options?.task_slug) {
      clauses.push(`task_slug = ?`);
      params.push(options.task_slug);
    }
    if (options?.include_acked === false) {
      clauses.push(`acked_at IS NULL`);
    }
    const row = this.db
      .prepare(
        `SELECT * FROM handoffs WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT 1`
      )
      .get(...params) as Record<string, unknown> | undefined;

    return row ? this.formatHandoffRow(row) : null;
  }

  listHandoffs(spaceId: number, limit = 25) {
    const rows = this.db
      .prepare(`SELECT * FROM handoffs WHERE space_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(spaceId, Math.min(Math.max(limit, 1), 100)) as Record<string, unknown>[];
    return rows.map((r) => this.formatHandoffRow(r));
  }

  ackHandoff(spaceId: number, spaceSlug: string, handoffId: number, actor: string) {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE handoffs SET acked_by = ?, acked_at = ? WHERE id = ? AND space_id = ?`
      )
      .run(actor, now, handoffId, spaceId);
    if (res.changes === 0) {
      throw new ServiceError(404, `Handoff #${handoffId} not found`, "NOT_FOUND");
    }
    this.emitEvent("handoff_acked", { space: spaceSlug, id: handoffId, actor });
    const row = this.db
      .prepare(`SELECT * FROM handoffs WHERE id = ?`)
      .get(handoffId) as Record<string, unknown>;
    return this.formatHandoffRow(row);
  }

  listMessages(spaceId: number) {
    return this.db.prepare(`SELECT ${messageColumns} ${messageJoins}
      WHERE m.space_id = ? ORDER BY m.created_at DESC LIMIT 100`).all(spaceId);
  }

  sendMessage(
    spaceId: number,
    spaceSlug: string,
    senderRef: string,
    input: {
      to_agent: string;
      kind: string;
      subject: string;
      body_md: string;
      thread_id?: string;
      task_slug?: string;
      git_commit?: string;
    }
  ) {
    const sender = senderRef === "admin" ? { name: "admin", agent_uid: "admin" }
      : this.resolveAgentInSpace(spaceId, senderRef);
    const recipient = input.to_agent === "all" ? { name: "all", agent_uid: null }
      : this.resolveAgentInSpace(spaceId, input.to_agent);
    const clean = this.applyDlp(spaceSlug, sender.name, "send_message", input);
    const now = new Date().toISOString();
    const threadId = clean.thread_id || `thr_${crypto.randomBytes(6).toString("hex")}`;

    const info = this.db
      .prepare(
        `INSERT INTO messages (space_id, thread_id, from_agent, from_agent_uid, to_agent, to_agent_uid, kind, subject, body_md, task_slug, git_commit, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?)`
      )
      .run(
        spaceId,
        threadId,
        sender.name,
        sender.agent_uid,
        recipient.name,
        recipient.agent_uid,
        clean.kind,
        clean.subject,
        clean.body_md,
        clean.task_slug ?? null,
        clean.git_commit ?? null,
        now
      );

    const id = Number(info.lastInsertRowid);
    upsertFtsEntry(this.db, spaceId, "message", id, clean.subject, clean.body_md);
    this.emitEvent("message_sent", {
      space: spaceSlug,
      id,
      thread_id: threadId,
      from_agent: sender.name,
      from_agent_uid: sender.agent_uid,
      to_agent: recipient.name,
      to_agent_uid: recipient.agent_uid,
    });
    return this.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id);
  }

  checkInbox(
    spaceId: number,
    viewerRef: string,
    options?: { unread_only?: boolean; thread_id?: string; mark_read?: boolean }
  ) {
    const { agent_uid: viewerUid } = this.resolveAgentInSpace(spaceId, viewerRef);
    const clauses = [`m.space_id = ?`];
    const params: unknown[] = [viewerUid, spaceId];
    if (options?.thread_id) {
      clauses.push(`m.thread_id = ?`);
      params.push(options.thread_id);
      clauses.push(`(m.to_agent_uid = ? OR m.to_agent = 'all' OR m.from_agent_uid = ?)`);
      params.push(viewerUid, viewerUid);
    } else {
      clauses.push(`(m.to_agent_uid = ? OR m.to_agent = 'all')`);
      params.push(viewerUid);
    }
    if (options?.unread_only) {
      clauses.push(`mr.message_id IS NULL`);
      clauses.push(`(m.to_agent = 'all' OR m.status = 'unread')`);
    }

    const rawRows = this.db
      .prepare(
        `SELECT ${messageColumns}, mr.read_at AS viewer_read_at
         ${messageJoins}
         LEFT JOIN message_reads mr ON mr.message_id = m.id AND mr.agent_uid = ?
         WHERE ${clauses.join(" AND ")}
         ORDER BY m.created_at DESC LIMIT 40`
      )
      .all(...params) as Array<{
      id: number;
      to_agent: string;
      to_agent_uid: string | null;
      status: string;
      read_at: string | null;
      viewer_read_at: string | null;
    }>;

    const shouldMarkRead =
      Boolean(options?.mark_read) && rawRows.length > 0 && !this.isEmergencyReadOnly();
    const now = new Date().toISOString();

    if (shouldMarkRead) {
      const insertRead = this.db.prepare(
        `INSERT OR IGNORE INTO message_reads (message_id, agent_uid, read_at) VALUES (?, ?, ?)`
      );
      const updateDirect = this.db.prepare(
        `UPDATE messages SET status = 'read', read_at = ? WHERE id = ? AND to_agent != 'all' AND status = 'unread'`
      );
      const markTx = this.db.transaction(() => {
        for (const r of rawRows) {
          if (r.to_agent_uid === viewerUid || r.to_agent === "all") {
            insertRead.run(r.id, viewerUid, now);
            updateDirect.run(now, r.id);
          }
        }
      });
      markTx();
    }

    return rawRows.map(({ viewer_read_at, ...rest }) => {
      const effectiveRead =
        Boolean(viewer_read_at) ||
        (rest.to_agent !== "all" && rest.status === "read") ||
        (shouldMarkRead && (rest.to_agent_uid === viewerUid || rest.to_agent === "all"));
      return {
        ...rest,
        status: effectiveRead ? "read" : "unread",
        read_at: viewer_read_at ?? rest.read_at ?? (effectiveRead && shouldMarkRead ? now : null),
      };
    });
  }

  claimLease(
    spaceId: number,
    spaceSlug: string,
    viewerRef: string,
    toolType: string,
    input: {
      resource_patterns: string[];
      ttl_minutes: number;
      task_slug?: string;
      note: string;
    }
  ) {
    const { agent_uid: agentUid, name: agentName } = this.resolveAgentInSpace(spaceId, viewerRef);
    const clean = this.applyDlp(spaceSlug, agentName, "claim_lease", input);
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(
      now.getTime() + clean.ttl_minutes * 60 * 1000
    ).toISOString();

    const activeOthers = this.db
      .prepare(
        `SELECT id, agent_uid, agent_name, resource_pattern, task_slug, note, expires_at
         FROM leases WHERE space_id = ? AND expires_at > ? AND agent_uid != ?`
      )
      .all(spaceId, nowIso, agentUid) as Array<{
      agent_uid: string;
      id: number;
      agent_name: string;
      resource_pattern: string;
      task_slug: string | null;
      note: string;
      expires_at: string;
    }>;

    const conflicts: Array<{
      requested: string;
      held_by: string;
      held_by_uid: string;
      held_pattern: string;
      expires_at: string;
      note: string;
    }> = [];

    const created: unknown[] = [];
    const insertStmt = this.db.prepare(
      `INSERT INTO leases (space_id, agent_uid, agent_name, tool_type, resource_pattern, task_slug, note, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const pattern of clean.resource_patterns) {
      for (const other of activeOthers) {
        if (patternsOverlap(pattern, other.resource_pattern)) {
          conflicts.push({
            requested: pattern,
            held_by: other.agent_name,
            held_by_uid: other.agent_uid,
            held_pattern: other.resource_pattern,
            expires_at: other.expires_at,
            note: other.note,
          });
        }
      }
      const info = insertStmt.run(
        spaceId,
        agentUid,
        agentName,
        toolType,
        pattern,
        clean.task_slug ?? null,
        clean.note,
        nowIso,
        expiresIso
      );
      created.push({
        id: Number(info.lastInsertRowid),
        agent_uid: agentUid,
        agent_name: agentName,
        resource_pattern: pattern,
        expires_at: expiresIso,
      });
    }

    this.emitEvent("lease_claimed", {
      space: spaceSlug,
      agent: agentName,
      patterns: clean.resource_patterns,
      conflicts: conflicts.length,
    });

    return {
      leases: created,
      advisory_conflicts: conflicts,
      warning:
        conflicts.length > 0
          ? "Overlap detected with teammate/peer active lease(s). Coordinate before modifying these files."
          : null,
    };
  }

  releaseLease(
    spaceId: number,
    spaceSlug: string,
    viewerRef: string,
    options: { lease_id?: number; release_all_mine?: boolean; force_admin?: boolean }
  ) {
    const viewer = options.force_admin ? { name: "admin", agent_uid: "admin" }
      : this.resolveAgentInSpace(spaceId, viewerRef);
    let changes = 0;
    if (options.lease_id !== undefined) {
      if (options.force_admin) {
        changes = this.db
          .prepare(`DELETE FROM leases WHERE id = ? AND space_id = ?`)
          .run(options.lease_id, spaceId).changes;
      } else {
        changes = this.db
          .prepare(`DELETE FROM leases WHERE id = ? AND space_id = ? AND agent_uid = ?`)
          .run(options.lease_id, spaceId, viewer.agent_uid).changes;
      }
    } else if (options.release_all_mine) {
      changes = this.db
        .prepare(`DELETE FROM leases WHERE space_id = ? AND agent_uid = ?`)
        .run(spaceId, viewer.agent_uid).changes;
    }
    this.emitEvent("lease_released", { space: spaceSlug, agent: viewer.name, released: changes });
    return { released_count: changes };
  }

  private releasePeerCircuit(
    spaceSlug: string,
    caller: PeerIdentity,
    recipient: PeerIdentity,
    status: "answered" | "denied" | "timeout" | "offline" | "error",
    actorKind: "human_admin" | "agent" = "agent"
  ): void {
    const cbOutcome = this.circuitBreaker.releaseAndRecordOutcome(
      spaceSlug,
      caller,
      recipient,
      status,
      actorKind
    );
    if (cbOutcome.trippedNow) {
      logAudit(this.db, {
        spaceSlug,
        agentName: caller.name,
        action: "circuit_breaker.tripped",
        outcome: "denied",
        detail: { reason: cbOutcome.reason, target_agent: recipient.name },
      });
      this.emitEvent("circuit_breaker_tripped", {
        space: spaceSlug,
        agent: caller.name,
        reason: cbOutcome.reason,
      });
    }
  }

  private verifyPeerParticipantsAuthorized(
    spaceId: number,
    spaceSlug: string,
    caller: PeerIdentity,
    recipient: PeerIdentity,
    actorKind: "human_admin" | "agent",
    requesterTokenGen?: number,
    targetTokenGen?: number
  ): { ok: true; canMail: boolean; requesterGen?: number; targetGen: number; targetAutoApprovePeer: boolean } |
     { ok: false; message: string; code: string } {
    if (this.isEmergencyReadOnly()) {
      return { ok: false, message: "Emergency Read-Only Fuse active.", code: "EMERGENCY_READ_ONLY" };
    }
    const participant = this.db.prepare<[string, number], {
      name: string;
      token_generation: number;
      permissions_json: string;
      auto_approve_peer: number;
    }>(`SELECT a.name, a.token_generation, sb.permissions_json, sb.auto_approve_peer
        FROM agents a JOIN space_bindings sb ON sb.agent_id = a.id
        WHERE a.agent_uid = ? AND sb.space_id = ? AND a.revoked_at IS NULL AND sb.enabled = 1`);
    let canMail = actorKind === "human_admin";
    let requesterGen: number | undefined;
    if (actorKind === "agent") {
      const requester = participant.get(caller.agent_uid, spaceId);
      if (!requester || (requesterTokenGen !== undefined && requester.token_generation !== requesterTokenGen)) {
        return { ok: false, message: `Requester '${caller.name}' is no longer authorized.`, code: "FORBIDDEN" };
      }
      caller.name = requester.name;
      requesterGen = requester.token_generation;
      const perms = JSON.parse(requester.permissions_json) as BindingPermissions;
      if (!perms.ask_peer) {
        return { ok: false, message: `Requester '${caller.name}' lost ask_peer permission.`, code: "FORBIDDEN" };
      }
      canMail = perms.mail === true;
    }

    const target = participant.get(recipient.agent_uid, spaceId);
    if (!target || (targetTokenGen !== undefined && target.token_generation !== targetTokenGen)) {
      return {
        ok: false,
        message: `Target agent '${recipient.name}' is not bound to workspace '${spaceSlug}'.`,
        code: "TARGET_NOT_BOUND",
      };
    }
    recipient.name = target.name;
    if (!(JSON.parse(target.permissions_json) as BindingPermissions).accept_peer) {
      return {
        ok: false,
        message: `Target agent '${recipient.name}' does not allow incoming peer queries in '${spaceSlug}'.`,
        code: "TARGET_DENIES_PEER",
      };
    }
    return {
      ok: true,
      canMail,
      requesterGen,
      targetGen: target.token_generation,
      targetAutoApprovePeer: Boolean(target.auto_approve_peer),
    };
  }

  async askPeerAgent(
    spaceId: number,
    spaceSlug: string,
    senderRef: string,
    input: {
      target_agent: string;
      question: string;
      context_hint: string;
      timeout_seconds: number;
    },
    actorKind: "human_admin" | "agent" = "agent",
    requesterTokenGen?: number
  ) {
    const caller = actorKind === "human_admin" ? { name: "admin", agent_uid: "human_admin" }
      : this.resolveAgentInSpace(spaceId, senderRef);
    const recipient = this.resolveAgentInSpace(spaceId, input.target_agent);
    if (recipient.agent_uid === caller.agent_uid) {
      throw new ServiceError(400, "Cannot query yourself", "INVALID_TARGET");
    }

    const initial = this.verifyPeerParticipantsAuthorized(
      spaceId, spaceSlug, caller, recipient, actorKind, requesterTokenGen
    );
    if (!initial.ok) {
      throw new ServiceError(initial.code === "EMERGENCY_READ_ONLY" ? 423 : 403, initial.message, initial.code);
    }
    const reauthorize = () => this.verifyPeerParticipantsAuthorized(
      spaceId, spaceSlug, caller, recipient, actorKind, initial.requesterGen, initial.targetGen
    );

    const clean = this.applyDlp(spaceSlug, caller.name, "ask_peer_agent", input);

    // Circuit Breaker check (anti-recursion, concurrency=1, rate limit, cooldown)
    const gate = this.circuitBreaker.checkAndAcquire(
      spaceSlug,
      caller,
      recipient,
      actorKind
    );
    if (!gate.ok) {
      logAudit(this.db, {
        spaceSlug,
        agentName: caller.name,
        action: gate.trippedNow ? "circuit_breaker.tripped" : "circuit_breaker.blocked",
        outcome: "denied",
        detail: { code: gate.code, reason: gate.reason, target_agent: recipient.name },
      });
      if (gate.trippedNow) {
        this.emitEvent("circuit_breaker_tripped", {
          space: spaceSlug,
          agent: caller.name,
          reason: gate.reason,
        });
      }
      throw new ServiceError(429, gate.reason, gate.code);
    }

    const queryId = `pq_${crypto.randomBytes(8).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const startedMs = Date.now();
    let preApproved = actorKind === "human_admin";

    const onlineResponder = this.responderHub.getOnlineResponder(
      spaceSlug,
      recipient.agent_uid
    );

    const needsApproval = !preApproved && onlineResponder && onlineResponder.mode !== "off" &&
      onlineResponder.replyMode === "web_approve";
    if (
      needsApproval &&
      (initial.targetAutoApprovePeer ||
        matchesRequesterPattern(caller.name, onlineResponder.autoApproveRequesters, caller.agent_uid))
    ) {
      preApproved = true;
    }
    const awaitingApproval = needsApproval && !preApproved;
    this.db.prepare(
      `INSERT INTO peer_queries (
        id, space_id, from_agent, from_agent_uid, target_agent, target_agent_uid, question, context_hint, status,
        answer_md, files_read_json, redacted_count, error_message, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '[]', 0, NULL, ?, NULL)`
    ).run(queryId, spaceId, caller.name, caller.agent_uid, recipient.name, recipient.agent_uid,
      clean.question, clean.context_hint,
      awaitingApproval ? "awaiting_approval" : "pending", createdAt);

    if (awaitingApproval) {
      this.emitEvent("peer_query_approval_needed", {
        query_id: queryId,
        space: spaceSlug,
        from_agent: caller.name,
        from_agent_uid: caller.agent_uid,
        target_agent: recipient.name,
        target_agent_uid: recipient.agent_uid,
        question: clean.question,
        context_hint: clean.context_hint,
        created_at: createdAt,
      });

      const base = this.publicBaseUrl.replace(/\/+$/, "");
      const approveUrl = `${base}/#/space/${spaceSlug}/comms`;
      this.responderHub.sendApprovalNotify(spaceSlug, recipient.agent_uid, {
        query_id: queryId,
        space: spaceSlug,
        from_agent: caller.name,
        from_agent_uid: caller.agent_uid,
        question: clean.question,
        approve_url: approveUrl,
      });

      const waitSeconds = Math.min(Math.max(clean.timeout_seconds, 1), 180);
      let approvalTimedOut = false;
      const approvalOutcome = await new Promise<"approved" | "denied" | "offline">((resolve) => {
        const timer = setTimeout(() => {
          approvalTimedOut = true;
          this.pendingApprovals.delete(queryId);
          resolve("denied");
        }, waitSeconds * 1000);

        this.pendingApprovals.set(queryId, {
          spaceSlug,
          fromAgentUid: caller.agent_uid,
          targetAgentUid: recipient.agent_uid,
          timer,
          resolve: (outcome) => {
            clearTimeout(timer);
            this.pendingApprovals.delete(queryId);
            resolve(outcome);
          },
        });
      });

      // Refresh aliases by UID even on rejection, which can itself trip the caller's breaker.
      const reauth = reauthorize();
      if (approvalOutcome !== "approved") {
        const completedAt = new Date().toISOString();
        const finalStatus =
          approvalOutcome === "offline"
            ? "offline"
            : approvalTimedOut
              ? "timeout"
              : "denied";
        const errorMessage =
          approvalOutcome === "offline"
            ? `Target responder '${recipient.name}' disconnected before approval.`
            : approvalTimedOut
              ? "Approval timed out in Web Console"
              : "Rejected in Web Console";

        this.db
          .prepare(
            `UPDATE peer_queries
             SET status = ?, error_message = ?, completed_at = ?
             WHERE id = ?`
          )
          .run(finalStatus, errorMessage, completedAt, queryId);

        logAudit(this.db, {
          spaceSlug,
          agentName: caller.name,
          action:
            approvalOutcome === "offline"
              ? "peer_query.responder_offline"
              : approvalTimedOut
                ? "peer_query.approval_timeout"
                : "peer_query.rejected",
          outcome: "denied",
          detail: { query_id: queryId, target_agent: recipient.name },
        });

        this.releasePeerCircuit(
          spaceSlug,
          caller,
          recipient,
          finalStatus,
          actorKind
        );

        this.emitEvent("peer_query_completed", {
          space: spaceSlug,
          query_id: queryId,
          from_agent: caller.name,
          from_agent_uid: caller.agent_uid,
          target_agent: recipient.name,
          target_agent_uid: recipient.agent_uid,
          status: finalStatus,
        });

        return {
          query_id: queryId,
          status: finalStatus,
          target_agent: recipient.name,
          target_agent_uid: recipient.agent_uid,
          answer: null,
          files_read: [],
          redacted_count: 0,
          fallback_inbox_message_id: null,
          error_message: errorMessage,
        };
      }

      if (!reauth.ok) {
        const completedAt = new Date().toISOString();
        this.db
          .prepare(
            `UPDATE peer_queries SET status = 'denied', error_message = ?, completed_at = ? WHERE id = ?`
          )
          .run(reauth.message, completedAt, queryId);
        this.releasePeerCircuit(
          spaceSlug,
          caller,
          recipient,
          "denied",
          actorKind
        );
        return {
          query_id: queryId,
          status: "denied" as const,
          target_agent: recipient.name,
          target_agent_uid: recipient.agent_uid,
          answer: null,
          files_read: [],
          redacted_count: 0,
          fallback_inbox_message_id: null,
          error_message: reauth.message,
        };
      }

      this.db
        .prepare(`UPDATE peer_queries SET status = 'pending' WHERE id = ?`)
        .run(queryId);

      logAudit(this.db, {
        spaceSlug,
        agentName: caller.name,
        action: "peer_query.approved",
        outcome: "ok",
        detail: { query_id: queryId, target_agent: recipient.name },
      });

      this.emitEvent("peer_query_approved", {
        query_id: queryId,
        space: spaceSlug,
        from_agent: caller.name,
        from_agent_uid: caller.agent_uid,
        target_agent: recipient.name,
        target_agent_uid: recipient.agent_uid,
      });

      preApproved = true;
    }

    const elapsedSec = Math.floor((Date.now() - startedMs) / 1000);
    const remainingDispatchSec = Math.max(15, clean.timeout_seconds - elapsedSec);

    const sanitizeErrorMsg = (raw?: string | null): string | null => {
      if (!raw) return null;
      const { customRules } = this.getDlpConfig();
      return scanAndSanitizeText(String(raw), customRules).sanitized.slice(0, 1000);
    };

    const persistQueryError = (errMsg: string, filesRead: string[] = [], redacted = 0) => {
      const safeErr = sanitizeErrorMsg(errMsg) ?? "Peer query error";
      const completedAt = new Date().toISOString();
      this.db.prepare(
        `UPDATE peer_queries
         SET status = 'error', files_read_json = ?, redacted_count = ?, error_message = ?, completed_at = ?
         WHERE id = ?`
      ).run(JSON.stringify(filesRead), redacted, safeErr, completedAt, queryId);
    };

    let dispatchRes: Awaited<ReturnType<ResponderHub["dispatchQuery"]>>;
    try {
      dispatchRes = await this.responderHub.dispatchQuery({
        queryId,
        spaceSlug,
        fromAgent: caller.name,
        fromAgentUid: caller.agent_uid,
        actorKind,
        targetAgent: recipient.name,
        targetAgentUid: recipient.agent_uid,
        question: clean.question,
        contextHint: clean.context_hint,
        timeoutSeconds: remainingDispatchSec,
        preApproved,
      });
    } catch (err) {
      persistQueryError(err instanceof Error ? err.message : String(err));
      this.releasePeerCircuit(spaceSlug, caller, recipient, "error", actorKind);
      throw err;
    }

    // Never persist or release a result across a credential or permission change.
    const authorization = reauthorize();
    if (!authorization.ok) {
      dispatchRes = {
        queryId, status: "denied", answer_md: "", files_read: [], redacted_count: 0,
        error_message: authorization.message,
      };
    }

    this.releasePeerCircuit(
      spaceSlug,
      caller,
      recipient,
      dispatchRes.status,
      actorKind
    );

    const safeDispatchError = sanitizeErrorMsg(dispatchRes.error_message);

    // Sanitize answer with server DLP too before storing/returning
    let finalAnswer = dispatchRes.answer_md;
    if (finalAnswer) {
      try {
        const scanned = this.applyDlp(spaceSlug, recipient.name, "peer_query_answer", {
          answer_md: finalAnswer,
        });
        finalAnswer = scanned.answer_md;
      } catch (err) {
        persistQueryError(
          err instanceof Error ? err.message : String(err),
          dispatchRes.files_read,
          dispatchRes.redacted_count
        );
        throw err;
      }
    }

    const completedAt = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE peer_queries
         SET status = ?, answer_md = ?, files_read_json = ?, redacted_count = ?, error_message = ?, completed_at = ?
         WHERE id = ?`
      )
      .run(
        dispatchRes.status,
        finalAnswer,
        JSON.stringify(dispatchRes.files_read),
        dispatchRes.redacted_count,
        safeDispatchError,
        completedAt,
        dispatchRes.queryId
      );

    // An offline reply may fall back to the inbox only with current mail permission.
    let fallbackMessageId: number | null = null;
    if (dispatchRes.status === "offline" && authorization.ok && authorization.canMail) {
      const msg = this.sendMessage(spaceId, spaceSlug, actorKind === "human_admin" ? "admin" : caller.agent_uid, {
        to_agent: recipient.agent_uid,
        kind: "question",
        subject: `[Offline Peer Ask] ${clean.question.slice(0, 80)}`,
        body_md: `${clean.question}${clean.context_hint ? `\n\n---\nContext:\n${clean.context_hint}` : ""}`,
      }) as { id: number };
      fallbackMessageId = msg.id;
    }

    this.emitEvent("peer_query_completed", {
      space: spaceSlug,
      query_id: dispatchRes.queryId,
      from_agent: caller.name,
      from_agent_uid: caller.agent_uid,
      target_agent: recipient.name,
      target_agent_uid: recipient.agent_uid,
      status: dispatchRes.status,
    });

    return {
      query_id: dispatchRes.queryId,
      status: dispatchRes.status,
      target_agent: recipient.name,
      target_agent_uid: recipient.agent_uid,
      answer: finalAnswer
        ? wrapUntrustedContent(recipient.name, finalAnswer)
        : null,
      files_read: dispatchRes.files_read,
      redacted_count: dispatchRes.redacted_count,
      fallback_inbox_message_id: fallbackMessageId,
      error_message: safeDispatchError ?? null,
    };
  }
}
