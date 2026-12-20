import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import WebSocket from "ws";
import {
  createHandoffSchema,
  responderPolicySchema,
} from "@tachikoma/shared";
import { createTachikomaApp } from "../src/app.js";
import { ServiceError } from "../src/services.js";
import { LocalSandbox } from "../../responder/src/sandbox.js";

const skillsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../skills/tachikoma");
const execFileAsync = promisify(execFile);

test("LocalSandbox blocks nested secrets inside allowed directories, supports brace globs & Python defaults, and rejects 'admin' name spoofing", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tk-glob-boundary-"));
  try {
    fs.mkdirSync(path.join(repo, "src", "components"), { recursive: true });
    fs.mkdirSync(path.join(repo, "app", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "index.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repo, "src", "components", "View.tsx"), "export const v = 2;\n");
    fs.writeFileSync(path.join(repo, "src", "components", "legacy.js"), "module.exports = 3;\n");
    fs.writeFileSync(path.join(repo, "src", ".env"), "DB_PASS=topsecret123\n");
    fs.writeFileSync(path.join(repo, "src", "components", ".env.local"), "JWT=secret\n");
    fs.writeFileSync(path.join(repo, "src", "cert.pem"), "PRIVATE_CERT\n");
    fs.writeFileSync(path.join(repo, "app", "main.py"), "FASTAPI_PORT = 8000\n");
    fs.writeFileSync(path.join(repo, "app", "secrets", "prod.yaml"), "password: 123\n");
    fs.writeFileSync(path.join(repo, "pyproject.toml"), '[project]\nname = "demo"\n');

    // 1. Default policy: Python + TS files allowed, nested secrets strictly denied!
    const defaultPolicy = responderPolicySchema.parse({
      space: "alpha",
      server_url: "https://hub.example.ts.net",
      repo_root: repo,
      allow_requesters: ["trusted-peer"],
      filesystem: {},
    });
    const sb = new LocalSandbox(defaultPolicy);

    assert.equal(sb.isRelPathAllowed("src/index.ts"), true);
    assert.equal(sb.isRelPathAllowed("app/main.py"), true);
    assert.equal(sb.isRelPathAllowed("pyproject.toml"), true);

    // Critical nested-deny checks inside allowed src/** and app/**
    assert.equal(sb.isRelPathAllowed(".env"), false);
    assert.equal(sb.isRelPathAllowed("src/.env"), false);
    assert.equal(sb.isRelPathAllowed("src/components/.env.local"), false);
    assert.equal(sb.isRelPathAllowed("src/cert.pem"), false);
    assert.equal(sb.isRelPathAllowed("app/secrets/prod.yaml"), false);
    assert.equal(sb.readAllowedFile("src/.env"), null);

    // Agent named "admin" must NOT bypass allow_requesters unless server attests human_admin
    assert.equal(sb.isRequesterAllowed("admin", "agent"), false);
    assert.equal(sb.isRequesterAllowed("admin", "human_admin"), true);

    // 2. Brace-expansion glob support: src/**/*.{ts,tsx}
    const bracePolicy = responderPolicySchema.parse({
      space: "alpha",
      server_url: "https://hub.example.ts.net",
      repo_root: repo,
      filesystem: {
        allow: ["src/**/*.{ts,tsx}"],
        deny: ["**/.env*"],
      },
    });
    const braceSb = new LocalSandbox(bracePolicy);
    assert.equal(braceSb.isRelPathAllowed("src/index.ts"), true);
    assert.equal(braceSb.isRelPathAllowed("src/components/View.tsx"), true);
    assert.equal(braceSb.isRelPathAllowed("src/components/legacy.js"), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Security boundaries: reserved identities, handoff traversal, canonical doc locks, space disk+FTS deletion, WS revocation & malformed frame resilience", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tk-sec-e2e-"));
  const inst = createTachikomaApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    dbPath: path.join(dataDir, "hub.sqlite"),
    workspacesDir: path.join(dataDir, "workspaces"),
    skillsDir,
    adminUsername: "admin",
    adminPassword: "test-password-123",
    sessionSecret: "unit-test-secret-key",
  });

  await new Promise<void>((resolve) => inst.server.listen(0, "127.0.0.1", () => resolve()));
  const addr = inst.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Handoff task_slug traversal rejected by schema
    assert.throws(() =>
      createHandoffSchema.parse({
        task_slug: "x/../../docs/design",
        git_branch: "main",
        git_commit: "abc1234",
        done_summary: "bad",
        verification_status: "bad",
      })
    );

    // 2. Admin login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "test-password-123" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const adminFetch = (p: string, init: RequestInit = {}) =>
      fetch(`${baseUrl}/api${p}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          ...(init.headers || {}),
        },
      });

    // Cross-origin CSRF attempt rejected
    const csrfRes = await adminFetch("/spaces", {
      method: "POST",
      headers: { Origin: "https://evil.example.com" },
      body: JSON.stringify({ slug: "csrf-space", name: "CSRF" }),
    });
    assert.equal(csrfRes.status, 403);

    // Reserved agent name rejected on admin create & invite join
    const reservedCreate = await adminFetch("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "admin", display_name: "Fake Admin", tool_type: "codex" }),
    });
    assert.equal(reservedCreate.status, 400);

    const spCreate = await adminFetch("/spaces", {
      method: "POST",
      body: JSON.stringify({ slug: "sec-space", name: "Sec Space" }),
    });
    assert.equal(spCreate.status, 201);
    const spaceId = ((await spCreate.json()) as { space: { id: number } }).space.id;

    const invRes = await adminFetch("/spaces/sec-space/invites", {
      method: "POST",
      body: JSON.stringify({ preset: "dev", max_uses: 5, ttl_hours: 1 }),
    });
    const invToken = ((await invRes.json()) as { token: string }).token;

    const reservedJoin = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invite_token: invToken, agent_name: "admin", tool_type: "codex" }),
    });
    assert.equal(reservedJoin.status, 400);

    // Pairing requires poll_secret
    const pairReq = await fetch(`${baseUrl}/api/pair/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "pair-bot", display_name: "Pair Bot", tool_type: "codex" }),
    });
    assert.equal(pairReq.status, 201);
    const pairData = (await pairReq.json()) as { code: string; poll_secret: string };
    const unauthPoll = await fetch(`${baseUrl}/api/pair/poll/${pairData.code}`);
    assert.equal(unauthPoll.status, 403);
    const authPoll = await fetch(`${baseUrl}/api/pair/poll/${pairData.code}`, {
      headers: { "x-pairing-secret": pairData.poll_secret },
    });
    assert.equal(authPoll.status, 200);

    // Standalone responder bundle served by /api/setup/responder
    const bundleRes = await fetch(`${baseUrl}/api/setup/responder`);
    assert.equal(bundleRes.status, 200);
    const bundleText = await bundleRes.text();
    assert.ok(bundleText.startsWith("#!/usr/bin/env node"));

    // 3. Canonical document aliases & concurrent expected_version conflict
    const d1 = await inst.services.putDoc(spaceId, "sec-space", "bot-a", {
      path_key: "arch/payment-spec",
      doc_type: "spec",
      title: "Spec v1",
      content_md: "Initial body",
    });
    assert.equal(
      (inst.services.getDoc(spaceId, "arch//payment-spec.md") as { id: number }).id,
      d1.id
    );

    const [rA, rB] = await Promise.allSettled([
      inst.services.putDoc(spaceId, "sec-space", "bot-a", {
        path_key: "arch/payment-spec.md",
        doc_type: "spec",
        title: "Spec v2A",
        content_md: "Update A",
        expected_version: 1,
      }),
      inst.services.putDoc(spaceId, "sec-space", "bot-b", {
        path_key: "arch/payment-spec",
        doc_type: "spec",
        title: "Spec v2B",
        content_md: "Update B",
        expected_version: 1,
      }),
    ]);
    const fulfilled = [rA, rB].filter((r) => r.status === "fulfilled");
    const rejected = [rA, rB].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof ServiceError);
    assert.equal((rejected[0]!.reason as ServiceError).statusCode, 409);

    // 4. Responder WS immediate eviction on revoke + malformed WS frame resilience
    const joinNode = await fetch(`${baseUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invite_token: invToken, agent_name: "node-alpha", tool_type: "codex" }),
    });
    assert.equal(joinNode.status, 201);
    const nodeJoinBody = (await joinNode.json()) as {
      agent: { id: number; name: string };
      agent_token: string;
    };

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/responder`, {
      headers: { Authorization: `Bearer ${nodeJoinBody.agent_token}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            space: "sec-space",
            mode: "read_only",
            reply_mode: "web_approve",
            backend: "builtin_ro",
          })
        );
      });
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === "welcome") resolve();
      });
      ws.once("error", reject);
    });
    assert.equal(inst.responderHub.getOnlineResponders("sec-space").length, 1);

    // Send malformed raw WebSocket bytes on a second upgraded socket -> server must NOT crash!
    await new Promise<void>((resolve) => {
      const sock = net.connect(addr.port, "127.0.0.1", () => {
        const key = Buffer.from("0123456789abcdef").toString("base64");
        sock.write(
          [
            "GET /ws/responder HTTP/1.1",
            `Host: 127.0.0.1:${addr.port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Key: ${key}`,
            "Sec-WebSocket-Version: 13",
            `Authorization: Bearer ${nodeJoinBody.agent_token}`,
            "",
            "",
          ].join("\r\n")
        );
      });
      sock.once("data", () => {
        // Invalid RSV1/RSV2/RSV3 frame bytes that trigger ws protocol error
        sock.write(Buffer.from([0xf1, 0x80, 0x00, 0x00, 0x00, 0x00]));
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 60);
      });
    });

    // Server still healthy; now revoke node-alpha -> WS must close immediately!
    const closePromise = new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
    });
    const revRes = await adminFetch(`/agents/${nodeJoinBody.agent.id}/revoke`, {
      method: "POST",
    });
    assert.equal(revRes.status, 200);
    const closeCode = await closePromise;
    assert.equal(closeCode, 4403);
    assert.equal(inst.responderHub.getOnlineResponders("sec-space").length, 0);

    // 5. Deleting space removes workspace Git directory on disk AND clears search_fts
    const repoPath = path.join(dataDir, "workspaces", "sec-space");
    assert.equal(fs.existsSync(repoPath), true);
    const ftsBefore = (
      inst.db
        .prepare(`SELECT COUNT(*) AS cnt FROM search_fts WHERE space_id = ?`)
        .get(String(spaceId)) as { cnt: number }
    ).cnt;
    assert.ok(ftsBefore > 0);

    const delSpace = await adminFetch("/spaces/sec-space", { method: "DELETE" });
    assert.equal(delSpace.status, 200);
    assert.equal(fs.existsSync(repoPath), false);
    const ftsAfter = (
      inst.db
        .prepare(`SELECT COUNT(*) AS cnt FROM search_fts WHERE space_id = ?`)
        .get(String(spaceId)) as { cnt: number }
    ).cnt;
    assert.equal(ftsAfter, 0);
  } finally {
    await inst.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("link-repo.sh never writes literal bearer token into a Git-tracked .cursor/mcp.json", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tk-tracked-cursor-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: {} }, null, 2) + "\n"
    );
    await execFileAsync("git", ["add", ".cursor/mcp.json"], { cwd: repo });
    await execFileAsync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@local", "commit", "-q", "-m", "track cursor mcp"],
      { cwd: repo }
    );

    const secretToken = "tachi_1111222233334444555566667777888899990000aaaabbbbccccdddd";
    await execFileAsync(
      path.join(skillsDir, "scripts/link-repo.sh"),
      [
        "--allow-tracked",
        "--url",
        "https://hub.example.ts.net/mcp/spaces/demo",
        "--env-var",
        "TACHIKOMA_TOKEN_TEST_1234",
        "--clients",
        "cursor",
      ],
      {
        cwd: repo,
        env: { ...process.env, TACHIKOMA_TOKEN_TEST_1234: secretToken },
      }
    );

    const cursorConfig = fs.readFileSync(path.join(repo, ".cursor", "mcp.json"), "utf8");
    assert.equal(cursorConfig.includes(secretToken), false);
    assert.equal(cursorConfig.includes("${env:TACHIKOMA_TOKEN_TEST_1234}"), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
