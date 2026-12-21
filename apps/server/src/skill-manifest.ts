import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SKILL_MANIFEST_FILES, type SkillVersionManifest } from "@tachikoma/shared";

let cachedKey = "";
let cachedManifest: SkillVersionManifest | null = null;

function sha256Buffer(input: Buffer | string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function readServerSkillManifest(skillsDir: string): SkillVersionManifest | null {
  try {
    const mtimes: string[] = [];
    for (const rel of SKILL_MANIFEST_FILES) {
      const full = path.join(skillsDir, rel);
      if (!fs.existsSync(full)) return null;
      const st = fs.statSync(full);
      mtimes.push(`${rel}:${st.size}:${st.mtimeMs}`);
    }
    const versionPath = path.join(skillsDir, "version.json");
    if (fs.existsSync(versionPath)) {
      const vst = fs.statSync(versionPath);
      mtimes.push(`version.json:${vst.size}:${vst.mtimeMs}`);
    }
    const nextKey = `${skillsDir}|${mtimes.join("|")}`;
    if (nextKey === cachedKey && cachedManifest) {
      return cachedManifest;
    }

    let version = "1.1.0";
    if (fs.existsSync(versionPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(versionPath, "utf8")) as { version?: string };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          version = parsed.version.trim();
        }
      } catch {
        // Fallback to default version
      }
    }

    const files: Record<string, string> = {};
    for (const rel of SKILL_MANIFEST_FILES) {
      files[rel] = sha256Buffer(fs.readFileSync(path.join(skillsDir, rel)));
    }
    const canonical = Object.keys(files)
      .sort()
      .map((k) => `${k}:${files[k]}\n`)
      .join("");
    const bundleSha256 = sha256Buffer(canonical);

    cachedKey = nextKey;
    cachedManifest = {
      version,
      bundle_sha256: bundleSha256,
      files,
    };
    return cachedManifest;
  } catch {
    return null;
  }
}
