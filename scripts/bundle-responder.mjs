#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const entryPoint = path.join(rootDir, "apps", "responder", "src", "index.ts");
const outDir = path.join(rootDir, "skills", "tachikoma", "bin");
const outFile = path.join(outDir, "tachikoma-responder.mjs");

fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [entryPoint],
  outfile: outFile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  external: ["bufferutil", "utf-8-validate"],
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
// Remove any secondary shebang injected after banner
built = built.replace(/\n#!\/usr\/bin\/env node\n/, "\n");
fs.writeFileSync(outFile, `#!/usr/bin/env node\n${built}`, {
  encoding: "utf8",
  mode: 0o755,
});
fs.chmodSync(outFile, 0o755);

const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
console.log(`[bundle-responder] Built standalone ${outFile} (${sizeKb} KB)`);
