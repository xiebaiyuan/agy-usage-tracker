/**
 * Antigravity Usage Tracker — MCP App Server (SEP-1865).
 *
 * 100% local & read-only:
 * - Scans ~/.gemini/antigravity/brain/*\/.system_generated/logs/transcript.jsonl
 * - Reads ~/.gemini/antigravity/conversation_summaries.db via node:sqlite (readOnly)
 * - Persists user pricing preferences to ${PLUGIN_DATA}/pricing.json
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  aggregateUsageReport,
  getDayDetails,
} from "../core/aggregator.ts";
import {
  createDefaultPricingConfig,
  formatCurrency,
} from "../core/pricing.ts";
import type { PricingConfig, UsageReportPayload } from "../core/types.ts";
import { PricingStore, getDefaultPluginDataDir } from "./pricing-store.ts";
import { UsageScanner, getDefaultAntigravityDataDir } from "./scanner.ts";

export const APP_URI = "ui://agy-usage-tracker/app.html";
export const SERVER_NAME = "agy-usage-tracker";
export const SERVER_VERSION = "0.1.0";

export interface CliConfig {
  pluginDataDir: string;
  antigravityDir: string;
  appHtmlPath: string;
  screenshotDir?: string;
}

const FALLBACK_PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Antigravity Usage Tracker</title>
  <style>
    body {
      margin: 0;
      padding: 24px;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      background: var(--color-background-primary, #0f172a);
      color: var(--color-text-primary, #e2e8f0);
    }
    .box {
      max-width: 640px;
      margin: 36px auto;
      padding: 20px 24px;
      border-radius: 12px;
      background: var(--color-background-secondary, #1e293b);
      border: 1px solid var(--color-border-primary, #334155);
    }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; color: var(--color-text-secondary, #94a3b8); line-height: 1.5; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Antigravity Usage Tracker</h1>
    <p><code>dist/app.html</code> has not been built yet. Run <code>npm run build</code> in the plugin directory and reopen Usage Tracker.</p>
  </div>
</body>
</html>`;

export function parseCliArgs(argv: string[]): CliConfig {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  let pluginDataDir = getDefaultPluginDataDir();
  let antigravityDir = getDefaultAntigravityDataDir();
  let appHtmlPath =
    process.env.AGY_USAGE_TRACKER_APP_HTML || path.join(scriptDir, "app.html");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--plugin-data" || arg === "--data-dir") && argv[i + 1]) {
      pluginDataDir = argv[++i];
    } else if (arg.startsWith("--plugin-data=")) {
      pluginDataDir = arg.slice("--plugin-data=".length);
    } else if (arg.startsWith("--data-dir=")) {
      pluginDataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--antigravity-dir" && argv[i + 1]) {
      antigravityDir = argv[++i];
    } else if (arg.startsWith("--antigravity-dir=")) {
      antigravityDir = arg.slice("--antigravity-dir=".length);
    } else if (arg === "--app-html" && argv[i + 1]) {
      appHtmlPath = argv[++i];
    } else if (arg.startsWith("--app-html=")) {
      appHtmlPath = arg.slice("--app-html=".length);
    }
  }

  return { pluginDataDir, antigravityDir, appHtmlPath };
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

function summarizeReportForModel(report: UsageReportPayload): string {
  const { summary, appliedFilters, pricing } = report;
  const costText = formatCurrency(summary.costUsd, pricing);
  const savedText = formatCurrency(summary.cacheSavingsUsd, pricing);
  const hitPct = (summary.cacheHitRate * 100).toFixed(1);
  return [
    `Opened Antigravity Usage Tracker (${appliedFilters.startMonth} to ${appliedFilters.endMonth}).`,
    `Total tokens: ${formatCompactTokens(summary.totalTokens)} (${formatCompactTokens(summary.inputTokens)} input, ${formatCompactTokens(summary.cacheReadTokens)} cached, ${formatCompactTokens(summary.outputTokens)} output).`,
    `Estimated API cost: ${costText} (cache hit rate ${hitPct}%, estimated cache savings ${savedText}).`,
    `Conversations: ${summary.conversations} (${summary.mainConversations} main, ${summary.subagentConversations} subagent) across ${summary.activeDays} active day(s).`,
  ].join(" ");
}

function readAppHtml(appHtmlPath: string): string {
  try {
    if (fs.existsSync(appHtmlPath)) {
      const html = fs.readFileSync(appHtmlPath, "utf8");
      if (html.trim().length > 0) {
        return html;
      }
    }
  } catch {
    // Fall through to friendly placeholder HTML
  }
  return FALLBACK_PLACEHOLDER_HTML;
}

const modelPriceEntrySchema = z.object({
  label: z.string().min(1),
  input: z.number().min(0),
  cacheRead: z.number().min(0),
  output: z.number().min(0),
  isCustom: z.boolean().optional(),
});

const filterInputShape = {
  dataDir: z
    .string()
    .optional()
    .describe(
      "Optional Antigravity data directory path (defaults to ~/.gemini/antigravity).",
    ),
  startMonth: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional()
    .describe("Optional inclusive start month in YYYY-MM format."),
  endMonth: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional()
    .describe("Optional inclusive end month in YYYY-MM format."),
  workspace: z
    .string()
    .optional()
    .describe('Optional workspace name filter, or "all".'),
  role: z
    .enum(["all", "main", "subagent"])
    .optional()
    .describe("Filter by conversation role: all, main, or subagent."),
  model: z
    .string()
    .optional()
    .describe('Optional model family or raw model name filter, or "all".'),
  tzOffsetMinutes: z
    .number()
    .int()
    .min(-720)
    .max(840)
    .optional()
    .describe(
      "Timezone offset in minutes east of UTC (e.g. 480 for UTC+8). Defaults to local timezone.",
    ),
  forceRefresh: z
    .boolean()
    .optional()
    .describe("Bypass the short in-memory scan cache and re-read local files."),
};

const filterInputObject = z.object(filterInputShape);
type FilterToolArgs = z.infer<typeof filterInputObject>;

const dayDetailsInputShape = {
  date: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
    .describe("Target calendar date in YYYY-MM-DD format."),
  dataDir: z.string().optional(),
  workspace: z.string().optional(),
  role: z.enum(["all", "main", "subagent"]).optional(),
  model: z.string().optional(),
  tzOffsetMinutes: z.number().int().min(-720).max(840).optional(),
};
const dayDetailsInputObject = z.object(dayDetailsInputShape);
type DayDetailsToolArgs = z.infer<typeof dayDetailsInputObject>;

const savePricingInputShape = {
  currency: z.enum(["USD", "CNY"]).optional(),
  cnyRate: z.number().positive().optional(),
  models: z.record(z.string(), modelPriceEntrySchema).optional(),
  fallbackPrice: modelPriceEntrySchema.optional(),
};
const savePricingInputObject = z.object(savePricingInputShape);
type SavePricingToolArgs = z.infer<typeof savePricingInputObject>;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function defaultScreenshotFilename(now = new Date()): string {
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `agy-usage-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.png`;
}

function sanitizeScreenshotFilename(raw?: string): string {
  if (!raw || typeof raw !== "string") {
    return defaultScreenshotFilename();
  }
  // Take only the last path segment across both POSIX and Windows separators
  const lastSeg = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  // Strip any character outside safe ASCII filename chars and collapse dot runs
  let cleaned = lastSeg
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "")
    .slice(0, 120);

  if (!cleaned || cleaned.toLowerCase() === ".png" || cleaned.toLowerCase() === "png") {
    return defaultScreenshotFilename();
  }
  if (!cleaned.toLowerCase().endsWith(".png")) {
    cleaned = `${cleaned}.png`;
  }
  return cleaned;
}

function decodeAndValidatePngBase64(rawBase64: string): Buffer {
  const stripped = rawBase64
    .trim()
    .replace(/^data:image\/png;base64,/i, "")
    .replace(/\s+/g, "");

  if (
    stripped.length < 16 ||
    stripped.length % 4 !== 0 ||
    !BASE64_PATTERN.test(stripped)
  ) {
    throw new Error("Invalid PNG base64 payload.");
  }

  const buffer = Buffer.from(stripped, "base64");
  if (
    buffer.length < PNG_MAGIC.length + 8 ||
    !buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
  ) {
    throw new Error("Invalid PNG file signature (magic bytes mismatch).");
  }
  return buffer;
}

function resolveUniqueFilePath(targetDir: string, filename: string): {
  savedPath: string;
  finalFilename: string;
} {
  const resolvedDir = path.resolve(targetDir);
  const ext = ".png";
  const stem = filename.toLowerCase().endsWith(ext)
    ? filename.slice(0, -ext.length)
    : filename;

  for (let suffix = 1; suffix <= 9999; suffix += 1) {
    const candidateName = suffix === 1 ? `${stem}${ext}` : `${stem}-${suffix}${ext}`;
    const candidatePath = path.resolve(resolvedDir, candidateName);
    if (!candidatePath.startsWith(`${resolvedDir}${path.sep}`)) {
      throw new Error("Unsafe screenshot filename rejected.");
    }
    if (!fs.existsSync(candidatePath)) {
      return { savedPath: candidatePath, finalFilename: candidateName };
    }
  }
  throw new Error("Too many screenshot files with the same name.");
}

const saveScreenshotInputShape = {
  pngBase64: z
    .string()
    .min(16)
    .max(20_000_000)
    .describe("Base64-encoded PNG image payload (without data URI prefix)."),
  filename: z
    .string()
    .optional()
    .describe("Optional single-segment filename ending with .png."),
};
const saveScreenshotInputObject = z.object(saveScreenshotInputShape);
type SaveScreenshotToolArgs = z.infer<typeof saveScreenshotInputObject>;

export function createUsageTrackerServer(config: CliConfig): {
  server: McpServer;
  scanner: UsageScanner;
  pricingStore: PricingStore;
} {
  const scanner = new UsageScanner();
  const pricingStore = new PricingStore(config.pluginDataDir);

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  const resourceUiMeta = {
    prefersBorder: false,
  };

  const resourceConfig = {
    description:
      "Local-only, read-only token usage and API cost analytics dashboard for Antigravity.",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: resourceUiMeta },
  };

  registerAppResource(
    server,
    "Antigravity Usage Tracker",
    APP_URI,
    resourceConfig,
    async () => {
      const html = readAppHtml(config.appHtmlPath);
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: resourceUiMeta },
          },
        ],
      };
    },
  );

  async function buildReport(args?: {
    dataDir?: string;
    startMonth?: string;
    endMonth?: string;
    workspace?: string;
    role?: "all" | "main" | "subagent";
    model?: string;
    tzOffsetMinutes?: number;
    forceRefresh?: boolean;
  }): Promise<UsageReportPayload> {
    const scanResult = await scanner.scan({
      dataDir: args?.dataDir || config.antigravityDir,
      forceRefresh: args?.forceRefresh,
      tzOffsetMinutes: args?.tzOffsetMinutes,
    });
    const pricing = pricingStore.load();
    return aggregateUsageReport(
      scanResult.events,
      scanResult.conversations,
      pricing,
      {
        startMonth: args?.startMonth,
        endMonth: args?.endMonth,
        workspace: args?.workspace,
        role: args?.role,
        model: args?.model,
        tzOffsetMinutes: args?.tzOffsetMinutes,
      },
      scanResult.diagnostics,
    );
  }

  // Primary entrypoint tool (visible to both model and app, registered in global + aux_pane)
  registerAppTool(
    server,
    "open_usage_dashboard",
    {
      title: "Usage Tracker",
      description:
        "Open the local, read-only Antigravity Usage Tracker dashboard showing token consumption, cache hit rate, estimated API costs, activity heatmap, and breakdowns by model, workspace, and main vs subagent.",
      inputSchema: filterInputShape,
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "global", title: "Usage Tracker" },
            { type: "aux_pane", title: "Usage Tracker" },
          ],
        },
      },
    },
    async (args: FilterToolArgs) => {
      try {
        const report = await buildReport(args);
        return {
          content: [{ type: "text", text: summarizeReportForModel(report) }],
          structuredContent: report as unknown as Record<string, unknown>,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            { type: "text", text: `Failed to load usage dashboard: ${message}` },
          ],
          structuredContent: { error: message },
        };
      }
    },
  );

  // App-only: fetch filtered usage report
  registerAppTool(
    server,
    "get_usage_report",
    {
      title: "Get usage report (app-only)",
      description:
        "Recompute aggregated usage report with date range, workspace, role, model, and refresh filters.",
      inputSchema: filterInputShape,
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args: FilterToolArgs) => {
      try {
        const report = await buildReport(args);
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: report as unknown as Record<string, unknown>,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      }
    },
  );

  // App-only: single-day drill-down
  registerAppTool(
    server,
    "get_day_details",
    {
      title: "Get single-day usage details (app-only)",
      description:
        "Return per-conversation and per-step token & cost breakdown for a single YYYY-MM-DD date.",
      inputSchema: dayDetailsInputShape,
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args: DayDetailsToolArgs) => {
      try {
        const scanResult = await scanner.scan({
          dataDir: args.dataDir || config.antigravityDir,
          tzOffsetMinutes: args.tzOffsetMinutes,
        });
        const pricing = pricingStore.load();
        const details = getDayDetails(
          args.date,
          scanResult.events,
          scanResult.conversations,
          pricing,
          {
            workspace: args.workspace,
            role: args.role,
            model: args.model,
            tzOffsetMinutes: args.tzOffsetMinutes,
          },
        );
        return {
          content: [{ type: "text", text: args.date }],
          structuredContent: details as unknown as Record<string, unknown>,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      }
    },
  );

  // App-only: pricing management
  registerAppTool(
    server,
    "get_pricing",
    {
      title: "Get API pricing configuration (app-only)",
      description: "Load current custom pricing settings and built-in defaults.",
      inputSchema: {},
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async () => {
      const pricing: PricingConfig = pricingStore.load();
      const defaults: PricingConfig = createDefaultPricingConfig();
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          pricing,
          defaults,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "save_pricing",
    {
      title: "Save API pricing configuration (app-only)",
      description:
        "Persist custom per-model prices, currency (USD/CNY), and CNY exchange rate to pricing.json.",
      inputSchema: savePricingInputShape,
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args: SavePricingToolArgs) => {
      try {
        const pricing = pricingStore.save({
          currency: args.currency,
          cnyRate: args.cnyRate,
          models: args.models,
          fallbackPrice: args.fallbackPrice,
        });
        const defaults = createDefaultPricingConfig();
        return {
          content: [{ type: "text", text: "saved" }],
          structuredContent: {
            pricing,
            defaults,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      }
    },
  );

  registerAppTool(
    server,
    "reset_pricing",
    {
      title: "Reset API pricing to defaults (app-only)",
      description:
        "Remove custom pricing overrides and restore built-in default API rates.",
      inputSchema: {},
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async () => {
      try {
        const pricing = pricingStore.reset();
        const defaults = createDefaultPricingConfig();
        return {
          content: [{ type: "text", text: "reset" }],
          structuredContent: {
            pricing,
            defaults,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      }
    },
  );

  // App-only: save dashboard PNG screenshot to ~/Downloads (or configured screenshotDir)
  registerAppTool(
    server,
    "save_screenshot",
    {
      title: "Save dashboard PNG screenshot (app-only)",
      description:
        "Validate PNG bytes and save a rendered usage dashboard screenshot to the local Downloads folder.",
      inputSchema: saveScreenshotInputShape,
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args: SaveScreenshotToolArgs) => {
      try {
        const pngBuffer = decodeAndValidatePngBase64(args.pngBase64);
        const safeName = sanitizeScreenshotFilename(args.filename);
        const targetDir =
          config.screenshotDir?.trim() ||
          process.env.AGY_SCREENSHOT_DIR?.trim() ||
          path.join(os.homedir(), "Downloads");

        fs.mkdirSync(targetDir, { recursive: true });
        const { savedPath, finalFilename } = resolveUniqueFilePath(
          targetDir,
          safeName,
        );
        fs.writeFileSync(savedPath, pngBuffer);

        return {
          content: [{ type: "text", text: savedPath }],
          structuredContent: {
            savedPath,
            filename: finalFilename,
            bytes: pngBuffer.length,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: message },
        };
      }
    },
  );

  return { server, scanner, pricingStore };
}

async function main(): Promise<void> {
  const config = parseCliArgs(process.argv.slice(2));
  const { server } = createUsageTrackerServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMainModule = (() => {
  try {
    const thisFile = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryFile = process.argv[1] ? fs.realpathSync(process.argv[1]) : "";
    return thisFile === entryFile;
  } catch {
    return true;
  }
})();

if (isMainModule) {
  main().catch((err) => {
    console.error("[agy-usage-tracker] Fatal error:", err);
    process.exit(1);
  });
}
