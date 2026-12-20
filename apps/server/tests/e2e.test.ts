import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { createTachikomaApp } from "../src/app.js";

async function mcpPost(
  baseUrl: string,
  spaceSlug: string,
  token: string,
  body: Record<string, unknown>
) {
  const res = await fetch(`${baseUrl}/mcp/spaces/${spaceSlug}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  if (text.includes("data: ")) {
    const dataLine = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .pop();
    json = dataLine ? JSON.parse(dataLine.slice(6)) : null;
  } else {
    json = text ? JSON.parse(text) : null;
  }
  return { status: res.status, json: json as Record<string, unknown> };
}

test("Tachikoma full end-to-end flow: auth, isolation, RBAC, Git handoffs/docs, DLP, leases & live peer query", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tachikoma-e2e-"));
  const instance = createTachikomaApp({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    adminUsername: "admin",
    adminPassword: "test-password-123",
  });

  await new Promise<void>((resolve) => instance.server.listen(0, "127.0.0.1", resolve));
  const addr = instance.server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Admin Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "test-password-123" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie.startsWith("tachikoma_session="));

    const adminFetch = async (p: string, init?: RequestInit) => {
      const r = await fetch(`${baseUrl}/api${p}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          ...(init?.headers ?? {}),
        },
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };

    // 2. Create two isolated spaces: alpha & beta
    assert.equal(
      (await adminFetch("/spaces", { method: "POST", body: JSON.stringify({ slug: "alpha", name: "Alpha" }) })).status,
      201
    );
    assert.equal(
      (await adminFetch("/spaces", { method: "POST", body: JSON.stringify({ slug: "beta", name: "Beta" }) })).status,
      201
    );

    // 3. Register two agents: mac-codex (dev) and pc-gemini (readonly + accept_peer)
    const a1 = await adminFetch("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "mac-codex", display_name: "Mac Codex", tool_type: "codex" }),
    });
    const a2 = await adminFetch("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "pc-gemini", display_name: "PC Gemini", tool_type: "gemini-cli" }),
    });
    assert.equal(a1.status, 201);
    assert.equal(a2.status, 201);
    const token1 = String(a1.body.token);
    const token2 = String(a2.body.token);
    const id1 = (a1.body.agent as { id: number }).id;
    const id2 = (a2.body.agent as { id: number }).id;

    // Bind both ONLY to alpha (neither to beta)
    await adminFetch("/bindings", {
      method: "PUT",
      body: JSON.stringify({
        space_slug: "alpha",
        agent_id: id1,
        enabled: true,
        permissions: {
          read: true,
          write_docs: true,
          handoff: true,
          mail: true,
          lease: true,
          ask_peer: true,
          accept_peer: false,
        },
      }),
    });
    await adminFetch("/bindings", {
      method: "PUT",
      body: JSON.stringify({
        space_slug: "alpha",
        agent_id: id2,
        enabled: true,
        permissions: {
          read: true,
          write_docs: false,
          handoff: false,
          mail: false,
          lease: false,
          ask_peer: false,
          accept_peer: true,
        },
      }),
    });

    // 4. Verify Space Isolation: mac-codex CANNOT access beta
    const crossSpace = await mcpPost(baseUrl, "beta", token1, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    assert.equal(crossSpace.status, 403);

    // 5. Verify Dynamic tools/list RBAC filtering for pc-gemini (readonly)
    const roList = await mcpPost(baseUrl, "alpha", token2, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    assert.equal(roList.status, 200);
    const roTools = ((roList.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(roTools.includes("get_latest_handoff"));
    assert.ok(!roTools.includes("put_doc"));
    assert.ok(!roTools.includes("create_handoff"));

    // 6. Verify tools/call double enforcement (pc-gemini tries calling put_doc directly)
    const roWrite = await mcpPost(baseUrl, "alpha", token2, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "put_doc", arguments: { path_key: "x.md", title: "X", content_md: "hi" } },
    });
    assert.equal((roWrite.json.result as { isError?: boolean }).isError, true);

    // 7. mac-codex writes a doc containing an OpenAI-style key -> DLP redacts it & commits to Git!
    const docWrite = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "put_doc",
        arguments: {
          path_key: "contracts/auth.md",
          doc_type: "contract",
          title: "Auth Contract",
          content_md: "Never leak sk-proj-abcdefghijklmnopqrstuvwxyz123456 in docs.",
          git_ref: "feat/auth",
        },
      },
    });
    assert.equal(docWrite.status, 200);
    const docRes = JSON.parse(
      ((docWrite.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.ok(docRes.content_md.includes("[REDACTED:OPENAI_KEY]"));
    assert.ok(!docRes.content_md.includes("sk-proj-"));
    assert.ok(docRes.git_commit);

    // 8. mac-codex creates a structured Handoff -> Git-backed & readable by pc-gemini
    const hfCreate = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "create_handoff",
        arguments: {
          git_branch: "feat/auth",
          git_commit: "a1b2c3d",
          done_summary: "Implemented JWT middleware",
          verification_status: "12/12 unit tests passed",
          key_decisions: ["Use scrypt for admin password"],
          dead_ends: ["Avoid stateful MCP sessions across container restarts"],
          next_entry_points: ["apps/server/src/mcp-gateway.ts"],
        },
      },
    });
    assert.equal(hfCreate.status, 200);

    const hfRead = await mcpPost(baseUrl, "alpha", token2, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "get_latest_handoff", arguments: {} },
    });
    const latestHf = JSON.parse(
      ((hfRead.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(latestHf.git_commit, "a1b2c3d");
    assert.equal(latestHf.dead_ends[0], "Avoid stateful MCP sessions across container restarts");

    // 9. Connect mock pc-gemini Responder via outbound WebSocket & test ask_peer_agent!
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/responder`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            space: "alpha",
            mode: "read_only",
            reply_mode: "auto_reply",
            backend: "builtin_ro",
            machine: "pc-win",
          })
        );
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "welcome") resolve();
        if (msg.type === "peer_query_request") {
          ws.send(
            JSON.stringify({
              type: "peer_query_result",
              query_id: msg.query_id,
              status: "answered",
              answer_md: "Checked `src/auth.ts`: token TTL is 7 days.",
              files_read: ["src/auth.ts"],
              redacted_count: 0,
            })
          );
        }
      });
      ws.on("error", reject);
    });

    const peerAsk = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "ask_peer_agent",
        arguments: {
          target_agent: "pc-gemini",
          question: "What is the token TTL in your local branch?",
          timeout_seconds: 15,
        },
      },
    });
    const peerData = JSON.parse(
      ((peerAsk.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(peerData.status, "answered");
    assert.ok(peerData.answer.includes("token TTL is 7 days"));
    assert.ok(peerData.answer.includes('<teammate_context source="pc-gemini"'));

    // 9b. Peer Query Circuit Breaker: set max_per_window=2, verify 3rd query trips breaker & admin reset clears it
    await adminFetch("/settings", {
      method: "PUT",
      body: JSON.stringify({
        circuit_breaker: {
          max_per_window: 2,
          window_minutes: 10,
          max_consecutive_failures: 2,
          cooldown_minutes: 15,
        },
      }),
    });
    // 2nd query in window succeeds
    const peerAsk2 = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 71,
      method: "tools/call",
      params: { target_agent: "pc-gemini", name: "ask_peer_agent", arguments: { target_agent: "pc-gemini", question: "Second check?", timeout_seconds: 15 } },
    });
    assert.equal((peerAsk2.json.result as { isError?: boolean }).isError, undefined);

    // 3rd query in window trips rate-limit circuit breaker!
    const peerAsk3 = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 72,
      method: "tools/call",
      params: { name: "ask_peer_agent", arguments: { target_agent: "pc-gemini", question: "Spam query 3!", timeout_seconds: 15 } },
    });
    assert.equal((peerAsk3.json.result as { isError?: boolean }).isError, true);
    assert.ok(
      ((peerAsk3.json.result as { content: Array<{ text: string }> }).content[0]).text.includes(
        "Circuit breaker tripped"
      )
    );

    const cbStatus = await adminFetch("/circuit-breaker");
    assert.equal((cbStatus.body.tripped as unknown[]).length, 1);

    // Admin resets breaker -> queries allowed again!
    await adminFetch("/circuit-breaker/reset", {
      method: "POST",
      body: JSON.stringify({ space_slug: "alpha", agent_name: "mac-codex" }),
    });
    const cbAfterReset = await adminFetch("/circuit-breaker");
    assert.equal((cbAfterReset.body.tripped as unknown[]).length, 0);

    // 9b-2. Anti-recursion guard: give pc-gemini ask_peer too, and have pc-gemini try to query mac-codex while answering!
    await adminFetch("/bindings", {
      method: "PUT",
      body: JSON.stringify({
        space_slug: "alpha",
        agent_id: id2,
        enabled: true,
        permissions: {
          read: true,
          write_docs: false,
          handoff: false,
          mail: false,
          lease: false,
          ask_peer: true,
          accept_peer: true,
        },
      }),
    });

    // Replace WS listener to test recursion + failure auto-trip
    ws.removeAllListeners("message");
    let mode: "recurse" | "deny" = "recurse";
    let recursionBlockedText = "";
    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "peer_query_request") {
        if (mode === "recurse") {
          const nested = await mcpPost(baseUrl, "alpha", token2, {
            jsonrpc: "2.0",
            id: 75,
            method: "tools/call",
            params: {
              name: "ask_peer_agent",
              arguments: { target_agent: "mac-codex", question: "Nested bounce!", timeout_seconds: 10 },
            },
          });
          recursionBlockedText =
            ((nested.json.result as { content: Array<{ text: string }> }).content[0]).text;
          ws.send(
            JSON.stringify({
              type: "peer_query_result",
              query_id: msg.query_id,
              status: "answered",
              answer_md: "Answered without recursion",
              files_read: [],
              redacted_count: 0,
            })
          );
        } else {
          ws.send(
            JSON.stringify({
              type: "peer_query_result",
              query_id: msg.query_id,
              status: "denied",
              answer_md: "",
              files_read: [],
              redacted_count: 0,
              error_message: "Owner denied",
            })
          );
        }
      }
    });

    // Also allow mac-codex to accept_peer so recursion check hits anti-recursion guard (not TARGET_DENIES_PEER)
    await adminFetch("/bindings", {
      method: "PUT",
      body: JSON.stringify({
        space_slug: "alpha",
        agent_id: id1,
        enabled: true,
        permissions: {
          read: true,
          write_docs: true,
          handoff: true,
          mail: true,
          lease: true,
          ask_peer: true,
          accept_peer: true,
        },
      }),
    });

    await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 76,
      method: "tools/call",
      params: { name: "ask_peer_agent", arguments: { target_agent: "pc-gemini", question: "Trigger nested check", timeout_seconds: 15 } },
    });
    assert.ok(recursionBlockedText.includes("Anti-recursion guard"));

    // 9b-3. Consecutive failure auto-trip (max_consecutive_failures=2)
    await adminFetch("/settings", {
      method: "PUT",
      body: JSON.stringify({
        circuit_breaker: { max_per_window: 10, window_minutes: 10, max_consecutive_failures: 2, cooldown_minutes: 15 },
      }),
    });
    mode = "deny";
    await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: "ask_peer_agent", arguments: { target_agent: "pc-gemini", question: "Deny 1", timeout_seconds: 15 } },
    });
    await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 78,
      method: "tools/call",
      params: { name: "ask_peer_agent", arguments: { target_agent: "pc-gemini", question: "Deny 2", timeout_seconds: 15 } },
    });
    const cbFailStatus = await adminFetch("/circuit-breaker");
    assert.equal((cbFailStatus.body.tripped as unknown[]).length, 1);
    await adminFetch("/circuit-breaker/reset", { method: "POST", body: JSON.stringify({}) });

    ws.close();

    // 9c. Reject unsafe javascript: PR URL on create_handoff
    const badPr = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 79,
      method: "tools/call",
      params: {
        name: "create_handoff",
        arguments: {
          git_branch: "main",
          git_commit: "deadbeef",
          pr_url: "javascript:alert(1)",
          done_summary: "Bad PR link",
          verification_status: "none",
        },
      },
    });
    assert.equal((badPr.json.result as { isError?: boolean }).isError, true);

    // 9d. Blackboard Pin, FTS5 Search, Git-backed Delete + verify Git history retains deletion & FTS cleared
    const pinRes = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 73,
      method: "tools/call",
      params: { name: "pin_doc", arguments: { path_key: "contracts/auth.md", pinned: true } },
    });
    const pinnedDoc = JSON.parse(
      ((pinRes.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(pinnedDoc.pinned, 1);

    const searchRes = await adminFetch("/spaces/alpha/search?q=Auth");
    assert.ok((searchRes.body.results as unknown[]).length >= 1);

    const delDoc = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 74,
      method: "tools/call",
      params: { name: "delete_doc", arguments: { path_key: "contracts/auth.md" } },
    });
    const delInfo = JSON.parse(
      ((delDoc.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(delInfo.deleted, true);
    assert.ok(delInfo.git_commit);

    // Verify FTS no longer returns deleted doc AND Git log recorded deletion commit
    const searchAfterDel = await adminFetch("/spaces/alpha/search?q=Auth");
    const docMatchesAfterDel = (
      searchAfterDel.body.results as Array<{ entity_type: string }>
    ).filter((r) => r.entity_type === "doc");
    assert.equal(docMatchesAfterDel.length, 0);

    const spaceDetail = await adminFetch("/spaces/alpha/detail");
    const gitLog = spaceDetail.body.git_log as Array<{ subject: string }>;
    assert.ok(gitLog.some((c) => c.subject.includes("docs: delete contracts/auth.md")));

    // 9e. Space PATCH & DELETE + accurate total_handoffs
    const patchSpace = await adminFetch("/spaces/beta", {
      method: "PATCH",
      body: JSON.stringify({ name: "Beta Renamed", description: "Updated" }),
    });
    assert.equal(patchSpace.status, 200);
    assert.equal((patchSpace.body.space as { name: string }).name, "Beta Renamed");

    const badPatch = await adminFetch("/spaces/beta", {
      method: "PATCH",
      body: JSON.stringify({ name: "   " }),
    });
    assert.equal(badPatch.status, 400);

    const delSpace = await adminFetch("/spaces/beta", { method: "DELETE" });
    assert.equal(delSpace.status, 200);

    const ov = await adminFetch("/overview");
    assert.equal(ov.body.total_handoffs, 1);
    assert.equal((ov.body.spaces as unknown[]).length, 1);

    // Restore pc-gemini readonly binding for step 10 check
    await adminFetch("/bindings", {
      method: "PUT",
      body: JSON.stringify({
        space_slug: "alpha",
        agent_id: id2,
        enabled: true,
        permissions: { read: true, write_docs: false, handoff: false, mail: false, lease: false, ask_peer: false, accept_peer: true },
      }),
    });

    // 10. Emergency Read-Only Fuse hides mutating tools even for dev agent
    await adminFetch("/settings", {
      method: "PUT",
      body: JSON.stringify({ emergency_read_only: true }),
    });
    const fusedList = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/list",
    });
    const fusedTools = ((fusedList.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(fusedTools.includes("get_workspace_brief"));
    assert.ok(!fusedTools.includes("put_doc"));
    assert.ok(!fusedTools.includes("ask_peer_agent"));

    // Release fuse for Step 11 invite self-registration checks
    await adminFetch("/settings", {
      method: "PUT",
      body: JSON.stringify({ emergency_read_only: false }),
    });

    // 11. Space Invite Token + Skill One-Step Self-Registration
    const createInv = await adminFetch("/spaces/alpha/invites", {
      method: "POST",
      body: JSON.stringify({
        label: "Laptop Onboarding",
        preset: "contributor_no_peer",
        max_uses: 2,
        ttl_hours: 24,
      }),
    });
    assert.equal(createInv.status, 201);
    const inviteToken = String(createInv.body.token);
    assert.ok(inviteToken.startsWith("tkjoin_"));
    assert.ok(String(createInv.body.join_cmd).includes("join-space.sh"));

    // 11a. New agent self-registers; requesting existing name "mac-codex" must NOT hijack mac-codex!
    const join1Res = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        invite_token: inviteToken,
        agent_name: "mac-codex",
        tool_type: "claude-code",
        machine_label: "Work Laptop",
      }),
    });
    assert.equal(join1Res.status, 201);
    const join1 = (await join1Res.json()) as {
      agent: { name: string };
      agent_token: string;
      reused_existing_agent: boolean;
      space: { slug: string };
    };
    assert.equal(join1.reused_existing_agent, false);
    assert.notEqual(join1.agent.name, "mac-codex"); // safely uniquified, no hijacking!
    assert.ok(join1.agent_token.startsWith("tachi_"));
    assert.equal(join1.space.slug, "alpha");

    // Self-registered agent immediately has MCP access matching contributor_no_peer preset
    const selfRegList = await mcpPost(baseUrl, "alpha", join1.agent_token, {
      jsonrpc: "2.0",
      id: 91,
      method: "tools/list",
    });
    const selfRegTools = ((selfRegList.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(selfRegTools.includes("put_doc"));
    assert.ok(!selfRegTools.includes("ask_peer_agent"));

    // 11b. Second join consumes final use -> third join must be rejected with 403 INVITE_EXHAUSTED
    const join2Res = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        invite_token: inviteToken,
        tool_type: "gemini-cli",
        machine_label: "Linux Box",
      }),
    });
    assert.equal(join2Res.status, 201);

    const join3Res = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        invite_token: inviteToken,
        tool_type: "codex",
      }),
    });
    assert.equal(join3Res.status, 403);
    const join3Err = (await join3Res.json()) as { code?: string };
    assert.equal(join3Err.code, "INVITE_EXHAUSTED");

    // 11c. Existing agent reuses its own token to join a new space "gamma" without duplicating identity
    await adminFetch("/spaces", {
      method: "POST",
      body: JSON.stringify({ slug: "gamma", name: "Gamma" }),
    });
    const gammaInv = await adminFetch("/spaces/gamma/invites", {
      method: "POST",
      body: JSON.stringify({ preset: "readonly", max_uses: 3, ttl_hours: 1 }),
    });
    const gammaToken = String(gammaInv.body.token);
    const gammaInviteId = (gammaInv.body.invite as { id: number }).id;

    const reuseRes = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        invite_token: gammaToken,
        existing_agent_token: join1.agent_token,
      }),
    });
    assert.equal(reuseRes.status, 201);
    const reuseBody = (await reuseRes.json()) as {
      reused_existing_agent: boolean;
      agent: { name: string };
      agent_token: string | null;
    };
    assert.equal(reuseBody.reused_existing_agent, true);
    assert.equal(reuseBody.agent.name, join1.agent.name);
    assert.equal(reuseBody.agent_token, null);

    // Verify readonly access on gamma immediately works with the same token
    const gammaList = await mcpPost(baseUrl, "gamma", join1.agent_token, {
      jsonrpc: "2.0",
      id: 92,
      method: "tools/list",
    });
    const gammaTools = ((gammaList.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(gammaTools.includes("get_workspace_brief"));
    assert.ok(!gammaTools.includes("put_doc"));

    // 11d. Revoking invite blocks further joins
    await adminFetch(`/spaces/gamma/invites/${gammaInviteId}/revoke`, { method: "POST" });
    const revokedJoin = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invite_token: gammaToken, tool_type: "codex" }),
    });
    assert.equal(revokedJoin.status, 403);
    const revokedErr = (await revokedJoin.json()) as { code?: string };
    assert.equal(revokedErr.code, "INVITE_REVOKED");
  } finally {
    await instance.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Web Console peer query approval flow (approve, reject, notify, auto_approve_requesters, setup policy-script)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tachikoma-web-approve-"));
  const instance = createTachikomaApp({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    adminUsername: "admin",
    adminPassword: "test-password-123",
    publicBaseUrl: "https://hub.example.ts.net",
  });

  await new Promise<void>((resolve) => instance.server.listen(0, "127.0.0.1", resolve));
  const addr = instance.server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "test-password-123" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";

    const adminFetch = async (p: string, init?: RequestInit) => {
      const r = await fetch(`${baseUrl}/api${p}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          ...(init?.headers ?? {}),
        },
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };

    // Verify public GET /api/setup/policy-script and setup snippets include init-policy.sh
    const policyScriptRes = await fetch(`${baseUrl}/api/setup/policy-script`);
    assert.equal(policyScriptRes.status, 200);
    const policyScriptText = await policyScriptRes.text();
    assert.ok(policyScriptText.includes("policy.yaml"));

    const snippets = await adminFetch("/setup/snippets", {
      method: "POST",
      body: JSON.stringify({ space_slug: "alpha", agent_name: "mac-codex" }),
    });
    assert.equal(snippets.status, 200);
    assert.ok(String(snippets.body.skill_install_cmd).includes("/api/setup/policy-script"));
    assert.ok(String(snippets.body.skill_install_cmd).includes("init-policy.sh"));

    // Setup space + 3 agents (mac-codex, linux-claude, pc-gemini)
    assert.equal(
      (await adminFetch("/spaces", { method: "POST", body: JSON.stringify({ slug: "alpha", name: "Alpha" }) })).status,
      201
    );
    const a1 = await adminFetch("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "mac-codex", display_name: "Mac Codex", tool_type: "codex" }),
    });
    const a2 = await adminFetch("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "pc-gemini", display_name: "PC Gemini", tool_type: "gemini-cli" }),
    });
    const a3 = await adminFetch("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "linux-claude", display_name: "Linux Claude", tool_type: "claude-code" }),
    });
    const token1 = String(a1.body.token);
    const token2 = String(a2.body.token);
    const token3 = String(a3.body.token);
    const id1 = (a1.body.agent as { id: number }).id;
    const id2 = (a2.body.agent as { id: number }).id;
    const id3 = (a3.body.agent as { id: number }).id;

    // Raise circuit breaker thresholds so multiple test queries don't trip it
    await adminFetch("/settings", {
      method: "PUT",
      body: JSON.stringify({
        circuit_breaker: { max_per_window: 20, window_minutes: 10, max_consecutive_failures: 10, cooldown_minutes: 5 },
      }),
    });

    for (const [agentId, perms] of [
      [id1, { read: true, write_docs: true, handoff: true, mail: true, lease: true, ask_peer: true, accept_peer: false }],
      [id2, { read: true, write_docs: false, handoff: false, mail: false, lease: false, ask_peer: false, accept_peer: true }],
      [id3, { read: true, write_docs: false, handoff: false, mail: false, lease: false, ask_peer: true, accept_peer: false }],
    ] as const) {
      await adminFetch("/bindings", {
        method: "PUT",
        body: JSON.stringify({ space_slug: "alpha", agent_id: agentId, enabled: true, permissions: perms }),
      });
    }

    // Helper to connect a responder WS
    const connectResponder = async (autoApproveRequesters: string[] = []) => {
      const receivedNotifies: Array<Record<string, unknown>> = [];
      const receivedRequests: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/responder`, {
        headers: { Authorization: `Bearer ${token2}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => {
          ws.send(
            JSON.stringify({
              type: "hello",
              space: "alpha",
              mode: "read_only",
              reply_mode: "web_approve",
              auto_approve_requesters: autoApproveRequesters,
              backend: "builtin_ro",
              machine: "pc-win",
            })
          );
        });
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (msg.type === "welcome") resolve();
          if (msg.type === "peer_query_notify") {
            receivedNotifies.push(msg);
          }
          if (msg.type === "peer_query_request") {
            receivedRequests.push(msg);
            ws.send(
              JSON.stringify({
                type: "peer_query_result",
                query_id: msg.query_id,
                status: "answered",
                answer_md: `Answered (pre_approved=${String(msg.pre_approved)})`,
                files_read: ["src/app.ts"],
                redacted_count: 0,
              })
            );
          }
        });
        ws.on("error", reject);
      });
      return { ws, receivedNotifies, receivedRequests };
    };

    const waitForPendingApproval = async () => {
      for (let i = 0; i < 40; i++) {
        const ov = await adminFetch("/overview");
        const pending = (ov.body.pending_peer_approvals ?? []) as Array<Record<string, unknown>>;
        if (pending.length > 0) return pending;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for pending_peer_approvals");
    };

    // 1. web_approve + Admin Approve flow
    const r1 = await connectResponder([]);
    const ask1Promise = mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "ask_peer_agent",
        arguments: {
          target_agent: "pc-gemini",
          question: "Check local Redis config?",
          context_hint: "Looking for port",
          timeout_seconds: 15,
        },
      },
    });

    const pending1 = await waitForPendingApproval();
    assert.equal(pending1.length, 1);
    assert.equal(pending1[0].space_slug, "alpha");
    assert.equal(pending1[0].from_agent, "mac-codex");
    assert.equal(pending1[0].target_agent, "pc-gemini");
    assert.equal(pending1[0].question, "Check local Redis config?");
    assert.equal(pending1[0].context_hint, "Looking for port");
    const qid1 = String(pending1[0].id);

    // Responder must have received peer_query_notify with approve_url, and NOT yet peer_query_request
    assert.equal(r1.receivedNotifies.length, 1);
    assert.equal(r1.receivedNotifies[0].query_id, qid1);
    assert.equal(r1.receivedNotifies[0].approve_url, "https://hub.example.ts.net/#/space/alpha/comms");
    assert.equal(r1.receivedRequests.length, 0);

    // Admin approves!
    const approveRes = await adminFetch(`/spaces/alpha/peer-queries/${qid1}/approve`, { method: "POST" });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.ok, true);
    assert.equal(approveRes.body.status, "approved");

    const ask1 = await ask1Promise;
    const ask1Data = JSON.parse(
      ((ask1.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(ask1Data.status, "answered");
    assert.equal(r1.receivedRequests.length, 1);
    assert.equal(r1.receivedRequests[0].pre_approved, true);
    assert.ok(String(ask1Data.answer).includes("pre_approved=true"));

    // Overview pending queue is now empty
    const ovAfterApprove = await adminFetch("/overview");
    assert.equal((ovAfterApprove.body.pending_peer_approvals as unknown[]).length, 0);

    // 2. web_approve + Admin Reject flow
    const ask2Promise = mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: {
        name: "ask_peer_agent",
        arguments: {
          target_agent: "pc-gemini",
          question: "Dump production keys?",
          timeout_seconds: 15,
        },
      },
    });

    const pending2 = await waitForPendingApproval();
    const qid2 = String(pending2[0].id);
    const rejectRes = await adminFetch(`/spaces/alpha/peer-queries/${qid2}/reject`, { method: "POST" });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.body.ok, true);
    assert.equal(rejectRes.body.status, "denied");

    const ask2 = await ask2Promise;
    const ask2Data = JSON.parse(
      ((ask2.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(ask2Data.status, "denied");
    assert.equal(ask2Data.error_message, "Rejected in Web Console");
    // Responder never received a second peer_query_request
    assert.equal(r1.receivedRequests.length, 1);

    r1.ws.close();

    // 3. auto_approve_requesters bypasses awaiting_approval for trusted agent, still gates others
    const r2 = await connectResponder(["mac-codex"]);
    const askAuto = await mcpPost(baseUrl, "alpha", token1, {
      jsonrpc: "2.0",
      id: 103,
      method: "tools/call",
      params: {
        name: "ask_peer_agent",
        arguments: {
          target_agent: "pc-gemini",
          question: "Trusted auto-approved check",
          timeout_seconds: 15,
        },
      },
    });
    const askAutoData = JSON.parse(
      ((askAuto.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(askAutoData.status, "answered");
    assert.equal(r2.receivedNotifies.length, 0);
    assert.equal(r2.receivedRequests.length, 1);
    assert.equal(r2.receivedRequests[0].pre_approved, true);

    // Non-listed agent (linux-claude) still triggers awaiting_approval
    const askOtherPromise = mcpPost(baseUrl, "alpha", token3, {
      jsonrpc: "2.0",
      id: 104,
      method: "tools/call",
      params: {
        name: "ask_peer_agent",
        arguments: {
          target_agent: "pc-gemini",
          question: "Untrusted agent question",
          timeout_seconds: 15,
        },
      },
    });
    const pending3 = await waitForPendingApproval();
    assert.equal(pending3[0].from_agent, "linux-claude");
    assert.equal(r2.receivedNotifies.length, 1);
    await adminFetch(`/spaces/alpha/peer-queries/${String(pending3[0].id)}/reject`, { method: "POST" });
    const askOther = await askOtherPromise;
    const askOtherData = JSON.parse(
      ((askOther.json.result as { content: Array<{ text: string }> }).content[0]).text
    );
    assert.equal(askOtherData.status, "denied");

    r2.ws.close();
  } finally {
    await instance.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
