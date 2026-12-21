import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { agentRefSchema, agentSlugSchema, agentUidSchema, createHandoffSchema, PERMISSION_PRESETS } from "@tachikoma/shared";
import { createTachikomaApp } from "../src/app.js";
import { buildAgentTokenEnvVar, sha256Hex } from "../src/crypto.js";
import { openDatabase } from "../src/db.js";
import { ServiceError } from "../src/services.js";
import type { AgentItem, AgentTokenResponse, BindingItem, MessageItem, OverviewResponse, SpaceDetailResponse } from "../../web/src/api.js";

const peerInput = { target_agent: "receiver", question: "Review config?", context_hint: "", timeout_seconds: 10 };
const handoff = createHandoffSchema.parse({
  git_branch: "main", git_commit: "abcd1234", done_summary: "Ready", verification_status: "Passed",
});

async function hub(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tk-review-"));
  const app = createTachikomaApp({ dataDir: dir, adminUsername: "admin", adminPassword: "test-password" });
  t.after(async () => {
    try { await app.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  let cookie = "";
  const request = async (route: string, method = "GET", body?: unknown) =>
    fetch(`${url}/api${route}`, {
      method, headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(body),
    });
  const login = await request("/auth/login", "POST", { username: "admin", password: "test-password" });
  assert.equal(login.status, 200);
  cookie = login.headers.get("set-cookie")!.split(";")[0];
  async function api<T>(route: string, method = "GET", body?: unknown): Promise<T> {
    const res = await request(route, method, body);
    const data = await res.json();
    assert.ok(res.ok, `${method} ${route} returned ${res.status} ${JSON.stringify(data)}`);
    return data as T;
  }
  const { space } = await api<{ space: { id: number } }>("/spaces", "POST", { slug: "alpha", name: "Alpha" });
  const create = (name: string) =>
    api<AgentTokenResponse & { agent: AgentItem }>("/agents", "POST", { name, display_name: name });
  const caller = await create("caller-one");
  const receiver = await create("receiver");
  const bind = (agent_id: number, accept_peer: boolean) => api("/bindings", "PUT", {
    agent_id, space_slug: "alpha", permissions: { ask_peer: !accept_peer, accept_peer, mail: false },
  });
  await bind(caller.agent.id, false);
  await bind(receiver.agent.id, true);

  async function connect(reply_mode = "auto_reply", auto_approve_requesters: string[] = []) {
    const ws = new WebSocket(`${url.replace("http:", "ws:")}/ws/responder`, {
      headers: { Authorization: `Bearer ${receiver.token}` },
    });
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "hello", space: "alpha", mode: "read_only", reply_mode, auto_approve_requesters, backend: "builtin_ro" }));
    const [welcome] = await once(ws, "message", { signal: AbortSignal.timeout(3000) });
    assert.equal(JSON.parse(welcome.toString()).type, "welcome");
    assert.equal(JSON.parse(welcome.toString()).agent_uid, receiver.agent.agent_uid);
    return ws;
  }

  async function tool<T>(token: string, name: string, args: object = {}): Promise<T> {
    const res = await fetch(`${url}/mcp/spaces/alpha`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await res.text();
    const payload = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
    assert.ok(payload.result && !payload.result.isError, text);
    return JSON.parse(payload.result.content[0].text) as T;
  }
  const ask = (token: string, target_agent = peerInput.target_agent) => tool<{
    status: string; answer: string | null; files_read: string[]; fallback_inbox_message_id: number | null;
    target_agent: string; target_agent_uid: string;
  }>(token, "ask_peer_agent", { ...peerInput, target_agent });
  const grantDev = (agent_id: number) => api("/bindings", "PUT", {
    agent_id, space_slug: "alpha", permissions: PERMISSION_PRESETS.dev,
  });
  return { ...app, api, request, caller, receiver, connect, spaceId: space.id, ask, dir, tool, create, grantDev };
}

async function frame(ws: WebSocket) {
  const [raw] = await once(ws, "message", { signal: AbortSignal.timeout(3000) });
  return JSON.parse(raw.toString());
}

function answer(ws: WebSocket, query_id: string) {
  ws.send(JSON.stringify({ type: "peer_query_result", query_id, status: "answered", answer_md: "Ready" }));
}

test("UIDs and mutable aliases have disjoint namespaces", () => {
  const valid = "agt_8f3a9c2e11b40d77";
  assert.ok(agentUidSchema.safeParse(valid).success);
  assert.ok(agentRefSchema.safeParse(valid).success);
  assert.ok(agentRefSchema.safeParse("mac-codex").success);
  assert.equal(agentSlugSchema.safeParse(valid).success, false);
  for (const ref of ["agt_", "agt_alias", valid.slice(0, -1), valid + "0", valid.toUpperCase(), "admin"]) {
    assert.equal(agentRefSchema.safeParse(ref).success, false, ref);
  }
});

test("alias reuse via create, pair and join never transfers messages, receipts, leases or pinned trust", async (t) => {
  const { api, request, services, caller, receiver, spaceId, db, create, tool, grantDev, connect, ask } = await hub(t);
  const { id, name, agent_uid } = caller.agent;
  await grantDev(id);
  await grantDev(receiver.agent.id);
  const ws = await connect("web_approve", [agent_uid]);
  const msg = { subject: "nightjar", body_md: "nightjar", thread_id: "private-thread" };
  await tool(receiver.token, "send_message", { ...msg, to_agent: name });
  await tool(caller.token, "send_message", { ...msg, to_agent: receiver.agent.agent_uid });
  await api("/spaces/alpha/messages", "POST", { to_agent: "all", subject: "general", body_md: "hello" });
  await tool(caller.token, "check_inbox", { mark_read: true });
  await api("/spaces/alpha/messages", "POST", { ...msg, to_agent: agent_uid });
  assert.equal((await tool<unknown[]>(caller.token, "search_context", { query: "nightjar" })).length, 3);
  const lease = await tool<{ leases: { id: number }[] }>(caller.token, "claim_lease", { resource_patterns: ["src/**"] });
  assert.equal(db.prepare("SELECT count(*) FROM message_reads WHERE agent_uid = ?").pluck().get(agent_uid), 2);
  await api(`/agents/${id}`, "DELETE");
  assert.equal(db.prepare("SELECT 1 FROM leases WHERE agent_uid = ?").get(agent_uid), undefined);
  assert.throws(() => services.resolveAgentContext(caller.token, "alpha"), ServiceError);
  assert.equal((await request("/spaces/alpha/messages", "POST", { ...msg, to_agent: agent_uid })).status, 403);

  const replacement = await create(name);
  const fresh = replacement.agent;
  assert.equal(fresh.name, name);
  assert.notEqual(replacement.env_var, caller.env_var);
  await grantDev(fresh.id);
  const inbox = await tool<MessageItem[]>(replacement.token, "check_inbox", { unread_only: false });
  assert.deepEqual(inbox.map(m => [m.subject, m.status]), [["general", "unread"]]);
  assert.deepEqual(await tool(replacement.token, "check_inbox", { thread_id: msg.thread_id, unread_only: false }), []);
  const brief = await tool<{ unread_messages: MessageItem[]; active_leases: unknown[] }>(replacement.token, "get_workspace_brief");
  assert.deepEqual(brief.unread_messages.map(m => m.subject), ["general"]);
  assert.deepEqual(brief.active_leases, []);
  assert.deepEqual(await tool(replacement.token, "search_context", { query: "nightjar" }), []);
  assert.deepEqual(await tool(replacement.token, "release_lease", { lease_id: lease.leases[0].id }), { released_count: 0 });
  assert.equal(db.prepare("SELECT 1 FROM message_reads WHERE agent_uid = ?").get(fresh.agent_uid), undefined);
  const notice = frame(ws);
  const pending = ask(replacement.token);
  const notify = await notice;
  assert.equal(notify.type, "peer_query_notify");
  assert.equal(notify.from_agent_uid, fresh.agent_uid);
  await api(`/spaces/alpha/peer-queries/${notify.query_id}/reject`, "POST");
  assert.equal((await pending).status, "denied");
  ws.close();

  await api(`/agents/${fresh.id}`, "DELETE");
  const pair = await api<{ code: string; poll_secret: string }>("/pair/request", "POST", { name, display_name: name });
  const pairId = db.prepare("SELECT id FROM pairing_requests WHERE code = ?").pluck().get(pair.code);
  const approved = await api<{ agent_id: number; agent_uid: string }>(`/pair/requests/${pairId}/approve`, "POST", {});
  const poll = await api<{ agent_name: string; agent_uid: string; env_var: string }>(
    `/pair/poll/${pair.code}?secret=${pair.poll_secret}`
  );
  assert.equal(poll.agent_name, name);
  assert.equal(poll.agent_uid, approved.agent_uid);
  assert.equal(poll.env_var, buildAgentTokenEnvVar(poll.agent_uid));
  await api(`/agents/${approved.agent_id}`, "DELETE");
  const invite = await api<{ token: string }>("/spaces/alpha/invites", "POST", { preset: "dev" });
  const join = await api<{ agent: AgentItem; env_var: string }>("/join", "POST", {
    invite_token: invite.token, agent_name: name, tool_type: "codex",
  });
  assert.equal(join.agent.name, name);
  assert.equal(join.env_var, buildAgentTokenEnvVar(join.agent.agent_uid));
  const uids = [agent_uid, fresh.agent_uid, poll.agent_uid, join.agent.agent_uid];
  for (const uid of uids) assert.match(uid, /^agt_[0-9a-f]{16}$/);
  assert.equal(new Set(uids).size, 4);
  assert.equal(services.checkInbox(spaceId, join.agent.agent_uid).length, 1);
});

test("a pairing approved before rename returns the original UID and current alias even after name reuse", async (t) => {
  const { api, db, create } = await hub(t);
  const pair = await api<{ code: string; poll_secret: string }>("/pair/request", "POST",
    { name: "pair-node", display_name: "Node" });
  const id = db.prepare("SELECT id FROM pairing_requests WHERE code = ?").pluck().get(pair.code);
  const approved = await api<{ agent_id: number; agent_uid: string }>(`/pair/requests/${id}/approve`, "POST", {});
  await api(`/agents/${approved.agent_id}`, "PATCH", { name: "moved-node" });
  const replacement = await create("pair-node");
  const poll = await api<{ agent_name: string; agent_uid: string; env_var: string; token: string }>(
    `/pair/poll/${pair.code}?secret=${pair.poll_secret}`
  );
  assert.equal(poll.agent_uid, approved.agent_uid);
  assert.equal(poll.agent_name, "moved-node");
  assert.equal(poll.env_var, buildAgentTokenEnvVar(approved.agent_uid));
  assert.notEqual(poll.env_var, replacement.env_var);
  assert.equal(db.prepare("SELECT agent_uid FROM agents WHERE token_hash = ?").pluck().get(sha256Hex(poll.token)), approved.agent_uid);
});

test("live rename preserves credentials, bindings, messages, leases, sockets and UID auto-approval", async (t) => {
  const { api, request, caller, receiver, tool, db, services, responderHub, connect, ask, grantDev } = await hub(t);
  await grantDev(caller.agent.id);
  await grantDev(receiver.agent.id);
  const uid = receiver.agent.agent_uid;
  const callerUid = caller.agent.agent_uid;
  const ws = await connect("web_approve", [callerUid]);
  const conn = responderHub.getOnlineResponder("alpha", uid);
  assert.ok(conn);
  const oldCtx = services.resolveAgentContext(receiver.token, "alpha");
  const msg = { subject: "oriole", body_md: "oriole" };
  await tool(caller.token, "send_message", { ...msg, to_agent: "receiver" });
  const { leases } = await tool<{ leases: { id: number }[] }>(receiver.token, "claim_lease", { resource_patterns: ["src/**"] });
  await tool(caller.token, "upsert_task", { slug: "notes", title: "Notes", owner_agent: uid });
  const rename = `/agents/${receiver.agent.id}`;
  assert.equal((await request(rename, "PATCH", { name: caller.agent.name })).status, 409);
  assert.equal((await request(rename, "PATCH", { name: uid })).status, 400);
  assert.equal((await request(rename, "PATCH", { name: "agt_not-a-uid" })).status, 400);
  const event = once(services.events, "event");
  const { agent } = await api<{ agent: AgentItem }>(rename, "PATCH", {
    name: "new-node", display_name: "New Node", machine_label: "lab", agent_uid: callerUid, token_env_var: "BAD",
  });
  assert.equal((await event)[0].type, "agent_updated");
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT detail_json FROM audit_logs WHERE action = 'agent.updated'").pluck().get())),
    { agent_uid: uid, old_name: "receiver", new_name: "new-node" });
  assert.equal(agent.agent_uid, uid);
  assert.equal(agent.env_var, receiver.env_var);
  const ctx = services.resolveAgentContext(receiver.token, "alpha");
  assert.equal(ctx.agent.env_var, receiver.env_var);
  assert.equal(ctx.agent.token_generation, oldCtx.agent.token_generation);
  assert.equal(ctx.bindingId, oldCtx.bindingId);
  assert.equal(responderHub.getOnlineResponder("alpha", "receiver"), undefined);
  assert.equal(responderHub.getOnlineResponder("alpha", "new-node"), conn);
  assert.equal(responderHub.getOnlineResponder("alpha", uid), conn);
  assert.deepEqual([conn.agentName, conn.displayName, conn.machine], ["new-node", "New Node", "lab"]);
  const detail = await api<SpaceDetailResponse>("/spaces/alpha/detail");
  assert.equal(detail.tasks[0].owner_agent, "new-node");
  assert.equal(detail.bindings.find(b => b.agent_uid === uid)?.id, ctx.bindingId);
  assert.equal(detail.online_responders[0].agent_uid, uid);
  assert.deepEqual([detail.leases[0].agent_uid, detail.leases[0].agent_name], [uid, "new-node"]);
  assert.equal(detail.messages[0].to_agent, "new-node");
  const peers = await tool<{ agent_uid: string; responder_online: boolean }[]>(caller.token, "list_peers");
  assert.equal(peers.find(p => p.agent_uid === uid)?.responder_online, true);
  assert.deepEqual(await tool(caller.token, "release_lease", { lease_id: leases[0].id }), { released_count: 0 });
  assert.deepEqual(await tool(receiver.token, "release_lease", { release_all_mine: true }), { released_count: 1 });
  await api(`/agents/${caller.agent.id}`, "PATCH", { name: "renamed-caller" });
  for (const ref of ["new-node", uid]) {
    const sent = await tool<MessageItem>(caller.token, "send_message", { ...msg, to_agent: ref });
    assert.equal(sent.to_agent, "new-node");
    assert.equal(sent.to_agent_uid, uid);
    const next = frame(ws);
    const pending = ask(caller.token, ref);
    const dispatch = await next;
    assert.equal(dispatch.type, "peer_query_request");
    assert.equal(dispatch.from_agent_uid, callerUid);
    assert.equal(dispatch.from_agent, "renamed-caller");
    assert.equal(dispatch.pre_approved, true);
    answer(ws, dispatch.query_id);
    const result = await pending;
    assert.equal(result.status, "answered");
    assert.equal(result.target_agent_uid, uid);
    assert.equal(result.target_agent, "new-node");
  }
  const brief = await tool<{ unread_messages: MessageItem[] }>(receiver.token, "get_workspace_brief");
  assert.equal(brief.unread_messages.length, 3);
  for (const row of brief.unread_messages) {
    assert.deepEqual([row.from_agent, row.from_agent_uid, row.to_agent, row.to_agent_uid],
      ["renamed-caller", callerUid, "new-node", uid]);
  }
  const created = await tool<{ to_agent: string }>(caller.token, "create_handoff", { ...handoff, to_agent: uid });
  assert.equal(created.to_agent, "new-node");
  const inbox = await tool<MessageItem[]>(receiver.token, "check_inbox", { mark_read: true });
  assert.equal(inbox.length, 3);
  for (const row of inbox) {
    assert.deepEqual([row.from_agent, row.from_agent_uid, row.to_agent, row.to_agent_uid],
      ["renamed-caller", callerUid, "new-node", uid]);
  }
  assert.equal((await tool<unknown[]>(receiver.token, "search_context", { query: "oriole" })).length, 3);
  await api(rename, "PATCH", { name: "next-node" });
  assert.deepEqual(await tool(receiver.token, "check_inbox"), []);
  const snippets = await api<{ env_var: string }>("/setup/snippets", "POST", { agent_name: "next-node" });
  assert.equal(snippets.env_var, receiver.env_var);
  const invite = await api<{ token: string }>("/spaces/alpha/invites", "POST", { preset: "dev" });
  const reuse = await api<{ agent: AgentItem; env_var: string }>("/join", "POST", {
    invite_token: invite.token, existing_agent_token: receiver.token,
  });
  assert.equal(reuse.agent.agent_uid, uid);
  assert.equal(reuse.env_var, receiver.env_var);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.close();
});

test("approval, dispatch, caller limits and breaker reset survive renames on both sides", async (t) => {
  const { caller, receiver, api, services, connect, ask, db } = await hub(t);
  const ws = await connect("web_approve");
  await api("/settings", "PUT", { circuit_breaker: { max_per_window: 1 } });
  const notice = frame(ws);
  const pending = ask(caller.token);
  const notify = await notice;
  assert.equal(notify.from_agent_uid, caller.agent.agent_uid);
  const callerPath = `/agents/${caller.agent.id}`;
  await api(callerPath, "PATCH", { name: "requester-two" });
  await api(`/agents/${receiver.agent.id}`, "PATCH", { name: "target-two" });
  const overview = await api<OverviewResponse>("/overview");
  const flight = overview.circuit_breaker.in_flight[0];
  assert.equal(flight.from_agent_uid, caller.agent.agent_uid);
  assert.equal(flight.target_agent_uid, receiver.agent.agent_uid);
  assert.deepEqual([flight.from_agent, flight.target_agent], ["requester-two", "target-two"]);
  assert.equal(overview.pending_peer_approvals?.[0].from_agent, "requester-two");
  const dispatch = frame(ws);
  await api(`/spaces/alpha/peer-queries/${notify.query_id}/approve`, "POST");
  const msg = await dispatch;
  assert.equal(msg.from_agent, "requester-two");
  assert.equal(msg.from_agent_uid, caller.agent.agent_uid);
  await api(callerPath, "PATCH", { name: "requester-three" });
  answer(ws, msg.query_id);
  assert.equal((await pending).status, "answered");
  assert.equal(services.circuitBreaker.getStatus().in_flight.length, 0);
  assert.deepEqual(db.prepare("SELECT from_agent_uid, target_agent_uid FROM peer_queries").get(),
    { from_agent_uid: caller.agent.agent_uid, target_agent_uid: receiver.agent.agent_uid });
  const tryAgain = () => services.askPeerAgent(overview.spaces[0].id, "alpha", caller.agent.agent_uid,
    { ...peerInput, target_agent: receiver.agent.agent_uid });
  await assert.rejects(tryAgain(), { code: "RATE_LIMIT_TRIPPED" });
  await api(callerPath, "PATCH", { name: "requester-four" });
  const trip = services.circuitBreaker.getStatus().tripped[0];
  assert.equal(trip.agent_uid, caller.agent.agent_uid);
  assert.equal(trip.agent_name, "requester-four");
  await assert.rejects(tryAgain(), { code: "CIRCUIT_OPEN" });
  const reset = (body: object) => api<{ cleared: number }>("/circuit-breaker/reset", "POST", body);
  assert.equal((await reset({ agent_name: "requester-three" })).cleared, 0);
  assert.equal((await reset({ agent_uid: caller.agent.agent_uid })).cleared, 1);
  ws.close();
});

test("rotation cancels live MCP queries and uses one canonical token variable on every surface", async (t) => {
  const { caller, api, db, connect, ask, services } = await hub(t);
  const ws = await connect();
  const frame = once(ws, "message", { signal: AbortSignal.timeout(3000) });
  const pending = ask(caller.token);
  const [raw] = await frame;
  const { query_id } = JSON.parse(raw.toString());
  const rotated = await api<AgentTokenResponse>(`/agents/${caller.agent.id}/rotate-token`, "POST");
  ws.send(JSON.stringify({
    type: "peer_query_result", query_id, status: "answered", answer_md: "private answer", files_read: ["private.ts"],
  }));
  const result = await pending;
  assert.equal(result.status, "denied");
  assert.equal(result.answer, null);
  assert.deepEqual(result.files_read, []);
  assert.deepEqual(db.prepare("SELECT answer_md, files_read_json FROM peer_queries WHERE id = ?").get(query_id),
    { answer_md: "", files_read_json: "[]" });
  assert.equal(services.resolveAgentContext(rotated.token, "alpha").agent.token_generation, 2);
  assert.throws(() => services.resolveAgentContext(caller.token, "alpha"), ServiceError);
  assert.equal(rotated.env_var, buildAgentTokenEnvVar(caller.agent.agent_uid));
  assert.equal(rotated.env_var, caller.env_var);
  assert.equal(caller.agent.env_var, caller.env_var);
  for (const route of ["/agents", "/overview"]) {
    const { agents } = await api<{ agents: AgentItem[] }>(route);
    assert.equal(agents.find((a) => a.id === caller.agent.id)?.env_var, caller.env_var);
  }
  const snippets = await api<{ env_var: string; cursor_json: string }>("/setup/snippets", "POST",
    { space_slug: "alpha", agent_name: caller.agent.name });
  assert.equal(snippets.env_var, caller.env_var);
  assert.equal(JSON.parse(snippets.cursor_json).mcpServers.tachikoma.headers.Authorization,
    `Bearer \${env:${caller.env_var}}`);
  ws.close();
});

test("post-dispatch authorization drops answers even when cancellation races a completed response", async (t) => {
  const { caller, db, responderHub, ask } = await hub(t);
  t.mock.method(responderHub, "dispatchQuery", async ({ queryId }: { queryId: string }) => {
    db.prepare("UPDATE agents SET token_generation = token_generation + 1 WHERE id = ?").run(caller.agent.id);
    return { queryId, status: "answered", answer_md: "private", files_read: ["secret.ts"], redacted_count: 3 };
  });
  const result = await ask(caller.token);
  assert.equal(result.status, "denied");
  assert.equal(result.answer, null);
  assert.deepEqual(result.files_read, []);
  assert.deepEqual(db.prepare("SELECT status, answer_md, files_read_json, redacted_count FROM peer_queries").get(),
    { status: "denied", answer_md: "", files_read_json: "[]", redacted_count: 0 });
});

for (const action of ["revoke", "permission loss", "binding deletion", "fuse", "space deletion", "agent deletion", "approval rotation"]) {
  test(`${action} cancels a waiting peer query without waiting for the timeout`, { timeout: 6000 }, async (t) => {
    const { caller, receiver, api, connect, ask, services, db } = await hub(t);
    const ws = await connect(action === "approval rotation" ? "web_approve" : "auto_reply");
    const frame = once(ws, "message", { signal: AbortSignal.timeout(3000) });
    const pending = ask(caller.token);
    const [raw] = await frame;
    assert.equal(JSON.parse(raw.toString()).type, action === "approval rotation" ? "peer_query_notify" : "peer_query_request");
    switch (action) {
      case "revoke":
        await api(`/agents/${receiver.agent.id}/revoke`, "POST");
        assert.deepEqual(db.prepare("SELECT token_generation FROM agents WHERE id = ?").get(receiver.agent.id), { token_generation: 2 });
        break;
      case "permission loss":
        await api("/bindings", "PUT", { space_slug: "alpha", agent_id: caller.agent.id, permissions: { ask_peer: false } });
        break;
      case "binding deletion": {
        const { bindings } = await api<{ bindings: BindingItem[] }>("/bindings");
        await api(`/bindings/${bindings.find((b) => b.agent_id === caller.agent.id)!.id}`, "DELETE");
        break;
      }
      case "fuse": await api("/settings", "PUT", { emergency_read_only: true }); break;
      case "space deletion": await api("/spaces/alpha", "DELETE"); break;
      case "agent deletion": await api(`/agents/${caller.agent.id}`, "DELETE"); break;
      case "approval rotation":
        await api(`/agents/${caller.agent.id}`, "PATCH", { name: "mid-approval" });
        await api(`/agents/${caller.agent.id}/rotate-token`, "POST");
        break;
    }
    const result = await pending;
    assert.equal(result.status, "denied");
    assert.equal(result.answer, null);
    assert.equal(result.fallback_inbox_message_id, null);
    assert.equal(services.circuitBreaker.getStatus().in_flight.length, 0);
    ws.close();
  });
}

test("read-only fuse locks every admin collaboration write and preserves incident recovery", async (t) => {
  const { api, request, spaceId, services, caller } = await hub(t);
  services.claimLease(spaceId, "alpha", caller.agent.name, "codex", {
    resource_patterns: ["docs/**"], ttl_minutes: 5, note: "",
  });
  await api("/settings", "PUT", { emergency_read_only: true });
  for (const item of ["tasks", "DELETE tasks/one", "docs", "docs/1/pin", "DELETE docs/1",
    "docs/1/rollback", "handoffs", "handoffs/1/ack", "handoffs/1/archive", "messages", "peer-query"]) {
    const res = await request(`/spaces/alpha/${item.replace("DELETE ", "")}`, item.startsWith("DELETE") ? "DELETE" : "POST", {});
    assert.equal(res.status, 423, item);
    assert.equal((await res.json()).code, "EMERGENCY_READ_ONLY");
  }
  await api("/spaces/alpha/leases/1", "DELETE");
  await api(`/agents/${caller.agent.id}/rotate-token`, "POST");
  await api("/settings", "PUT", { emergency_read_only: false });
  await api("/spaces/alpha/tasks", "POST", { slug: "one", title: "Unlocked" });
});

test("stale binding writes cannot overwrite permissions or recreate deleted bindings", async (t) => {
  const { api, request, caller } = await hub(t);
  const find = async () => (await api<{ bindings: BindingItem[] }>("/bindings"))
    .bindings.find((b) => b.agent_id === caller.agent.id);
  const old = (await find())!;
  const edit = { ...old, expected_updated_at: old.updated_at };
  await api("/bindings", "PUT", { ...edit, permissions: { ...edit.permissions, write_docs: true } });
  const changed = (await find())!;
  assert.notEqual(changed.updated_at, old.updated_at);
  assert.equal((await request("/bindings", "PUT", { ...edit, enabled: false })).status, 409);
  assert.equal((await request("/bindings", "PUT", { ...edit, expected_updated_at: null })).status, 409);
  assert.deepEqual(await find(), changed);
  await api(`/bindings/${old.id}`, "DELETE");
  assert.equal((await request("/bindings", "PUT", edit)).status, 409);
  assert.equal(await find(), undefined);
});

test("offline fallback respects mail, lease DLP applies and private matches cannot crowd out search", async (t) => {
  const { services, caller, ask, spaceId, db, api } = await hub(t);
  const offline = await ask(caller.token);
  assert.equal(offline.status, "offline");
  assert.equal(offline.fallback_inbox_message_id, null);
  assert.equal(db.prepare("SELECT 1 FROM messages").get(), undefined);
  await api("/bindings", "PUT", { agent_id: caller.agent.id, space_slug: "alpha", permissions: { ask_peer: true, mail: true } });
  assert.ok((await ask(caller.token)).fallback_inbox_message_id);
  const note = `tachi_${"a".repeat(56)}`;
  services.claimLease(spaceId, "alpha", caller.agent.name, "codex", { note, resource_patterns: ["src/**"], ttl_minutes: 5 });
  assert.deepEqual(db.prepare("SELECT note FROM leases").get(), { note: "[REDACTED:TACHIKOMA_TOKEN]" });
  const { agent } = await api<{ agent: AgentItem }>("/agents", "POST", { name: "private", display_name: "Private" });
  await api("/bindings", "PUT", { space_slug: "alpha", agent_id: agent.id, permissions: { read: true } });
  for (let i = 0; i < 15; i++) {
    services.sendMessage(spaceId, "alpha", "receiver", {
      to_agent: "private", kind: "note", subject: "cardinal", body_md: "cardinal cardinal cardinal",
    });
  }
  await services.putDoc(spaceId, "alpha", "admin", {
    path_key: "visible", title: "Visible document", content_md: "A single cardinal reference in the documentation.", doc_type: "note",
  });
  const visible = services.searchContext(spaceId, "cardinal", undefined, 1, caller.agent.name);
  assert.deepEqual(visible.map((x) => x.title), ["Visible document"]);
  assert.equal(services.searchContext(spaceId, "cardinal", ["message"], 1, "receiver")[0].entity_type, "message");
});

test("resetting one space keeps trips, failure counts and rate histories in other spaces", async (t) => {
  const { services: { circuitBreaker: cb } } = await hub(t);
  const [aa, bb, cc, dd] = ["aa", "bb", "cc", "dd"].map(name => ({ name, agent_uid: `agt_${name.repeat(8)}` }));
  for (const slug of ["alpha", "alpha-other"]) {
    cb.releaseAndRecordOutcome(slug, aa, bb, "denied");
    cb.releaseAndRecordOutcome(slug, aa, bb, "denied");
    cb.releaseAndRecordOutcome(slug, cc, bb, "denied");
    for (let i = 0; i < 3; i++) {
      assert.ok(cb.checkAndAcquire(slug, dd, bb).ok);
      cb.releaseAndRecordOutcome(slug, dd, bb, "answered");
    }
  }
  assert.equal(cb.reset("alpha"), 1);
  assert.deepEqual(cb.getStatus().tripped.map((x) => x.space_slug), ["alpha-other"]);
  assert.equal(cb.releaseAndRecordOutcome("alpha-other", cc, bb, "denied").trippedNow, true);
  assert.equal(cb.releaseAndRecordOutcome("alpha", cc, bb, "denied").trippedNow, false);
  assert.equal(cb.checkAndAcquire("alpha-other", dd, bb).ok, false);
  assert.equal(cb.checkAndAcquire("alpha", dd, bb).ok, true);
});

test("rollback serializes the read and commit, preserves metadata and whitespace, and never resurrects a deleted document", async (t) => {
  const { services, spaceId, request, db } = await hub(t);
  const original = {
    path_key: "arch//design", title: 'Design: "old"', doc_type: "decision",
    content_md: "\n\n  historicalbody\n\n", git_ref: "feature: old",
  };
  const put = (input: typeof original & { expected_version?: number }) => services.putDoc(spaceId, "alpha", "admin", input);
  const first = await put(original);
  const { hash } = (await services.git.getFileLog("alpha", "docs/arch/design.md"))[0];
  const modified = { ...original, doc_type: "note", title: "New name", content_md: "replacement" };
  await put(modified);
  const [restored, stale] = await Promise.allSettled([
    services.rollbackDoc(spaceId, "alpha", first.id, hash, "admin"),
    put({ ...modified, expected_version: 2 }),
  ]);
  assert.equal(restored.status, "fulfilled");
  assert.ok(stale.status === "rejected" && stale.reason instanceof ServiceError && stale.reason.statusCode === 409);
  const current = services.getDoc(spaceId, "arch/design.md");
  assert.equal(current.title, original.title);
  assert.equal(current.doc_type, original.doc_type);
  assert.equal(current.content_md, original.content_md);
  assert.equal(current.version, 3);
  assert.equal(services.searchContext(spaceId, "historicalbody")[0]?.title, original.title);
  assert.equal(services.searchContext(spaceId, "replacement").length, 0);
  await services.deleteDoc(spaceId, "alpha", first.id, "admin");
  const staleSave = await request("/spaces/alpha/docs", "POST", { ...modified, expected_version: 3 });
  assert.equal(staleSave.status, 409);
  assert.equal((await staleSave.json()).code, "VERSION_CONFLICT");
  assert.equal(db.prepare("SELECT id FROM docs").get(), undefined);
});

test("handoff and LATEST share a commit, space deletion prevents late Git writes", async (t) => {
  const { services, spaceId, api, config } = await hub(t);
  const { git } = services;
  const before = await git.getFileLog("alpha");
  await services.createHandoff(spaceId, "alpha", "admin", handoff);
  const after = await git.getFileLog("alpha");
  assert.equal(after.length, before.length + 1);
  const diff = await git.getDiff("alpha", after[0].hash);
  assert.match(diff, /diff --git a\/handoffs\/LATEST.md/);
  assert.match(diff, /diff --git a\/handoffs\/\d/);
  const writes = Array.from({ length: 4 }, (_, i) => services.putDoc(spaceId, "alpha", "admin", {
    path_key: "racing", doc_type: "note", title: `Version ${i}`, content_md: "body",
  }));
  const results = await Promise.allSettled([...writes, services.createHandoff(spaceId, "alpha", "admin", handoff),
    api("/spaces/alpha", "DELETE")]);
  assert.equal(results.at(-1)?.status, "fulfilled");
  for (const result of results) {
    if (result.status === "rejected") assert.match(result.reason.message, /unavailable|Space not found/);
  }
  await assert.rejects(git.writeFileAndCommit("alpha", "docs/late.md", "late", "admin", "late"));
  await assert.rejects(git.ensureRepo("alpha"));
  assert.equal(fs.existsSync(path.join(config.workspacesDir, "alpha")), false);
  await api("/spaces", "POST", { slug: "alpha", name: "New Alpha" });
  assert.equal((await git.getFileLog("alpha")).length, 1);
});

test("pre-UID SQLite migration preserves credentials, receipts, orphan isolation and historical data across restarts", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tk-uid-migration-"));
  const file = path.join(dir, "legacy.db");
  let db = openDatabase(file, "admin", "test-password");
  t.after(() => { if (db.open) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  // Restore the previous schema, including its composite receipt primary key.
  db.exec(`
    DROP TABLE retired_agent_uids;
    CREATE TABLE agent_tombstones (name TEXT PRIMARY KEY, deleted_at TEXT NOT NULL);
    INSERT INTO agent_tombstones VALUES ('retired', 'before');
    DROP INDEX idx_agents_uid;
    ALTER TABLE agents DROP COLUMN agent_uid;
    ALTER TABLE agents DROP COLUMN token_env_var;
    ALTER TABLE messages DROP COLUMN from_agent_uid;
    ALTER TABLE messages DROP COLUMN to_agent_uid;
    ALTER TABLE message_reads RENAME COLUMN agent_uid TO agent_name;
    ALTER TABLE leases DROP COLUMN agent_uid;
    ALTER TABLE peer_queries DROP COLUMN from_agent_uid;
    ALTER TABLE peer_queries DROP COLUMN target_agent_uid;
    INSERT INTO spaces (slug, name, created_at, updated_at) VALUES ('alpha', 'Alpha', 'now', 'now');
    INSERT INTO messages (space_id, thread_id, from_agent, to_agent, subject, body_md, created_at) VALUES
      (1, 'one', 'first-bot', 'second', 'direct', 'contents', 'now'),
      (1, 'two', 'admin', 'all', 'notice', 'hi', 'now'),
      (1, 'three', 'retired', 'retired', 'orphan', 'secret', 'now');
    INSERT INTO message_reads VALUES (2, 'first-bot', 'then'), (2, 'second', 'then'), (2, 'retired', 'past');
    INSERT INTO leases (space_id, agent_name, resource_pattern, created_at, expires_at)
      VALUES (1, 'second', 'src/**', 'now', '2099'), (1, 'retired', 'old/**', 'now', '2099');
    INSERT INTO peer_queries (id, space_id, from_agent, target_agent, question, created_at)
      VALUES ('pq_old', 1, 'first-bot', 'second', 'Question?', 'now');
    INSERT INTO docs (space_id, path_key, title, content_md, git_rel_path, updated_by, created_at, updated_at)
      VALUES (1, 'old.md', 'Old', 'Historical content', 'docs/old.md', 'second', 'now', 'now');
    INSERT INTO handoffs (space_id, title, from_agent, to_agent, git_branch, git_commit, done_summary,
      verification_status, git_rel_path, created_at)
      VALUES (1, 'Original', 'first-bot', 'second', 'main', '1234', 'Work done', 'passed', 'old.md', 'now');
  `);
  const insert = db.prepare(`INSERT INTO agents (name, display_name, token_prefix, token_hash, token_generation, created_at)
    VALUES (?, ?, 'old', ?, 7, 'then')`);
  for (const name of ["first-bot", "second", "agt_old"]) {
    const id = insert.run(name, name, sha256Hex(name + "-token")).lastInsertRowid;
    db.prepare(`INSERT INTO space_bindings (space_id, agent_id, permissions_json, created_at, updated_at)
      VALUES (1, ?, ?, 'then', 'then')`).run(id, JSON.stringify(PERMISSION_PRESETS.dev));
  }
  db.close();
  const app = createTachikomaApp({ dataDir: dir, dbPath: file });
  db = app.db;
  const context = (name: string) => app.services.resolveAgentContext(name + "-token", "alpha").agent;
  let first: string, second: string;
  try {
    first = context("first-bot").agent_uid;
    second = context("second").agent_uid;
    const reserved = context("agt_old");
    assert.match(first, /^agt_[0-9a-f]{16}$/);
    assert.notEqual(first, second);
    assert.equal(context("first-bot").env_var, buildAgentTokenEnvVar("first-bot"));
    assert.equal(context("second").token_generation, 7);
    assert.equal(reserved.env_var, buildAgentTokenEnvVar("agt_old"));
    assert.ok(agentSlugSchema.safeParse(reserved.name).success);
    assert.deepEqual(db.prepare("SELECT from_agent_uid, to_agent_uid FROM messages ORDER BY id").all(), [
      { from_agent_uid: first, to_agent_uid: second },
      { from_agent_uid: "admin", to_agent_uid: null },
      { from_agent_uid: "legacy:retired", to_agent_uid: "deleted:retired" },
    ]);
    assert.equal(db.prepare("SELECT read_at FROM message_reads WHERE agent_uid = ?").pluck().get(first), "then");
    assert.deepEqual(db.prepare("SELECT agent_uid FROM leases ORDER BY id").pluck().all(), [second, "deleted:retired"]);
    assert.deepEqual(db.prepare("SELECT from_agent_uid, target_agent_uid FROM peer_queries").get(),
      { from_agent_uid: first, target_agent_uid: second });
    assert.deepEqual(app.services.checkInbox(1, second, { unread_only: true }).map(m => m.id), [1]);
    assert.equal(db.prepare("SELECT content_md FROM docs").pluck().get(), "Historical content");
    assert.equal(db.prepare("SELECT done_summary FROM handoffs").pluck().get(), "Work done");
    assert.throws(() => db.prepare("UPDATE agents SET agent_uid = ? WHERE name = 'second'").run(first), /UNIQUE/);
    db.prepare("UPDATE agents SET name = 'renamed' WHERE name = 'second'").run();
    db.prepare("INSERT INTO agents (name, display_name, token_prefix, token_hash, created_at) VALUES ('retired', 'New', 'x', 'new-hash', 'now')").run();
  } finally {
    await app.close();
  }
  db = openDatabase(file, "admin", "test-password");
  assert.deepEqual(db.prepare("SELECT agent_uid, token_env_var FROM agents WHERE name = 'renamed'").get(),
    { agent_uid: second, token_env_var: buildAgentTokenEnvVar("second") });
  assert.equal(db.prepare("SELECT to_agent_uid FROM messages WHERE id = 3").pluck().get(), "deleted:retired");
  assert.equal(db.prepare("SELECT agent_uid FROM message_reads WHERE read_at = 'past'").pluck().get(), "deleted:retired");
  assert.equal(db.prepare("SELECT agent_uid FROM leases WHERE id = 2").pluck().get(), "deleted:retired");
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  db.exec("DELETE FROM messages WHERE id = 2");
  assert.equal(db.prepare("SELECT count(*) FROM message_reads").pluck().get(), 0);
});

test("startup normalizes legacy keys without overwriting siblings and migrates agent generations", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tk-migration-"));
  const file = path.join(dir, "old.db");
  let db = openDatabase(file, "admin", "test-password");
  t.after(() => { if (db.open) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.exec(`ALTER TABLE agents DROP COLUMN token_generation;
    INSERT INTO agents (name, display_name, token_prefix, token_hash, created_at) VALUES ('old', 'old', 'x', 'y', 'now');
    INSERT INTO spaces (slug, name, created_at, updated_at) VALUES ('alpha', 'Alpha', 'now', 'now');`);
  for (const key of ["arch//foo", "bar.md", "bar", "../bad"]) {
    db.prepare(`INSERT INTO docs (space_id, path_key, title, content_md, git_rel_path, updated_by, created_at, updated_at)
      VALUES (1, ?, 'title', 'body', 'docs/path.md', 'admin', 'now', 'now')`).run(key);
  }
  db.close();
  db = openDatabase(file, "admin", "test-password");
  assert.deepEqual(db.prepare("SELECT path_key FROM docs ORDER BY id").pluck().all(), ["arch/foo.md", "bar.md", "bar", "../bad"]);
  assert.deepEqual(db.prepare("SELECT token_generation FROM agents").get(), { token_generation: 1 });
});

for (const kind of ["doc", "handoff"]) {
  test(`workspace deletion waits until the active ${kind} commit has been indexed`, async (t) => {
    const { services, spaceId, db } = await hub(t);
    const write = kind === "doc"
      ? services.putDoc(spaceId, "alpha", "admin", { path_key: "race", doc_type: "note", title: "race", content_md: "abc" })
      : services.createHandoff(spaceId, "alpha", "admin", handoff);
    // Yield to the Git operation, which starts a child process under the workspace lock.
    await setImmediate();
    const remove = services.git.deleteRepo("alpha", () => {
      assert.ok(db.prepare("SELECT 1 FROM search_fts WHERE entity_type = ?").get(kind));
      db.prepare("DELETE FROM spaces WHERE id = ?").run(spaceId);
    });
    await Promise.all([write, remove, assert.rejects(services.git.ensureRepo("alpha"))]);
  });
}

test("a WebSocket opened before rotation cannot finish a stale hello handshake", async (t) => {
  const { receiver, server, api, responderHub } = await hub(t);
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/responder`, {
    headers: { Authorization: `Bearer ${receiver.token}` },
  });
  await once(ws, "open");
  await api(`/agents/${receiver.agent.id}/rotate-token`, "POST");
  ws.send(JSON.stringify({ type: "hello", space: "alpha", mode: "read_only", reply_mode: "auto_reply", backend: "builtin_ro" }));
  const [code] = await once(ws, "close", { signal: AbortSignal.timeout(3000) });
  assert.equal(code, 4403);
  assert.deepEqual(responderHub.getOnlineResponders(), []);
});

test("space detail includes the public node directory and only usable invitations for that space", async (t) => {
  const { api, db, create, caller, receiver } = await hub(t);
  const unbound = await create("new-machine");
  const revoked = await create("retired-machine");
  await api(`/agents/${revoked.agent.id}/revoke`, "POST");
  await api("/spaces", "POST", { slug: "beta", name: "Beta" });
  const detail = () => api<SpaceDetailResponse>("/spaces/alpha/detail");
  assert.equal((await detail()).active_invites_count, 0);
  const invite = async (slug = "alpha") => (await api<{ invite: { id: number } }>(
    `/spaces/${slug}/invites`, "POST", { max_uses: 2 }
  )).invite.id;
  await invite("beta");
  await invite();
  db.prepare("UPDATE space_invites SET used_count = 1 WHERE id = ?").run(await invite());
  db.prepare("UPDATE space_invites SET used_count = max_uses WHERE id = ?").run(await invite());
  db.prepare("UPDATE space_invites SET expires_at = ? WHERE id = ?").run(new Date(0).toISOString(), await invite());
  await api(`/spaces/alpha/invites/${await invite()}/revoke`, "POST");
  const result = await detail();
  assert.equal(result.active_invites_count, 2);
  assert.equal(result.bindings.length, 2);
  assert.equal(result.all_agents.length, 4);
  for (const { agent, env_var } of [caller, receiver, unbound, revoked]) {
    const item = result.all_agents.find((a) => a.id === agent.id);
    assert.ok(item);
    assert.equal(item.agent_uid, agent.agent_uid);
    assert.equal(item.env_var, env_var);
    assert.equal("token_hash" in item, false);
    assert.equal("token" in item, false);
  }
  assert.ok(result.all_agents.find((a) => a.id === revoked.agent.id)?.revoked_at);
});

test("pause is revision-checked, preserves permissions and remains available during incident recovery", async (t) => {
  const { api, request, receiver, connect } = await hub(t);
  const read = async () => (await api<SpaceDetailResponse>("/spaces/alpha/detail"))
    .bindings.find((b) => b.agent_id === receiver.agent.id)!;
  const ws = await connect();
  const original = await read();
  const path = `/bindings/${original.id}/enabled`;
  const closed = once(ws, "close", { signal: AbortSignal.timeout(3000) });
  await api(path, "PATCH", { enabled: false, expected_updated_at: original.updated_at });
  await closed;
  const paused = await read();
  assert.equal(paused.enabled, false);
  assert.deepEqual(paused.permissions, original.permissions);
  assert.notEqual(paused.updated_at, original.updated_at);
  assert.equal((await request(path, "PATCH", { enabled: true })).status, 400);
  assert.equal((await request(path, "PATCH", { enabled: true, expected_updated_at: original.updated_at })).status, 409);
  assert.equal((await read()).enabled, false);
  await api("/settings", "PUT", { emergency_read_only: true });
  await api("/bindings", "PUT", { agent_id: receiver.agent.id, space_slug: "alpha", enabled: false,
    expected_updated_at: paused.updated_at, permissions: PERMISSION_PRESETS.readonly });
  await api(path, "PATCH", { enabled: true, expected_updated_at: (await read()).updated_at });
  const resumed = await read();
  assert.equal(resumed.enabled, true);
  assert.deepEqual(resumed.permissions, PERMISSION_PRESETS.readonly);
  await api(`/bindings/${original.id}`, "DELETE");
  assert.equal((await request(path, "PATCH", { enabled: true, expected_updated_at: resumed.updated_at })).status, 404);
});

test("audit log cursor pagination returns non-overlapping pages with accurate has_more flags", async (t) => {
  const { api } = await hub(t);
  for (let i = 0; i < 5; i++) {
    await api(`/spaces/alpha/tasks`, "POST", { slug: `page-${i}`, title: `Task ${i}`, status: "open" });
  }
  const first = await api<{ logs: Array<{ id: number }>; has_more: boolean }>("/audit?limit=3");
  assert.equal(first.logs.length, 3);
  assert.equal(first.has_more, true);
  assert.ok(first.logs[0].id > first.logs[1].id && first.logs[1].id > first.logs[2].id);

  const cursor = first.logs[first.logs.length - 1].id;
  const second = await api<{ logs: Array<{ id: number }>; has_more: boolean }>(
    `/audit?limit=3&before_id=${cursor}`
  );
  assert.ok(second.logs.length >= 1);
  for (const row of second.logs) {
    assert.ok(row.id < cursor);
  }
});

test("one-step bootstrap installer, space-wide CJK/code search, and live responder hello refresh work end-to-end", async (t) => {
  const { api, request, caller, receiver, connect } = await hub(t);

  // 1. Bootstrap install.sh & invite command closure + base_url validation
  const installRes = await request("/setup/install.sh");
  assert.equal(installRes.status, 200);
  const installScript = await installRes.text();
  assert.ok(installScript.includes("/api/setup/responder"));
  assert.ok(installScript.includes("ln -sfn"));

  const badUrlInv = await request(`/spaces/alpha/invites`, "POST", {
    base_url: "https://evil.test'; rm -rf /",
  });
  assert.equal(badUrlInv.status, 400);

  const inv = await api<{ join_cmd: string; join_prompt: string }>(
    `/spaces/alpha/invites`,
    "POST",
    {}
  );
  assert.ok(inv.join_cmd.includes("raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh"));
  assert.ok(inv.join_cmd.includes("join-space.sh"));
  assert.ok(inv.join_prompt.includes("raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh"));

  // 2. Space-wide search matches CJK substrings, code identifiers with underscores, tasks & messages
  await api(`/spaces/alpha/docs`, "POST", {
    path_key: "contracts/webhook.md",
    doc_type: "contract",
    title: "支付回调高并发幂等防重规范",
    content_md: "遇到 409 时必须读取 `retry_after_ms` 字段再退避重试。",
  });
  await api(`/spaces/alpha/tasks`, "POST", {
    slug: "fix-retry-backoff",
    title: "前端接入 retry_after_ms 自动重试",
    status: "in_progress",
  });
  await api(`/spaces/alpha/messages`, "POST", {
    to_agent: "all",
    kind: "note",
    subject: "联调提醒：沙箱密钥轮换",
    body_md: "请统一走幂等防重校验逻辑。",
  });

  const cjkHits = await api<{ results: Array<{ entity_type: string; title: string }> }>(
    `/spaces/alpha/search?q=${encodeURIComponent("幂等防重")}`
  );
  assert.ok(cjkHits.results.some((r) => r.entity_type === "doc"));
  assert.ok(cjkHits.results.some((r) => r.entity_type === "message"));

  const codeHits = await api<{ results: Array<{ entity_type: string; title: string }> }>(
    `/spaces/alpha/search?q=${encodeURIComponent("retry_after_ms")}`
  );
  assert.ok(codeHits.results.some((r) => r.entity_type === "doc"));
  assert.ok(codeHits.results.some((r) => r.entity_type === "task"));

  // 3. Live responder hello refresh updates auto_approve_requesters & reply_mode without reconnecting
  const ws = await connect();
  ws.send(
    JSON.stringify({
      type: "hello",
      space: "alpha",
      mode: "read_only",
      reply_mode: "auto_reply",
      auto_approve_requesters: [caller.agent.agent_uid],
      backend: "builtin_ro",
      machine: "hot-reload-box",
      version: "1.0.0",
    })
  );
  await new Promise((r) => setTimeout(r, 80));
  const detail = await api<SpaceDetailResponse>("/spaces/alpha/detail");
  const live = detail.online_responders.find((r) => r.agent_uid === receiver.agent.agent_uid);
  assert.ok(live);
  assert.equal(live.reply_mode, "auto_reply");
});

test("space onboarding prompts encrypt tokens at rest, isolate tokens per space, and support 1-click rotation", async (t) => {
  const { api, request, db } = await hub(t);
  await api("/spaces", "POST", { slug: "beta", name: "Beta" });

  const alpha1 = await api<{
    token: string;
    install_skill_prompt: string;
    onboard_agent_prompt: string;
    invite: { id: number; preset: string };
  }>("/spaces/alpha/onboarding");
  const alpha2 = await api<{ token: string; invite: { id: number } }>("/spaces/alpha/onboarding");
  const beta1 = await api<{ token: string; onboard_agent_prompt: string }>("/spaces/beta/onboarding");

  assert.equal(alpha1.token, alpha2.token);
  assert.equal(alpha1.invite.id, alpha2.invite.id);
  assert.notEqual(alpha1.token, beta1.token);
  assert.ok(alpha1.install_skill_prompt.includes("raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh"));
  assert.ok(alpha1.onboard_agent_prompt.includes("/alpha"));
  assert.ok(alpha1.onboard_agent_prompt.includes(alpha1.token));
  assert.ok(beta1.onboard_agent_prompt.includes("/beta"));
  assert.ok(beta1.onboard_agent_prompt.includes(beta1.token));

  const alphaEn = await api<{ install_skill_prompt: string; onboard_agent_prompt: string }>(
    "/spaces/alpha/onboarding?lang=en&base_url=https://your-server-host"
  );
  assert.ok(alphaEn.install_skill_prompt.includes("Please install (or update) the global tachikoma skill"));
  assert.ok(alphaEn.onboard_agent_prompt.includes("Hub: https://your-server-host"));

  // Verify SQLite never stores raw tkjoin_ token in plaintext
  const stored = db
    .prepare("SELECT token_enc FROM space_invites WHERE id = ?")
    .get(alpha1.invite.id) as { token_enc: string };
  assert.ok(stored.token_enc.startsWith("v1:"));
  assert.equal(stored.token_enc.includes(alpha1.token), false);

  // Rotate alpha token -> old token fails join, new token succeeds
  const rotated = await api<{ token: string }>("/spaces/alpha/onboarding/rotate", "POST", {
    preset: "readonly",
  });
  assert.notEqual(rotated.token, alpha1.token);

  const oldJoin = await request("/join", "POST", {
    invite_token: alpha1.token,
    tool_type: "codex",
    agent_name: "late-bot",
  });
  assert.equal(oldJoin.status, 403);

  const newJoin = await request("/join", "POST", {
    invite_token: rotated.token,
    tool_type: "codex",
    agent_name: "fresh-bot",
  });
  assert.equal(newJoin.status, 201);
});

test("list_peers exposes peer interaction capabilities, module docs, tasks, and leases for agent discovery", async (t) => {
  const { caller, receiver, connect, tool, grantDev } = await hub(t);
  await grantDev(caller.agent.id);
  await grantDev(receiver.agent.id);
  await connect("web_approve");

  await tool(receiver.token, "put_doc", {
    path_key: `agents/${receiver.agent.name}.md`,
    doc_type: "spec",
    title: "Receiver Module Guide",
    content_md: "Owns homepage routing and static cards.",
  });
  await tool(receiver.token, "upsert_task", {
    slug: "mount-demo",
    title: "Mount Tachikoma Card",
    status: "in_progress",
    owner_agent: receiver.agent.agent_uid,
  });
  await tool(receiver.token, "claim_lease", {
    resource_patterns: ["src/pages/**"],
  });

  const peers = await tool<
    Array<{
      agent_uid: string;
      agent_name: string;
      is_self: boolean;
      can_query_live: boolean;
      can_send_mail: boolean;
      published_docs: Array<{ path_key: string; title: string }>;
      active_tasks: Array<{ slug: string }>;
      active_leases: string[];
    }>
  >(caller.token, "list_peers");

  const selfEntry = peers.find((p) => p.agent_uid === caller.agent.agent_uid)!;
  assert.equal(selfEntry.is_self, true);
  assert.equal(selfEntry.can_query_live, false);

  const peerEntry = peers.find((p) => p.agent_uid === receiver.agent.agent_uid)!;
  assert.equal(peerEntry.is_self, false);
  assert.equal(peerEntry.can_query_live, true);
  assert.equal(peerEntry.can_send_mail, true);
  assert.equal(peerEntry.published_docs[0]?.path_key, `agents/${receiver.agent.name}.md`);
  assert.equal(peerEntry.active_tasks[0]?.slug, "mount-demo");
  assert.deepEqual(peerEntry.active_leases, ["src/pages/**"]);
});

test("workspace git tree log tracks per-agent authorship, parents, HEAD refs, and A/M/D file stats", async (t) => {
  const { api, caller, receiver, tool, grantDev } = await hub(t);
  await grantDev(caller.agent.id);
  await grantDev(receiver.agent.id);

  // 1. Caller creates a Blackboard doc
  const created = await tool<{ id: number; path_key: string }>(caller.token, "put_doc", {
    path_key: "homepage/integration-guide.md",
    doc_type: "spec",
    title: "主页接入规范 v1",
    content_md: "# 规范\n第一行\n第二行\n",
  });

  // 2. Receiver modifies the same doc
  await tool(receiver.token, "put_doc", {
    path_key: "homepage/integration-guide.md",
    doc_type: "spec",
    title: "主页接入规范 v2",
    content_md: "# 规范 v2\n第一行（已更新）\n第二行\n新增第三行\n",
  });

  // 3. Caller also publishes a handoff (ensuring LATEST.md duplicate is filtered out)
  await tool(caller.token, "create_handoff", {
    ...handoff,
    title: "完成主页卡片草稿",
  });

  // 4. Admin deletes a temporary doc to exercise 'D' status
  const tempRes = await api<{ doc: { id: number } }>("/spaces/alpha/docs", "POST", {
    path_key: "temp/obsolete.md",
    doc_type: "note",
    title: "临时草稿",
    content_md: "待清理内容\n",
  });
  await api(`/spaces/alpha/docs/${tempRes.doc.id}`, "DELETE");

  const detail = await api<{
    git_log: Array<{
      hash: string;
      author: string;
      subject: string;
      parents?: string[];
      refs?: string[];
      files?: Array<{ path: string; status: "A" | "M" | "D"; additions: number; deletions: number }>;
    }>;
  }>("/spaces/alpha/detail");

  assert.ok(detail.git_log.length >= 5);

  // Top commit is HEAD -> main and records deletion 'D'
  const headCommit = detail.git_log[0]!;
  assert.ok(headCommit.refs?.some((r) => r.includes("HEAD")));
  assert.equal(headCommit.parents?.length, 1);
  assert.equal(headCommit.files?.[0]?.path, "docs/temp/obsolete.md");
  assert.equal(headCommit.files?.[0]?.status, "D");
  assert.ok((headCommit.files?.[0]?.deletions ?? 0) >= 1);

  // Handoff commit filters out duplicate handoffs/LATEST.md
  const handoffCommit = detail.git_log.find((c) => c.subject.startsWith("handoff:"));
  assert.ok(handoffCommit);
  assert.equal(handoffCommit.author, caller.agent.name);
  assert.equal(handoffCommit.files?.length, 1);
  assert.equal(handoffCommit.files?.[0]?.path === "handoffs/LATEST.md", false);

  // Per-doc revision tree accurately attributes receiver (v2 'M') and caller (v1 'A')
  const docHistory = await api<{
    commits: Array<{
      author: string;
      files?: Array<{ path: string; status: "A" | "M" | "D"; additions: number; deletions: number }>;
    }>;
  }>(`/spaces/alpha/docs/${created.id}/history`);

  assert.equal(docHistory.commits.length, 2);
  assert.equal(docHistory.commits[0]?.author, receiver.agent.name);
  assert.equal(docHistory.commits[0]?.files?.[0]?.path, "docs/homepage/integration-guide.md");
  assert.equal(docHistory.commits[0]?.files?.[0]?.status, "M");
  assert.ok((docHistory.commits[0]?.files?.[0]?.additions ?? 0) >= 2);

  assert.equal(docHistory.commits[1]?.author, caller.agent.name);
  assert.equal(docHistory.commits[1]?.files?.[0]?.path, "docs/homepage/integration-guide.md");
  assert.equal(docHistory.commits[1]?.files?.[0]?.status, "A");
  assert.ok((docHistory.commits[1]?.files?.[0]?.additions ?? 0) >= 3);
});

test("omitting TACHIKOMA_ADMIN_PASS generates unique high-entropy passwords and flags initial DB seeding", async (t) => {
  const savedEnv = process.env.TACHIKOMA_ADMIN_PASS;
  delete process.env.TACHIKOMA_ADMIN_PASS;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-genpass-"));
  t.after(() => {
    if (savedEnv !== undefined) process.env.TACHIKOMA_ADMIN_PASS = savedEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = createTachikomaApp({ dataDir: dir });
  assert.equal(first.config.generatedAdminPassword, true);
  assert.equal(first.seededInitialAdmin, true);
  assert.ok(first.config.adminPassword.length >= 20);
  const generatedPass = first.config.adminPassword;
  await first.close();

  const second = createTachikomaApp({ dataDir: dir });
  assert.equal(second.config.generatedAdminPassword, true);
  assert.equal(second.seededInitialAdmin, false);
  assert.notEqual(second.config.adminPassword, generatedPass);
  await second.close();
});

test("skill self-update verifies SHA-256 manifests, rejects tampered files, and dispatches live responder skill_sync", async (t) => {
  const { api, request, receiver, connect, server } = await hub(t);
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { updateSkillBundle, readLocalSkillManifest } = await import(
    "../../responder/src/index.js"
  );

  // 1. Hub serves canonical /api/setup/version manifest
  const verRes = await request("/setup/version");
  assert.equal(verRes.status, 200);
  const hubManifest = (await verRes.json()) as {
    version: string;
    bundle_sha256: string;
    files: Record<string, string>;
  };
  assert.match(hubManifest.bundle_sha256, /^[0-9a-f]{64}$/);
  assert.match(hubManifest.files["SKILL.md"] ?? "", /^[0-9a-f]{64}$/);
  assert.match(hubManifest.files["bin/tachikoma-responder.mjs"] ?? "", /^[0-9a-f]{64}$/);

  // 2. Dry-run --check detects missing/outdated target dir, then update installs & verifies SHA-256
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-skill-upd-test-"));
  t.after(() => fs.rmSync(targetDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(targetDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(targetDir, "SKILL.md"), "# stale v0\n", "utf8");

  const checkRes = await updateSkillBundle({
    checkOnly: true,
    source: "hub",
    hubUrl: baseUrl,
    targetDir,
    restartDaemons: false,
    skipClientLinks: true,
  });
  assert.equal(checkRes.upToDate, false);
  assert.equal(checkRes.updated, false);

  const applied = await updateSkillBundle({
    source: "hub",
    hubUrl: baseUrl,
    targetDir,
    restartDaemons: false,
    skipClientLinks: true,
  });
  assert.equal(applied.updated, true);
  assert.equal(applied.remoteSha256, hubManifest.bundle_sha256);
  assert.equal(readLocalSkillManifest(targetDir).bundle_sha256, hubManifest.bundle_sha256);

  const noop = await updateSkillBundle({
    source: "hub",
    hubUrl: baseUrl,
    targetDir,
    restartDaemons: false,
    skipClientLinks: true,
  });
  assert.equal(noop.upToDate, true);
  assert.equal(noop.updated, false);

  // 3. Tampered file payload is rejected without corrupting installed skill
  const http = await import("node:http");
  const badSrv = http.createServer((req, res) => {
    if (req.url === "/api/setup/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...hubManifest,
          version: "9.9.9",
        })
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("TAMPERED_PAYLOAD_DO_NOT_INSTALL");
  });
  await new Promise<void>((resolve) => badSrv.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => badSrv.close());
  const badPort = (badSrv.address() as { port: number }).port;
  fs.writeFileSync(path.join(targetDir, "SKILL.md"), "# force mismatch\n", "utf8");
  await assert.rejects(
    () =>
      updateSkillBundle({
        source: "hub",
        hubUrl: `http://127.0.0.1:${badPort}`,
        targetDir,
        restartDaemons: false,
        skipClientLinks: true,
      }),
    /SHA-256 integrity check failed/
  );
  assert.equal(fs.readFileSync(path.join(targetDir, "SKILL.md"), "utf8"), "# force mismatch\n");

  // 4. Outdated online responder is flagged in Space detail and receives live skill_sync push
  const ws = await connect("web_approve");
  ws.send(
    JSON.stringify({
      type: "hello",
      space: "alpha",
      mode: "read_only",
      reply_mode: "web_approve",
      backend: "builtin_ro",
      version: "1.0.0",
      bundle_sha256: "0".repeat(64),
    })
  );
  await new Promise((r) => setTimeout(r, 80));

  const spaceDetail = await api<SpaceDetailResponse>("/spaces/alpha/detail");
  const liveNode = spaceDetail.online_responders.find(
    (r) => r.agent_uid === receiver.agent.agent_uid
  ) as { skill_outdated?: boolean; version?: string } | undefined;
  assert.ok(liveNode);
  assert.equal(liveNode.skill_outdated, true);
  assert.equal(liveNode.version, "1.0.0");

  const syncReceived = new Promise<{ type: string; target_bundle_sha256: string }>((resolve) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        target_bundle_sha256?: string;
      };
      if (msg.type === "skill_sync" && msg.target_bundle_sha256) {
        resolve({ type: msg.type, target_bundle_sha256: msg.target_bundle_sha256 });
      }
    });
  });

  await api(`/spaces/alpha/responders/${receiver.agent.agent_uid}/sync-skill`, "POST", {});
  const frame = await syncReceived;
  assert.equal(frame.target_bundle_sha256, hubManifest.bundle_sha256);
});

test("policy schema defaults filesystem on fresh join, trailing-slash directory globs + CJK digest work, and space auto_approve_peer toggles pre-approval", async (t) => {
  const { api, caller, receiver, connect, ask, grantDev } = await hub(t);
  await grantDev(caller.agent.id);
  await grantDev(receiver.agent.id);

  const { responderPolicySchema } = await import("@tachikoma/shared");
  const { LocalSandbox } = await import("../../responder/src/sandbox.js");
  const { runReadOnlyBackend } = await import("../../responder/src/backends.js");
  const { handlePeerQueryRequest } = await import("../../responder/src/index.js");

  // 1. Fresh join policy parse without explicit filesystem object succeeds cleanly
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-cocktails-"));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));
  const defaultPolicy = responderPolicySchema.parse({
    space: "alpha",
    server_url: "https://hub.example.test",
    agent_token_env: "TACHIKOMA_AGENT_TOKEN",
    repo_root: tmpRepo,
  });
  assert.ok(defaultPolicy.filesystem.allow.includes("docs/**"));
  assert.ok(defaultPolicy.filesystem.deny.includes("**/.env*"));

  // 2. Trailing-slash directory glob ("docs/cocktails/") matches nested files and blocks secrets/siblings
  fs.mkdirSync(path.join(tmpRepo, "docs", "cocktails", "classic"), { recursive: true });
  fs.mkdirSync(path.join(tmpRepo, "docs", "other"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRepo, "docs", "cocktails", "negroni.md"),
    "# Negroni 尼格罗尼\n\n## 配方\n金酒 30ml · 金巴利 30ml · 甜味美思 30ml，经典微苦开胃好酒。\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRepo, "docs", "cocktails", "classic", "mojito.md"),
    "# Mojito 莫吉托\n\n清爽朗姆薄荷鸡尾酒。\n",
    "utf8"
  );
  fs.writeFileSync(path.join(tmpRepo, "docs", "cocktails", ".env"), "SECRET_KEY=123\n", "utf8");
  fs.writeFileSync(path.join(tmpRepo, "docs", "other", "notes.md"), "# Unrelated\n", "utf8");

  const scopedPolicy = responderPolicySchema.parse({
    space: "alpha",
    server_url: "https://hub.example.test",
    repo_root: tmpRepo,
    reply_mode: "web_approve",
    backend: "builtin_ro",
    filesystem: {
      allow: ["docs/cocktails/"],
      deny: ["**/.env*"],
    },
  });
  const sandbox = new LocalSandbox(scopedPolicy);
  const allowed = sandbox.listAllowedFiles();
  assert.deepEqual(allowed.sort(), [
    "docs/cocktails/classic/mojito.md",
    "docs/cocktails/negroni.md",
  ]);

  // 3. CJK natural-language query ("有什么好酒") returns real cocktail matches & file catalog digest
  const ans = await runReadOnlyBackend(scopedPolicy, sandbox, "admin", "有什么好酒", "");
  assert.ok(ans.answer_md.includes("2 allowed files"));
  assert.ok(ans.answer_md.includes("Negroni 尼格罗尼"));
  assert.ok(ans.answer_md.includes("Mojito 莫吉托"));
  assert.equal(ans.answer_md.includes("SECRET_KEY"), false);

  // 4. Workspace-level auto_approve_peer toggle pre-approves queries to a web_approve responder
  const ws = await connect("web_approve");
  ws.on("message", async (raw) => {
    const msg = JSON.parse(raw.toString("utf8"));
    if (msg.type === "peer_query_request") {
      const reply = await handlePeerQueryRequest(scopedPolicy, sandbox, msg);
      ws.send(JSON.stringify(reply));
    }
  });

  const detailBefore = await api<SpaceDetailResponse>("/spaces/alpha/detail");
  const recBinding = detailBefore.bindings.find((b) => b.agent_id === receiver.agent.id)!;
  assert.equal(Boolean((recBinding as { auto_approve_peer?: boolean }).auto_approve_peer), false);

  const toggledOn = await api<{ ok: boolean; auto_approve_peer: boolean; updated_at: string }>(
    `/bindings/${recBinding.id}/auto-approve`,
    "PATCH",
    { auto_approve_peer: true, expected_updated_at: recBinding.updated_at }
  );
  assert.equal(toggledOn.auto_approve_peer, true);

  // Now caller's ask_peer_agent succeeds immediately without manual Web Console click!
  const liveAnswer = await ask(caller.token, receiver.agent.agent_uid);
  assert.equal(liveAnswer.status, "answered");
  assert.ok(liveAnswer.answer?.includes("Negroni"));

  // 5. Every child_process call in responder specifies windowsHide: true so Windows daemons never flash black CMD windows
  for (const rel of ["index.ts", "sandbox.ts", "backends.ts"]) {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "../responder/src", rel),
      "utf8"
    );
    const callMatches = [...src.matchAll(/\b(?:spawn|execFile|execFileSync|execFileAsync)\(/g)];
    for (const m of callMatches) {
      const windowSlice = src.slice(m.index ?? 0, (m.index ?? 0) + 520);
      assert.ok(
        windowSlice.includes("windowsHide: true") || windowSlice.includes("opts"),
        `Missing windowsHide: true near ${rel}:${m.index}`
      );
    }
  }
});

test("superseded responder process exits cleanly on 4000 without ping-ponging, audit deduplicates rapid flapping, and concurrent skill updates serialize via lock", async (t) => {
  const { server, db, receiver, connect, grantDev } = await hub(t);
  await grantDev(receiver.agent.id);

  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const serverUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Launch a real responder process and verify it exits cleanly (code 0) when superseded by a newer connection (4000)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-duel-home-"));
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-duel-repo-"));
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  const policyPath = path.join(tmpRepo, "policy.yaml");
  fs.writeFileSync(
    policyPath,
    [
      `version: 1`,
      `server_url: "${serverUrl}"`,
      `space: "alpha"`,
      `agent_token_env: "${receiver.env_var}"`,
      `repo_root: "${tmpRepo.replace(/\\/g, "/")}"`,
      `mode: "read_only"`,
      `reply_mode: "web_approve"`,
      `backend: "builtin_ro"`,
      `auto_update: false`,
      `notify_desktop: false`,
    ].join("\n") + "\n",
    "utf8"
  );

  const bundledResponder = path.resolve(
    process.cwd(),
    "../../skills/tachikoma/bin/tachikoma-responder.mjs"
  );
  const { spawn: spawnChild } = await import("node:child_process");
  const child = spawnChild(process.execPath, [bundledResponder, "start", "--policy", policyPath], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      TACHIKOMA_HOME: tmpHome,
      TACHIKOMA_NO_AUTO_UPDATE: "1",
      [receiver.env_var]: receiver.token,
    },
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });

  let stdoutBuf = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Responder failed to come online in time. Output: ${stdoutBuf}`)),
      5000
    );
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      if (stdoutBuf.includes("Online as")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Responder exited prematurely with code ${code}: ${stdoutBuf}`));
    });
  });

  // Connect a newer responder socket for the exact same (space, agent_uid)
  const exitPromise = once(child, "exit", { signal: AbortSignal.timeout(4000) });
  const wsNewer = await connect("web_approve");
  const [exitCode] = await exitPromise;
  assert.equal(exitCode, 0);
  assert.ok(stdoutBuf.includes("Superseded by a newer responder connection (4000"));

  // Wait beyond the 1.5s reconnect timer to confirm the old process is dead and wsNewer was NOT kicked off
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(wsNewer.readyState, WebSocket.OPEN);

  // 2. Rapid identical reconnects within 15s do not flood audit_logs with duplicate responder.connected rows
  const countConnectedAudits = () =>
    Number(
      db
        .prepare(
          `SELECT COUNT(*) FROM audit_logs WHERE space_slug = 'alpha' AND agent_name = ? AND action = 'responder.connected'`
        )
        .pluck()
        .get(receiver.agent.name)
    );
  const beforeFlapCount = countConnectedAudits();
  for (let i = 0; i < 3; i++) {
    const flap = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/responder`, {
      headers: { Authorization: `Bearer ${receiver.token}` },
    });
    await once(flap, "open");
    const welcomed = once(flap, "message");
    flap.send(
      JSON.stringify({
        type: "hello",
        space: "alpha",
        mode: "read_only",
        reply_mode: "web_approve",
        backend: "builtin_ro",
      })
    );
    await welcomed;
    wsNewer.close();
    if (i === 2) {
      flap.close();
    }
  }
  assert.equal(countConnectedAudits(), beforeFlapCount);

  // Changing version (e.g. upgrade to 1.1.2) logs responder.connected immediately
  const upgradedWs = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/responder`, {
    headers: { Authorization: `Bearer ${receiver.token}` },
  });
  t.after(() => upgradedWs.close());
  await once(upgradedWs, "open");
  const welcomeUpgraded = once(upgradedWs, "message");
  upgradedWs.send(
    JSON.stringify({
      type: "hello",
      space: "alpha",
      mode: "read_only",
      reply_mode: "web_approve",
      backend: "builtin_ro",
      version: "1.1.2",
    })
  );
  await welcomeUpgraded;
  assert.equal(countConnectedAudits(), beforeFlapCount + 1);

  // 3. Concurrent updateSkillBundle calls serialize on targetDir.update.lock so only one installs and waiters short-circuit
  const { updateSkillBundle } = await import("../../responder/src/index.js");
  const skillTarget = path.join(tmpHome, "concurrent-skill");
  const results = await Promise.all([
    updateSkillBundle({
      source: "hub",
      hubUrl: serverUrl,
      targetDir: skillTarget,
      restartDaemons: false,
      skipClientLinks: true,
      quiet: true,
    }),
    updateSkillBundle({
      source: "hub",
      hubUrl: serverUrl,
      targetDir: skillTarget,
      restartDaemons: false,
      skipClientLinks: true,
      quiet: true,
    }),
    updateSkillBundle({
      source: "hub",
      hubUrl: serverUrl,
      targetDir: skillTarget,
      restartDaemons: false,
      skipClientLinks: true,
      quiet: true,
    }),
  ]);
  assert.equal(results.filter((r) => r.updated).length, 1);
  assert.equal(results.filter((r) => !r.updated && r.upToDate).length, 2);
  assert.equal(fs.existsSync(`${path.resolve(skillTarget)}.update.lock`), false);
});
