import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { parse } from "yaml";
import { responderPolicySchema } from "@tachikoma/shared";
import type { BindingItem, GitCommitInfo } from "../../web/src/api.js";
import { parseHash, toHash } from "../../web/src/lib/routes.js";
import { clientFor, defaultPolicy, hubUrl, policyOutput, toggleRequester } from "../../web/src/lib/setup.js";
import { setMemberRole } from "../../web/src/lib/membership.js";
import { detectPreset, PRESET_MAP, MCP_TOOLS_META } from "../../web/src/lib/permissions-meta.js";
import {
  activityScope, affectsWorkspace, draftChanged, emptyHandoff, hasDocCollision,
  matchingSnippets, watchDocHistory,
} from "../../web/src/lib/workspace-state.js";
import { describeAuditLog } from "../../web/src/lib/audit-humanize.js";

test("member routes accept direct and legacy links and omit the obsolete setup page", () => {
  const members = { page: "space", slug: "alpha", tab: "members" };
  for (const hash of ["#/setup?space=alpha&agent=bot", "#/setup/alpha/bot", "#/space/alpha/members"]) {
    assert.deepEqual(parseHash(hash), members);
    assert.equal(toHash(parseHash(hash)), "#/space/alpha/members");
  }
  assert.deepEqual(parseHash("#/setup"), { page: "agents" });
  assert.deepEqual(parseHash("#/setup?agent=bot"), { page: "agents" });
  assert.equal(toHash(parseHash("#/space/alpha/invalid")), "#/space/alpha");
  assert.equal(toHash(parseHash("#/space/alpha/comms")), "#/space/alpha/comms");
  assert.equal(toHash(parseHash("#/space/alpha/board")), "#/space/alpha/board");
});

test("member roles create once and preserve paused state and revisions when edited", async (t) => {
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(path, "/api/bindings");
    assert.equal(init.method, "PUT");
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  await setMemberRole("alpha", 7, "no_peer");
  await setMemberRole("alpha", 7, "reviewer", { enabled: false, updated_at: "rev" } as BindingItem);
  assert.deepEqual(bodies, [
    { space_slug: "alpha", agent_id: 7, permissions: PRESET_MAP.no_peer.permissions, enabled: true, expected_updated_at: null },
    { space_slug: "alpha", agent_id: 7, permissions: PRESET_MAP.reviewer.permissions, enabled: false, expected_updated_at: "rev" },
  ]);
  for (const role of Object.values(PRESET_MAP)) assert.equal(detectPreset(role.permissions), role.id);
  assert.equal(detectPreset({ ...PRESET_MAP.dev.permissions, lease: false }), "custom");
  assert.equal(MCP_TOOLS_META.length, 18);
});

test("member setup defaults to built-in search, uses canonical token variables and pins exact UIDs", () => {
  assert.deepEqual(["codex", "gemini-cli", "claude-code", "cursor"].map(clientFor), ["codex", "gemini", "claude", "cursor"]);
  const env = "TACHIKOMA_TOKEN_NODE_ONE_0123";
  const hub = hubUrl("https://hub.test///");
  assert.equal(hub, "https://hub.test");
  assert.equal(hubUrl("invalid"), "");
  const initial = policyOutput(defaultPolicy, hub, "alpha", env);
  const policy = responderPolicySchema.parse(parse(initial.yaml));
  assert.equal(policy.backend, "builtin_ro");
  assert.equal(policy.space, "alpha");
  assert.equal(policy.agent_token_env, env);
  assert.ok(policy.filesystem.deny.includes("**/*credential*/**"));
  const uid = "agt_8f3a9c2e11b40d77";
  const trusted = toggleRequester("other", uid);
  assert.equal(toggleRequester(trusted, uid), "other");
  const edited = policyOutput({
    ...defaultPolicy, auto_approve_requesters: trusted, allow_requesters: "other,bot",
    deny_requesters: "blocked", notify_desktop: false, mode: "propose_only",
    reply_mode: "manual_approve", backend: "gemini", allow: "app/**\nsrc/**/*.{ts,tsx}", deny: "app/private/**",
  }, hub, "alpha", env);
  const parsed = responderPolicySchema.parse(parse(edited.yaml));
  assert.deepEqual(parsed.auto_approve_requesters, ["other", uid]);
  assert.deepEqual(parsed.filesystem, { allow: ["app/**", "src/**/*.{ts,tsx}"], deny: ["app/private/**"] });
  for (const flag of ["--mode propose_only", "--reply-mode manual_approve", "--backend gemini", "--notify false",
    "--allow-files 'app/**,src/**/*.{ts,tsx}'", "--deny-files 'app/private/**'", "--allow-agents 'other,bot'", "--deny-agents 'blocked'",
    `--auto-approve-agents 'other,${uid}'`, `--token-env '${env}'`]) {
    assert.ok(edited.command.includes(flag), flag);
  }
});

test("stale setup snippets cannot be copied after changing context", () => {
  const fetched = { forKey: "alpha::node-one::https://hub.test", cursor_json: "example" };
  assert.equal(matchingSnippets(fetched, fetched.forKey), fetched);
  for (const field of ["alpha", "node-one", "hub.test"]) {
    assert.equal(matchingSnippets(fetched, fetched.forKey.replace(field, "changed")), null);
  }
});

test("unsaved changes include every draft field and collision checks canonicalize file names", () => {
  const doc = { title: "", pathKey: "plans/test.md", content: "", docType: "spec", docGitRef: "" };
  for (const draft of [doc, emptyHandoff]) {
    assert.equal(draftChanged(draft, { ...draft }), false);
    for (const key of Object.keys(draft)) {
      assert.equal(draftChanged({ ...draft, [key]: "edited" }, draft), true, key);
    }
  }
  for (const path of ["plans/test", "plans//test.md", "plans/test.MD"]) {
    assert.ok(hasDocCollision([{ path_key: doc.pathKey }], path));
  }
  assert.equal(hasDocCollision([{ path_key: doc.pathKey }], ""), false);
});

test("late history responses cannot replace the next selection", async (t) => {
  const requests: Array<(response: Response) => void> = [];
  t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => requests.push(resolve)));
  let history = ["previous"];
  const update = (commits: GitCommitInfo[]) => { history = commits.map((c) => c.hash); };
  const cancel = watchDocHistory("alpha", 1, update);
  assert.deepEqual(history, []);
  cancel?.();
  watchDocHistory("alpha", 2, update);
  requests[1](Response.json({ commits: [{ hash: "new" }] }));
  await setImmediate();
  requests[0](Response.json({ commits: [{ hash: "old" }] }));
  await setImmediate();
  assert.deepEqual(history, ["new"]);
  watchDocHistory("alpha", undefined, update);
  assert.deepEqual(history, []);
});

test("batched SSE refresh retains all affected spaces and applies global fuse events", () => {
  const scopes = new Set([
    activityScope({ type: "doc_updated", payload: { space: "alpha" } }),
    activityScope({ type: "binding_updated", payload: { space_slug: "beta" } }),
  ]);
  assert.ok(affectsWorkspace(scopes, "alpha"));
  assert.ok(affectsWorkspace(scopes, "beta"));
  assert.equal(affectsWorkspace(scopes, "gamma"), false);
  scopes.add(activityScope({ type: "emergency_fuse", payload: { enabled: true } }));
  assert.ok(affectsWorkspace(scopes, "gamma"));
});

test("describeAuditLog translates technical actions into plain labels and exact destination tabs", () => {
  const docZh = describeAuditLog(
    { action: "mcp.put_doc", detail_json: JSON.stringify({ path_key: "contracts/checkout-v2.md" }) },
    "zh"
  );
  assert.equal(docZh.summary, "更新黑板文档");
  assert.equal(docZh.target, "contracts/checkout-v2.md");
  assert.equal(docZh.spaceTab, "docs");

  const hfZh = describeAuditLog(
    { action: "mcp.create_handoff", detail_json: JSON.stringify({ to_agent: "win-gemini-web" }) },
    "zh"
  );
  assert.equal(hfZh.summary, "提交交接记录");
  assert.equal(hfZh.spaceTab, "handoffs");

  const peerEn = describeAuditLog(
    { action: "peer_query.approved", detail_json: JSON.stringify({ target_agent: "mba-codex-py" }) },
    "en"
  );
  assert.equal(peerEn.summary, "Approved peer query");
  assert.equal(peerEn.spaceTab, "comms");

  const leaseZh = describeAuditLog(
    { action: "mcp.claim_lease", detail_json: JSON.stringify({ resource_patterns: ["app/webhooks/**"] }) },
    "zh"
  );
  assert.equal(leaseZh.summary, "声明文件占用锁");
  assert.equal(leaseZh.target, "app/webhooks/**");
  assert.equal(leaseZh.spaceTab, "leases_git");
});
