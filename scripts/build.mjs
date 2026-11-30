#!/usr/bin/env node
// Prebundles antigravity-code-mode runtime artifacts into dist/ and ui/inspector.html
// so the published package has zero runtime dependencies ("dependencies": {}).

import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const UI_DIR = path.join(REPO_ROOT, "ui");

const NODE_BUILTINS = new Set(
  builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : m)),
);

const normalizeNodeBuiltinsPlugin = {
  name: "acm-node-prefix-builtins",
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path.startsWith("node:")) {
        return { path: args.path, external: true };
      }
      if (NODE_BUILTINS.has(args.path)) {
        return { path: `node:${args.path}`, external: true };
      }
      return null;
    });
    build.onLoad({ filter: /[/\\]sucrase[/\\]dist[/\\]HelperManager\.js$/ }, (args) => {
      const src = fs.readFileSync(args.path, "utf8");
      return {
        contents: src.replace(/from\s+"module"/g, 'from "node:module"'),
        loader: "js",
      };
    });
  },
};

const argv = new Set(process.argv.slice(2));
const UI_ONLY = argv.has("--ui-only");
const STRICT = argv.has("--strict");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

async function bundleNodeEsm(entryRel, outfileRel, { optional = false } = {}) {
  const entryAbs = path.join(REPO_ROOT, entryRel);
  if (!fs.existsSync(entryAbs)) {
    if (optional && !STRICT) {
      console.warn(`[build] Skipping ${entryRel} -> ${outfileRel} (source not present yet).`);
      return null;
    }
    throw new Error(`Missing build entrypoint: ${entryRel}`);
  }

  const outAbs = path.join(REPO_ROOT, outfileRel);
  ensureDir(path.dirname(outAbs));

  await esbuild.build({
    entryPoints: [entryAbs],
    outfile: outAbs,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    external: ["node:*"],
    plugins: [normalizeNodeBuiltinsPlugin],
    sourcemap: false,
    minifySyntax: true,
    minifyWhitespace: false,
    keepNames: true,
    logLevel: "warning",
  });

  const size = fs.statSync(outAbs).size;
  console.log(`[build] ${outfileRel} (${(size / 1024).toFixed(1)} KB)`);
  return { file: outfileRel, size };
}

function copyQuickJsWasm() {
  const wasmSrc = path.join(
    REPO_ROOT,
    "node_modules",
    "@jitl",
    "quickjs-ng-wasmfile-release-sync",
    "dist",
    "emscripten-module.wasm",
  );
  if (!fs.existsSync(wasmSrc)) {
    throw new Error(`QuickJS WASM binary not found at ${wasmSrc}. Run npm install first.`);
  }
  const wasmDst = path.join(DIST_DIR, "quickjs.wasm");
  ensureDir(DIST_DIR);
  fs.copyFileSync(wasmSrc, wasmDst);

  const magic = fs.readFileSync(wasmDst).subarray(0, 4);
  if (magic[0] !== 0x00 || magic[1] !== 0x61 || magic[2] !== 0x73 || magic[3] !== 0x6d) {
    throw new Error("Copied dist/quickjs.wasm failed \\0asm magic header verification");
  }
  const size = fs.statSync(wasmDst).size;
  console.log(`[build] dist/quickjs.wasm (${(size / 1024).toFixed(1)} KB)`);
  return { file: "dist/quickjs.wasm", size };
}

async function buildInspectorUi() {
  const entryAbs = path.join(REPO_ROOT, "src", "ui", "inspector.mjs");
  const tmplAbs = path.join(REPO_ROOT, "src", "ui", "inspector.html.tmpl");
  const outAbs = path.join(UI_DIR, "inspector.html");

  if (!fs.existsSync(entryAbs) || !fs.existsSync(tmplAbs)) {
    throw new Error("Missing src/ui/inspector.mjs or src/ui/inspector.html.tmpl");
  }

  const uiTrimPlugin = {
    name: "acm-ui-trim",
    setup(build) {
      build.onLoad({ filter: /[/\\]zod[/\\]v4[/\\]locales[/\\]index\.js$/ }, () => ({
        contents: 'export { default as en } from "./en.js";\n',
        loader: "js",
      }));
    },
  };

  const result = await esbuild.build({
    entryPoints: [entryAbs],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: ["es2022"],
    minify: true,
    sourcemap: false,
    write: false,
    plugins: [uiTrimPlugin],
    logLevel: "warning",
  });

  const jsCode = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const tmpl = fs.readFileSync(tmplAbs, "utf8");
  const placeholder = "<!-- __ACM_INLINE_SCRIPT__ -->";
  if (!tmpl.includes(placeholder)) {
    throw new Error(`Template ${tmplAbs} missing ${placeholder} placeholder`);
  }

  const html = tmpl.replace(placeholder, () => `<script>\n${jsCode}\n</script>`);
  ensureDir(UI_DIR);
  fs.writeFileSync(outAbs, html, "utf8");

  const size = fs.statSync(outAbs).size;
  if (size > 10 * 1024 * 1024) {
    throw new Error(`ui/inspector.html exceeds 10 MiB limit (${size} bytes)`);
  }
  console.log(`[build] ui/inspector.html (${(size / 1024).toFixed(1)} KB)`);
  return { file: "ui/inspector.html", size };
}

async function main() {
  ensureDir(DIST_DIR);
  ensureDir(UI_DIR);

  if (!UI_ONLY) {
    await bundleNodeEsm("src/sandbox/worker.mjs", "dist/sandbox-worker.mjs", { optional: false });
    copyQuickJsWasm();
    await bundleNodeEsm("src/gateway/mcp-server.mjs", "dist/mcp-server.mjs", { optional: true });
  }

  await buildInspectorUi();
}

main().catch((err) => {
  console.error(`[build] Failed: ${err?.stack || err?.message || String(err)}`);
  process.exit(1);
});
