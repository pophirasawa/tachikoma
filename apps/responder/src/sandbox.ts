import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compileGlobToRegex, matchesRequesterPattern, type ResponderPolicy } from "@tachikoma/shared";

const execFileAsync = promisify(execFile);

const SECRET_REGEXES: Array<{ name: string; regex: RegExp }> = [
  {
    name: "PRIVATE_KEY",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  { name: "OPENAI_KEY", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: "ANTHROPIC_KEY", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "GITHUB_TOKEN", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/g },
  { name: "GITHUB_PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: "AWS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "GOOGLE_KEY", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "TACHIKOMA_TOKEN", regex: /\btachi_[0-9a-f]{32,}\b/g },
  { name: "TACHIKOMA_INVITE", regex: /\btkjoin_[0-9a-f]{32,}\b/g },
  { name: "TACHIKOMA_PAIR", regex: /\btkpair_[0-9a-f]{32,}\b/g },
  { name: "BEARER", regex: /\bBearer\s+[A-Za-z0-9._~+/-]{28,}=*\b/g },
  {
    name: "DB_URL",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s]{6,}@[^\s]+/gi,
  },
];

export function redactText(text: string): { text: string; count: number } {
  let out = text;
  let count = 0;
  for (const r of SECRET_REGEXES) {
    const rx = new RegExp(r.regex.source, r.regex.flags);
    out = out.replace(rx, () => {
      count++;
      return `[REDACTED:${r.name}]`;
    });
  }
  return { text: out, count };
}

export class LocalSandbox {
  private readonly realRoot: string;
  private readonly allowRegexes: RegExp[];
  private readonly denyRegexes: RegExp[];

  constructor(private readonly policy: ResponderPolicy) {
    this.realRoot = fs.realpathSync(path.resolve(policy.repo_root));
    this.allowRegexes = policy.filesystem.allow.map((glob) => compileGlobToRegex(glob));
    this.denyRegexes = policy.filesystem.deny.map((glob) => compileGlobToRegex(glob, { caseInsensitive: true }));
  }

  isRequesterDenied(requesterName: string, requesterUid?: string): boolean {
    return matchesRequesterPattern(requesterName, this.policy.deny_requesters ?? [], requesterUid);
  }

  isRequesterAllowed(
    requesterName: string,
    actorKind: "human_admin" | "agent" = "agent",
    requesterUid?: string
  ): boolean {
    if (this.isRequesterDenied(requesterName, requesterUid)) return false;
    if (actorKind === "human_admin") return true;
    return matchesRequesterPattern(requesterName, this.policy.allow_requesters, requesterUid);
  }

  isRelPathAllowed(relPosix: string): boolean {
    const clean = relPosix
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/^\/+/, "");
    if (!clean || clean.startsWith("..") || clean.includes("/../")) return false;
    for (const deny of this.denyRegexes) {
      if (deny.test(clean)) return false;
    }
    for (const allow of this.allowRegexes) {
      if (allow.test(clean)) return true;
    }
    return false;
  }

  private isInsideRoot(targetPath: string): boolean {
    if (process.platform === "win32") {
      const rootLower = this.realRoot.toLowerCase();
      const targetLower = targetPath.toLowerCase();
      return targetLower === rootLower || targetLower.startsWith(rootLower + path.sep);
    }
    return targetPath === this.realRoot || targetPath.startsWith(this.realRoot + path.sep);
  }

  resolveSafePath(relPath: string): { absPath: string; relPosix: string } | null {
    const candidate = path.resolve(this.realRoot, relPath);
    if (!this.isInsideRoot(candidate)) {
      return null;
    }
    if (!fs.existsSync(candidate)) return null;
    const realTarget = fs.realpathSync(candidate);
    if (!this.isInsideRoot(realTarget) || realTarget === this.realRoot) {
      return null;
    }
    const relPosix = path.relative(this.realRoot, realTarget).split(path.sep).join("/");
    if (!this.isRelPathAllowed(relPosix)) return null;
    return { absPath: realTarget, relPosix };
  }

  listAllowedFiles(maxFiles = 200, maxVisited = 2500): string[] {
    const results: string[] = [];
    let visited = 0;
    const skipDirs = new Set([
      ".git",
      "node_modules",
      "dist",
      "build",
      ".venv",
      "venv",
      "__pycache__",
      ".tachikoma-local",
    ]);

    const walk = (dir: string) => {
      if (results.length >= maxFiles || visited >= maxVisited) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxFiles || visited >= maxVisited) return;
        visited++;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name)) continue;
          walk(path.join(dir, entry.name));
        } else if (entry.isFile()) {
          const full = path.join(dir, entry.name);
          const relPosix = path.relative(this.realRoot, full).split(path.sep).join("/");
          if (this.isRelPathAllowed(relPosix)) {
            results.push(relPosix);
          }
        }
      }
    };

    walk(this.realRoot);
    return results;
  }

  readAllowedFile(relPath: string): { relPath: string; content: string; redactedCount: number } | null {
    const resolved = this.resolveSafePath(relPath);
    if (!resolved) return null;
    const stat = fs.statSync(resolved.absPath);
    if (!stat.isFile()) return null;
    const cap = this.policy.max_file_bytes;
    const toRead = Math.min(stat.size, cap);
    const buf = Buffer.alloc(toRead);
    const fd = fs.openSync(resolved.absPath, "r");
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
    } finally {
      fs.closeSync(fd);
    }
    // Skip binary files containing NUL bytes
    const sliceBuf = buf.subarray(0, bytesRead);
    if (sliceBuf.includes(0)) {
      return null;
    }
    const slice = sliceBuf.toString("utf8");
    const suffix = stat.size > cap ? "\n... [truncated]" : "";
    // Drop the incomplete final line before it can expose a partial token at the byte cap.
    const body = this.policy.redact_secrets && stat.size > cap
      ? slice.slice(0, slice.lastIndexOf("\n") + 1)
      : slice;
    const safe = this.policy.redact_secrets ? redactText(body) : { text: body, count: 0 };
    return { relPath: resolved.relPosix, content: safe.text + suffix, redactedCount: safe.count };
  }

  grepAllowedFiles(keywords: string[], maxMatches = 16): Array<{
    file: string;
    line: number;
    text: string;
  }> {
    const lowerKeys = keywords.map((k) => k.toLowerCase()).filter((k) => k.length >= 2);
    if (lowerKeys.length === 0) return [];
    const files = this.listAllowedFiles(300);
    const matches: Array<{ file: string; line: number; text: string }> = [];

    for (const rel of files) {
      if (matches.length >= maxMatches) break;
      const read = this.readAllowedFile(rel);
      if (!read) continue;
      const lines = read.content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const lower = lines[i]!.toLowerCase();
        if (lowerKeys.some((k) => lower.includes(k))) {
          const end = Math.min(lines.length, i + 4);
          const snippet = lines
            .slice(i, end)
            .map((l) => l.trim())
            .filter(Boolean)
            .join("  ⏎  ")
            .slice(0, 360);
          matches.push({ file: rel, line: i + 1, text: snippet });
          if (matches.length >= maxMatches) break;
        }
      }
    }
    return matches;
  }

  async gitReadOnly(subcmd: "status" | "log" | "branch"): Promise<string> {
    const map: Record<string, string[]> = {
      status: ["-c", "core.fsmonitor=false", "status", "--short", "--branch"],
      log: ["-c", "core.fsmonitor=false", "log", "-8", "--oneline"],
      branch: ["-c", "core.fsmonitor=false", "branch", "--show-current"],
    };
    try {
      const { stdout } = await execFileAsync("git", map[subcmd], {
        cwd: this.realRoot,
        maxBuffer: 512 * 1024,
        timeout: 10_000,
        windowsHide: true,
      });
      let text = subcmd === "status" ? stdout.trimEnd() : stdout.trim();
      if (subcmd === "status" && text) {
        const filtered = text
          .split("\n")
          .filter((line) => {
            if (line.startsWith("##")) return true;
            return line.slice(3).trim().split(" -> ").every((part) =>
              this.isRelPathAllowed(part.replace(/^"|"$/g, ""))
            );
          });
        text = filtered.join("\n");
      }
      return this.policy.redact_secrets ? redactText(text).text : text;
    } catch {
      return "";
    }
  }
}
