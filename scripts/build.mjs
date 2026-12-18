import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle MCP server into a standalone executable ESM file.
const serverOut = path.join(distDir, "server.mjs");
await esbuild.build({
  entryPoints: [path.join(root, "src/server/index.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  external: ["node:sqlite"],
  outfile: serverOut,
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});
fs.chmodSync(serverOut, 0o755);

// 2. Build dist/app.html and dist/standalone.html with fully inlined CSS + JS.
const templatePath = path.join(root, "src/ui/app.template.html");
const stylesPath = path.join(root, "src/ui/styles.css");
const appEntryPath = path.join(root, "src/ui/app.ts");
const standaloneEntryPath = path.join(root, "src/ui/standalone.ts");

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, "<\\/script");
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, "<\\/style");
}

async function bundleStyles(cssFile) {
  if (!fs.existsSync(cssFile)) return "";
  const rawCss = fs.readFileSync(cssFile, "utf8");
  const result = await esbuild.transform(rawCss, {
    loader: "css",
    minify: true,
  });
  return escapeInlineStyle(result.code.trim());
}

function createStripModulePlugin(modulesToStrip) {
  return {
    name: "strip-unused-mode-modules",
    setup(build) {
      for (const spec of modulesToStrip) {
        const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
          path: spec,
          namespace: "stripped-module",
        }));
      }
      build.onLoad({ filter: /.*/, namespace: "stripped-module" }, () => ({
        contents: "export {};",
        loader: "js",
      }));
    },
  };
}

async function bundleBrowserEntry(entryFile, define = {}, stripModules = []) {
  const result = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: "iife",
    minify: true,
    write: false,
    define,
    plugins:
      stripModules.length > 0 ? [createStripModulePlugin(stripModules)] : [],
  });
  return escapeInlineScript(result.outputFiles[0].text);
}

const rawTemplate = fs.existsSync(templatePath)
  ? fs.readFileSync(templatePath, "utf8")
  : "<!doctype html><html><body><p>Missing src/ui/app.template.html</p></body></html>";

const inlinedCss = await bundleStyles(stylesPath);
const template = rawTemplate.replace("/*__APP_STYLES__*/", () => inlinedCss);

const appOut = path.join(distDir, "app.html");
const standaloneOut = path.join(distDir, "standalone.html");

function assertNoUnreplacedMarkers(html, label, allowSnapshotMarker) {
  const forbidden = ["/*__APP_STYLES__*/", "/*__APP_BUNDLE__*/"];
  if (!allowSnapshotMarker) {
    forbidden.push("/*__SNAPSHOT_DATA__*/");
  }
  for (const marker of forbidden) {
    if (html.includes(marker)) {
      throw new Error(`Unreplaced placeholder ${marker} found in ${label}`);
    }
  }
}

if (fs.existsSync(appEntryPath)) {
  const appJs = await bundleBrowserEntry(appEntryPath, {
    __AGY_BUILD_MODE__: '"mcp-app"',
  });
  const appHtml = template
    .replace("/*__SNAPSHOT_DATA__*/", "")
    .replace("/*__APP_BUNDLE__*/", () => appJs);
  assertNoUnreplacedMarkers(appHtml, "dist/app.html", false);
  fs.writeFileSync(appOut, appHtml, "utf8");
} else {
  const placeholderAppHtml = template
    .replace("/*__SNAPSHOT_DATA__*/", "")
    .replace("/*__APP_BUNDLE__*/", "");
  fs.writeFileSync(appOut, placeholderAppHtml, "utf8");
}

const effectiveStandaloneEntry = fs.existsSync(standaloneEntryPath)
  ? standaloneEntryPath
  : fs.existsSync(appEntryPath)
    ? appEntryPath
    : null;

if (effectiveStandaloneEntry) {
  const standaloneJs = await bundleBrowserEntry(
    effectiveStandaloneEntry,
    { __AGY_BUILD_MODE__: '"standalone"' },
    ["@modelcontextprotocol/ext-apps"],
  );
  // Keep /*__SNAPSHOT_DATA__*/ marker intact for scripts/snapshot.mjs injection
  const standaloneHtml = template.replace(
    "/*__APP_BUNDLE__*/",
    () => standaloneJs,
  );
  assertNoUnreplacedMarkers(standaloneHtml, "dist/standalone.html", true);
  fs.writeFileSync(standaloneOut, standaloneHtml, "utf8");
} else {
  fs.writeFileSync(standaloneOut, template, "utf8");
}

console.log(
  `Built dist/server.mjs (${fs.statSync(serverOut).size} bytes), ` +
    `dist/app.html (${fs.statSync(appOut).size} bytes), ` +
    `dist/standalone.html (${fs.statSync(standaloneOut).size} bytes)`,
);
