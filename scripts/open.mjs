#!/usr/bin/env node
/**
 * Generate a fresh local Antigravity usage snapshot HTML and open it in the default browser.
 *
 * Usage:
 *   node scripts/open.mjs [--data-dir ~/.gemini/antigravity] [--plugin-data ...] [--out dist/snapshot-latest.html] [--no-open]
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultOutPath = path.join(root, "dist", "snapshot-latest.html");
const standaloneTemplatePath = path.join(root, "dist", "standalone.html");
const buildScriptPath = path.join(root, "scripts", "build.mjs");
const snapshotScriptPath = path.join(root, "scripts", "snapshot.mjs");

function parseArgs(argv) {
  const opts = {
    dataDir: undefined,
    pluginDataDir: undefined,
    out: defaultOutPath,
    noOpen: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      opts.dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--plugin-data" && argv[i + 1]) {
      opts.pluginDataDir = argv[++i];
    } else if (arg.startsWith("--plugin-data=")) {
      opts.pluginDataDir = arg.slice("--plugin-data=".length);
    } else if ((arg === "--out" || arg === "-o") && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg.startsWith("--out=")) {
      opts.out = path.resolve(arg.slice("--out=".length));
    } else if (arg === "--no-open") {
      opts.noOpen = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Antigravity Usage Tracker — One-Click Local Snapshot & Browser Launcher",
          "",
          "Options:",
          "  --data-dir <dir>      Antigravity data dir (default: ~/.gemini/antigravity)",
          "  --plugin-data <dir>   Plugin data dir for pricing.json",
          `  --out, -o <file>      Output HTML path (default: ${defaultOutPath})`,
          "  --no-open             Generate snapshot HTML without launching browser",
        ].join("\n"),
      );
      process.exit(0);
    }
  }

  return opts;
}

function openInBrowser(filePath) {
  let command;
  let args;
  if (process.platform === "darwin") {
    command = "open";
    args = [filePath];
  } else if (process.platform === "win32") {
    command = "cmd";
    args = ["/c", "start", "", filePath];
  } else {
    command = "xdg-open";
    args = [filePath];
  }

  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
  });
  child.on("error", (err) => {
    console.warn(
      `[agy-usage-open] Failed to launch browser via "${command}": ${err.message}`,
    );
  });
  child.unref();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(standaloneTemplatePath)) {
    console.log(
      "[agy-usage-open] dist/standalone.html not found — building UI first...",
    );
    execFileSync(process.execPath, [buildScriptPath], {
      cwd: root,
      stdio: "inherit",
    });
  }

  const snapshotArgs = [snapshotScriptPath, "--out", opts.out];
  if (opts.dataDir) {
    snapshotArgs.push("--data-dir", opts.dataDir);
  }
  if (opts.pluginDataDir) {
    snapshotArgs.push("--plugin-data", opts.pluginDataDir);
  }

  execFileSync(process.execPath, snapshotArgs, {
    cwd: root,
    stdio: "inherit",
  });

  if (opts.noOpen) {
    console.log(`[agy-usage-open] Skipped opening browser (--no-open): ${opts.out}`);
    return;
  }

  console.log(`[agy-usage-open] Opening in browser: ${opts.out}`);
  openInBrowser(opts.out);
}

try {
  main();
} catch (err) {
  console.error(
    "[agy-usage-open] Error:",
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
}
