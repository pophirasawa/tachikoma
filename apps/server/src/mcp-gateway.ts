import type { Request, Response, Router } from "express";
import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  askPeerSchema,
  claimLeaseSchema,
  createHandoffSchema,
  hasToolAccess,
  putDocSchema,
  sendMessageSchema,
  upsertTaskSchema,
} from "@tachikoma/shared";
import { logAudit } from "./db.js";
import {
  ServiceError,
  wrapUntrustedContent,
  type HubServices,
  type ResolvedAgentContext,
} from "./services.js";

interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOL_CATALOG: ToolSpec[] = [
  {
    name: "get_workspace_brief",
    description:
      "Get a one-shot overview of this Tachikoma workspace: active tasks, active file leases, unread messages, latest handoff, and online peer responders. Call this at session start.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search_context",
    description:
      "Full-text search across workspace contracts, decisions, pitfalls, handoffs, and messages.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords" },
        types: {
          type: "array",
          items: { type: "string", enum: ["doc", "handoff", "message"] },
        },
        limit: { type: "number", minimum: 1, maximum: 30 },
      },
      required: ["query"],
    },
  },
  {
    name: "list_docs",
    description: "List workspace document metadata (specs, contracts, decisions, pitfalls) without full bodies.",
    inputSchema: {
      type: "object",
      properties: {
        task_slug: { type: "string" },
        doc_type: { type: "string", enum: ["spec", "contract", "decision", "pitfall", "note"] },
        status: { type: "string", enum: ["active", "superseded", "archived"] },
      },
    },
  },
  {
    name: "get_doc",
    description: "Read the full Markdown content of a specific workspace document by path_key.",
    inputSchema: {
      type: "object",
      properties: {
        path_key: { type: "string", description: "e.g. contracts/payment-api.md" },
      },
      required: ["path_key"],
    },
  },
  {
    name: "get_latest_handoff",
    description:
      "Read the latest structured handoff for this workspace (with commit anchor, decisions, dead ends, risks, and next entry points).",
    inputSchema: {
      type: "object",
      properties: {
        task_slug: { type: "string" },
        include_acked: { type: "boolean" },
      },
    },
  },
  {
    name: "list_handoffs",
    description: "List recent structured handoffs in this workspace (Git-versioned).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: "check_inbox",
    description: "Read incoming async messages or a specific discussion thread.",
    inputSchema: {
      type: "object",
      properties: {
        unread_only: { type: "boolean" },
        thread_id: { type: "string" },
        mark_read: { type: "boolean" },
      },
    },
  },
  {
    name: "list_peers",
    description:
      "List peer agents in this workspace, their live query / async message capabilities, published Blackboard module docs, active tasks, and held file leases.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "upsert_task",
    description: "Create or update a split subtask in this workspace for parallel development.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        title: { type: "string" },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "done"] },
        owner_agent: { type: "string", description: "Agent alias or immutable agt_ UID" },
        git_branch: { type: "string" },
        summary: { type: "string" },
      },
      required: ["slug", "title"],
    },
  },
  {
    name: "put_doc",
    description:
      "Write or update a Git-versioned Blackboard document (design spec, interface contract, decision, or pitfall). Supports optimistic concurrency via expected_version.",
    inputSchema: {
      type: "object",
      properties: {
        path_key: { type: "string", description: "Relative path like arch/auth.md or contracts/api.md" },
        doc_type: { type: "string", enum: ["spec", "contract", "decision", "pitfall", "note"] },
        title: { type: "string" },
        content_md: { type: "string" },
        task_slug: { type: "string" },
        git_ref: { type: "string", description: "Main repo git branch or commit hash" },
        expected_version: { type: "number" },
        status: { type: "string", enum: ["active", "superseded", "archived"] },
      },
      required: ["path_key", "title", "content_md"],
    },
  },
  {
    name: "pin_doc",
    description: "Pin or unpin a key Blackboard design document so it stays at the top.",
    inputSchema: {
      type: "object",
      properties: {
        path_key: { type: "string" },
        pinned: { type: "boolean" },
      },
      required: ["path_key", "pinned"],
    },
  },
  {
    name: "delete_doc",
    description:
      "Delete a Blackboard document (recorded as a Git deletion commit so history stays recoverable).",
    inputSchema: {
      type: "object",
      properties: {
        path_key: { type: "string" },
      },
      required: ["path_key"],
    },
  },
  {
    name: "create_handoff",
    description:
      "Create a structured Git-versioned handoff anchored to a main-repo commit before handing off to another machine or teammate. Never dump raw chat logs.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        to_agent: { type: "string", description: "Agent alias or immutable agt_ UID" },
        task_slug: { type: "string" },
        git_branch: { type: "string" },
        git_commit: { type: "string" },
        pr_url: { type: "string" },
        done_summary: { type: "string" },
        verification_status: { type: "string" },
        key_decisions: { type: "array", items: { type: "string" } },
        dead_ends: { type: "array", items: { type: "string" } },
        risks: { type: "array", items: { type: "string" } },
        next_entry_points: { type: "array", items: { type: "string" } },
      },
      required: ["git_branch", "git_commit", "done_summary", "verification_status"],
    },
  },
  {
    name: "ack_handoff",
    description: "Mark a handoff as acknowledged when picking up the relay.",
    inputSchema: {
      type: "object",
      properties: {
        handoff_id: { type: "number" },
      },
      required: ["handoff_id"],
    },
  },
  {
    name: "send_message",
    description: "Send an asynchronous message, question, or reply to a peer agent or broadcast to 'all'.",
    inputSchema: {
      type: "object",
      properties: {
        to_agent: { type: "string", description: "Agent alias or immutable agt_ UID" },
        kind: { type: "string", enum: ["note", "question", "answer", "alert"] },
        subject: { type: "string" },
        body_md: { type: "string" },
        thread_id: { type: "string" },
        task_slug: { type: "string" },
        git_commit: { type: "string" },
      },
      required: ["subject", "body_md"],
    },
  },
  {
    name: "claim_lease",
    description:
      "Declare an advisory lock (with TTL) on file/directory patterns before editing shared modules. Returns warnings if a peer already holds an overlapping lease.",
    inputSchema: {
      type: "object",
      properties: {
        resource_patterns: { type: "array", items: { type: "string" } },
        ttl_minutes: { type: "number", minimum: 5, maximum: 480 },
        task_slug: { type: "string" },
        note: { type: "string" },
      },
      required: ["resource_patterns"],
    },
  },
  {
    name: "release_lease",
    description: "Release one of your leases by lease_id, or all of your active leases.",
    inputSchema: {
      type: "object",
      properties: {
        lease_id: { type: "number" },
        release_all_mine: { type: "boolean" },
      },
    },
  },
  {
    name: "ask_peer_agent",
    description:
      "HUMAN-GATED: Query another machine's online sandboxed Responder agent. ONLY call when the human user explicitly asks you to query a peer machine/agent.",
    inputSchema: {
      type: "object",
      properties: {
        target_agent: { type: "string", description: "Agent alias or immutable agt_ UID" },
        question: { type: "string" },
        context_hint: { type: "string" },
        timeout_seconds: { type: "number", minimum: 10, maximum: 180 },
      },
      required: ["target_agent", "question"],
    },
  },
];

function createSpaceMcpServer(
  services: HubServices,
  ctx: ResolvedAgentContext
): Server {
  const server = new Server(
    { name: `tachikoma-${ctx.space.slug}`, version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  // Layer 1: Discovery filtering — hide unauthorized tools completely
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const emergencyRo = services.isEmergencyReadOnly();
    const visible = TOOL_CATALOG.filter(
      (tool) => hasToolAccess(ctx.permissions, tool.name, emergencyRo).allowed
    );
    return { tools: visible };
  });

  // Layer 2: Execution enforcement + auditing
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const started = Date.now();
    const name = request.params.name;
    const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
    const emergencyRo = services.isEmergencyReadOnly();

    const access = hasToolAccess(ctx.permissions, name, emergencyRo);
    if (!access.allowed) {
      logAudit(services.db, {
        spaceSlug: ctx.space.slug,
        agentName: ctx.agent.name,
        action: `mcp.${name}`,
        outcome: "denied",
        detail: { reason: access.reason },
        durationMs: Date.now() - started,
      });
      return {
        isError: true,
        content: [{ type: "text", text: `Permission Denied: ${access.reason}` }],
      };
    }

    try {
      let result: unknown;
      switch (name) {
        case "get_workspace_brief": {
          const brief = services.getWorkspaceBrief(
            ctx.space.id,
            ctx.space.slug,
            ctx.agent.agent_uid
          );
          result = {
            ...brief,
            latest_handoff: brief.latest_handoff
              ? {
                  ...brief.latest_handoff,
                  done_summary: wrapUntrustedContent(
                    String(
                      (brief.latest_handoff as Record<string, unknown>).from_agent ?? "peer"
                    ),
                    String(
                      (brief.latest_handoff as Record<string, unknown>).done_summary ?? ""
                    )
                  ),
                }
              : null,
          };
          break;
        }
        case "search_context": {
          const hits = services.searchContext(
            ctx.space.id,
            String(rawArgs.query ?? ""),
            Array.isArray(rawArgs.types)
              ? (rawArgs.types as Array<"doc" | "handoff" | "message">)
              : undefined,
            typeof rawArgs.limit === "number" ? rawArgs.limit : 10,
            ctx.agent.agent_uid
          );
          result = hits.map((h) => ({
            ...h,
            snippet: wrapUntrustedContent(h.entity_type, String(h.snippet ?? "")),
          }));
          break;
        }
        case "list_docs":
          result = services.listDocs(ctx.space.id, {
            task_slug: rawArgs.task_slug ? String(rawArgs.task_slug) : undefined,
            doc_type: rawArgs.doc_type ? String(rawArgs.doc_type) : undefined,
            status: rawArgs.status ? String(rawArgs.status) : undefined,
          });
          break;
        case "get_doc": {
          const doc = services.getDoc(ctx.space.id, String(rawArgs.path_key ?? "")) as Record<
            string,
            unknown
          >;
          result = {
            ...doc,
            content_md: wrapUntrustedContent(
              String(doc.updated_by ?? "peer"),
              String(doc.content_md ?? "")
            ),
          };
          break;
        }
        case "get_latest_handoff": {
          const hf = services.getLatestHandoff(ctx.space.id, {
            task_slug: rawArgs.task_slug ? String(rawArgs.task_slug) : undefined,
            include_acked:
              typeof rawArgs.include_acked === "boolean" ? rawArgs.include_acked : true,
          }) as Record<string, unknown> | null;
          result = hf
            ? {
                ...hf,
                done_summary: wrapUntrustedContent(
                  String(hf.from_agent ?? "peer"),
                  String(hf.done_summary ?? "")
                ),
              }
            : null;
          break;
        }
        case "list_handoffs": {
          const hfs = services.listHandoffs(
            ctx.space.id,
            typeof rawArgs.limit === "number" ? rawArgs.limit : 20
          ) as Array<Record<string, unknown>>;
          result = hfs.map((hf) => ({
            ...hf,
            done_summary: wrapUntrustedContent(
              String(hf.from_agent ?? "peer"),
              String(hf.done_summary ?? "")
            ),
          }));
          break;
        }
        case "check_inbox": {
          const msgs = services.checkInbox(ctx.space.id, ctx.agent.agent_uid, {
            unread_only:
              typeof rawArgs.unread_only === "boolean" ? rawArgs.unread_only : true,
            thread_id: rawArgs.thread_id ? String(rawArgs.thread_id) : undefined,
            mark_read: typeof rawArgs.mark_read === "boolean" ? rawArgs.mark_read : false,
          }) as Array<Record<string, unknown>>;
          result = msgs.map((m) => ({
            ...m,
            body_md: wrapUntrustedContent(
              String(m.from_agent ?? "peer"),
              String(m.body_md ?? "")
            ),
          }));
          break;
        }
        case "list_peers": {
          const nowIso = new Date().toISOString();
          const bound = services.db
            .prepare(
              `SELECT a.agent_uid, a.name, a.display_name, a.tool_type, a.machine_label,
                      a.last_seen_at, sb.permissions_json
               FROM space_bindings sb
               JOIN agents a ON a.id = sb.agent_id
               WHERE sb.space_id = ? AND sb.enabled = 1 AND a.revoked_at IS NULL`
            )
            .all(ctx.space.id) as Array<{
            agent_uid: string;
            name: string;
            display_name: string;
            tool_type: string;
            machine_label: string;
            last_seen_at: string | null;
            permissions_json: string;
          }>;
          const onlineMap = new Map(
            services.responderHub
              .getOnlineResponders(ctx.space.slug)
              .map((r) => [r.agent_uid, r])
          );
          const spaceDocs = services.db
            .prepare(
              `SELECT path_key, title, doc_type, updated_by, updated_at
               FROM docs
               WHERE space_id = ? AND status != 'deleted'
               ORDER BY updated_at DESC`
            )
            .all(ctx.space.id) as Array<{
            path_key: string;
            title: string;
            doc_type: string;
            updated_by: string;
            updated_at: string;
          }>;
          const activeTasks = services.db
            .prepare(
              `SELECT slug, title, status, owner_agent
               FROM tasks
               WHERE space_id = ? AND status != 'done'
               ORDER BY updated_at DESC`
            )
            .all(ctx.space.id) as Array<{
            slug: string;
            title: string;
            status: string;
            owner_agent: string | null;
          }>;
          const activeLeases = services.db
            .prepare(
              `SELECT agent_uid, agent_name, resource_pattern
               FROM leases
               WHERE space_id = ? AND expires_at > ?`
            )
            .all(ctx.space.id, nowIso) as Array<{
            agent_uid: string | null;
            agent_name: string;
            resource_pattern: string;
          }>;

          result = bound.map((b) => {
            const perms = JSON.parse(b.permissions_json) as Record<string, boolean>;
            const online = onlineMap.get(b.agent_uid);
            const canQueryLive = Boolean(
              perms.accept_peer && online && online.mode !== "off"
            );
            const canSendMail = Boolean(perms.mail || perms.read);
            const selfIntroPath = `agents/${b.name}.md`.toLowerCase();
            const publishedDocs = spaceDocs
              .filter(
                (d) =>
                  d.path_key.toLowerCase() === selfIntroPath ||
                  d.updated_by === b.name
              )
              .sort((d1, d2) => {
                const p1 = d1.path_key.toLowerCase() === selfIntroPath ? 1 : 0;
                const p2 = d2.path_key.toLowerCase() === selfIntroPath ? 1 : 0;
                return p2 - p1;
              })
              .slice(0, 5)
              .map(({ path_key, title, doc_type }) => ({ path_key, title, doc_type }));
            const ownedTasks = activeTasks
              .filter((tItem) => tItem.owner_agent === b.name || tItem.owner_agent === b.agent_uid)
              .map(({ slug, title, status }) => ({ slug, title, status }));
            const ownedLeases = activeLeases
              .filter((l) => l.agent_uid === b.agent_uid || l.agent_name === b.name)
              .map((l) => l.resource_pattern);

            return {
              agent_uid: b.agent_uid,
              agent_name: b.name,
              display_name: b.display_name,
              is_self: b.agent_uid === ctx.agent.agent_uid,
              tool_type: b.tool_type,
              machine_label: b.machine_label,
              last_seen_at: b.last_seen_at,
              accepts_peer_queries: Boolean(perms.accept_peer),
              responder_online: Boolean(online),
              responder_mode: online?.mode ?? null,
              responder_reply_mode: online?.reply_mode ?? null,
              can_query_live: canQueryLive,
              can_send_mail: canSendMail,
              can_handoff_to: Boolean(perms.read),
              published_docs: publishedDocs,
              active_tasks: ownedTasks,
              active_leases: ownedLeases,
            };
          });
          break;
        }
        case "upsert_task": {
          const parsed = upsertTaskSchema.parse(rawArgs);
          result = services.upsertTask(ctx.space.id, ctx.space.slug, ctx.agent.name, parsed);
          break;
        }
        case "put_doc": {
          const parsed = putDocSchema.parse(rawArgs);
          result = await services.putDoc(ctx.space.id, ctx.space.slug, ctx.agent.name, parsed);
          break;
        }
        case "pin_doc":
          result = services.pinDoc(
            ctx.space.id,
            ctx.space.slug,
            String(rawArgs.path_key ?? ""),
            Boolean(rawArgs.pinned),
            ctx.agent.name
          );
          break;
        case "delete_doc":
          result = await services.deleteDoc(
            ctx.space.id,
            ctx.space.slug,
            String(rawArgs.path_key ?? ""),
            ctx.agent.name
          );
          break;
        case "create_handoff": {
          const parsed = createHandoffSchema.parse(rawArgs);
          result = await services.createHandoff(
            ctx.space.id,
            ctx.space.slug,
            ctx.agent.name,
            parsed
          );
          break;
        }
        case "ack_handoff":
          result = services.ackHandoff(
            ctx.space.id,
            ctx.space.slug,
            Number(rawArgs.handoff_id),
            ctx.agent.name
          );
          break;
        case "send_message": {
          const parsed = sendMessageSchema.parse(rawArgs);
          result = services.sendMessage(ctx.space.id, ctx.space.slug, ctx.agent.agent_uid, parsed);
          break;
        }
        case "claim_lease": {
          const parsed = claimLeaseSchema.parse(rawArgs);
          result = services.claimLease(
            ctx.space.id,
            ctx.space.slug,
            ctx.agent.agent_uid,
            ctx.agent.tool_type,
            parsed
          );
          break;
        }
        case "release_lease":
          result = services.releaseLease(ctx.space.id, ctx.space.slug, ctx.agent.agent_uid, {
            lease_id: rawArgs.lease_id !== undefined ? Number(rawArgs.lease_id) : undefined,
            release_all_mine: Boolean(rawArgs.release_all_mine),
          });
          break;
        case "ask_peer_agent": {
          const parsed = askPeerSchema.parse(rawArgs);
          result = await services.askPeerAgent(
            ctx.space.id,
            ctx.space.slug,
            ctx.agent.agent_uid,
            parsed,
            "agent",
            ctx.agent.token_generation
          );
          break;
        }
        default:
          throw new ServiceError(404, `Unknown tool: ${name}`);
      }

      logAudit(services.db, {
        spaceSlug: ctx.space.slug,
        agentName: ctx.agent.name,
        action: `mcp.${name}`,
        outcome: "ok",
        detail: { args_keys: Object.keys(rawArgs) },
        durationMs: Date.now() - started,
      });
      services.emitEvent("mcp_call", {
        space: ctx.space.slug,
        agent: ctx.agent.name,
        tool: name,
        outcome: "ok",
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logAudit(services.db, {
        spaceSlug: ctx.space.slug,
        agentName: ctx.agent.name,
        action: `mcp.${name}`,
        outcome: "error",
        detail: { error: msg },
        durationMs: Date.now() - started,
      });
      return {
        isError: true,
        content: [{ type: "text", text: `Error executing ${name}: ${msg}` }],
      };
    }
  });

  return server;
}

export function createMcpRouter(services: HubServices): Router {
  const router = express.Router();

  router.all("/spaces/:slug", async (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? "");
    const authHeader = req.headers["authorization"] ?? "";
    const rawToken =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : "";

    let ctx: ResolvedAgentContext;
    try {
      ctx = services.resolveAgentContext(rawToken, slug);
    } catch (err) {
      const status = err instanceof ServiceError ? err.statusCode : 401;
      const message = err instanceof Error ? err.message : "Unauthorized";
      logAudit(services.db, {
        spaceSlug: slug,
        agentName: "unknown",
        action: "mcp.auth",
        outcome: "denied",
        detail: { message },
      });
      res.status(status).json({ error: message });
      return;
    }

    if (req.method === "GET") {
      // Stateless mode does not keep long-lived GET SSE streams open
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Stateless Streamable HTTP: use POST /mcp/spaces/:slug" },
        id: null,
      });
      return;
    }

    if (req.method === "DELETE") {
      res.status(200).json({ ok: true });
      return;
    }

    const server = createSpaceMcpServer(services, ctx);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal MCP error",
          },
          id: null,
        });
      }
    }
  });

  return router;
}
