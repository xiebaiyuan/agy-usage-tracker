#!/usr/bin/env node
/**
 * Generate a self-contained offline HTML snapshot with embedded local Antigravity usage data.
 *
 * Usage:
 *   node scripts/snapshot.mjs [--data-dir ~/.gemini/antigravity] [--plugin-data ...] [--out ./agy-usage-snapshot.html]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REPORT_SCHEMA_VERSION,
  aggregateUsageReport,
  getDefaultTzOffsetMinutes,
} from "../src/core/aggregator.ts";
import { formatCurrency } from "../src/core/pricing.ts";
import { PricingStore } from "../src/server/pricing-store.ts";
import { scanAntigravityUsage } from "../src/server/scanner.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    dataDir: undefined,
    pluginDataDir: undefined,
    out: path.resolve(process.cwd(), "agy-usage-snapshot.html"),
    jsonOnly: false,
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
    } else if (arg === "--json") {
      opts.jsonOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Antigravity Usage Tracker — Offline Snapshot Generator",
          "",
          "Options:",
          "  --data-dir <dir>      Antigravity data dir (default: ~/.gemini/antigravity)",
          "  --plugin-data <dir>   Plugin data dir for pricing.json",
          "  --out, -o <file>      Output HTML path (default: ./agy-usage-snapshot.html)",
          "  --json                Write raw SnapshotBundle JSON instead of HTML",
        ].join("\n"),
      );
      process.exit(0);
    }
  }

  return opts;
}

function serializeForInlineScript(data) {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function loadStandaloneTemplate() {
  const candidates = [
    path.join(root, "dist/standalone.html"),
    path.join(root, "dist/app.html"),
    path.join(root, "src/ui/app.template.html"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, "utf8");
    }
  }
  throw new Error(
    "No standalone HTML template found. Run `npm run build` first.",
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tzOffsetMinutes = getDefaultTzOffsetMinutes();
  const pricingStore = new PricingStore(opts.pluginDataDir);
  const pricing = pricingStore.load();

  const scanResult = await scanAntigravityUsage({
    dataDir: opts.dataDir,
    forceRefresh: true,
    tzOffsetMinutes,
  });

  const bundle = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    sourceLabel: scanResult.dataDir,
    tzOffsetMinutes,
    pricing,
    diagnostics: scanResult.diagnostics,
    conversations: [...scanResult.conversations.values()],
    events: scanResult.events,
  };

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });

  if (opts.jsonOnly) {
    fs.writeFileSync(opts.out, JSON.stringify(bundle, null, 2), "utf8");
  } else {
    const template = loadStandaloneTemplate();
    const injection = `window.__AGY_SNAPSHOT__ = ${serializeForInlineScript(bundle)};`;
    let html;
    if (template.includes("/*__SNAPSHOT_DATA__*/")) {
      html = template.replace("/*__SNAPSHOT_DATA__*/", () => injection);
    } else if (template.includes("</head>")) {
      html = template.replace(
        "</head>",
        () => `<script id="agy-snapshot-data">${injection}</script></head>`,
      );
    } else {
      html = `<script id="agy-snapshot-data">${injection}</script>\n${template}`;
    }
    fs.writeFileSync(opts.out, html, "utf8");
  }

  const report = aggregateUsageReport(
    scanResult.events,
    scanResult.conversations,
    pricing,
    { tzOffsetMinutes },
    scanResult.diagnostics,
  );

  console.log(
    `Wrote snapshot to ${opts.out} (${fs.statSync(opts.out).size} bytes)\n` +
      `  Conversations: ${report.summary.conversations} (${report.summary.mainConversations} main, ${report.summary.subagentConversations} subagent)\n` +
      `  Events: ${report.summary.events} | Total Tokens: ${report.summary.totalTokens.toLocaleString()} | Estimated Cost: ${formatCurrency(report.summary.costUsd, pricing)}`,
  );
}

main().catch((err) => {
  console.error("[agy-usage-snapshot] Error:", err);
  process.exit(1);
});
