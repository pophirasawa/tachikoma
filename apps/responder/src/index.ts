#!/usr/bin/env node
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import WebSocket from "ws";
import {
  SKILL_MANIFEST_FILES,
  responderFilesystemSchema,
  responderPolicySchema,
  type ResponderPolicy,
  type ServerOutboundMessage,
  type ServerPeerQueryDispatch,
  type SkillVersionManifest,
} from "@tachikoma/shared";
import { LocalSandbox, redactText } from "./sandbox.js";
import { runReadOnlyBackend } from "./backends.js";

declare const __TACHIKOMA_VERSION__: string | undefined;
const RESPONDER_VERSION =
  typeof __TACHIKOMA_VERSION__ === "string" && __TACHIKOMA_VERSION__
    ? __TACHIKOMA_VERSION__
    : "1.1.2";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number; staleMs?: number } = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const staleMs = opts.staleMs ?? 60_000;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, created_at: Date.now() }) + "\n",
          "utf8"
        );
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;

      let removeStale = false;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          removeStale = true;
        } else {
          const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
            pid?: number;
          };
          if (typeof raw.pid === "number" && raw.pid > 0 && !isPidAlive(raw.pid)) {
            removeStale = true;
          }
        }
      } catch {
        // Lock disappeared or is mid-write; retry next tick
      }

      if (removeStale) {
        try {
          fs.rmSync(lockPath, { force: true });
          continue;
        } catch {
          // ignore
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock: ${lockPath}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      if (fs.existsSync(lockPath)) {
        const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
        if (!raw.pid || raw.pid === process.pid) {
          fs.rmSync(lockPath, { force: true });
        }
      }
    } catch {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function computeCanonicalBundleSha256(files: Record<string, string>): string {
  const canonical = Object.keys(files)
    .sort()
    .map((k) => `${k}:${files[k]}\n`)
    .join("");
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function resolveCanonicalSkillDir(explicitDir?: string): string {
  if (explicitDir) return path.resolve(explicitDir);
  if (process.env.TACHIKOMA_SKILL_DIR) return path.resolve(process.env.TACHIKOMA_SKILL_DIR);
  const baseHome = process.env.TACHIKOMA_HOME || os.homedir();
  return path.join(baseHome, ".agents", "skills", "tachikoma");
}

function resolveRunningSkillDir(): string {
  if (process.env.TACHIKOMA_SKILL_DIR) return path.resolve(process.env.TACHIKOMA_SKILL_DIR);
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const candidate = path.resolve(path.dirname(selfPath), "..");
    if (
      path.basename(path.dirname(selfPath)) === "bin" &&
      fs.existsSync(path.join(candidate, "SKILL.md"))
    ) {
      return candidate;
    }
  } catch {
    // Fallback below
  }
  return resolveCanonicalSkillDir();
}

export function readLocalSkillManifest(skillDir = resolveRunningSkillDir()): SkillVersionManifest {
  let version = RESPONDER_VERSION;
  const versionJsonPath = path.join(skillDir, "version.json");
  if (fs.existsSync(versionJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(versionJsonPath, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        version = parsed.version.trim();
      }
    } catch {
      // Ignore malformed version.json and hash live files directly
    }
  }

  const files: Record<string, string> = {};
  let complete = true;
  for (const rel of SKILL_MANIFEST_FILES) {
    const full = path.join(skillDir, rel);
    if (!fs.existsSync(full)) {
      complete = false;
      break;
    }
    files[rel] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  }

  return {
    version,
    bundle_sha256: complete ? computeCanonicalBundleSha256(files) : "",
    files,
  };
}

export interface SkillUpdateOptions {
  checkOnly?: boolean;
  source?: "auto" | "github" | "hub";
  hubUrl?: string;
  skillRepo?: string;
  skillRef?: string;
  targetDir?: string;
  targetSha256?: string;
  restartDaemons?: boolean;
  skipClientLinks?: boolean;
  quiet?: boolean;
}

export interface SkillUpdateResult {
  updated: boolean;
  upToDate: boolean;
  sourceUsed: "github" | "hub";
  localVersion: string;
  remoteVersion: string;
  localSha256: string;
  remoteSha256: string;
  targetDir: string;
  responderBin: string;
  restartedDaemons: number;
}

interface RemoteSkillCandidate {
  kind: "github" | "hub";
  label: string;
  manifestUrl: string;
  fileUrl: (rel: (typeof SKILL_MANIFEST_FILES)[number]) => string;
}

function buildRemoteSkillCandidates(opts: SkillUpdateOptions): RemoteSkillCandidate[] {
  const repo = (opts.skillRepo || process.env.TACHIKOMA_SKILL_REPO || "pophirasawa/tachikoma").trim();
  const ref = (opts.skillRef || process.env.TACHIKOMA_SKILL_REF || "main").trim();
  const rawBase = `https://raw.githubusercontent.com/${repo}/${ref}/skills/tachikoma`;
  const githubCandidate: RemoteSkillCandidate = {
    kind: "github",
    label: `github.com/${repo}@${ref}`,
    manifestUrl: `${rawBase}/version.json`,
    fileUrl: (rel) => `${rawBase}/${rel}`,
  };

  let hubOrigin = (opts.hubUrl ?? "").trim().replace(/\/+$/, "");
  if (!hubOrigin && opts.source !== "github") {
    const defaultPolicy = resolveDefaultPolicyPath();
    if (fs.existsSync(defaultPolicy)) {
      try {
        hubOrigin = loadVerifiedPolicyText(fs.readFileSync(defaultPolicy, "utf8")).server_url.replace(
          /\/+$/,
          ""
        );
      } catch {
        // Ignore unreadable local policy during generic skill check
      }
    }
  }

  const hubMap: Record<(typeof SKILL_MANIFEST_FILES)[number], string> = {
    "SKILL.md": "/api/setup/skill",
    "bin/tachikoma-responder.mjs": "/api/setup/responder",
    "scripts/init-policy.sh": "/api/setup/policy-script",
    "scripts/join-space.sh": "/api/setup/join-script",
    "scripts/link-repo.sh": "/api/setup/link-script",
  };
  const hubCandidate: RemoteSkillCandidate | null = hubOrigin
    ? {
        kind: "hub",
        label: hubOrigin,
        manifestUrl: `${hubOrigin}/api/setup/version`,
        fileUrl: (rel) => `${hubOrigin}${hubMap[rel]}`,
      }
    : null;

  if (opts.source === "github") return [githubCandidate];
  if (opts.source === "hub") {
    if (!hubCandidate) throw new Error("No --hub URL provided and no local policy.yaml server_url found");
    return [hubCandidate];
  }
  if (hubCandidate && (opts.targetSha256 || opts.hubUrl)) {
    return [hubCandidate, githubCandidate];
  }
  return hubCandidate ? [githubCandidate, hubCandidate] : [githubCandidate];
}

function validateRemoteManifest(raw: unknown): SkillVersionManifest {
  if (!raw || typeof raw !== "object") throw new Error("Invalid version manifest JSON");
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  const bundleSha = typeof obj.bundle_sha256 === "string" ? obj.bundle_sha256.trim().toLowerCase() : "";
  if (!version || !/^[0-9a-zA-Z._+-]{1,40}$/.test(version)) {
    throw new Error("Invalid version string in remote manifest");
  }
  if (!/^[0-9a-f]{64}$/.test(bundleSha)) {
    throw new Error("Invalid bundle_sha256 in remote manifest");
  }
  if (!obj.files || typeof obj.files !== "object") {
    throw new Error("Missing files map in remote manifest");
  }
  const rawFiles = obj.files as Record<string, unknown>;
  const cleanFiles: Record<string, string> = {};
  for (const rel of SKILL_MANIFEST_FILES) {
    const h = typeof rawFiles[rel] === "string" ? String(rawFiles[rel]).trim().toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(h)) {
      throw new Error(`Invalid or missing SHA-256 for '${rel}' in remote manifest`);
    }
    cleanFiles[rel] = h;
  }
  const expectedBundleSha = computeCanonicalBundleSha256(cleanFiles);
  if (expectedBundleSha !== bundleSha) {
    throw new Error(
      `Manifest bundle_sha256 mismatch (declared ${bundleSha.slice(0, 12)}, computed ${expectedBundleSha.slice(0, 12)})`
    );
  }
  return { version, bundle_sha256: bundleSha, files: cleanFiles };
}

export async function updateSkillBundle(opts: SkillUpdateOptions = {}): Promise<SkillUpdateResult> {
  const targetDir = resolveCanonicalSkillDir(opts.targetDir);
  const local = readLocalSkillManifest(targetDir);
  const candidates = buildRemoteSkillCandidates(opts);

  let chosen: { candidate: RemoteSkillCandidate; manifest: SkillVersionManifest } | null = null;
  const errors: string[] = [];

  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate.manifestUrl, {
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const manifest = validateRemoteManifest(await res.json());
      if (opts.targetSha256 && manifest.bundle_sha256 !== opts.targetSha256.toLowerCase()) {
        errors.push(`${candidate.label}: manifest ${manifest.bundle_sha256.slice(0, 12)} != target ${opts.targetSha256.slice(0, 12)}`);
        continue;
      }
      chosen = { candidate, manifest };
      break;
    } catch (err) {
      errors.push(`${candidate.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!chosen) {
    throw new Error(`Unable to fetch verified Tachikoma Skill manifest (${errors.join("; ")})`);
  }

  const { candidate, manifest } = chosen;
  const responderBin = path.join(targetDir, "bin", "tachikoma-responder.mjs");

  if (local.bundle_sha256 && local.bundle_sha256 === manifest.bundle_sha256) {
    return {
      updated: false,
      upToDate: true,
      sourceUsed: candidate.kind,
      localVersion: local.version,
      remoteVersion: manifest.version,
      localSha256: local.bundle_sha256,
      remoteSha256: manifest.bundle_sha256,
      targetDir,
      responderBin,
      restartedDaemons: 0,
    };
  }

  if (opts.checkOnly) {
    return {
      updated: false,
      upToDate: false,
      sourceUsed: candidate.kind,
      localVersion: local.version,
      remoteVersion: manifest.version,
      localSha256: local.bundle_sha256,
      remoteSha256: manifest.bundle_sha256,
      targetDir,
      responderBin,
      restartedDaemons: 0,
    };
  }

  const lockPath = `${path.resolve(targetDir)}.update.lock`;
  return withFileLock(
    lockPath,
    async () => {
      const freshLocal = readLocalSkillManifest(targetDir);
      if (freshLocal.bundle_sha256 && freshLocal.bundle_sha256 === manifest.bundle_sha256) {
        return {
          updated: false,
          upToDate: true,
          sourceUsed: candidate.kind,
          localVersion: freshLocal.version,
          remoteVersion: manifest.version,
          localSha256: freshLocal.bundle_sha256,
          remoteSha256: manifest.bundle_sha256,
          targetDir,
          responderBin,
          restartedDaemons: 0,
        };
      }

      const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "tachikoma-skill-upd-"));
      try {
        for (const rel of SKILL_MANIFEST_FILES) {
          const dest = path.join(stageDir, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const res = await fetch(candidate.fileUrl(rel), {
            signal: AbortSignal.timeout(15000),
          });
          if (!res.ok) {
            throw new Error(`Failed downloading ${rel} from ${candidate.label}: HTTP ${res.status}`);
          }
          const buf = Buffer.from(await res.arrayBuffer());
          const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
          if (actualSha !== manifest.files[rel]) {
            throw new Error(
              `SHA-256 integrity check failed for ${rel} (expected ${manifest.files[rel].slice(0, 12)}, got ${actualSha.slice(0, 12)})`
            );
          }
          const mode = rel.endsWith(".sh") || rel.endsWith(".mjs") ? 0o755 : 0o644;
          fs.writeFileSync(dest, buf, { mode });
          if (process.platform !== "win32") {
            fs.chmodSync(dest, mode);
          }
        }

        // Smoke-test staged responder executable before replacing the live installation
        execFileSync(process.execPath, [path.join(stageDir, "bin", "tachikoma-responder.mjs"), "--help"], {
          stdio: "pipe",
          timeout: 8000,
          windowsHide: true,
        });

        fs.writeFileSync(
          path.join(stageDir, "version.json"),
          JSON.stringify(manifest, null, 2) + "\n",
          "utf8"
        );

        fs.mkdirSync(path.join(targetDir, "bin"), { recursive: true });
        fs.mkdirSync(path.join(targetDir, "scripts"), { recursive: true });
        for (const rel of [...SKILL_MANIFEST_FILES, "version.json"] as const) {
          const src = path.join(stageDir, rel);
          const dst = path.join(targetDir, rel);
          const tmpDst = `${dst}.tmp.${process.pid}`;
          fs.copyFileSync(src, tmpDst);
          if (process.platform !== "win32" && (rel.endsWith(".sh") || rel.endsWith(".mjs"))) {
            fs.chmodSync(tmpDst, 0o755);
          }
          fs.renameSync(tmpDst, dst);
        }

        if (!opts.skipClientLinks && !opts.targetDir && !process.env.TACHIKOMA_SKILL_DIR) {
          const baseHome = process.env.TACHIKOMA_HOME || os.homedir();
          for (const relDir of [".codex/skills", ".gemini/skills", ".claude/skills", ".cursor/skills"]) {
            const parentDir = path.join(baseHome, relDir);
            const linkPath = path.join(parentDir, "tachikoma");
            try {
              fs.mkdirSync(parentDir, { recursive: true });
              if (process.platform === "win32") {
                fs.rmSync(linkPath, { recursive: true, force: true });
                fs.cpSync(targetDir, linkPath, { recursive: true });
              } else {
                try {
                  if (fs.existsSync(linkPath) && !fs.lstatSync(linkPath).isSymbolicLink()) {
                    fs.rmSync(linkPath, { recursive: true, force: true });
                  }
                } catch {
                  // ignore
                }
                if (fs.existsSync(linkPath) || fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
                  fs.rmSync(linkPath, { recursive: true, force: true });
                }
                fs.symlinkSync(targetDir, linkPath, "dir");
              }
            } catch {
              // Best-effort per client directory
            }
          }
        }
      } finally {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }

      let restartedDaemons = 0;
      if (opts.restartDaemons !== false) {
        const running = readDaemonRecords().filter((r) => r.pid !== process.pid);
        for (const rec of running) {
          if (!fs.existsSync(rec.policy_path)) continue;
          try {
            await stopDaemonRecord(rec);
            execFileSync(
              process.execPath,
              [responderBin, "start", "--policy", rec.policy_path, "--daemon"],
              {
                stdio: "pipe",
                timeout: 10000,
                windowsHide: true,
                env: {
                  ...process.env,
                  TACHIKOMA_DAEMON_CHILD: "",
                  TACHIKOMA_LAST_AUTO_UPDATE_SHA: manifest.bundle_sha256,
                },
              }
            );
            restartedDaemons++;
          } catch (err) {
            if (!opts.quiet) {
              console.warn(
                `[tachikoma] Warning: failed to restart daemon for ${rec.policy_path}: ${err instanceof Error ? err.message : err}`
              );
            }
          }
        }
      }

      return {
        updated: true,
        upToDate: false,
        sourceUsed: candidate.kind,
        localVersion: freshLocal.version,
        remoteVersion: manifest.version,
        localSha256: freshLocal.bundle_sha256,
        remoteSha256: manifest.bundle_sha256,
        targetDir,
        responderBin,
        restartedDaemons,
      };
    },
    { timeoutMs: 30_000, staleMs: 90_000 }
  );
}

// Policy edits use the same bundled YAML decoder and field types as the daemon.
export function parseEditablePolicy(text: string) {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length || doc.warnings.length) {
    throw doc.errors[0] ?? doc.warnings[0];
  }
  YAML.visit(doc, {
    Node(_key, node) {
      if (YAML.isAlias(node) || node.tag || node.anchor) {
        throw new Error("Aliases, anchors and tags are unsupported in editable policies");
      }
    },
  });
  return responderPolicySchema
    .extend({ filesystem: responderFilesystemSchema.strict() })
    .strict()
    .partial()
    .parse(doc.toJS({ maxAliasCount: 0 }));
}

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const cmd = argv[2] ?? "help";
  const flags: Record<string, string> = {};
  for (let i = 3; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith("--")) {
      const key = cur.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      flags[key] = val;
    }
  }
  return { cmd, flags };
}

function appendLocalAudit(record: Record<string, unknown>): void {
  const baseHome = process.env.TACHIKOMA_HOME || os.homedir();
  const dir = path.join(baseHome, ".tachikoma");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(
    path.join(dir, "responder-audit.jsonl"),
    JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n",
    "utf8"
  );
}

export function resolveAgentToken(
  tokenEnvVar: string,
  homeDir = process.env.TACHIKOMA_HOME || os.homedir()
): string {
  const fromEnv = (process.env[tokenEnvVar] ?? "").trim();
  if (fromEnv) return fromEnv;

  const parseEnvFile = (filePath: string): string => {
    if (!fs.existsSync(filePath)) return "";
    let found = "";
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const raw of lines) {
      const m = raw.match(
        /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,96})\s*=\s*["']?(tachi_[0-9a-f]{32,128})["']?\s*$/
      );
      if (m && m[1] === tokenEnvVar) {
        found = m[2];
      }
    }
    return found;
  };

  const primaryFile = path.join(homeDir, ".config", "tachikoma", "tokens.env");
  const fromPrimary = parseEnvFile(primaryFile);
  if (fromPrimary) return fromPrimary;

  const legacyDir = path.join(homeDir, ".tachikoma", "tokens");
  if (fs.existsSync(legacyDir)) {
    for (const entry of fs.readdirSync(legacyDir)) {
      if (!entry.endsWith(".env")) continue;
      const val = parseEnvFile(path.join(legacyDir, entry));
      if (val) return val;
    }
  }
  return "";
}

export function loadVerifiedPolicyText(text: string): ResponderPolicy {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length || doc.warnings.length) {
    throw doc.errors[0] ?? doc.warnings[0];
  }
  YAML.visit(doc, {
    Node(_key, node) {
      if (YAML.isAlias(node) || node.tag || node.anchor) {
        throw new Error("Aliases, anchors and tags are unsupported in responder policies");
      }
    },
  });
  return responderPolicySchema.parse(doc.toJS({ maxAliasCount: 0 }));
}

export class PolicyHotReloader {
  public policy: ResponderPolicy;
  public sandbox: LocalSandbox;
  public loadError: string | null = null;
  private lastMtimeMs: number;
  private lastContent: string;

  constructor(public readonly policyPath: string) {
    const stat = fs.statSync(policyPath);
    const content = fs.readFileSync(policyPath, "utf8");
    this.policy = loadVerifiedPolicyText(content);
    this.sandbox = new LocalSandbox(this.policy);
    this.lastMtimeMs = stat.mtimeMs;
    this.lastContent = content;
  }

  checkReload(): { changed: boolean; connectionChanged: boolean; error: string | null } {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.policyPath);
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : "Policy file unreadable";
      return { changed: false, connectionChanged: false, error: this.loadError };
    }
    if (stat.mtimeMs === this.lastMtimeMs && !this.loadError) {
      return { changed: false, connectionChanged: false, error: null };
    }
    let content: string;
    try {
      content = fs.readFileSync(this.policyPath, "utf8");
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : "Policy file unreadable";
      return { changed: false, connectionChanged: false, error: this.loadError };
    }
    this.lastMtimeMs = stat.mtimeMs;
    if (content === this.lastContent && !this.loadError) {
      return { changed: false, connectionChanged: false, error: null };
    }
    try {
      const next = loadVerifiedPolicyText(content);
      const prev = this.policy;
      const connectionChanged =
        next.server_url.replace(/\/+$/, "") !== prev.server_url.replace(/\/+$/, "") ||
        next.space !== prev.space ||
        next.agent_token_env !== prev.agent_token_env;
      this.policy = next;
      this.sandbox = new LocalSandbox(next);
      this.lastContent = content;
      this.loadError = null;
      return { changed: true, connectionChanged, error: null };
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : "Invalid policy YAML";
      return { changed: false, connectionChanged: false, error: this.loadError };
    }
  }
}

interface DaemonRecord {
  key: string;
  pid: number;
  policy_path: string;
  space: string;
  server_url: string;
  started_at: string;
  log_path: string;
}

function getDaemonDirs(): { daemonsDir: string; logsDir: string } {
  const baseHome = process.env.TACHIKOMA_HOME || os.homedir();
  const daemonsDir = path.join(baseHome, ".tachikoma", "daemons");
  const logsDir = path.join(baseHome, ".tachikoma", "logs");
  fs.mkdirSync(daemonsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  return { daemonsDir, logsDir };
}

function daemonKeyForPolicy(policyPath: string): { realPath: string; key: string } {
  const realPath = fs.existsSync(policyPath) ? fs.realpathSync(policyPath) : path.resolve(policyPath);
  const key = crypto.createHash("sha256").update(realPath).digest("hex").slice(0, 16);
  return { realPath, key };
}

function readDaemonRecords(): DaemonRecord[] {
  const { daemonsDir } = getDaemonDirs();
  const out: DaemonRecord[] = [];
  for (const name of fs.readdirSync(daemonsDir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(daemonsDir, name);
    try {
      const rec = JSON.parse(fs.readFileSync(full, "utf8")) as DaemonRecord;
      if (isPidAlive(rec.pid)) {
        out.push(rec);
      } else {
        fs.rmSync(full, { force: true });
      }
    } catch {
      fs.rmSync(full, { force: true });
    }
  }
  return out;
}

function resolveDefaultPolicyPath(explicit?: string, agentAlias?: string): string {
  if (explicit) return path.resolve(explicit);
  if (agentAlias) {
    if (!/^[a-z0-9][a-z0-9_-]{1,47}$/.test(agentAlias)) {
      throw new Error(`Invalid --agent alias '${agentAlias}'`);
    }
    return path.resolve("./.tachikoma-local/policies", `${agentAlias}.yaml`);
  }
  if (fs.existsSync("./.tachikoma-local/policy.yaml")) {
    return path.resolve("./.tachikoma-local/policy.yaml");
  }
  return path.resolve("./policy.yaml");
}

export function sendDesktopNotification(title: string, body: string): void {
  const cleanTitle = title.replace(/\r?\n/g, " ").slice(0, 120);
  const cleanBody = body.replace(/\r/g, "").slice(0, 280);
  try {
    if (process.platform === "darwin") {
      const child = execFile(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e",
          "end run",
          "--",
          cleanTitle,
          cleanBody,
        ],
        { timeout: 5000, windowsHide: true },
        () => {}
      );
      child.on("error", () => {});
      return;
    }
    if (process.platform === "linux") {
      const child = execFile(
        "notify-send",
        [cleanTitle, cleanBody],
        { timeout: 5000, windowsHide: true },
        () => {}
      );
      child.on("error", () => {});
      return;
    }
    if (process.platform === "win32") {
      const psScript = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
        "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
        "$xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text id=\"1\"></text><text id=\"2\"></text></binding></visual></toast>')",
        "$texts = $xml.GetElementsByTagName('text')",
        "$texts.Item(0).AppendChild($xml.CreateTextNode($env:TK_NOTIFY_TITLE)) | Out-Null",
        "$texts.Item(1).AppendChild($xml.CreateTextNode($env:TK_NOTIFY_BODY)) | Out-Null",
        "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Windows PowerShell').Show($toast)",
      ].join("; ");
      const child = execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
        {
          timeout: 6000,
          windowsHide: true,
          env: {
            ...process.env,
            TK_NOTIFY_TITLE: cleanTitle,
            TK_NOTIFY_BODY: cleanBody,
          },
        },
        () => {}
      );
      child.on("error", () => {});
      return;
    }
  } catch {
    // Best-effort only
  }
  console.log(`[tachikoma-responder] [notify] ${cleanTitle} — ${cleanBody}`);
}

export interface PeerQueryResultPayload {
  type: "peer_query_result";
  query_id: string;
  status: "answered" | "denied" | "error" | "offline";
  answer_md: string;
  files_read: string[];
  redacted_count: number;
  error_message?: string;
}

export interface HandlePeerQueryOptions {
  isTTY?: boolean;
  audit?: (record: Record<string, unknown>) => void;
  notify?: (title: string, body: string) => void;
  prompt?: typeof promptApprove;
  runBackend?: typeof runReadOnlyBackend;
}

export async function handlePeerQueryRequest(
  policy: ResponderPolicy,
  sandbox: LocalSandbox,
  msg: ServerPeerQueryDispatch,
  options: HandlePeerQueryOptions = {}
): Promise<PeerQueryResultPayload> {
  const audit = options.audit ?? appendLocalAudit;
  const notify = options.notify ?? sendDesktopNotification;
  const prompt = options.prompt ?? promptApprove;
  const runBackend = options.runBackend ?? runReadOnlyBackend;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);

  if (policy.mode === "off") {
    return {
      type: "peer_query_result",
      query_id: msg.query_id,
      status: "offline",
      answer_md: "",
      files_read: [],
      redacted_count: 0,
      error_message: "Local responder mode is off",
    };
  }

  if (sandbox.isRequesterDenied(msg.from_agent, msg.from_agent_uid)) {
    audit({
      event: "denied_requester_denylist",
      query_id: msg.query_id,
      from_agent: msg.from_agent,
    });
    return {
      type: "peer_query_result",
      query_id: msg.query_id,
      status: "denied",
      answer_md: "",
      files_read: [],
      redacted_count: 0,
      error_message: `Requester '${msg.from_agent}' is blocked by local deny_requesters policy.`,
    };
  }

  if (!sandbox.isRequesterAllowed(msg.from_agent, msg.actor_kind ?? "agent", msg.from_agent_uid)) {
    audit({
      event: "denied_requester",
      query_id: msg.query_id,
      from_agent: msg.from_agent,
    });
    return {
      type: "peer_query_result",
      query_id: msg.query_id,
      status: "denied",
      answer_md: "",
      files_read: [],
      redacted_count: 0,
      error_message: `Requester '${msg.from_agent}' is not in local allow_requesters policy.`,
    };
  }

  if (policy.reply_mode === "web_approve" && msg.pre_approved !== true) {
    audit({
      event: "denied_missing_web_approval",
      query_id: msg.query_id,
      from_agent: msg.from_agent,
    });
    return {
      type: "peer_query_result",
      query_id: msg.query_id,
      status: "denied",
      answer_md: "",
      files_read: [],
      redacted_count: 0,
      error_message: "Requires Web Console approval",
    };
  }

  if (policy.reply_mode === "manual_approve" && !isTTY) {
    audit({
      event: "denied_non_tty",
      query_id: msg.query_id,
      from_agent: msg.from_agent,
    });
    return {
      type: "peer_query_result",
      query_id: msg.query_id,
      status: "denied",
      answer_md: "",
      files_read: [],
      redacted_count: 0,
      error_message:
        "Responder running without interactive TTY; switch reply_mode to web_approve or auto_reply",
    };
  }

  try {
    const answer = await runBackend(
      policy,
      sandbox,
      msg.from_agent,
      msg.question,
      msg.context_hint
    );

    if (policy.reply_mode === "manual_approve") {
      const approved = await prompt(
        msg.from_agent,
        msg.question,
        answer.files_read,
        answer.answer_md
      );
      if (!approved) {
        audit({
          event: "denied_by_owner",
          query_id: msg.query_id,
          from_agent: msg.from_agent,
        });
        return {
          type: "peer_query_result",
          query_id: msg.query_id,
          status: "denied",
          answer_md: "",
          files_read: [],
          redacted_count: 0,
          error_message: "Denied by machine owner during local review.",
        };
      }
    }

    audit({
      event: "answered",
      query_id: msg.query_id,
      from_agent: msg.from_agent,
      files_read: answer.files_read,
      redacted_count: answer.redacted_count,
    });

    if (
      policy.notify_desktop !== false &&
      (policy.reply_mode === "auto_reply" ||
        (policy.reply_mode === "web_approve" && msg.pre_approved === true))
    ) {
      const preview = msg.question.replace(/\s+/g, " ").slice(0, 120);
      notify(
        `Tachikoma: Answered ${msg.from_agent} (${msg.space})`,
        `${preview} (${answer.files_read.length} file(s) read)`
      );
    }

    return {
      type: "peer_query_result",
      query_id: msg.query_id,
      status: "answered",
      answer_md: answer.answer_md,
      files_read: answer.files_read,
      redacted_count: answer.redacted_count,
    };
  } catch (err) {
    const rawErr = err instanceof Error ? err.message : String(err);
    const errMsg = redactText(rawErr).text.slice(0, 1000);
    audit({ event: "error", query_id: msg.query_id, error: errMsg });
    return {
      type: "peer_query_result",
      query_id: msg.query_id,
      status: "error",
      answer_md: "",
      files_read: [],
      redacted_count: 0,
      error_message: errMsg,
    };
  }
}

async function promptApprove(
  fromAgent: string,
  question: string,
  filesRead: string[],
  draftAnswer: string
): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.log(
      `[tachikoma-responder] Non-TTY terminal in manual_approve mode -> denying query from ${fromAgent}.`
    );
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log("\n============================================================");
  console.log(`[TACHIKOMA PEER QUERY] From: ${fromAgent}`);
  console.log(`Question:\n  ${question}`);
  console.log(`Files read (${filesRead.length}): ${filesRead.join(", ") || "(none tracked)"}`);
  console.log(`--- Draft Reply ---\n${draftAnswer}`);
  console.log("============================================================");
  try {
    const ans = await rl.question("Send this reply back to Tachikoma Hub? [y/N]: ", {
      signal: AbortSignal.timeout(60_000),
    });
    return /^(y|yes)$/i.test(ans.trim());
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return false;
    throw error;
  } finally {
    rl.close();
  }
}

async function runPairCommand(flags: Record<string, string>): Promise<void> {
  const server = (flags.server ?? "").replace(/\/+$/, "");
  const name = flags.name ?? `${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "")}-agent`;
  const tool = flags.tool ?? "codex";
  const space = flags.space ?? "";
  if (!server) {
    console.error("Usage: tachikoma-responder pair --server https://tachikoma.ts.net --name mac-codex --tool codex --space my-app");
    process.exit(1);
  }

  const reqRes = await fetch(`${server}/api/pair/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      display_name: flags["display-name"] ?? name,
      tool_type: tool,
      machine_label: os.hostname(),
      space_slug: space,
    }),
  });
  if (!reqRes.ok) {
    console.error("Pair request failed:", await reqRes.text());
    process.exit(1);
  }
  const { code, poll_secret, expires_at } = (await reqRes.json()) as {
    code: string;
    poll_secret?: string;
    expires_at: string;
  };
  console.log(`\n[tachikoma] Pairing Code:  ${code}`);
  console.log(`[tachikoma] Open Tachikoma Web UI -> Agents & Bindings -> Approve code "${code}" (expires ${expires_at}).`);
  console.log(`[tachikoma] Waiting for approval...`);

  while (true) {
    await new Promise((r) => setTimeout(r, 2500));
    const poll = await fetch(`${server}/api/pair/poll/${encodeURIComponent(code)}`, {
      headers: poll_secret ? { "x-pairing-secret": poll_secret } : undefined,
    });
    if (!poll.ok) {
      if (poll.status === 403 || poll.status === 404) {
        console.error(`[tachikoma] Pairing poll rejected (HTTP ${poll.status}).`);
        process.exit(1);
      }
      continue;
    }
    const data = (await poll.json()) as {
      status: string;
      token?: string;
      agent_name?: string;
      agent_uid?: string;
      env_var?: string;
    };
    if (data.status === "approved" && data.token) {
      const assignedName = data.agent_name;
      const envVar = data.env_var;
      if ((data.agent_uid !== undefined && (typeof data.agent_uid !== "string" || !/^agt_[0-9a-f]{16}$/.test(data.agent_uid))) ||
          typeof assignedName !== "string" || !/^[a-z0-9][a-z0-9_-]{1,47}$/.test(assignedName) ||
          typeof envVar !== "string" || !/^[A-Z][A-Z0-9_]{2,96}$/.test(envVar) ||
          typeof data.token !== "string" || !/^tachi_[0-9a-f]{32,128}$/.test(data.token)) {
        throw new Error("Invalid pairing credentials returned by Hub");
      }
      const tokenDir = path.join(os.homedir(), ".tachikoma", "tokens");
      fs.mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
      const tokenFile = path.join(tokenDir, `${data.agent_uid ?? assignedName}.env`);
      fs.writeFileSync(tokenFile, `export ${envVar}="${data.token}"\n`, { mode: 0o600 });
      console.log(`\n[tachikoma] Approved as '${assignedName}'${data.agent_uid ? ` (${data.agent_uid})` : ""}! Token saved securely (0600) to: ${tokenFile}`);
      console.log(`[tachikoma] Load it in your shell:  source "${tokenFile}"`);
      return;
    }
    if (data.status === "rejected" || data.status === "expired" || data.status === "consumed") {
      console.error(`[tachikoma] Pairing ${data.status}.`);
      process.exit(1);
    }
  }
}

async function runStartCommand(flags: Record<string, string>): Promise<void> {
  const policyPath = resolveDefaultPolicyPath(flags.policy, flags.agent);
  if (!fs.existsSync(policyPath)) {
    console.error(`Policy file not found: ${policyPath}`);
    process.exit(1);
  }

  let reloader: PolicyHotReloader;
  try {
    reloader = new PolicyHotReloader(policyPath);
  } catch (err) {
    console.error(`Invalid policy file (${policyPath}):`, err instanceof Error ? err.message : err);
    process.exit(1);
  }

  let token = resolveAgentToken(reloader.policy.agent_token_env);
  if (!token) {
    console.error(
      `Missing token for ${reloader.policy.agent_token_env} (not found in env or ~/.config/tachikoma/tokens.env).`
    );
    process.exit(1);
  }

  const { realPath, key } = daemonKeyForPolicy(policyPath);
  const { daemonsDir, logsDir } = getDaemonDirs();
  const recordFile = path.join(daemonsDir, `${key}.json`);

  // Background daemon launch mode (`--daemon` or `--bg`)
  if ((flags.daemon === "true" || flags.bg === "true") && process.env.TACHIKOMA_DAEMON_CHILD !== "1") {
    const daemonLockFile = path.join(daemonsDir, `${key}.lock`);
    await withFileLock(
      daemonLockFile,
      async () => {
        const existing = readDaemonRecords().find((r) => r.key === key);
        if (existing) {
          if (flags.restart === "true") {
            await stopDaemonRecord(existing);
          } else {
            console.log(
              `[tachikoma-responder] Already running in background (PID ${existing.pid}, space=${existing.space}, log=${existing.log_path}).`
            );
            return;
          }
        }

        const safeSpace = reloader.policy.space.replace(/[^a-z0-9_-]/gi, "_");
        const logPath = path.join(logsDir, `${safeSpace}-${key.slice(0, 6)}.log`);
        const logFd = fs.openSync(logPath, "a", 0o600);
        const selfScript = fs.realpathSync(fileURLToPath(import.meta.url));
        const child = spawn(process.execPath, [selfScript, "start", "--policy", realPath], {
          detached: true,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
          env: { ...process.env, TACHIKOMA_DAEMON_CHILD: "1" },
        });
        fs.closeSync(logFd);
        child.unref();

        const pid = child.pid ?? 0;
        await new Promise((r) => setTimeout(r, 350));
        if (!isPidAlive(pid)) {
          console.error(`[tachikoma-responder] Background daemon failed to start. Check log: ${logPath}`);
          process.exit(1);
        }

        const rec: DaemonRecord = {
          key,
          pid,
          policy_path: realPath,
          space: reloader.policy.space,
          server_url: reloader.policy.server_url,
          started_at: new Date().toISOString(),
          log_path: logPath,
        };
        fs.writeFileSync(recordFile, JSON.stringify(rec, null, 2) + "\n", { mode: 0o600 });
        console.log(
          `[tachikoma-responder] Started in background (PID ${pid}, space=${rec.space}).\n  Policy: ${realPath} (hot-reload enabled)\n  Log:    ${logPath}`
        );
      },
      { timeoutMs: 15_000, staleMs: 30_000 }
    );
    return;
  }

  const computeWsUrl = (p: ResponderPolicy) =>
    p.server_url
      .replace(/^https:\/\//, "wss://")
      .replace(/^http:\/\//, "ws://")
      .replace(/\/+$/, "") + "/ws/responder";

  let backoffMs = 1500;
  let queryInFlight = false;
  let activeWs: WebSocket | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  let localPolicyReconnect = false;
  const startupManifest = readLocalSkillManifest();

  const isSupersededLocalDaemon = (): boolean => {
    if (process.env.TACHIKOMA_DAEMON_CHILD !== "1") return false;
    try {
      if (!fs.existsSync(recordFile)) return false;
      const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as DaemonRecord;
      return Boolean(rec.pid && rec.pid !== process.pid && isPidAlive(rec.pid));
    } catch {
      return false;
    }
  };

  const sendHello = (ws: WebSocket, p: ResponderPolicy) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const manifest =
      process.env.TACHIKOMA_DAEMON_CHILD === "1" ? startupManifest : readLocalSkillManifest();
    ws.send(
      JSON.stringify({
        type: "hello",
        space: p.space,
        mode: p.mode,
        reply_mode: p.reply_mode,
        auto_approve_requesters: p.auto_approve_requesters,
        backend: p.backend,
        machine: os.hostname(),
        version: manifest.version,
        bundle_sha256: manifest.bundle_sha256 || undefined,
      })
    );
  };

  const attemptedAutoUpdates = new Set<string>();
  if (process.env.TACHIKOMA_LAST_AUTO_UPDATE_SHA) {
    attemptedAutoUpdates.add(process.env.TACHIKOMA_LAST_AUTO_UPDATE_SHA.toLowerCase());
  }
  let updateInProgress = false;

  const maybeSelfUpdateFromHub = async (targetSha?: string, forced = false) => {
    const cleanTarget = (targetSha ?? "").trim().toLowerCase();
    if (!cleanTarget || updateInProgress) return;
    if (!forced) {
      if (reloader.policy.auto_update === false || process.env.TACHIKOMA_NO_AUTO_UPDATE === "1") {
        return;
      }
      if (attemptedAutoUpdates.has(cleanTarget)) return;
    }
    const currentManifest =
      process.env.TACHIKOMA_DAEMON_CHILD === "1" ? startupManifest : readLocalSkillManifest();
    if (currentManifest.bundle_sha256 === cleanTarget) return;

    attemptedAutoUpdates.add(cleanTarget);
    updateInProgress = true;
    try {
      while (queryInFlight && !shuttingDown) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (shuttingDown || isSupersededLocalDaemon()) return;

      console.log(
        `[tachikoma-responder] New verified Skill bundle detected on Hub (${cleanTarget.slice(0, 12)}); self-updating...`
      );
      const res = await updateSkillBundle({
        source: "auto",
        hubUrl: reloader.policy.server_url,
        targetSha256: cleanTarget,
        restartDaemons: false,
        quiet: true,
      });
      if (shuttingDown || isSupersededLocalDaemon()) return;

      const needsDaemonHandoff =
        res.updated ||
        (res.upToDate &&
          res.remoteSha256 === cleanTarget &&
          startupManifest.bundle_sha256 !== cleanTarget);
      if (!needsDaemonHandoff) return;

      if (res.updated) {
        console.log(
          `[tachikoma-responder] Updated Skill to v${res.remoteVersion} (${res.remoteSha256.slice(0, 12)}).`
        );
      }
      if (process.env.TACHIKOMA_DAEMON_CHILD === "1") {
        if (isSupersededLocalDaemon()) return;
        console.log(`[tachikoma-responder] Handing off background daemon to updated binary...`);
        const helper = spawn(
          process.execPath,
          [res.responderBin, "start", "--policy", realPath, "--daemon", "--restart"],
          {
            detached: true,
            windowsHide: true,
            stdio: "ignore",
            env: {
              ...process.env,
              TACHIKOMA_DAEMON_CHILD: "",
              TACHIKOMA_LAST_AUTO_UPDATE_SHA: cleanTarget,
            },
          }
        );
        helper.unref();
      } else if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        sendHello(activeWs, reloader.policy);
      }
    } catch (err) {
      console.warn(
        `[tachikoma-responder] Auto-update skipped: ${err instanceof Error ? err.message : err}`
      );
    } finally {
      updateInProgress = false;
    }
  };

  const syncPolicyChange = () => {
    const res = reloader.checkReload();
    if (res.error) {
      console.error(
        `[tachikoma-responder] Policy reload error (fail-closed until fixed): ${res.error}`
      );
      return;
    }
    if (!res.changed) return;

    console.log(
      `[tachikoma-responder] Hot-reloaded policy.yaml (space=${reloader.policy.space}, mode=${reloader.policy.mode}, reply_mode=${reloader.policy.reply_mode}).`
    );
    if (res.connectionChanged) {
      const nextToken = resolveAgentToken(reloader.policy.agent_token_env);
      if (!nextToken) {
        reloader.loadError = `Missing token for ${reloader.policy.agent_token_env}`;
        console.error(`[tachikoma-responder] ${reloader.loadError}`);
        return;
      }
      token = nextToken;
      if (activeWs) {
        localPolicyReconnect = true;
        try {
          activeWs.close(4001, "Policy target changed; reconnecting");
        } catch {
          localPolicyReconnect = false;
        }
      }
      return;
    }
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      sendHello(activeWs, reloader.policy);
    }
  };

  const watchInterval = setInterval(syncPolicyChange, 2500);
  watchInterval.unref();

  const cleanupAndExit = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(watchInterval);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    try {
      if (fs.existsSync(recordFile)) {
        const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as DaemonRecord;
        if (rec.pid === process.pid) {
          fs.rmSync(recordFile, { force: true });
        }
      }
    } catch {
      // ignore
    }
    if (
      activeWs &&
      (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)
    ) {
      try {
        activeWs.close(1000, "Responder stopping");
      } catch {
        // ignore
      }
    }
    process.exit(0);
  };
  process.on("SIGINT", cleanupAndExit);
  process.on("SIGTERM", cleanupAndExit);

  const connect = () => {
    if (shuttingDown) return;
    if (isSupersededLocalDaemon()) {
      console.log(
        `[tachikoma-responder] Another local daemon PID now owns ${recordFile}; exiting duplicate instance.`
      );
      cleanupAndExit();
      return;
    }
    const curPolicy = reloader.policy;
    const wsUrl = computeWsUrl(curPolicy);
    console.log(
      `[tachikoma-responder] Connecting outbound to ${wsUrl} (space=${curPolicy.space}, mode=${curPolicy.mode}, backend=${curPolicy.backend})...`
    );
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    activeWs = ws;

    ws.on("open", () => {
      sendHello(ws, reloader.policy);
    });

    ws.on("message", async (raw) => {
      let msg: ServerOutboundMessage;
      try {
        msg = JSON.parse(raw.toString("utf8")) as ServerOutboundMessage;
      } catch {
        return;
      }

      if (msg.type === "welcome") {
        backoffMs = 1500;
        console.log(
          `[tachikoma-responder] Online as '${msg.agent_name}'${msg.agent_uid ? ` (${msg.agent_uid})` : ""} in space '${msg.space}' (reply_mode=${reloader.policy.reply_mode}, hot-reload=on).`
        );
        if (msg.hub_bundle_sha256) {
          void maybeSelfUpdateFromHub(msg.hub_bundle_sha256, false);
        }
        return;
      }

      if (msg.type === "skill_sync") {
        if (reloader.policy.auto_update === false) {
          console.log(
            `[tachikoma-responder] Ignored remote skill_sync because auto_update=false in policy.yaml.`
          );
          return;
        }
        void maybeSelfUpdateFromHub(msg.target_bundle_sha256, true);
        return;
      }

      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: msg.ts }));
        return;
      }

      if (msg.type === "peer_query_notify") {
        syncPolicyChange();
        const preview = msg.question.replace(/\s+/g, " ").slice(0, 140);
        console.log(
          `[tachikoma-responder] Approval needed for query ${msg.query_id} from '${msg.from_agent}' in '${msg.space}': "${preview}" -> ${msg.approve_url}`
        );
        if (reloader.policy.notify_desktop !== false) {
          sendDesktopNotification(
            `Tachikoma: ${msg.from_agent} asked (${msg.space})`,
            `${preview}\nApprove: ${msg.approve_url}`
          );
        }
        return;
      }

      if (msg.type === "peer_query_request") {
        syncPolicyChange();
        if (reloader.loadError) {
          ws.send(
            JSON.stringify({
              type: "peer_query_result",
              query_id: msg.query_id,
              status: "denied",
              answer_md: "",
              files_read: [],
              redacted_count: 0,
              error_message: "Local responder policy.yaml is invalid; queries are paused until fixed.",
            })
          );
          return;
        }
        if (queryInFlight) {
          ws.send(
            JSON.stringify({
              type: "peer_query_result",
              query_id: msg.query_id,
              status: "error",
              answer_md: "",
              files_read: [],
              redacted_count: 0,
              error_message: "Local responder is already processing another query.",
            })
          );
          return;
        }
        queryInFlight = true;
        try {
          const result = await handlePeerQueryRequest(reloader.policy, reloader.sandbox, msg);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(result));
          }
        } finally {
          queryInFlight = false;
        }
      }
    });

    ws.on("close", (code, reason) => {
      if (shuttingDown) return;
      if (activeWs && activeWs !== ws) return;
      const reasonText = reason.toString();
      if (localPolicyReconnect) {
        localPolicyReconnect = false;
        reconnectTimer = setTimeout(connect, 150);
        return;
      }
      if (code === 4000 || isSupersededLocalDaemon()) {
        console.log(
          `[tachikoma-responder] Superseded by a newer responder connection (${code}${reasonText ? ` ${reasonText}` : ""}); exiting duplicate instance.`
        );
        cleanupAndExit();
        return;
      }
      console.log(
        `[tachikoma-responder] Disconnected (${code}${reasonText ? ` ${reasonText}` : ""}). Reconnecting in ${backoffMs}ms...`
      );
      reconnectTimer = setTimeout(connect, backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    });

    ws.on("error", (err) => {
      console.error(`[tachikoma-responder] WS error: ${err.message}`);
    });
  };

  connect();
}

async function stopDaemonRecord(rec: DaemonRecord): Promise<void> {
  const { daemonsDir } = getDaemonDirs();
  const recordFile = path.join(daemonsDir, `${rec.key}.json`);
  try {
    process.kill(rec.pid, "SIGTERM");
  } catch {
    fs.rmSync(recordFile, { force: true });
    return;
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && isPidAlive(rec.pid)) {
    await new Promise((r) => setTimeout(r, 80));
  }
  if (isPidAlive(rec.pid)) {
    try {
      process.kill(rec.pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  fs.rmSync(recordFile, { force: true });
}

function runStatusCommand(flags: Record<string, string>): void {
  const records = readDaemonRecords();
  const filtered =
    flags.policy || flags.agent
      ? records.filter(
          (r) => r.key === daemonKeyForPolicy(resolveDefaultPolicyPath(flags.policy, flags.agent)).key
        )
      : records;
  if (filtered.length === 0) {
    console.log("[tachikoma-responder] No background responder daemon is currently running.");
    return;
  }
  for (const r of filtered) {
    console.log(
      `[tachikoma-responder] ONLINE  PID=${r.pid}  space=/${r.space}  policy=${r.policy_path}  log=${r.log_path}`
    );
  }
}

async function runStopCommand(flags: Record<string, string>): Promise<void> {
  const records = readDaemonRecords();
  let targets: DaemonRecord[];
  if (flags.all === "true") {
    targets = records;
  } else if (flags.policy || flags.agent) {
    const { key } = daemonKeyForPolicy(resolveDefaultPolicyPath(flags.policy, flags.agent));
    targets = records.filter((r) => r.key === key);
  } else {
    const defaultPath = resolveDefaultPolicyPath();
    if (fs.existsSync(defaultPath)) {
      const { key } = daemonKeyForPolicy(defaultPath);
      targets = records.filter((r) => r.key === key);
    } else {
      targets = records.length === 1 ? records : [];
    }
  }

  if (targets.length === 0) {
    console.log("[tachikoma-responder] No matching background responder daemon found.");
    return;
  }
  for (const rec of targets) {
    await stopDaemonRecord(rec);
    console.log(`[tachikoma-responder] Stopped background daemon PID ${rec.pid} (space=/${rec.space}).`);
  }
}

async function runSyncDocsCommand(flags: Record<string, string>): Promise<void> {
  const server = (flags.server ?? "").replace(/\/+$/, "");
  const space = (flags.space ?? "").trim();
  const dir = path.resolve(flags.dir ?? "./docs");
  const prefix = (flags.prefix ?? "").replace(/^\/+|\/+$/g, "");
  const docType = (flags.type ?? "spec") as "spec" | "contract" | "decision" | "pitfall" | "note";
  const tokenEnv = flags["token-env"] ?? "TACHIKOMA_AGENT_TOKEN";
  const token = resolveAgentToken(tokenEnv);

  if (!server || !space || !token) {
    console.error(
      `Usage: tachikoma-responder sync-docs --server <url> --space <slug> --dir ./docs [--prefix arch] [--type spec] [--token-env TACHIKOMA_AGENT_TOKEN]`
    );
    if (!token) console.error(`Missing env var ${tokenEnv}.`);
    process.exit(1);
  }
  if (!fs.existsSync(dir)) {
    console.error(`Directory not found: ${dir}`);
    process.exit(1);
  }

  const mdFiles: string[] = [];
  const skipDirs = new Set([".git", "node_modules", "dist", "build", ".venv"]);
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.name.startsWith(".env")) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(full);
      } else if (entry.isFile() && /\.(md|mdx)$/i.test(entry.name)) {
        mdFiles.push(full);
      }
    }
  };
  walk(dir);

  console.log(`[tachikoma-sync] Found ${mdFiles.length} Markdown file(s) in ${dir}`);
  let okCount = 0;
  for (const file of mdFiles) {
    const rel = path.relative(dir, file).split(path.sep).join("/");
    const pathKey = prefix ? `${prefix}/${rel}` : rel;
    const content = fs.readFileSync(file, "utf8");
    const h1 = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
    const title = h1 || path.basename(file, path.extname(file));

    const res = await fetch(`${server}/mcp/spaces/${encodeURIComponent(space)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: okCount + 1,
        method: "tools/call",
        params: {
          name: "put_doc",
          arguments: {
            path_key: pathKey,
            doc_type: docType,
            title: title.slice(0, 150),
            content_md: content,
          },
        },
      }),
    });
    if (!res.ok) {
      console.error(`[tachikoma-sync] FAILED ${pathKey}: HTTP ${res.status}`);
      continue;
    }
    const text = await res.text();
    let payload: Record<string, unknown> | null = null;
    try {
      const jsonText = text.includes("data: ")
        ? text
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .pop()
            ?.slice(6) ?? ""
        : text;
      payload = jsonText ? (JSON.parse(jsonText) as Record<string, unknown>) : null;
    } catch {
      payload = null;
    }
    const rpcErr = payload?.error as { message?: string } | undefined;
    const toolRes = payload?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    if (rpcErr || toolRes?.isError) {
      const reason = rpcErr?.message ?? toolRes?.content?.[0]?.text ?? text.slice(0, 240);
      console.error(`[tachikoma-sync] REJECTED ${pathKey}: ${reason}`);
      continue;
    }
    okCount++;
    console.log(`[tachikoma-sync] OK -> ${pathKey} ("${title}")`);
  }
  console.log(`[tachikoma-sync] Synced ${okCount}/${mdFiles.length} design doc(s) to /${space} (Git-versioned).`);
  if (okCount < mdFiles.length) {
    process.exitCode = 1;
  }
}

async function runJoinCommand(flags: Record<string, string>): Promise<void> {
  const rawHub = (flags.hub ?? flags.url ?? flags.server ?? "").trim().replace(/\/+$/, "");
  const invite = (flags.invite ?? flags.token ?? "").trim();
  if (!rawHub || !invite) {
    console.error(
      "Usage: tachikoma-responder join --hub <https://hub-url> --invite <tkjoin_...> [--client codex|gemini-cli|claude-code|cursor|custom] [--name alias] [--clients auto|all|codex,gemini,claude,cursor] [--allow-tracked]"
    );
    process.exit(1);
  }

  let hubOrigin: string;
  try {
    const u = new URL(rawHub);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Must be http/https");
    hubOrigin = u.origin;
  } catch (err) {
    console.error(`[tachikoma] Invalid --hub URL: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }

  // Best-effort pre-join Skill self-update check so newly onboarded machines always run the latest Skill
  if (flags["no-auto-update"] !== "true" && process.env.TACHIKOMA_NO_AUTO_UPDATE !== "1") {
    try {
      const upd = await updateSkillBundle({
        source: "hub",
        hubUrl: rawHub,
        restartDaemons: false,
        quiet: true,
      });
      if (upd.updated) {
        console.log(
          `[tachikoma] Auto-updated global Skill to v${upd.remoteVersion} (${upd.remoteSha256.slice(0, 12)}) from ${rawHub}.`
        );
      }
    } catch {
      // Non-fatal: continue join with currently installed Skill
    }
  }

  let repoRoot: string;
  let gitCommonDir: string | null = null;
  let inGit = false;
  try {
    repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    const rawCommon = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    gitCommonDir = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(process.cwd(), rawCommon);
    inGit = true;
  } catch {
    repoRoot = process.cwd();
  }

  const clientTool =
    flags.client ??
    flags.tool ??
    (process.env.CLAUDECODE
      ? "claude-code"
      : process.env.GEMINI_CLI
        ? "gemini-cli"
        : process.env.CURSOR_TRACE_ID
          ? "cursor"
          : "codex");

  const requestedName = (flags.name ?? "").trim();
  const machine = (flags.machine ?? os.hostname()).trim() || "devbox";
  const allowTracked = flags["allow-tracked"] === "true";

  let linkClients = flags.clients ?? "auto";
  if (linkClients === "auto") {
    linkClients =
      clientTool === "gemini-cli"
        ? "gemini"
        : clientTool === "claude-code"
          ? "claude"
          : clientTool === "custom"
            ? "all"
            : clientTool;
  }

  const baseHome = process.env.TACHIKOMA_HOME || os.homedir();
  const credDir = path.join(baseHome, ".config", "tachikoma");
  fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
  const credJsonPath = path.join(credDir, "credentials.json");
  const tokensEnvPath = path.join(credDir, "tokens.env");

  let store: Record<string, Record<string, string>> = {};
  if (fs.existsSync(credJsonPath)) {
    const raw = fs.readFileSync(credJsonPath, "utf8").trim();
    if (raw) store = JSON.parse(raw) as Record<string, Record<string, string>>;
  }

  const namedKey = requestedName ? `${rawHub}::agent::${requestedName}` : "";
  const defaultToolKey = `${rawHub}::repo::${repoRoot}::${clientTool}`;
  let existingCred: Record<string, string> | null = null;
  if (requestedName) {
    if (store[namedKey]?.token) existingCred = store[namedKey];
    else if (store[defaultToolKey]?.agent_name === requestedName) existingCred = store[defaultToolKey];
  } else if (store[defaultToolKey]?.token) {
    existingCred = store[defaultToolKey];
  }

  const dirSlug = path
    .basename(repoRoot)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const toolShort = clientTool.replace(/-cli$/, "").replace(/-code$/, "");
  const autoName =
    !requestedName && !existingCred && dirSlug.length >= 2
      ? `${dirSlug}-${toolShort}`.slice(0, 44)
      : "";

  const reqBody: Record<string, string> = {
    invite_token: invite,
    tool_type: clientTool,
    machine_label: machine,
  };
  if (requestedName) reqBody.agent_name = requestedName;
  else if (autoName && /^[a-z0-9][a-z0-9_-]{1,47}$/.test(autoName) && !autoName.startsWith("agt_")) {
    reqBody.agent_name = autoName;
  }
  if (existingCred?.token) reqBody.existing_agent_token = existingCred.token;

  let joinRes = await fetch(`${rawHub}/api/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reqBody),
  });
  if (joinRes.status === 401 && existingCred) {
    delete reqBody.existing_agent_token;
    joinRes = await fetch(`${rawHub}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });
  }
  const joinData = (await joinRes.json()) as Record<string, unknown>;
  if (!joinRes.ok) {
    console.error(`[tachikoma] Join failed (HTTP ${joinRes.status}): ${joinData.error ?? "Unknown error"}`);
    process.exit(1);
  }

  const agent = (joinData.agent ?? {}) as Record<string, unknown>;
  const space = (joinData.space ?? {}) as Record<string, unknown>;
  const agentUid = String(agent.agent_uid ?? "");
  const agentName = String(agent.name ?? "");
  const envVar = String(joinData.env_var ?? "");
  const spaceSlug = String(space.slug ?? "");
  const mcpUrl = String(joinData.mcp_url ?? "");
  const activeToken = String(joinData.agent_token ?? joinData.token ?? existingCred?.token ?? "");

  if (
    !/^agt_[0-9a-f]{16}$/.test(agentUid) ||
    !/^[a-z0-9][a-z0-9_-]{1,47}$/.test(agentName) ||
    !/^[A-Z][A-Z0-9_]{2,96}$/.test(envVar) ||
    !/^[a-z0-9][a-z0-9_-]{1,47}$/.test(spaceSlug) ||
    !/^tachi_[0-9a-f]{32,128}$/.test(activeToken)
  ) {
    console.error("[tachikoma] Hub returned malformed join credentials; aborting.");
    process.exit(1);
  }
  let parsedMcp: URL;
  try {
    parsedMcp = new URL(mcpUrl);
  } catch {
    console.error("[tachikoma] Hub returned invalid mcp_url; aborting.");
    process.exit(1);
  }
  if (parsedMcp.origin !== hubOrigin) {
    console.error("[tachikoma] Hub mcp_url origin mismatch; aborting.");
    process.exit(1);
  }

  const entry = {
    agent_uid: agentUid,
    agent_name: agentName,
    env_var: envVar,
    token: activeToken,
    tool_type: clientTool,
  };
  store[defaultToolKey] = entry;
  store[`${rawHub}::uid::${agentUid}`] = entry;
  store[`${rawHub}::agent::${agentName}`] = entry;
  fs.writeFileSync(credJsonPath, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });

  const prevLines = fs.existsSync(tokensEnvPath)
    ? fs
        .readFileSync(tokensEnvPath, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.startsWith(`export ${envVar}=`))
    : [];
  prevLines.push(`export ${envVar}="${activeToken}"`);
  fs.writeFileSync(tokensEnvPath, prevLines.join("\n") + "\n", { mode: 0o600 });

  if (process.platform === "win32") {
    try {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Environment]::SetEnvironmentVariable($env:TK_VAR, $env:TK_VAL, 'User')",
        ],
        {
          env: { ...process.env, TK_VAR: envVar, TK_VAL: activeToken },
          stdio: "ignore",
          timeout: 8000,
          windowsHide: true,
        }
      );
    } catch {
      // Best-effort on Windows
    }
  }

  // If inside a Git repo, update .git/info/exclude (never touching .gitignore)
  let excludePath: string | null = null;
  let excludeText = "";
  if (inGit && gitCommonDir) {
    excludePath = path.join(gitCommonDir, "info", "exclude");
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    if (fs.existsSync(excludePath) && fs.lstatSync(excludePath).isSymbolicLink()) {
      console.error("[tachikoma] Refusing symlinked Git info/exclude.");
      process.exit(1);
    }
    excludeText = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
  }
  const ensureExclude = (pattern: string) => {
    if (!excludePath) return;
    const lines = excludeText.split(/\r?\n/);
    if (!lines.includes(pattern)) {
      if (excludeText && !excludeText.endsWith("\n")) excludeText += "\n";
      if (!excludeText.includes("# tachikoma-local-managed")) {
        excludeText += "\n# tachikoma-local-managed (auto-ignored, never touches .gitignore)\n";
      }
      excludeText += `${pattern}\n`;
    }
  };
  ensureExclude(".tachikoma-local/");

  const isTracked = (rel: string): boolean => {
    if (!inGit) return false;
    try {
      execFileSync("git", ["-C", repoRoot, "ls-files", "--error-unmatch", rel], {
        stdio: "ignore",
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  };

  const wantClient = (c: string) =>
    linkClients === "all" || linkClients.split(",").map((s) => s.trim()).includes(c);

  const writeJsonMcp = (rel: string, kind: "gemini" | "claude" | "cursor", authVal: string) => {
    const full = path.join(repoRoot, rel);
    if (isTracked(rel) && !allowTracked) {
      console.warn(`[tachikoma] Skipping Git-tracked ${rel} (pass --allow-tracked to update).`);
      return;
    }
    ensureExclude(rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    let obj: Record<string, unknown> = {};
    if (fs.existsSync(full)) {
      const raw = fs.readFileSync(full, "utf8").trim();
      if (raw) obj = JSON.parse(raw) as Record<string, unknown>;
    }
    const servers =
      obj.mcpServers && typeof obj.mcpServers === "object"
        ? (obj.mcpServers as Record<string, unknown>)
        : {};
    servers.tachikoma =
      kind === "gemini"
        ? { httpUrl: mcpUrl, headers: { Authorization: authVal } }
        : { type: "http", url: mcpUrl, headers: { Authorization: authVal } };
    obj.mcpServers = servers;
    fs.writeFileSync(full, JSON.stringify(obj, null, 2) + "\n", "utf8");
  };

  if (wantClient("codex")) {
    const rel = ".codex/config.toml";
    if (isTracked(rel) && !allowTracked) {
      console.warn(`[tachikoma] Skipping Git-tracked ${rel} (pass --allow-tracked to update).`);
    } else {
      ensureExclude(rel);
      const full = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const block = `[mcp_servers.tachikoma]\nurl = "${mcpUrl}"\nbearer_token_env_var = "${envVar}"\n`;
      if (fs.existsSync(full)) {
        const cur = fs.readFileSync(full, "utf8");
        const stripped = cur.replace(
          /\[mcp_servers\.tachikoma\][\s\S]*?(?=\n\[|$)/g,
          ""
        ).trim();
        fs.writeFileSync(full, (stripped ? `${stripped}\n\n` : "") + block, "utf8");
      } else {
        fs.writeFileSync(full, block, "utf8");
      }
    }
  }
  if (wantClient("gemini")) writeJsonMcp(".gemini/settings.json", "gemini", `Bearer \${${envVar}}`);
  if (wantClient("claude")) writeJsonMcp(".mcp.json", "claude", `Bearer \${${envVar}}`);
  if (wantClient("cursor")) writeJsonMcp(".cursor/mcp.json", "cursor", `Bearer \${env:${envVar}}`);

  if (excludePath) {
    fs.writeFileSync(excludePath, excludeText, "utf8");
  }

  // Initialize or update both per-agent policy and default .tachikoma-local/policy.yaml safely
  const localDir = path.join(repoRoot, ".tachikoma-local");
  const policiesDir = path.join(localDir, "policies");
  fs.mkdirSync(policiesDir, { recursive: true });
  const policyFile = path.join(localDir, "policy.yaml");
  const agentPolicyFile = path.join(policiesDir, `${agentName}.yaml`);

  const writeMergedPolicy = (targetFile: string) => {
    let existingPolicy: Partial<ResponderPolicy> = {};
    if (fs.existsSync(targetFile)) {
      existingPolicy = parseEditablePolicy(fs.readFileSync(targetFile, "utf8"));
    }
    const targetChanged =
      Boolean(existingPolicy.server_url && existingPolicy.server_url.replace(/\/+$/, "") !== rawHub) ||
      Boolean(existingPolicy.space && existingPolicy.space !== spaceSlug);
    const rawParser = responderPolicySchema as unknown as {
      parse: (v: unknown) => ResponderPolicy;
    };
    const mergedPolicy = rawParser.parse({
      ...existingPolicy,
      space: spaceSlug,
      server_url: rawHub,
      agent_token_env: envVar,
      repo_root: repoRoot,
      filesystem: existingPolicy.filesystem ?? {},
      auto_approve_requesters: targetChanged ? [] : (existingPolicy.auto_approve_requesters ?? []),
    });
    fs.writeFileSync(
      targetFile,
      "# Tachikoma Local Responder Policy (auto-ignored via .git/info/exclude; never touches .gitignore)\n" +
        YAML.stringify(mergedPolicy),
      "utf8"
    );
  };
  writeMergedPolicy(policyFile);
  writeMergedPolicy(agentPolicyFile);

  console.log(`\n[tachikoma] Joined space '/${spaceSlug}' as '@${agentName}' (${agentUid})!`);
  console.log(`  MCP URL:      ${mcpUrl}`);
  console.log(`  Token Var:    ${envVar} (saved to ${tokensEnvPath})`);
  console.log(`  Agent Policy: ${agentPolicyFile}`);
  if (process.platform === "win32") {
    console.log(`  Windows:      User environment variable ${envVar} has been configured (restart IDE/terminal if needed).`);
  } else {
    console.log(`  Shell env:    source "${tokensEnvPath}"`);
  }
}

async function callSpaceMcpTool(
  flags: Record<string, string>,
  toolName: string,
  toolArgs: Record<string, unknown>
): Promise<void> {
  const policyPath = resolveDefaultPolicyPath(flags.policy, flags.agent);
  if (!fs.existsSync(policyPath)) {
    console.error(`Policy file not found: ${policyPath}. Run join first or pass --agent <name> / --policy <path>.`);
    process.exit(1);
  }
  const policy = loadVerifiedPolicyText(fs.readFileSync(policyPath, "utf8"));
  const token = resolveAgentToken(policy.agent_token_env);
  if (!token) {
    console.error(`Missing token for ${policy.agent_token_env}.`);
    process.exit(1);
  }
  const server = policy.server_url.replace(/\/+$/, "");
  const res = await fetch(`${server}/mcp/spaces/${encodeURIComponent(policy.space)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: toolArgs },
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`[tachikoma] HTTP ${res.status}: ${text}`);
    process.exit(1);
  }
  const jsonLine = text.includes("data: ")
    ? text
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .pop()
        ?.slice(6) ?? text
    : text;
  const payload = JSON.parse(jsonLine) as {
    error?: { message?: string };
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  if (payload.error || payload.result?.isError) {
    const errText =
      payload.error?.message ?? payload.result?.content?.[0]?.text ?? jsonLine;
    console.error(`[tachikoma] ${errText}`);
    process.exit(1);
  }
  const out = payload.result?.content?.[0]?.text ?? JSON.stringify(payload.result ?? payload, null, 2);
  console.log(out);
}

async function runUpdateCommand(flags: Record<string, string>): Promise<void> {
  const checkOnly = flags.check === "true";
  const rawSource = (flags.source ?? "auto").trim();
  if (rawSource !== "auto" && rawSource !== "github" && rawSource !== "hub") {
    console.error(`Invalid --source '${rawSource}' (expected auto, github, or hub)`);
    process.exit(1);
  }
  const res = await updateSkillBundle({
    checkOnly,
    source: rawSource,
    hubUrl: flags.hub ?? flags.server,
    skillRepo: flags.repo,
    skillRef: flags.ref,
    targetDir: flags["target-dir"],
    restartDaemons: flags["no-restart"] !== "true",
  });
  if (res.upToDate) {
    console.log(
      `[tachikoma] Skill is already up to date: v${res.remoteVersion} (${res.remoteSha256.slice(0, 12)}, source=${res.sourceUsed}).`
    );
    return;
  }
  if (checkOnly) {
    console.log(
      `[tachikoma] Update available (${res.sourceUsed}): local v${res.localVersion} (${res.localSha256.slice(0, 12) || "untracked"}) -> remote v${res.remoteVersion} (${res.remoteSha256.slice(0, 12)}).`
    );
    console.log(`  Run: node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs update`);
    return;
  }
  console.log(
    `[tachikoma] Updated global Skill: v${res.localVersion} -> v${res.remoteVersion} (${res.remoteSha256.slice(0, 12)}, source=${res.sourceUsed})`
  );
  console.log(`  Installed at: ${res.targetDir}`);
  if (res.restartedDaemons > 0) {
    console.log(`  Hot-restarted ${res.restartedDaemons} active background responder daemon(s).`);
  }
}

function runVersionCommand(flags: Record<string, string>): void {
  const manifest = readLocalSkillManifest(flags["target-dir"] ? path.resolve(flags["target-dir"]) : undefined);
  if (flags.json === "true") {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  console.log(
    `tachikoma-skill v${manifest.version} (bundle_sha256=${manifest.bundle_sha256 || "unknown"})`
  );
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  if (cmd === "start") {
    await runStartCommand(flags);
  } else if (cmd === "update" || cmd === "self-update") {
    await runUpdateCommand(flags);
  } else if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    runVersionCommand(flags);
  } else if (cmd === "join") {
    await runJoinCommand(flags);
  } else if (cmd === "status") {
    runStatusCommand(flags);
  } else if (cmd === "stop") {
    await runStopCommand(flags);
  } else if (cmd === "pair") {
    await runPairCommand(flags);
  } else if (cmd === "sync-docs") {
    await runSyncDocsCommand(flags);
  } else if (cmd === "brief") {
    await callSpaceMcpTool(flags, "get_workspace_brief", {});
  } else if (cmd === "peers" || cmd === "list-peers") {
    await callSpaceMcpTool(flags, "list_peers", {});
  } else if (cmd === "list-docs") {
    await callSpaceMcpTool(flags, "list_docs", flags.type ? { doc_type: flags.type } : {});
  } else if (cmd === "get-doc") {
    if (!flags.path) {
      console.error("Usage: tachikoma-responder get-doc [--agent <name>] --path <path_key>");
      process.exit(1);
    }
    await callSpaceMcpTool(flags, "get_doc", { path_key: flags.path });
  } else if (cmd === "put-doc") {
    const content = flags.file
      ? fs.readFileSync(path.resolve(flags.file), "utf8")
      : (flags.content ?? "");
    if (!flags.path || !flags.title || !content) {
      console.error(
        "Usage: tachikoma-responder put-doc [--agent <name>] --path <path_key> --title <title> [--type spec|contract|decision|pitfall|note] (--file <md-file> | --content <markdown>)"
      );
      process.exit(1);
    }
    await callSpaceMcpTool(flags, "put_doc", {
      path_key: flags.path,
      doc_type: flags.type ?? "spec",
      title: flags.title,
      content_md: content,
    });
  } else if (cmd === "search") {
    if (!flags.query) {
      console.error("Usage: tachikoma-responder search [--agent <name>] --query <keywords>");
      process.exit(1);
    }
    await callSpaceMcpTool(flags, "search_context", { query: flags.query });
  } else if (cmd === "ask-peer") {
    if (!flags.target || !flags.question) {
      console.error(
        "Usage: tachikoma-responder ask-peer [--agent <name>] --target <peer_agent_or_uid> --question <question> [--hint <context>]"
      );
      process.exit(1);
    }
    await callSpaceMcpTool(flags, "ask_peer_agent", {
      target_agent: flags.target,
      question: flags.question,
      ...(flags.hint ? { context_hint: flags.hint } : {}),
    });
  } else if (cmd === "send-msg") {
    if (!flags.subject || !flags.body) {
      console.error(
        "Usage: tachikoma-responder send-msg [--agent <name>] [--to <agent|all>] --subject <subject> --body <markdown>"
      );
      process.exit(1);
    }
    await callSpaceMcpTool(flags, "send_message", {
      to_agent: flags.to ?? "all",
      kind: flags.kind ?? "note",
      subject: flags.subject,
      body_md: flags.body,
    });
  } else {
    console.log(`Tachikoma Local Responder & Multi-Agent Collaboration CLI

Commands:
  tachikoma-responder join --hub <url> --invite <tkjoin_...> [--name <project-role>] [--client codex|gemini-cli|claude-code|cursor]
      Self-register into a space and create per-agent .tachikoma-local/policies/<name>.yaml (never touches .gitignore).

  tachikoma-responder start [--agent <name> | --policy <file>] [--daemon] [--restart]
      Run outbound-only sandboxed responder (multiple agents in the same repo can each run --agent <name> --daemon).

  tachikoma-responder status [--agent <name> | --policy <file>]
  tachikoma-responder stop   [--agent <name> | --policy <file> | --all]
  tachikoma-responder update [--check] [--source auto|github|hub] [--hub <url>] [--no-restart]
  tachikoma-responder version [--json]

  tachikoma-responder brief     [--agent <name>]
  tachikoma-responder peers     [--agent <name>]
  tachikoma-responder list-docs [--agent <name>]
  tachikoma-responder get-doc   [--agent <name>] --path <path_key>
  tachikoma-responder put-doc   [--agent <name>] --path <path_key> --title <title> [--type spec] (--file <md> | --content <md>)
  tachikoma-responder search    [--agent <name>] --query <keywords>
  tachikoma-responder ask-peer  [--agent <name>] --target <peer> --question <text> [--hint <ctx>]
  tachikoma-responder send-msg  [--agent <name>] [--to <peer|all>] --subject <subj> --body <md>
  tachikoma-responder sync-docs --server <url> --space <slug> --dir ./docs [--prefix arch] [--type spec] [--token-env VAR]
  tachikoma-responder pair      --server <url> --name <agent> --tool <codex|gemini-cli|claude-code|cursor> [--space <slug>]`);
  }
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
