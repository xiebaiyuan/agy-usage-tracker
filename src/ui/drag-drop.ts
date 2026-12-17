/**
 * Standalone browser-side directory drag-and-drop, webkitdirectory file picker,
 * transcript.jsonl recursive scanner, and realistic demo data generator.
 */

import {
  NO_WORKSPACE_LABEL,
  REPORT_SCHEMA_VERSION,
  getDefaultTzOffsetMinutes,
  parseTranscriptJsonl,
} from "../core/aggregator.ts";
import { createDefaultPricingConfig } from "../core/pricing.ts";
import type {
  ConversationMeta,
  ScanDiagnostics,
  SnapshotBundle,
  UsageEvent,
} from "../core/types.ts";

interface WebKitFileEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (
    success: (file: File) => void,
    error?: (err: unknown) => void,
  ) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebKitFileEntryLike[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

interface DiscoveredFile {
  file: File;
  relativePath: string;
}

export interface LocalImportResult {
  events: UsageEvent[];
  conversations: ConversationMeta[];
  diagnostics: ScanDiagnostics;
  sourceLabel: string;
}

function isTranscriptPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  const base = norm.split("/").pop() ?? "";
  return base === "transcript.jsonl" || base === "transcript_full.jsonl";
}

function isSingleJsonlFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  return norm.endsWith(".jsonl");
}

/**
 * Extract conversationId from paths such as:
 * - "antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl"
 * - "<convId>/.system_generated/logs/transcript.jsonl"
 * - "<convId>/transcript.jsonl"
 * - "my-transcript.jsonl"
 */
export function extractConversationIdFromPath(
  relativePath: string,
  fallbackIndex: number,
): string {
  const parts = relativePath
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0 && s !== ".");

  const sysIdx = parts.lastIndexOf(".system_generated");
  if (sysIdx > 0) {
    return parts[sysIdx - 1];
  }

  const brainIdx = parts.lastIndexOf("brain");
  if (brainIdx >= 0 && brainIdx + 1 < parts.length - 1) {
    return parts[brainIdx + 1];
  }

  const logsIdx = parts.lastIndexOf("logs");
  if (logsIdx >= 2 && parts[logsIdx - 1] === ".system_generated") {
    return parts[logsIdx - 2];
  }

  if (parts.length >= 2) {
    const parent = parts[parts.length - 2];
    if (parent !== "logs" && parent !== ".system_generated" && parent !== "brain") {
      return parent;
    }
  }

  const fileName = parts[parts.length - 1] ?? `session-${fallbackIndex + 1}`;
  const stem = fileName.replace(/\.jsonl$/i, "");
  if (stem && stem !== "transcript" && stem !== "transcript_full") {
    return stem;
  }
  return `session-${fallbackIndex + 1}`;
}

function readEntryAsFile(entry: WebKitFileEntryLike): Promise<File | null> {
  return new Promise((resolve) => {
    if (!entry.file) {
      resolve(null);
      return;
    }
    entry.file(
      (file) => resolve(file),
      () => resolve(null),
    );
  });
}

function readAllDirectoryEntries(
  entry: WebKitFileEntryLike,
): Promise<WebKitFileEntryLike[]> {
  return new Promise((resolve) => {
    if (!entry.createReader) {
      resolve([]);
      return;
    }
    const reader = entry.createReader();
    const collected: WebKitFileEntryLike[] = [];
    const readBatch = (): void => {
      reader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          readBatch();
        },
        () => resolve(collected),
      );
    };
    readBatch();
  });
}

async function walkEntry(
  entry: WebKitFileEntryLike,
  parentPath: string,
  out: DiscoveredFile[],
  onScanUpdate?: (msg: string) => void,
): Promise<void> {
  const currentPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;

  if (entry.isFile) {
    if (isTranscriptPath(currentPath) || (!parentPath && isSingleJsonlFile(currentPath))) {
      const file = await readEntryAsFile(entry);
      if (file) {
        out.push({ file, relativePath: currentPath });
        if (out.length % 10 === 0) {
          onScanUpdate?.(`已发现 ${out.length} 个会话日志…`);
        }
      }
    }
    return;
  }

  if (entry.isDirectory) {
    // Skip clearly unrelated heavy directories if user drops a broader folder
    const lowerName = entry.name.toLowerCase();
    if (
      lowerName === "node_modules" ||
      lowerName === ".git" ||
      lowerName === "browser_recordings" ||
      lowerName === "cache"
    ) {
      return;
    }
    const children = await readAllDirectoryEntries(entry);
    for (const child of children) {
      await walkEntry(child, currentPath, out, onScanUpdate);
    }
  }
}

async function parseDiscoveredFiles(
  discovered: DiscoveredFile[],
  rootLabel: string,
  onProgress?: (msg: string) => void,
): Promise<LocalImportResult> {
  const startedAt = performance.now();
  const tzOffsetMinutes = getDefaultTzOffsetMinutes();

  // Deduplicate by conversationId, preferring compact transcript.jsonl over transcript_full.jsonl
  const byConv = new Map<string, DiscoveredFile>();
  for (let i = 0; i < discovered.length; i += 1) {
    const item = discovered[i];
    const convId = extractConversationIdFromPath(item.relativePath, i);
    const existing = byConv.get(convId);
    const isCompact = item.relativePath.toLowerCase().endsWith("/transcript.jsonl") ||
      item.relativePath.toLowerCase() === "transcript.jsonl";
    if (!existing || isCompact) {
      byConv.set(convId, item);
    }
  }

  const entries = [...byConv.entries()];
  const allEvents: UsageEvent[] = [];
  const conversations: ConversationMeta[] = [];
  let malformedLinesSkipped = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const [conversationId, { file }] = entries[i];
    if (i % 6 === 0 || i === entries.length - 1) {
      onProgress?.(`正在解析会话日志 ${i + 1} / ${entries.length}…`);
      await new Promise((r) => setTimeout(r, 0));
    }

    const text = await file.text();
    const parsed = parseTranscriptJsonl(text, conversationId, { tzOffsetMinutes });
    malformedLinesSkipped += parsed.malformedLines;

    if (parsed.events.length > 0) {
      allEvents.push(...parsed.events);
      const lastEv = parsed.events[parsed.events.length - 1];
      conversations.push({
        conversationId,
        title: `会话 ${conversationId.slice(0, 8)}`,
        workspaceUris: [],
        workspace: NO_WORKSPACE_LABEL,
        parentConversationId: null,
        nestingDepth: 0,
        agentName: "",
        role: "main",
        stepCount: parsed.events.length,
        lastModifiedTime: lastEv?.createdAt ?? null,
      });
    }
  }

  const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
  const diagnostics: ScanDiagnostics = {
    dataDir: rootLabel,
    scannedAt: new Date().toISOString(),
    scanDurationMs: durationMs,
    totalBrainDirs: entries.length,
    transcriptsParsed: conversations.length,
    malformedLinesSkipped,
    dbLoaded: false,
    dbWarning:
      "浏览器本地导入模式仅解析 transcript.jsonl（不含 conversation_summaries.db 标题/工作区元数据；运行 `npm run snapshot` 可生成含完整元数据的离线快照）",
  };

  return {
    events: allEvents,
    conversations,
    diagnostics,
    sourceLabel: rootLabel,
  };
}

export async function parseDroppedDataTransfer(
  dataTransfer: DataTransfer,
  onProgress?: (msg: string) => void,
): Promise<LocalImportResult> {
  const discovered: DiscoveredFile[] = [];
  let rootLabel = "本地拖入目录";

  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const entries: WebKitFileEntryLike[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] as DataTransferItem & {
        webkitGetAsEntry?: () => WebKitFileEntryLike | null;
      };
      const entry = item.webkitGetAsEntry?.();
      if (entry) {
        entries.push(entry);
      }
    }

    if (entries.length > 0) {
      rootLabel =
        entries.length === 1 ? entries[0].name : `${entries[0].name} 等 ${entries.length} 项`;
      onProgress?.(`正在扫描 ${rootLabel}…`);
      for (const entry of entries) {
        await walkEntry(entry, "", discovered, onProgress);
      }
    }
  }

  // Fallback to dataTransfer.files when webkitGetAsEntry is unavailable
  if (discovered.length === 0 && dataTransfer.files && dataTransfer.files.length > 0) {
    return parseFileList(dataTransfer.files, onProgress);
  }

  if (discovered.length === 0) {
    throw new Error(
      "未找到 transcript.jsonl 文件。请拖入 ~/.gemini/antigravity/brain 目录或单个 transcript.jsonl 文件。",
    );
  }

  return parseDiscoveredFiles(discovered, rootLabel, onProgress);
}

export async function parseFileList(
  fileList: FileList,
  onProgress?: (msg: string) => void,
): Promise<LocalImportResult> {
  const files = Array.from(fileList);
  const discovered: DiscoveredFile[] = [];
  let rootLabel = "本地选择目录";

  if (files.length > 0) {
    const firstRel = files[0].webkitRelativePath || files[0].name;
    rootLabel = firstRel.split("/")[0] || firstRel;
  }

  onProgress?.(`正在筛选 ${files.length} 个文件…`);

  for (const file of files) {
    const rel = file.webkitRelativePath || file.name;
    if (isTranscriptPath(rel)) {
      discovered.push({ file, relativePath: rel });
    }
  }

  // If user selected standalone .jsonl file(s) directly
  if (discovered.length === 0) {
    for (const file of files) {
      const rel = file.webkitRelativePath || file.name;
      if (isSingleJsonlFile(rel)) {
        discovered.push({ file, relativePath: rel });
      }
    }
  }

  if (discovered.length === 0) {
    throw new Error(
      "所选目录中未包含 transcript.jsonl。请选择 ~/.gemini/antigravity/brain 目录。",
    );
  }

  return parseDiscoveredFiles(discovered, rootLabel, onProgress);
}

/**
 * Deterministic pseudo-random generator for stable realistic demo data.
 */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * Generate a rich multi-month realistic SnapshotBundle for standalone exploration.
 */
export function createDemoSnapshotBundle(): SnapshotBundle {
  const tzOffsetMinutes = getDefaultTzOffsetMinutes();
  const pricing = createDefaultPricingConfig();
  const rng = createRng(20261217);

  const workspaces = [
    { name: "agy-usage-tracker", uri: "file:///Users/dev/workspace/agy-usage-tracker" },
    { name: "vision-pipeline-demo", uri: "file:///Users/dev/workspace/vision-pipeline-demo" },
    { name: "design-tokens-kit", uri: "file:///Users/dev/workspace/design-tokens-kit" },
    { name: "mcp-gateway", uri: "file:///Users/dev/workspace/mcp-gateway" },
  ];

  const mainTitles = [
    "实现 MCP App 仪表盘与月度热力图",
    "优化视觉推理管线算子融合与精度对齐",
    "排查 SQLite 只读连接并发锁定问题",
    "重构暗黑主题 Token 与响应式侧边栏布局",
    "编写增量解析缓存与回归单测套件",
    "分析模型缓存命中率与提示词前缀稳定性",
    "实现独立单文件快照导出与拖拽解析",
    "优化 SVG 堆叠趋势图与悬停 Tooltip 交互",
    "审查代码质量并清理冗余抽象层",
    "修复跨时区日期分桶与 ISO 周边界计算",
  ];

  const subagentDefs = [
    { agentName: "research", title: "调研 SEP-1865 协议与宿主 CSS 变量规范", model: "gemini-4-hydrogen-medium" },
    { agentName: "code-reviewer", title: "并行代码审查：空安全与边界条件校验", model: "gemini-4-neon-high" },
    { agentName: "browser", title: "端到端预览截图与窄屏排版检查", model: "gemini-3.8-flash" },
    { agentName: "test-runner", title: "运行全量单测与性能基准验证", model: "gemini-4-hydrogen-low" },
  ];

  const primaryModels = [
    "gemini-4-neon-xhigh",
    "gemini-4-neon-high",
    "gemini-4-carbon-high",
    "gemini-4-hydrogen-medium",
    "claude-sonnet-4",
    "gemini-3.8-flash",
  ];

  const now = new Date();
  const conversations: ConversationMeta[] = [];
  const allEvents: UsageEvent[] = [];

  // Span past ~95 days across 4 calendar months
  let convSeq = 1;
  for (let daysAgo = 95; daysAgo >= 0; daysAgo -= 1) {
    const dayDate = new Date(now.getTime() - daysAgo * 86_400_000);
    const dow = dayDate.getDay();
    // Weekends are quieter but still occasionally active
    const activityChance = dow === 0 || dow === 6 ? 0.42 : 0.82;
    if (rng() > activityChance && daysAgo !== 0 && daysAgo !== 1) {
      continue;
    }

    const sessionsToday = 1 + Math.floor(rng() * (dow === 0 || dow === 6 ? 2 : 3));
    for (let s = 0; s < sessionsToday; s += 1) {
      const ws = workspaces[Math.floor(rng() * workspaces.length)];
      const convId = `demo-main-${String(convSeq).padStart(4, "0")}`;
      convSeq += 1;

      const baseHour = 9 + Math.floor(rng() * 11);
      const baseMinute = Math.floor(rng() * 50);
      const startMs = Date.UTC(
        dayDate.getUTCFullYear(),
        dayDate.getUTCMonth(),
        dayDate.getUTCDate(),
        baseHour,
        baseMinute,
      ) - tzOffsetMinutes * 60_000;

      const modelChoice = primaryModels[Math.floor(rng() * primaryModels.length)];
      const steps = 4 + Math.floor(rng() * 11);
      const lines: string[] = [];

      let lastIso = new Date(startMs).toISOString();
      for (let st = 0; st < steps; st += 1) {
        const ts = new Date(startMs + st * (45_000 + Math.floor(rng() * 120_000)));
        lastIso = ts.toISOString();
        const isCheckpoint = st === steps - 1 && steps >= 8 && rng() > 0.55;
        const inputTokens = Math.round(4_000 + rng() * 28_000);
        const cacheRatio = 0.65 + rng() * 0.28;
        const cacheReadTokens = Math.round((inputTokens / (1 - cacheRatio)) * cacheRatio);
        const outputTokens = Math.round(400 + rng() * 4_200);

        lines.push(
          JSON.stringify({
            type: isCheckpoint ? "CHECKPOINT" : "PLANNER_RESPONSE",
            step_index: st + 1,
            model: isCheckpoint ? null : modelChoice,
            input_tokens: inputTokens,
            cache_read_tokens: cacheReadTokens,
            output_tokens: outputTokens,
            created_at: lastIso,
          }),
        );
      }

      const parsedMain = parseTranscriptJsonl(lines.join("\n"), convId, {
        tzOffsetMinutes,
      });
      allEvents.push(...parsedMain.events);

      conversations.push({
        conversationId: convId,
        title: mainTitles[(convSeq + daysAgo) % mainTitles.length],
        workspaceUris: [ws.uri],
        workspace: ws.name,
        parentConversationId: null,
        nestingDepth: 0,
        agentName: "",
        role: "main",
        stepCount: parsedMain.events.length,
        lastModifiedTime: lastIso,
      });

      // Spawn 0..2 subagents for this main conversation
      if (rng() > 0.45) {
        const subCount = rng() > 0.72 ? 2 : 1;
        for (let k = 0; k < subCount; k += 1) {
          const def = subagentDefs[Math.floor(rng() * subagentDefs.length)];
          const subId = `demo-sub-${String(convSeq).padStart(4, "0")}`;
          convSeq += 1;
          const subSteps = 3 + Math.floor(rng() * 6);
          const subLines: string[] = [];
          let subLastIso = lastIso;
          for (let st = 0; st < subSteps; st += 1) {
            const ts = new Date(
              startMs + (st + 1) * (35_000 + Math.floor(rng() * 75_000)),
            );
            subLastIso = ts.toISOString();
            const inputTokens = Math.round(2_500 + rng() * 14_000);
            const cacheReadTokens = Math.round(inputTokens * (1.8 + rng() * 4.5));
            const outputTokens = Math.round(250 + rng() * 2_400);
            subLines.push(
              JSON.stringify({
                type: "PLANNER_RESPONSE",
                step_index: st + 1,
                model: def.model,
                input_tokens: inputTokens,
                cache_read_tokens: cacheReadTokens,
                output_tokens: outputTokens,
                created_at: subLastIso,
              }),
            );
          }
          const parsedSub = parseTranscriptJsonl(subLines.join("\n"), subId, {
            tzOffsetMinutes,
          });
          allEvents.push(...parsedSub.events);
          conversations.push({
            conversationId: subId,
            title: def.title,
            workspaceUris: [ws.uri],
            workspace: ws.name,
            parentConversationId: convId,
            nestingDepth: 1,
            agentName: def.agentName,
            role: "subagent",
            stepCount: parsedSub.events.length,
            lastModifiedTime: subLastIso,
          });
        }
      }
    }
  }

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    sourceLabel: "示例演示数据（近 4 个月）",
    tzOffsetMinutes,
    pricing,
    diagnostics: {
      dataDir: "demo://sample-dataset",
      scannedAt: new Date().toISOString(),
      scanDurationMs: 12,
      totalBrainDirs: conversations.length,
      transcriptsParsed: conversations.length,
      malformedLinesSkipped: 0,
      dbLoaded: true,
    },
    conversations,
    events: allEvents,
  };
}
