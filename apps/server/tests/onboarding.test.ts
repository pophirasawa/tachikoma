import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const skill = path.join(root, "skills/tachikoma");
const fixtureToken = "tachi_" + "a".repeat(56);
const envVar = "TACHIKOMA_TOKEN_AGENT_ABCD";
const configs = [".codex/config.toml", ".gemini/settings.json", ".mcp.json", ".cursor/mcp.json"];

async function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tk-skill-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, "project");
  fs.mkdirSync(repo);
  const options = { cwd: repo, env: { ...process.env, HOME: home, [envVar]: fixtureToken } };
  await exec("git", ["init", "-q"], options);
  const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");
  const script = (name: string, ...args: string[]) => exec(path.join(skill, "scripts", name), args, options);
  return { home, repo, options, script, read };
}

test("installer ships an executable standalone bundle and Docker includes its build script", async (t) => {
  const { home, script, options } = await fixture(t);
  await script("install-skill.sh");
  const dir = path.join(home, ".agents/skills/tachikoma");
  const bundle = path.join(dir, "bin/tachikoma-responder.mjs");
  assert.match((await exec(bundle, ["help"], options)).stdout, /sync-docs/);
  for (const file of ["link-repo.sh", "join-space.sh", "init-policy.sh"]) {
    fs.accessSync(path.join(dir, "scripts", file), fs.constants.X_OK);
  }
  const docker = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
  assert.match(docker, /COPY scripts\/ scripts\/[\s\S]*RUN npm run build/);
  const pkg = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file, "package.json"), "utf8"));
  assert.equal(pkg("apps/responder").devDependencies.esbuild, pkg("node_modules/esbuild").version);
});

test("untracked Cursor uses an env reference, all four tracked configs require explicit opt-in", async (t) => {
  const { repo, script, read, options } = await fixture(t);
  const link = (slug: string, ...flags: string[]) =>
    script("link-repo.sh", "--url", `https://example.test/mcp/spaces/${slug}`, "--env-var", envVar, ...flags);
  await link("alpha");
  const cursor = JSON.parse(read(".cursor/mcp.json"));
  assert.equal(cursor.mcpServers.tachikoma.headers.Authorization, `Bearer \${env:${envVar}}`);
  for (const file of configs) {
    assert.ok(!read(file).includes(fixtureToken));
    assert.ok(read(".git/info/exclude").includes(file));
  }
  await exec("git", ["add", "-f", ...configs], options);
  const { stderr } = await link("beta");
  for (const file of configs) {
    assert.ok(stderr.includes(file));
    assert.ok(read(file).includes("/alpha"));
  }
  await link("beta", "--allow-tracked");
  for (const file of configs) {
    assert.ok(read(file).includes("/beta"));
    assert.ok(!read(file).includes(fixtureToken));
  }
  assert.ok(!fs.existsSync(path.join(repo, ".gitignore")));
});

test("policy edits fail closed, preserve custom permissions and reset approval on Hub or space changes", async (t) => {
  const { repo, read, script } = await fixture(t);
  const file = ".tachikoma-local/policy.yaml";
  const policy = (...flags: string[]) => script("init-policy.sh", ...flags);
  await policy("--hub", "https://alpha.test", "--space", "alpha", "--allow-agents", "aa", "--auto-approve-agents", "bb");
  await policy("--add-deny-agent", "cc");
  const original = read(file);
  assert.deepEqual(YAML.parse(original).allow_requesters, ["aa"]);
  assert.deepEqual(YAML.parse(original).auto_approve_requesters, ["bb"]);
  assert.ok(YAML.parse(original).filesystem.deny.includes("**/*credential*/**"));
  for (const unsupported of ["bad syntax", "allow_requesters: who", "allow_requesters: [oops",
    "filesystem: { deny: invalid }", "unknown: value", "allow_requesters: &list [bob]\ndeny_requesters: *list"]) {
    fs.writeFileSync(path.join(repo, file), unsupported);
    await assert.rejects(policy("--mode", "off"), /Refusing to overwrite/);
    assert.equal(read(file), unsupported);
  }
  fs.writeFileSync(path.join(repo, file), original);
  for (const flags of [["--space", "beta"], ["--hub", "https://beta.test"]]) {
    const result = await policy(...flags);
    assert.match(result.stderr, /Cleared auto_approve_requesters/);
    assert.deepEqual(YAML.parse(read(file)).auto_approve_requesters, []);
    await policy("--add-auto-approve-agent", "bb");
  }
  assert.equal(fs.existsSync(path.join(repo, ".gitignore")), false);
});

test("join validates Hub fields before persistence, links only the chosen client and never executes tokens.env", async (t) => {
  const { repo, script, read, home } = await fixture(t);
  const uid = "agt_8f3a9c2e11b40d77";
  const valid = { agent: { name: "agent", agent_uid: uid, tool_type: "cursor" }, space: { slug: "alpha" },
    agent_token: fixtureToken, env_var: envVar };
  let response: unknown = valid;
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const hubUrl: string = `http://127.0.0.1:${addr.port}`;
  const join = (client: string, ...args: string[]) => script("join-space.sh", "--hub",
    hubUrl, "--invite", "fake-invite", "--client", client, ...args);
  const credDir = path.join(home, ".config/tachikoma");
  for (const bad of [{ agent_token: "$(touch unsafe)" }, { env_var: "X=$(touch unsafe)" },
    { agent: { ...valid.agent, agent_uid: "agt_invalid" } }, { agent: { ...valid.agent, agent_uid: [uid] } },
    { agent: { name: "../../agent" } }, { space: { slug: "beta\nattack" } }, { agent_token: [fixtureToken] }]) {
    response = { ...valid, ...bad };
    await assert.rejects(join("cursor"), /Invalid Hub/);
    assert.deepEqual(fs.readdirSync(credDir), []);
    assert.deepEqual(fs.readdirSync(repo), [".git"]);
  }
  response = valid;
  const tokens = path.join(credDir, "tokens.env");
  fs.writeFileSync(tokens, "touch unsafe\n");
  for (const [i, client] of ["codex", "gemini-cli", "claude-code", "cursor"].entries()) {
    const { stdout } = await join(client);
    assert.ok(stdout.includes(`agent_uid=${uid}`));
    const store = JSON.parse(fs.readFileSync(path.join(credDir, "credentials.json"), "utf8"));
    assert.equal(store[`${hubUrl}::agent::agent`].agent_uid, uid);
    assert.deepEqual(store[`${hubUrl}::uid::${uid}`], store[`${hubUrl}::agent::agent`]);
    assert.deepEqual(configs.filter((file) => fs.existsSync(path.join(repo, file))), [configs[i]]);
    assert.ok(!read(configs[i]).includes(fixtureToken));
    fs.unlinkSync(path.join(repo, configs[i]));
  }
  assert.equal(fs.statSync(tokens).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(tokens, "utf8").includes(`export ${envVar}="${fixtureToken}"`));
  await script("init-policy.sh", "--auto-approve-agents", "trusted");
  response = { ...valid, agent: { ...valid.agent, name: "renamed" }, space: { slug: "beta" },
    agent_token: null, reused_existing_agent: true };
  await join("cursor", "--clients", "all");
  const stored = JSON.parse(fs.readFileSync(path.join(credDir, "credentials.json"), "utf8"));
  assert.equal(stored[`${hubUrl}::uid::${uid}`].agent_name, "renamed");
  assert.equal(stored[`${hubUrl}::agent::agent`], undefined);
  assert.equal(stored[`${hubUrl}::agent::renamed`].token, fixtureToken);
  assert.deepEqual(YAML.parse(read(".tachikoma-local/policy.yaml")).auto_approve_requesters, []);
  assert.ok(configs.every((file) => read(file).includes("/beta")));
  assert.equal(fs.existsSync(path.join(repo, "unsafe")), false);
  assert.equal(fs.existsSync(path.join(repo, ".gitignore")), false);
});

for (const uid of [undefined, "agt_8f3a9c2e11b40d77"]) {
  test(`standalone pair persists the approved env_var by ${uid ? "UID" : "legacy alias"} outside the project`, async (t) => {
    const { home, options } = await fixture(t);
    const server = http.createServer((req, res) => {
      req.resume();
      const pair = req.url === "/api/pair/request";
      res.writeHead(pair ? 201 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(pair
        ? { code: "PAIR", poll_secret: "poll", expires_at: "soon" }
        : { status: "approved", agent_uid: uid, agent_name: "assigned-2", token: fixtureToken, env_var: envVar }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    await exec(process.execPath, [
      path.join(skill, "bin/tachikoma-responder.mjs"), "pair", "--server", `http://127.0.0.1:${addr.port}`,
      "--name", "assigned",
    ], { ...options, timeout: 10000 });
    const file = path.join(home, `.tachikoma/tokens/${uid ?? "assigned-2"}.env`);
    assert.equal(fs.readFileSync(file, "utf8"), `export ${envVar}="${fixtureToken}"\n`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
}

test("linked Git worktrees use the common info/exclude and leave project ignores untouched", async (t) => {
  const { home, options, read } = await fixture(t);
  const worktree = path.join(home, "topic");
  await exec("git", ["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "fixture"], options);
  await exec("git", ["worktree", "add", "--detach", worktree], options);
  const ignore = path.join(worktree, ".gitignore");
  fs.writeFileSync(ignore, "keep-me\n");
  const run = (script: string, ...args: string[]) =>
    exec(path.join(skill, "scripts", script), args, { ...options, cwd: worktree });
  await run("link-repo.sh", "--url", "https://example.test/mcp/spaces/demo", "--clients", "cursor");
  await run("init-policy.sh", "--space", "demo");
  assert.ok(read(".git/info/exclude").includes(".cursor/mcp.json"));
  assert.ok(read(".git/info/exclude").includes(".tachikoma-local/"));
  const policy = path.join(worktree, ".tachikoma-local/policy.yaml");
  fs.unlinkSync(policy);
  fs.symlinkSync(ignore, policy);
  await assert.rejects(run("init-policy.sh", "--mode", "off"), /symlinked/);
  assert.equal(fs.readFileSync(ignore, "utf8"), "keep-me\n");
});
