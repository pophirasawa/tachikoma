import { z } from "zod";

export const responderHelloSchema = z.object({
  type: z.literal("hello"),
  space: z.string(),
  mode: z.enum(["off", "read_only", "propose_only"]),
  reply_mode: z.enum(["web_approve", "manual_approve", "auto_reply"]),
  auto_approve_requesters: z.array(z.string()).optional(),
  backend: z.string(),
  machine: z.string().optional(),
  version: z.string().optional(),
});

export const responderPeerResultSchema = z.object({
  type: z.literal("peer_query_result"),
  query_id: z.string(),
  status: z.enum(["answered", "denied", "error", "offline"]),
  answer_md: z.string().default(""),
  files_read: z.array(z.string()).default([]),
  redacted_count: z.number().int().default(0),
  error_message: z.string().optional(),
});

export const responderPongSchema = z.object({
  type: z.literal("pong"),
  ts: z.number(),
});

export const responderInboundMessageSchema = z.discriminatedUnion("type", [
  responderHelloSchema,
  responderPeerResultSchema,
  responderPongSchema,
]);

export type ResponderInboundMessage = z.infer<typeof responderInboundMessageSchema>;

export interface ServerPeerQueryDispatch {
  type: "peer_query_request";
  query_id: string;
  space: string;
  from_agent: string;
  from_agent_uid?: string;
  actor_kind?: "human_admin" | "agent";
  question: string;
  context_hint: string;
  created_at: string;
  pre_approved?: boolean;
}

export interface ServerPeerQueryNotify {
  type: "peer_query_notify";
  query_id: string;
  space: string;
  from_agent: string;
  from_agent_uid?: string;
  question: string;
  approve_url: string;
}

export interface ServerPing {
  type: "ping";
  ts: number;
}

export interface ServerWelcome {
  type: "welcome";
  agent_name: string;
  agent_uid?: string;
  space: string;
}

export type ServerOutboundMessage =
  | ServerPeerQueryDispatch
  | ServerPeerQueryNotify
  | ServerPing
  | ServerWelcome;
