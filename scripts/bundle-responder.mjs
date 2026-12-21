#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const entryPoint = path.join(rootDir, "apps", "responder", "src", "index.ts");
const skillDir = path.join(rootDir, "skills", "tachikoma");
const outDir = path.join(skillDir, "bin");
const outFile = path.join(outDir, "tachikoma-responder.mjs");
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const skillVersion = String(rootPkg.version || "1.1.0");

fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [entryPoint],
  outfile: outFile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  external: ["bufferutil", "utf-8-validate"],
  define: {
    __TACHIKOMA_VERSION__: JSON.stringify(skillVersion),
  },
  banner: {
    js: [
      'import { createRequire as __tkCreateRequire } from "node:module";',
      "const require = __tkCreateRequire(import.meta.url);",
      'process.env.WS_NO_BUFFER_UTIL = "1";',
      'process.env.WS_NO_UTF_8_VALIDATE = "1";',
    ].join("\n"),
  },
  logLevel: "silent",
});

// Ensure single leading shebang and executable permission
let built = fs.readFileSync(outFile, "utf8");
built = built.replace(/^#!.*\n/, "");
built = built.replace(/\n#!\/usr\/bin\/env node\n/, "\n");
fs.writeFileSync(outFile, `#!/usr/bin/env node\n${built}`, {
  encoding: "utf8",
  mode: 0o755,
});
fs.chmodSync(outFile, 0o755);

// Generate deterministic SHA-256 manifest for Skill & Responder self-update verification
const manifestFiles = [
  "SKILL.md",
  "bin/tachikoma-responder.mjs",
  "scripts/init-policy.sh",
  "scripts/join-space.sh",
  "scripts/link-repo.sh",
];
const files = {};
for (const rel of manifestFiles) {
  const buf = fs.readFileSync(path.join(skillDir, rel));
  files[rel] = crypto.createHash("sha256").update(buf).digest("hex");
}
const canonical = Object.keys(files)
  .sort()
  .map((k) => `${k}:${files[k]}\n`)
  .join("");
const bundleSha256 = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
const manifestPath = path.join(skillDir, "version.json");
fs.writeFileSync(
  manifestPath,
  JSON.stringify(
    {
      version: skillVersion,
      bundle_sha256: bundleSha256,
      files,
    },
    null,
    2
  ) + "\n",
  "utf8"
);

const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
console.log(
  `[bundle-responder] Built standalone ${outFile} (${sizeKb} KB, v${skillVersion}, sha256=${bundleSha256.slice(0, 12)})`
);
