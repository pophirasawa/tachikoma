import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import readline from "node:readline/promises";
import { buildSanitizedCliEnv, runReadOnlyBackend } from "../../responder/src/backends.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { responderPolicySchema } from "@tachikoma/shared";
import { LocalSandbox } from "../../responder/src/sandbox.js";
import {
  PolicyHotReloader,
  handlePeerQueryRequest,
  resolveAgentToken,
} from "../../responder/src/index.js";

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachikoma-responder-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src", "config.ts"),
    "export const REDIS_PORT = 6379;\n",
    "utf8"
  );
  fs.writeFileSync(path.join(dir, ".env"), "SECRET_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456\n", "utf8");
  return dir;
}

test("Responder policy defaults & deny_requesters priority over allow_requesters", () => {
  const repo = makeTempRepo();
  try {
    const policy = responderPolicySchema.parse({
      space: "alpha",
      server_url: "https://hub.example.ts.net",
      repo_root: repo,
      allow_requesters: ["*"],
      deny_requesters: ["blocked-bot", "untrusted-*"],
      filesystem: {},
    });

    assert.equal(policy.reply_mode, "web_approve");
    assert.deepEqual(policy.auto_approve_requesters, []);
    assert.equal(policy.notify_desktop, true);

    const sandbox = new LocalSandbox(policy);
    assert.equal(sandbox.isRequesterAllowed("mac-codex"), true);
    assert.equal(sandbox.isRequesterAllowed("blocked-bot"), false);
    assert.equal(sandbox.isRequesterDenied("blocked-bot"), true);
    assert.equal(sandbox.isRequesterAllowed("untrusted-ci"), false);
    assert.equal(sandbox.isRequesterDenied("untrusted-ci"), true);

    // Wildcard "*" in deny_requesters blocks everyone
    const denyAllPolicy = responderPolicySchema.parse({
      space: "alpha",
      server_url: "https://hub.example.ts.net",
      repo_root: repo,
      allow_requesters: ["*"],
      deny_requesters: ["*"],
      filesystem: {},
    });
    const denyAllSandbox = new LocalSandbox(denyAllPolicy);
    assert.equal(denyAllSandbox.isRequesterAllowed("mac-codex"), false);
    assert.equal(denyAllSandbox.isRequesterAllowed("admin"), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("requester UIDs survive renames and deny rules override both name and UID allow rules", async (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const trusted = "agt_1234567890abcdef";
  const denied = "agt_0123456789abcdef";
  const policy = responderPolicySchema.parse({
    space: "alpha", server_url: "https://hub.test", repo_root: repo, notify_desktop: false,
    allow_requesters: [trusted, "mba-*"], deny_requesters: [denied, "blocked-*"], filesystem: {},
  });
  const sandbox = new LocalSandbox(policy);
  for (const name of ["original", "renamed"]) {
    assert.equal(sandbox.isRequesterAllowed(name, "agent", trusted), true);
    assert.equal(sandbox.isRequesterDenied(name, denied), true);
    assert.equal(sandbox.isRequesterAllowed(name, "agent", "agt_aaaaaaaaaaaaaaaa"), false);
  }
  assert.equal(sandbox.isRequesterAllowed("blocked-node", "agent", trusted), false);
  assert.equal(sandbox.isRequesterAllowed("mba-node", "agent", denied), false);
  const dispatch = (from_agent: string, from_agent_uid: string) => handlePeerQueryRequest(policy, sandbox, {
    type: "peer_query_request", query_id: "pq_uid", space: "alpha", from_agent, from_agent_uid,
    question: "Where is REDIS_PORT?", context_hint: "", created_at: new Date().toISOString(), pre_approved: true,
  }, { isTTY: false, audit: () => {}, notify: () => {} });
  assert.equal((await dispatch("renamed", trusted)).status, "answered");
  assert.match((await dispatch("mba-node", denied)).error_message ?? "", /deny_requesters/);
});

test("handlePeerQueryRequest enforces deny_requesters, web_approve pre_approved gate, and non-TTY manual_approve rejection", async () => {
  const repo = makeTempRepo();
  const auditEvents: Array<Record<string, unknown>> = [];
  const notifications: Array<{ title: string; body: string }> = [];
  const commonOpts = {
    isTTY: false,
    audit: (r: Record<string, unknown>) => auditEvents.push(r),
    notify: (title: string, body: string) => notifications.push({ title, body }),
  };

  try {
    // 1. deny_requesters blocks even when allow_requesters=["*"] and pre_approved=true
    const webPolicy = responderPolicySchema.parse({
      space: "alpha",
      server_url: "https://hub.example.ts.net",
      repo_root: repo,
      allow_requesters: ["*"],
      deny_requesters: ["bad-agent"],
      reply_mode: "web_approve",
      backend: "builtin_ro",
      filesystem: {},
    });
    const webSandbox = new LocalSandbox(webPolicy);

    const deniedRes = await handlePeerQueryRequest(
      webPolicy,
      webSandbox,
      {
        type: "peer_query_request",
        query_id: "pq_deny1",
        space: "alpha",
        from_agent: "bad-agent",
        question: "What is REDIS_PORT?",
        context_hint: "",
        created_at: new Date().toISOString(),
        pre_approved: true,
      },
      commonOpts
    );
    assert.equal(deniedRes.status, "denied");
    assert.ok(deniedRes.error_message?.includes("deny_requesters"));

    // 2. web_approve without pre_approved=true rejects safely
    const unapprovedRes = await handlePeerQueryRequest(
      webPolicy,
      webSandbox,
      {
        type: "peer_query_request",
        query_id: "pq_unapproved",
        space: "alpha",
        from_agent: "mac-codex",
        question: "What is REDIS_PORT?",
        context_hint: "",
        created_at: new Date().toISOString(),
      },
      commonOpts
    );
    assert.equal(unapprovedRes.status, "denied");
    assert.equal(unapprovedRes.error_message, "Requires Web Console approval");

    // 3. web_approve WITH pre_approved=true executes inside sandbox & answers
    const approvedRes = await handlePeerQueryRequest(
      webPolicy,
      webSandbox,
      {
        type: "peer_query_request",
        query_id: "pq_approved",
        space: "alpha",
        from_agent: "mac-codex",
        question: "What is REDIS_PORT in config?",
        context_hint: "",
        created_at: new Date().toISOString(),
        pre_approved: true,
      },
      commonOpts
    );
    assert.equal(approvedRes.status, "answered");
    assert.ok(approvedRes.answer_md.includes("REDIS_PORT"));
    assert.ok(!approvedRes.files_read.includes(".env"));
    assert.equal(notifications.length, 1);

    // 4. manual_approve without TTY rejects cleanly instead of hanging
    const manualPolicy = responderPolicySchema.parse({
      space: "alpha",
      server_url: "https://hub.example.ts.net",
      repo_root: repo,
      allow_requesters: ["*"],
      reply_mode: "manual_approve",
      backend: "builtin_ro",
      filesystem: {},
    });
    const manualSandbox = new LocalSandbox(manualPolicy);

    const nonTtyRes = await handlePeerQueryRequest(
      manualPolicy,
      manualSandbox,
      {
        type: "peer_query_request",
        query_id: "pq_nontty",
        space: "alpha",
        from_agent: "mac-codex",
        question: "What is REDIS_PORT?",
        context_hint: "",
        created_at: new Date().toISOString(),
      },
      commonOpts
    );
    assert.equal(nonTtyRes.status, "denied");
    assert.equal(
      nonTtyRes.error_message,
      "Responder running without interactive TTY; switch reply_mode to web_approve or auto_reply"
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("nested deny globs ignore case and secrets are redacted before line matching and truncation", async (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const policy = responderPolicySchema.parse({
    space: "alpha", server_url: "https://hub.test", repo_root: repo, filesystem: {},
  });
  const sandbox = new LocalSandbox(policy);
  for (const rel of ["src/.ENV", "src/Cert.PEM", "src/Credentials/key.txt", "src/Secrets/db.yml", "src/Db.KEY"]) {
    assert.equal(sandbox.isRelPathAllowed(rel), false, rel);
  }
  assert.equal(sandbox.isRelPathAllowed("SRC/config.ts"), false);
  const content = [
    "needle", "-----BEGIN RSA PRIVATE KEY-----", "private-material", "hidden", "still-hidden",
    "-----END RSA PRIVATE KEY-----", `search ${".".repeat(335)}tachi_${"d".repeat(56)}`, "",
  ].join("\n");
  fs.writeFileSync(path.join(repo, "src/keys.ts"), content);
  const read = sandbox.readAllowedFile("src/keys.ts")!;
  assert.equal(read.redactedCount, 2);
  assert.doesNotMatch(read.content, /private-material|hidden|tachi_d/);
  const snippets = sandbox.grepAllowedFiles(["needle", "search"]);
  assert.equal(snippets.length, 2);
  assert.doesNotMatch(JSON.stringify(snippets), /private-material|hidden|tachi_d/);
  fs.writeFileSync(path.join(repo, "src/long.ts"), "-----BEGIN PRIVATE KEY-----\nprivate-material\n" + "x".repeat(40000));
  assert.doesNotMatch(sandbox.readAllowedFile("src/long.ts")!.content, /private-material/);

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "src/Cert.PEM"), "sensitive");
  git("add", "src");
  git("-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "fixtures");
  git("mv", "src/Cert.PEM", "src/public.ts");
  git("mv", "src/config.ts", "src/visible.ts");
  const status = await sandbox.gitReadOnly("status");
  assert.doesNotMatch(status, /Cert.PEM|public.ts/);
  assert.match(status, /config.ts -> src\/visible.ts/);
});

test("CLI allowlist is provider-specific, hides custom agent secrets, reports only citations and cleans up failures", async (t) => {
  const repo = makeTempRepo();
  const original = process.env;
  t.after(() => { process.env = original; fs.rmSync(repo, { recursive: true, force: true }); });
  const policy = responderPolicySchema.parse({
    space: "alpha", server_url: "https://hub.test", repo_root: repo, filesystem: {},
    backend: "codex", agent_token_env: "OPENAI_BASE_URL",
  });
  process.env = {
    PATH: `${repo}${path.delimiter}${original.PATH}`, HOME: repo, TMPDIR: repo,
    OPENAI_API_KEY: "openai", OPENAI_BASE_URL: "agent-secret", GEMINI_API_KEY: "gemini",
    ANTHROPIC_API_KEY: "claude", TACHIKOMA_ADMIN_PASS: "password", DATABASE_PASSWORD: "other",
    TACHIKOMA_MISC: "private", NODE_OPTIONS: "--no-warnings", SSH_AUTH_SOCK: "private",
  };
  for (const [backend, key] of [["codex", "OPENAI_API_KEY"], ["gemini", "GEMINI_API_KEY"], ["claude", "ANTHROPIC_API_KEY"]] as const) {
    assert.deepEqual(buildSanitizedCliEnv({ ...policy, backend }), {
      PATH: process.env.PATH, HOME: repo, TMPDIR: repo, TACHIKOMA_INBOUND_QUERY: "1", [key]: process.env[key],
    });
  }
  fs.writeFileSync(path.join(repo, "src/extra.ts"), "extra");
  fs.writeFileSync(path.join(repo, "src/example.ts"), `tachi_${"a".repeat(56)}`);
  fs.writeFileSync(path.join(repo, "codex"), `#!/bin/sh
set -eu
test "$TACHIKOMA_INBOUND_QUERY" = 1
test -z "\${OPENAI_BASE_URL:-}\${DATABASE_PASSWORD:-}\${TACHIKOMA_ADMIN_PASS:-}"
grep -q REDACTED src/example.ts
echo 'See src/config.ts:8, src/extra.tsx and missing.ts'
`, { mode: 0o700 });
  const sandbox = new LocalSandbox(policy);
  const run = () => runReadOnlyBackend(policy, sandbox, "aa", "test", "");
  const answer = await run();
  assert.deepEqual(answer.files_read, ["src/config.ts"]);
  assert.equal(answer.redacted_count, 1);
  const leftovers = () => fs.readdirSync(repo).filter((file) => file.startsWith("tachikoma-cleanroom-"));
  assert.deepEqual(leftovers(), []);
  t.mock.method(sandbox, "readAllowedFile", () => { throw new Error("failed read"); });
  await assert.rejects(run(), /failed read/);
  assert.deepEqual(leftovers(), []);
});

test("local owner denial and prompt timeout disclose neither the draft nor the local file list", async (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const policy = responderPolicySchema.parse({
    space: "alpha", server_url: "https://hub.test", repo_root: repo, filesystem: {}, reply_mode: "manual_approve",
  });
  const sandbox = new LocalSandbox(policy);
  const msg = {
    type: "peer_query_request" as const, query_id: "pq_local", space: "alpha", from_agent: "caller",
    question: "test", context_hint: "", created_at: new Date().toISOString(),
  };
  const draft = "x".repeat(2000) + "end of reply";
  const opts = {
    audit: () => {}, isTTY: true,
    runBackend: async () => ({ answer_md: draft, files_read: ["src/private.ts"], redacted_count: 4 }),
  };
  const denied = await handlePeerQueryRequest(policy, sandbox, msg, { ...opts, prompt: async () => false });
  assert.equal(denied.status, "denied");
  assert.equal(denied.answer_md, "");
  assert.deepEqual(denied.files_read, []);
  assert.equal(denied.redacted_count, 0);

  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  t.after(() => {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  });
  const log = t.mock.method(console, "log", () => {});
  let closed = false;
  const timer = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  t.mock.method(readline, "createInterface", () => ({
    question: async (_text: string, options: { signal: AbortSignal }) => options.signal.throwIfAborted(),
    close: () => { closed = true; },
  }));
  const timedOut = await handlePeerQueryRequest(policy, sandbox, msg, opts);
  assert.equal(timer.mock.calls[0].arguments[0], 60000);
  assert.ok(log.mock.calls.some((c) => String(c.arguments[0]).includes(draft)));
  assert.equal(closed, true);
  assert.deepEqual(timedOut, denied);
});

test("PolicyHotReloader live-updates sandbox rules, fails closed on corrupt YAML, and recovers cleanly", () => {
  const repo = makeTempRepo();
  const policyFile = path.join(repo, "policy.yaml");
  try {
    fs.writeFileSync(
      policyFile,
      [
        'space: "alpha"',
        'server_url: "https://hub.example.ts.net"',
        `repo_root: "${repo}"`,
        'agent_token_env: "TACHIKOMA_TOKEN_ALPHA_1234"',
        'reply_mode: "web_approve"',
        "allow_requesters:",
        '  - "*"',
        "deny_requesters: []",
        "filesystem:",
        "  allow:",
        '    - "src/**"',
        "  deny:",
        '    - "**/.env*"',
      ].join("\n") + "\n",
      "utf8"
    );

    const reloader = new PolicyHotReloader(policyFile);
    assert.equal(reloader.loadError, null);
    assert.equal(reloader.sandbox.isRequesterDenied("rogue-bot"), false);

    // Update deny_requesters on disk (bump mtime explicitly so fast filesystems trigger reload)
    const nextContent = fs
      .readFileSync(policyFile, "utf8")
      .replace("deny_requesters: []", 'deny_requesters:\n  - "rogue-bot"');
    fs.writeFileSync(policyFile, nextContent, "utf8");
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(policyFile, future, future);

    const r1 = reloader.checkReload();
    assert.equal(r1.changed, true);
    assert.equal(r1.connectionChanged, false);
    assert.equal(r1.error, null);
    assert.equal(reloader.sandbox.isRequesterDenied("rogue-bot"), true);

    // Corrupt YAML -> fail closed!
    fs.writeFileSync(policyFile, "space: [broken\n", "utf8");
    const future2 = new Date(Date.now() + 4000);
    fs.utimesSync(policyFile, future2, future2);
    const r2 = reloader.checkReload();
    assert.equal(r2.changed, false);
    assert.ok(r2.error);
    assert.ok(reloader.loadError);

    // Restore valid YAML -> recovers automatically!
    fs.writeFileSync(policyFile, nextContent, "utf8");
    const future3 = new Date(Date.now() + 6000);
    fs.utimesSync(policyFile, future3, future3);
    const r3 = reloader.checkReload();
    assert.equal(r3.changed, true);
    assert.equal(r3.error, null);
    assert.equal(reloader.loadError, null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("resolveAgentToken parses tokens.env safely as data and background daemon start/status/stop lifecycle works", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tachikoma-home-"));
  const repo = makeTempRepo();
  try {
    const cfgDir = path.join(tmpHome, ".config", "tachikoma");
    fs.mkdirSync(cfgDir, { recursive: true });
    const fakeTok = `tachi_${"ab".repeat(24)}`;
    fs.writeFileSync(
      path.join(cfgDir, "tokens.env"),
      `# comment\n$(touch "${path.join(tmpHome, "pwned")}")\nexport TACHIKOMA_TOKEN_DAEMON_TEST="${fakeTok}"\n`,
      "utf8"
    );

    const prevEnv = process.env.TACHIKOMA_TOKEN_DAEMON_TEST;
    delete process.env.TACHIKOMA_TOKEN_DAEMON_TEST;
    try {
      const resolved = resolveAgentToken("TACHIKOMA_TOKEN_DAEMON_TEST", tmpHome);
      assert.equal(resolved, fakeTok);
      assert.equal(fs.existsSync(path.join(tmpHome, "pwned")), false);
    } finally {
      if (prevEnv !== undefined) process.env.TACHIKOMA_TOKEN_DAEMON_TEST = prevEnv;
    }

    const policyFile = path.join(repo, "policy.yaml");
    fs.writeFileSync(
      policyFile,
      [
        'space: "alpha"',
        'server_url: "http://127.0.0.1:1"',
        `repo_root: "${repo}"`,
        'agent_token_env: "TACHIKOMA_TOKEN_DAEMON_TEST"',
        'reply_mode: "web_approve"',
        "filesystem:",
        "  allow:",
        '    - "src/**"',
      ].join("\n") + "\n",
      "utf8"
    );

    const bundlePath = path.resolve(
      import.meta.dirname,
      "../../../skills/tachikoma/bin/tachikoma-responder.mjs"
    );
    const childEnv = { ...process.env, TACHIKOMA_HOME: tmpHome };
    delete childEnv.TACHIKOMA_TOKEN_DAEMON_TEST;

    const startOut = execFileSync(
      process.execPath,
      [bundlePath, "start", "--policy", policyFile, "--daemon"],
      { env: childEnv, encoding: "utf8" }
    );
    assert.ok(startOut.includes("Started in background"));

    const statusOut = execFileSync(
      process.execPath,
      [bundlePath, "status", "--policy", policyFile],
      { env: childEnv, encoding: "utf8" }
    );
    assert.ok(statusOut.includes("ONLINE"));

    const stopOut = execFileSync(
      process.execPath,
      [bundlePath, "stop", "--policy", policyFile],
      { env: childEnv, encoding: "utf8" }
    );
    assert.ok(stopOut.includes("Stopped background daemon"));

    const afterStop = execFileSync(
      process.execPath,
      [bundlePath, "status", "--policy", policyFile],
      { env: childEnv, encoding: "utf8" }
    );
    assert.ok(afterStop.includes("No background responder daemon"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
