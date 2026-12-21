import crypto from "node:crypto";
import type http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  responderInboundMessageSchema,
  type BindingPermissions,
  type ServerOutboundMessage,
  type ServerPeerQueryNotify,
  type SkillVersionManifest,
} from "@tachikoma/shared";
import { sha256Hex } from "./crypto.js";
import { logAudit, type DbInstance } from "./db.js";

export interface OnlineResponder {
  agentId: number;
  agentUid: string;
  tokenGeneration: number;
  agentName: string;
  displayName: string;
  spaceSlug: string;
  mode: "off" | "read_only" | "propose_only";
  replyMode: "web_approve" | "manual_approve" | "auto_reply";
  autoApproveRequesters: string[];
  backend: string;
  machine: string;
  version: string;
  bundleSha256: string;
  connectedAt: string;
  lastHeartbeatAt: string;
  ws: WebSocket;
}

interface PendingQuery {
  spaceSlug: string;
  fromAgentUid: string;
  targetAgentUid: string;
  ws: WebSocket;
  connKey: string;
  resolve: (result: {
    status: "answered" | "denied" | "error" | "offline" | "timeout";
    answer_md: string;
    files_read: string[];
    redacted_count: number;
    error_message?: string;
  }) => void;
  timer: NodeJS.Timeout;
}

export class ResponderHub {
  private readonly wss: WebSocketServer;
  private readonly connections = new Map<string, OnlineResponder>();
  private readonly pending = new Map<string, PendingQuery>();
  private readonly lastConnectedAudit = new Map<string, { atMs: number; signature: string }>();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(
    private readonly db: DbInstance,
    private readonly onEvent: (type: string, payload: Record<string, unknown>) => void,
    private readonly onResponderOffline?: (spaceSlug: string, agentUid: string) => void,
    private readonly getSkillManifest?: () => SkillVersionManifest | null
  ) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
    this.wss.on("error", () => {
      // Prevent unhandled server-level WS errors from crashing Node
    });
    this.wss.on("connection", (ws, req) => this.handleConnection(ws, req));

    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, conn] of this.connections.entries()) {
        if (conn.ws.readyState !== WebSocket.OPEN) {
          this.evictConnection(key, conn, "Socket closed");
          continue;
        }
        const lastHb = Date.parse(conn.lastHeartbeatAt);
        if (Number.isFinite(lastHb) && now - lastHb > 75_000) {
          this.evictConnection(key, conn, "Heartbeat timeout");
          continue;
        }
        if (!this.isConnectionStillAuthorized(conn)) {
          this.evictConnection(key, conn, "Authorization revoked");
          continue;
        }
        const msg: ServerOutboundMessage = { type: "ping", ts: now };
        try {
          conn.ws.send(JSON.stringify(msg));
        } catch {
          this.evictConnection(key, conn, "Ping send failed");
        }
      }
    }, 25000);
    this.heartbeatTimer.unref();
  }

  private isConnectionStillAuthorized(conn: OnlineResponder): boolean {
    const row = this.db
      .prepare(
        `SELECT a.revoked_at, a.token_generation, sb.enabled, sb.permissions_json
         FROM agents a
         JOIN space_bindings sb ON sb.agent_id = a.id
         JOIN spaces s ON s.id = sb.space_id
         WHERE a.id = ? AND s.slug = ?`
      )
      .get(conn.agentId, conn.spaceSlug) as
      | { token_generation: number; revoked_at: string | null; enabled: number; permissions_json: string }
      | undefined;
    if (!row || row.revoked_at || row.token_generation !== conn.tokenGeneration || !row.enabled) return false;
    try {
      const perms = JSON.parse(row.permissions_json) as BindingPermissions;
      return Boolean(perms.accept_peer);
    } catch {
      return false;
    }
  }

  cancelInFlightQueriesForAgent(
    agentUid?: string,
    spaceSlug?: string,
    reason = "Peer query authorization withdrawn"
  ): void {
    for (const [queryId, waiter] of this.pending) {
      if (spaceSlug && waiter.spaceSlug !== spaceSlug) continue;
      if (agentUid && waiter.fromAgentUid !== agentUid && waiter.targetAgentUid !== agentUid) continue;
      clearTimeout(waiter.timer);
      this.pending.delete(queryId);
      waiter.resolve({
        status: "denied",
        answer_md: "",
        files_read: [],
        redacted_count: 0,
        error_message: reason,
      });
    }
  }

  private failPendingForSocket(ws: WebSocket, reason: string): void {
    for (const [queryId, waiter] of this.pending.entries()) {
      if (waiter.ws === ws) {
        clearTimeout(waiter.timer);
        this.pending.delete(queryId);
        waiter.resolve({
          status: "offline",
          answer_md: "",
          files_read: [],
          redacted_count: 0,
          error_message: reason,
        });
      }
    }
  }

  private evictConnection(key: string, conn: OnlineResponder, reason: string): void {
    const cur = this.connections.get(key);
    if (cur && cur.ws === conn.ws) {
      this.connections.delete(key);
      this.onResponderOffline?.(conn.spaceSlug, conn.agentUid);
      this.onEvent("responder_status", {
        space: conn.spaceSlug,
        agent: conn.agentName,
        agent_uid: conn.agentUid,
        online: false,
      });
    }
    this.failPendingForSocket(conn.ws, reason);
    try {
      if (
        conn.ws.readyState === WebSocket.OPEN ||
        conn.ws.readyState === WebSocket.CONNECTING
      ) {
        conn.ws.close(4403, reason.slice(0, 120));
      }
    } catch {
      // ignore close errors
    }
  }

  updateAgentIdentity(agentUid: string, nextName: string, nextDisplayName: string, nextMachine: string): void {
    for (const conn of this.connections.values()) {
      if (conn.agentUid !== agentUid) continue;
      conn.agentName = nextName;
      conn.displayName = nextDisplayName;
      conn.machine = nextMachine;
    }
  }

  disconnectAgent(agentUid: string, reason = "Agent credentials revoked or rotated"): number {
    let count = 0;
    for (const key of [...this.lastConnectedAudit.keys()]) {
      if (key.endsWith(`::${agentUid}`)) {
        this.lastConnectedAudit.delete(key);
      }
    }
    for (const [key, conn] of [...this.connections.entries()]) {
      if (conn.agentUid === agentUid) {
        this.evictConnection(key, conn, reason);
        count++;
      }
    }
    return count;
  }

  disconnectSpaceAgent(
    spaceSlug: string,
    agentUid: string,
    reason = "Space binding updated"
  ): boolean {
    const key = this.connKey(spaceSlug, agentUid);
    this.lastConnectedAudit.delete(key);
    const conn = this.connections.get(key);
    if (!conn) return false;
    this.evictConnection(key, conn, reason);
    return true;
  }

  disconnectSpace(spaceSlug: string, reason = "Workspace deleted"): number {
    let count = 0;
    for (const key of [...this.lastConnectedAudit.keys()]) {
      if (key.startsWith(`${spaceSlug}::`)) {
        this.lastConnectedAudit.delete(key);
      }
    }
    for (const [key, conn] of [...this.connections.entries()]) {
      if (conn.spaceSlug === spaceSlug) {
        this.evictConnection(key, conn, reason);
        count++;
      }
    }
    return count;
  }

  attachUpgrade(server: http.Server): void {
    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/ws/responder") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit("connection", ws, req);
      });
    });
  }

  private connKey(spaceSlug: string, agentUid: string): string {
    return `${spaceSlug}::${agentUid}`;
  }

  private handleConnection(ws: WebSocket, req: http.IncomingMessage): void {
    ws.on("error", () => {
      try {
        ws.terminate();
      } catch {
        // ignore socket error cleanup
      }
    });

    const authHeader = req.headers["authorization"] ?? "";
    const rawToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!rawToken) {
      ws.close(4401, "Missing Bearer token");
      return;
    }

    const tokenHash = sha256Hex(rawToken);
    const agent = this.db
      .prepare(
        `SELECT id, agent_uid, token_generation, revoked_at FROM agents WHERE token_hash = ?`
      )
      .get(tokenHash) as
      | {
          id: number;
          agent_uid: string;
          token_generation: number;
          revoked_at: string | null;
        }
      | undefined;

    if (!agent || agent.revoked_at) {
      ws.close(4401, "Invalid or revoked agent token");
      return;
    }

    let boundKey: string | null = null;
    const helloTimer = setTimeout(() => {
      if (!boundKey && ws.readyState === WebSocket.OPEN) {
        ws.close(4408, "Hello handshake timeout");
      }
    }, 10_000);
    helloTimer.unref();

    ws.on("message", (raw) => {
      try {
        const parsed = responderInboundMessageSchema.safeParse(
          JSON.parse(raw.toString("utf8"))
        );
        if (!parsed.success) return;
        const msg = parsed.data;

        if (msg.type === "hello") {
          if (boundKey) {
            if (boundKey === this.connKey(msg.space, agent.agent_uid)) {
              const existing = this.connections.get(boundKey);
              if (existing && existing.ws === ws) {
                if (!this.isConnectionStillAuthorized(existing)) {
                  this.evictConnection(boundKey, existing, "Authorization revoked");
                  return;
                }
                existing.mode = msg.mode;
                existing.replyMode = msg.reply_mode;
                existing.autoApproveRequesters = msg.auto_approve_requesters ?? [];
                existing.backend = msg.backend;
                if (msg.version) existing.version = msg.version;
                if (msg.bundle_sha256) existing.bundleSha256 = msg.bundle_sha256.toLowerCase();
                existing.lastHeartbeatAt = new Date().toISOString();
                this.onEvent("responder_status", {
                  space: existing.spaceSlug,
                  agent: existing.agentName,
                  agent_uid: existing.agentUid,
                  online: true,
                  mode: existing.mode,
                  reply_mode: existing.replyMode,
                });
              }
            }
            return;
          }
          const row = this.db
            .prepare(
              `SELECT sb.enabled, sb.permissions_json, s.slug, a.name, a.display_name, a.machine_label
               FROM space_bindings sb
               JOIN spaces s ON s.id = sb.space_id
               JOIN agents a ON a.id = sb.agent_id
               WHERE sb.agent_id = ? AND s.slug = ? AND a.token_generation = ? AND a.revoked_at IS NULL`
            )
            .get(agent.id, msg.space, agent.token_generation) as
            | { enabled: number; permissions_json: string; slug: string; name: string; display_name: string; machine_label: string }
            | undefined;

          if (!row || !row.enabled) {
            ws.close(4403, "Agent is not bound to this space");
            return;
          }
          const perms = JSON.parse(row.permissions_json) as BindingPermissions;
          if (!perms.accept_peer) {
            ws.close(4403, "Binding lacks accept_peer permission");
            return;
          }

          clearTimeout(helloTimer);
          boundKey = this.connKey(msg.space, agent.agent_uid);
          const prev = this.connections.get(boundKey);
          if (prev && prev.ws !== ws) {
            this.failPendingForSocket(prev.ws, "Responder connection replaced");
            try {
              prev.ws.close(4000, "Replaced by newer connection");
            } catch {
              // ignore
            }
          }

          const now = new Date().toISOString();
          const hubSkill = this.getSkillManifest?.() ?? null;
          this.connections.set(boundKey, {
            agentId: agent.id,
            agentUid: agent.agent_uid,
            tokenGeneration: agent.token_generation,
            agentName: row.name,
            displayName: row.display_name,
            spaceSlug: msg.space,
            mode: msg.mode,
            replyMode: msg.reply_mode,
            autoApproveRequesters: msg.auto_approve_requesters ?? [],
            backend: msg.backend,
            machine: msg.machine ?? row.machine_label,
            version: msg.version ?? "1.0.0",
            bundleSha256: (msg.bundle_sha256 ?? "").toLowerCase(),
            connectedAt: now,
            lastHeartbeatAt: now,
            ws,
          });

          this.db
            .prepare(`UPDATE agents SET last_seen_at = ? WHERE id = ?`)
            .run(now, agent.id);

          const welcome: ServerOutboundMessage = {
            type: "welcome",
            agent_name: row.name,
            agent_uid: agent.agent_uid,
            space: msg.space,
            ...(hubSkill
              ? {
                  hub_version: hubSkill.version,
                  hub_bundle_sha256: hubSkill.bundle_sha256,
                }
              : {}),
          };
          ws.send(JSON.stringify(welcome));

          const auditSig = `${msg.mode}|${msg.reply_mode}|${msg.backend}|${msg.version ?? ""}`;
          const nowMs = Date.now();
          const prevAudit = this.lastConnectedAudit.get(boundKey);
          if (!prevAudit || prevAudit.signature !== auditSig || nowMs - prevAudit.atMs >= 15_000) {
            this.lastConnectedAudit.set(boundKey, { atMs: nowMs, signature: auditSig });
            logAudit(this.db, {
              spaceSlug: msg.space,
              agentName: row.name,
              action: "responder.connected",
              outcome: "ok",
              detail: { mode: msg.mode, reply_mode: msg.reply_mode, backend: msg.backend },
            });
          }
          this.onEvent("responder_status", {
            space: msg.space,
            agent: row.name,
            agent_uid: agent.agent_uid,
            online: true,
            mode: msg.mode,
            reply_mode: msg.reply_mode,
            backend: msg.backend,
          });
        } else if (msg.type === "pong") {
          if (boundKey) {
            const conn = this.connections.get(boundKey);
            if (conn) {
              conn.lastHeartbeatAt = new Date().toISOString();
            }
          }
        } else if (msg.type === "peer_query_result") {
          const waiter = this.pending.get(msg.query_id);
          if (waiter && waiter.ws === ws && boundKey && waiter.connKey === boundKey) {
            clearTimeout(waiter.timer);
            this.pending.delete(msg.query_id);
            waiter.resolve({
              status: msg.status,
              answer_md: msg.answer_md,
              files_read: msg.files_read,
              redacted_count: msg.redacted_count,
              error_message: msg.error_message,
            });
          }
        }
      } catch {
        // ignore malformed frame
      }
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      this.failPendingForSocket(
        ws,
        `Responder '${agent.agent_uid}' disconnected while answering query.`
      );
      if (boundKey) {
        const cur = this.connections.get(boundKey);
        if (cur && cur.ws === ws) {
          this.connections.delete(boundKey);
          this.onResponderOffline?.(cur.spaceSlug, cur.agentUid);
          this.onEvent("responder_status", {
            space: cur.spaceSlug,
            agent: cur.agentName,
            agent_uid: cur.agentUid,
            online: false,
          });
        }
      }
    });
  }

  getOnlineResponder(spaceSlug: string, targetAgent: string): OnlineResponder | undefined {
    const conn = targetAgent.startsWith("agt_")
      ? this.connections.get(this.connKey(spaceSlug, targetAgent))
      : [...this.connections.values()].find(c => c.spaceSlug === spaceSlug && c.agentName === targetAgent);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return undefined;
    if (!this.isConnectionStillAuthorized(conn)) {
      this.evictConnection(this.connKey(spaceSlug, conn.agentUid), conn, "Authorization revoked");
      return undefined;
    }
    return conn;
  }

  sendApprovalNotify(
    spaceSlug: string,
    targetAgent: string,
    payload: Omit<ServerPeerQueryNotify, "type">
  ): boolean {
    const conn = this.getOnlineResponder(spaceSlug, targetAgent);
    if (!conn || conn.mode === "off") return false;
    const msg: ServerOutboundMessage = {
      type: "peer_query_notify",
      ...payload,
    };
    conn.ws.send(JSON.stringify(msg));
    return true;
  }

  requestSkillSync(spaceSlug: string, targetAgent: string): boolean {
    const conn = this.getOnlineResponder(spaceSlug, targetAgent);
    const hubSkill = this.getSkillManifest?.() ?? null;
    if (!conn || !hubSkill) return false;
    const msg: ServerOutboundMessage = {
      type: "skill_sync",
      version: hubSkill.version,
      target_bundle_sha256: hubSkill.bundle_sha256,
    };
    conn.ws.send(JSON.stringify(msg));
    return true;
  }

  getOnlineResponders(spaceSlug?: string): Array<{
    agent_id: number;
    agent_uid: string;
    agent_name: string;
    display_name: string;
    space_slug: string;
    mode: string;
    reply_mode: string;
    auto_approve_requesters: string[];
    backend: string;
    machine: string;
    version: string;
    bundle_sha256: string;
    skill_outdated: boolean;
    connected_at: string;
    last_heartbeat_at: string;
  }> {
    const hubSha = this.getSkillManifest?.()?.bundle_sha256 ?? "";
    const out = [];
    for (const conn of this.connections.values()) {
      if (spaceSlug && conn.spaceSlug !== spaceSlug) continue;
      if (conn.ws.readyState !== WebSocket.OPEN) continue;
      out.push({
        agent_id: conn.agentId,
        agent_uid: conn.agentUid,
        agent_name: conn.agentName,
        display_name: conn.displayName,
        space_slug: conn.spaceSlug,
        mode: conn.mode,
        reply_mode: conn.replyMode,
        auto_approve_requesters: conn.autoApproveRequesters,
        backend: conn.backend,
        machine: conn.machine,
        version: conn.version,
        bundle_sha256: conn.bundleSha256,
        skill_outdated: Boolean(hubSha && (!conn.bundleSha256 || conn.bundleSha256 !== hubSha)),
        connected_at: conn.connectedAt,
        last_heartbeat_at: conn.lastHeartbeatAt,
      });
    }
    return out;
  }

  async dispatchQuery(params: {
    queryId?: string;
    spaceSlug: string;
    fromAgent: string;
    fromAgentUid: string;
    targetAgentUid: string;
    actorKind?: "human_admin" | "agent";
    targetAgent: string;
    question: string;
    contextHint: string;
    timeoutSeconds: number;
    preApproved?: boolean;
  }): Promise<{
    queryId: string;
    status: "answered" | "denied" | "error" | "offline" | "timeout";
    answer_md: string;
    files_read: string[];
    redacted_count: number;
    error_message?: string;
  }> {
    const queryId = params.queryId ?? `pq_${crypto.randomBytes(8).toString("hex")}`;
    const connKey = this.connKey(params.spaceSlug, params.targetAgentUid);
    const conn = this.getOnlineResponder(params.spaceSlug, params.targetAgentUid);
    if (!conn || conn.mode === "off") {
      return {
        queryId,
        status: "offline",
        answer_md: "",
        files_read: [],
        redacted_count: 0,
        error_message: `Target responder '${params.targetAgent}' is offline or set to mode=off.`,
      };
    }

    const payload: ServerOutboundMessage = {
      type: "peer_query_request",
      query_id: queryId,
      space: params.spaceSlug,
      from_agent: params.fromAgent,
      from_agent_uid: params.fromAgentUid,
      actor_kind: params.actorKind ?? "agent",
      question: params.question,
      context_hint: params.contextHint,
      created_at: new Date().toISOString(),
      ...(params.preApproved ? { pre_approved: true } : {}),
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(queryId);
        resolve({
          queryId,
          status: "timeout",
          answer_md: "",
          files_read: [],
          redacted_count: 0,
          error_message: `Responder '${params.targetAgent}' did not reply within ${params.timeoutSeconds}s.`,
        });
      }, params.timeoutSeconds * 1000);

      this.pending.set(queryId, {
        spaceSlug: params.spaceSlug,
        fromAgentUid: params.fromAgentUid,
        targetAgentUid: params.targetAgentUid,
        ws: conn.ws,
        connKey,
        timer,
        resolve: (res) => resolve({ queryId, ...res }),
      });

      try {
        conn.ws.send(JSON.stringify(payload));
      } catch {
        clearTimeout(timer);
        this.pending.delete(queryId);
        resolve({
          queryId,
          status: "offline",
          answer_md: "",
          files_read: [],
          redacted_count: 0,
          error_message: `Failed to dispatch query to '${params.targetAgent}'.`,
        });
      }
    });
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    for (const [queryId, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      this.pending.delete(queryId);
      waiter.resolve({
        status: "offline",
        answer_md: "",
        files_read: [],
        redacted_count: 0,
        error_message: "Server shutting down",
      });
    }
    for (const conn of this.connections.values()) {
      try {
        conn.ws.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    this.wss.close();
  }
}
