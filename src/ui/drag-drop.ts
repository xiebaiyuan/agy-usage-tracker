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
import {
  readConversationEventsFromDb,
  readConversationSummariesFromSqlite,
} from "../core/sqlite-reader.ts";
import type {
  ConversationMeta,
  ScanDiagnostics,
  SnapshotBundle,
  UsageEvent,
} from "../core/types.ts";

export interface WebKitFileEntryLike {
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
  getDirectory?: (
    path: string,
    options: { create?: boolean },
    success: (entry: WebKitFileEntryLike) => void,
    error?: (err: unknown) => void,
  ) => void;
  getFile?: (
    path: string,
    options: { create?: boolean },
    success: (entry: WebKitFileEntryLike) => void,
    error?: (err: unknown) => void,
  ) => void;
}

export interface CapturedDropPayload {
  entries: WebKitFileEntryLike[];
  files: File[];
  rootLabel: string;
}

interface DiscoveredFile {
  file: File;
  relativePath: string;
}

interface DiscoveredBatch {
  transcripts: DiscoveredFile[];
  dbFiles: DiscoveredFile[];
  walFiles: DiscoveredFile[];
  convDbFiles: DiscoveredFile[];
  convDbWalFiles: DiscoveredFile[];
}

interface ScanWalkContext {
  errors: Set<string>;
  droppedDirectoryCount: number;
  totalEntriesRead: number;
}

export interface LocalImportResult {
  events: UsageEvent[];
  conversations: ConversationMeta[];
  diagnostics: ScanDiagnostics;
  sourceLabel: string;
}

const SKIP_SUBDIR_NAMES = new Set([
  "node_modules",
  ".git",
  "browser_recordings",
  "cache",
  "worktrees",
  "scratch",
  "crashes",
  "sidecar_data",
  "plugin_bin",
  "conversations",
]);

function getBaseNameLower(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  return norm.split("/").pop() ?? "";
}

function getDirNameLower(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(0, idx) : "";
}

function getPathDepth(relPath: string): number {
  return relPath.replace(/\\/g, "/").split("/").filter(Boolean).length;
}

function isTranscriptPath(relPath: string): boolean {
  const base = getBaseNameLower(relPath);
  return base === "transcript.jsonl" || base === "transcript_full.jsonl";
}

function isSingleJsonlFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  return norm.endsWith(".jsonl");
}

function isConversationDbPath(relPath: string): boolean {
  return getBaseNameLower(relPath) === "conversation_summaries.db";
}

function isConversationDbWalPath(relPath: string): boolean {
  return getBaseNameLower(relPath) === "conversation_summaries.db-wal";
}

function isPerConversationDbPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  const parts = norm.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  const parent = parts[parts.length - 2];
  const base = parts[parts.length - 1];
  return (
    parent === "conversations" &&
    base.endsWith(".db") &&
    base !== "conversation_summaries.db"
  );
}

function isPerConversationDbWalPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  const parts = norm.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  const parent = parts[parts.length - 2];
  const base = parts[parts.length - 1];
  return (
    parent === "conversations" &&
    base.endsWith(".db-wal") &&
    base !== "conversation_summaries.db-wal"
  );
}

function extractConversationIdFromDbPath(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const base = norm.split("/").pop() ?? "";
  return base.replace(/\.db(?:-wal)?$/i, "");
}

function selectBestDbPair(
  dbFiles: DiscoveredFile[],
  walFiles: DiscoveredFile[],
): { dbFile: DiscoveredFile | null; walFile: DiscoveredFile | null } {
  if (dbFiles.length === 0) {
    return { dbFile: null, walFile: null };
  }
  const sortedDb = [...dbFiles].sort(
    (a, b) => getPathDepth(a.relativePath) - getPathDepth(b.relativePath),
  );
  const dbFile = sortedDb[0];
  const dbDir = getDirNameLower(dbFile.relativePath);
  const matchingWal =
    walFiles.find((w) => getDirNameLower(w.relativePath) === dbDir) ?? null;
  return { dbFile, walFile: matchingWal };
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

function getErrorName(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    const name = (err as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  if (err instanceof Error && err.name) return err.name;
  return String(err || "UnknownError");
}

function isNotFoundError(err: unknown): boolean {
  const name = getErrorName(err);
  return name === "NotFoundError" || name === "TypeMismatchError";
}

function recordScanError(ctx: ScanWalkContext, err: unknown): void {
  if (!isNotFoundError(err)) {
    ctx.errors.add(getErrorName(err));
  }
}

function readEntryAsFile(
  entry: WebKitFileEntryLike,
  ctx: ScanWalkContext,
): Promise<File | null> {
  return new Promise((resolve) => {
    if (!entry.file) {
      resolve(null);
      return;
    }
    try {
      entry.file(
        (file) => resolve(file),
        (err) => {
          recordScanError(ctx, err);
          resolve(null);
        },
      );
    } catch (err) {
      recordScanError(ctx, err);
      resolve(null);
    }
  });
}

function getChildDirectory(
  dir: WebKitFileEntryLike,
  name: string,
  ctx: ScanWalkContext,
): Promise<WebKitFileEntryLike | null> {
  return new Promise((resolve) => {
    if (!dir.getDirectory) {
      resolve(null);
      return;
    }
    try {
      dir.getDirectory(
        name,
        { create: false },
        (entry) => resolve(entry?.isDirectory ? entry : null),
        (err) => {
          recordScanError(ctx, err);
          resolve(null);
        },
      );
    } catch (err) {
      recordScanError(ctx, err);
      resolve(null);
    }
  });
}

function getChildFile(
  dir: WebKitFileEntryLike,
  name: string,
  ctx: ScanWalkContext,
): Promise<WebKitFileEntryLike | null> {
  return new Promise((resolve) => {
    if (!dir.getFile) {
      resolve(null);
      return;
    }
    try {
      dir.getFile(
        name,
        { create: false },
        (entry) => resolve(entry?.isFile ? entry : null),
        (err) => {
          recordScanError(ctx, err);
          resolve(null);
        },
      );
    } catch (err) {
      recordScanError(ctx, err);
      resolve(null);
    }
  });
}

function readAllDirectoryEntries(
  entry: WebKitFileEntryLike,
  ctx: ScanWalkContext,
): Promise<WebKitFileEntryLike[]> {
  return new Promise((resolve) => {
    if (!entry.createReader) {
      resolve([]);
      return;
    }
    try {
      const reader = entry.createReader();
      const collected: WebKitFileEntryLike[] = [];
      const readBatch = (): void => {
        try {
          reader.readEntries(
            (batch) => {
              if (!batch || batch.length === 0) {
                resolve(collected);
                return;
              }
              ctx.totalEntriesRead += batch.length;
              collected.push(...batch);
              readBatch();
            },
            (err) => {
              recordScanError(ctx, err);
              resolve(collected);
            },
          );
        } catch (err) {
          recordScanError(ctx, err);
          resolve(collected);
        }
      };
      readBatch();
    } catch (err) {
      recordScanError(ctx, err);
      resolve([]);
    }
  });
}

async function probeAntigravityDbFiles(
  dirEntry: WebKitFileEntryLike,
  dirPath: string,
  out: DiscoveredBatch,
  ctx: ScanWalkContext,
): Promise<void> {
  const dbEntry = await getChildFile(dirEntry, "conversation_summaries.db", ctx);
  if (dbEntry) {
    const dbFile = await readEntryAsFile(dbEntry, ctx);
    if (dbFile) {
      out.dbFiles.push({
        file: dbFile,
        relativePath: `${dirPath}/conversation_summaries.db`,
      });
    }
  }
  const walEntry = await getChildFile(
    dirEntry,
    "conversation_summaries.db-wal",
    ctx,
  );
  if (walEntry) {
    const walFile = await readEntryAsFile(walEntry, ctx);
    if (walFile) {
      out.walFiles.push({
        file: walFile,
        relativePath: `${dirPath}/conversation_summaries.db-wal`,
      });
    }
  }
}

function pushTranscriptDiscovered(
  out: DiscoveredBatch,
  file: File,
  relativePath: string,
  onScanUpdate?: (msg: string) => void,
): void {
  out.transcripts.push({ file, relativePath });
  if (out.transcripts.length % 10 === 0) {
    onScanUpdate?.(`已发现 ${out.transcripts.length} 个会话日志…`);
  }
}

async function probeLogsDirForTranscript(
  logsDir: WebKitFileEntryLike,
  logsPath: string,
  out: DiscoveredBatch,
  ctx: ScanWalkContext,
  onScanUpdate?: (msg: string) => void,
): Promise<boolean> {
  const compact = await getChildFile(logsDir, "transcript.jsonl", ctx);
  const target =
    compact ?? (await getChildFile(logsDir, "transcript_full.jsonl", ctx));
  if (!target) return false;
  const file = await readEntryAsFile(target, ctx);
  if (!file) return false;
  pushTranscriptDiscovered(
    out,
    file,
    `${logsPath}/${target.name}`,
    onScanUpdate,
  );
  return true;
}

/**
 * Explicitly probe a conversation directory for `.system_generated/logs/transcript.jsonl`
 * (bypasses browsers whose `readEntries()` omits hidden dot-directories like `.system_generated`).
 */
async function probeConversationDir(
  convEntry: WebKitFileEntryLike,
  convPath: string,
  out: DiscoveredBatch,
  ctx: ScanWalkContext,
  onScanUpdate?: (msg: string) => void,
): Promise<boolean> {
  // 1. Standard Antigravity layout: <conv>/.system_generated/logs/transcript(.full).jsonl
  const sysDir = await getChildDirectory(convEntry, ".system_generated", ctx);
  if (sysDir) {
    const logsDir = await getChildDirectory(sysDir, "logs", ctx);
    if (
      logsDir &&
      (await probeLogsDirForTranscript(
        logsDir,
        `${convPath}/.system_generated/logs`,
        out,
        ctx,
        onScanUpdate,
      ))
    ) {
      return true;
    }
  }

  // 2. Direct logs/ subfolder: <conv>/logs/transcript(.full).jsonl
  const directLogs = await getChildDirectory(convEntry, "logs", ctx);
  if (
    directLogs &&
    (await probeLogsDirForTranscript(
      directLogs,
      `${convPath}/logs`,
      out,
      ctx,
      onScanUpdate,
    ))
  ) {
    return true;
  }

  // 3. Flat conversation folder: <conv>/transcript(.full).jsonl
  return probeLogsDirForTranscript(convEntry, convPath, out, ctx, onScanUpdate);
}

async function scanConversationsDbDirectory(
  convDirEntry: WebKitFileEntryLike,
  convDirPath: string,
  out: DiscoveredBatch,
  ctx: ScanWalkContext,
  onScanUpdate?: (msg: string) => void,
): Promise<void> {
  const children = await readAllDirectoryEntries(convDirEntry, ctx);
  for (const child of children) {
    if (!child.isFile) continue;
    const childPath = `${convDirPath}/${child.name}`;
    if (isPerConversationDbPath(childPath)) {
      const file = await readEntryAsFile(child, ctx);
      if (file) {
        out.convDbFiles.push({ file, relativePath: childPath });
        if (out.convDbFiles.length % 10 === 0) {
          onScanUpdate?.(`已发现 ${out.convDbFiles.length} 个会话数据库…`);
        }
      }
    } else if (isPerConversationDbWalPath(childPath)) {
      const file = await readEntryAsFile(child, ctx);
      if (file) {
        out.convDbWalFiles.push({ file, relativePath: childPath });
      }
    }
  }
}

async function scanBrainDirectory(
  brainEntry: WebKitFileEntryLike,
  brainPath: string,
  out: DiscoveredBatch,
  ctx: ScanWalkContext,
  onScanUpdate?: (msg: string) => void,
): Promise<void> {
  const children = await readAllDirectoryEntries(brainEntry, ctx);
  for (const child of children) {
    const childPath = `${brainPath}/${child.name}`;
    if (child.isDirectory) {
      if (child.name.startsWith(".") && child.name !== ".system_generated") {
        continue;
      }
      const foundDirect = await probeConversationDir(
        child,
        childPath,
        out,
        ctx,
        onScanUpdate,
      );
      if (!foundDirect) {
        await walkEntry(child, brainPath, out, ctx, onScanUpdate);
      }
    } else if (child.isFile && isTranscriptPath(childPath)) {
      const file = await readEntryAsFile(child, ctx);
      if (file) {
        pushTranscriptDiscovered(out, file, childPath, onScanUpdate);
      }
    }
  }
}

async function walkEntry(
  entry: WebKitFileEntryLike,
  parentPath: string,
  out: DiscoveredBatch,
  ctx: ScanWalkContext,
  onScanUpdate?: (msg: string) => void,
): Promise<void> {
  const currentPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;

  if (entry.isFile) {
    if (isConversationDbPath(currentPath)) {
      const file = await readEntryAsFile(entry, ctx);
      if (file) {
        out.dbFiles.push({ file, relativePath: currentPath });
      }
      return;
    }
    if (isConversationDbWalPath(currentPath)) {
      const file = await readEntryAsFile(entry, ctx);
      if (file) {
        out.walFiles.push({ file, relativePath: currentPath });
      }
      return;
    }
    if (
      isTranscriptPath(currentPath) ||
      (!parentPath && isSingleJsonlFile(currentPath))
    ) {
      const file = await readEntryAsFile(entry, ctx);
      if (file) {
        pushTranscriptDiscovered(out, file, currentPath, onScanUpdate);
      }
    }
    return;
  }

  if (entry.isDirectory) {
    // Skip clearly unrelated heavy directories when recursing inside a broader folder
    const lowerName = entry.name.toLowerCase();
    if (parentPath && SKIP_SUBDIR_NAMES.has(lowerName)) {
      return;
    }
    const children = await readAllDirectoryEntries(entry, ctx);
    let sawHiddenSysDir = false;
    for (const child of children) {
      if (child.name === ".system_generated") {
        sawHiddenSysDir = true;
      }
      await walkEntry(child, currentPath, out, ctx, onScanUpdate);
    }
    // Safety net: if readEntries() hid `.system_generated`, explicitly probe it
    if (!sawHiddenSysDir && lowerName !== ".system_generated") {
      const hiddenSysDir = await getChildDirectory(
        entry,
        ".system_generated",
        ctx,
      );
      if (hiddenSysDir) {
        await walkEntry(hiddenSysDir, currentPath, out, ctx, onScanUpdate);
      }
    }
  }
}

/**
 * Smart entry scanner for top-level dropped items:
 * - `.gemini` -> explicitly jumps into `antigravity/`
 * - `antigravity` (or any dir containing `brain/`) -> explicitly reads DB/WAL + scans ONLY `brain/`
 * - `brain` -> scans each conversation subdir via fast explicit `.system_generated/logs/transcript.jsonl` probing
 * - Single conversation dir -> probes `.system_generated/logs/transcript.jsonl` first, then falls back to walkEntry
 */
async function scanDroppedRootEntry(
  entry: WebKitFileEntryLike,
  parentPath: string,
  out: DiscoveredBatch,
  ctx: ScanWalkContext,
  onScanUpdate?: (msg: string) => void,
): Promise<void> {
  const currentPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;

  if (entry.isFile) {
    await walkEntry(entry, parentPath, out, ctx, onScanUpdate);
    return;
  }

  if (!entry.isDirectory) return;

  if (!parentPath) {
    ctx.droppedDirectoryCount += 1;
  }

  const lowerName = entry.name.toLowerCase();

  // 1. Dropped ~/.gemini -> jump directly into antigravity/
  if (lowerName === ".gemini") {
    const agyDir = await getChildDirectory(entry, "antigravity", ctx);
    if (agyDir) {
      await scanDroppedRootEntry(agyDir, currentPath, out, ctx, onScanUpdate);
      return;
    }
  }

  // 2. Dropped ~/.gemini/antigravity (or any wrapper containing brain/)
  const brainDir = await getChildDirectory(entry, "brain", ctx);
  if (brainDir) {
    await probeAntigravityDbFiles(entry, currentPath, out, ctx);
    await scanBrainDirectory(
      brainDir,
      `${currentPath}/${brainDir.name}`,
      out,
      ctx,
      onScanUpdate,
    );
    // Safari fallback: only inspect sibling conversations/*.db if brain/ yielded 0 transcripts
    if (out.transcripts.length === 0) {
      const convDir = await getChildDirectory(entry, "conversations", ctx);
      if (convDir) {
        await scanConversationsDbDirectory(
          convDir,
          `${currentPath}/${convDir.name}`,
          out,
          ctx,
          onScanUpdate,
        );
      }
    }
    return;
  }

  // 3. Dropped brain/ directly
  if (lowerName === "brain") {
    await scanBrainDirectory(entry, currentPath, out, ctx, onScanUpdate);
    return;
  }

  // 3b. Dropped conversations/ directly
  if (lowerName === "conversations") {
    await scanConversationsDbDirectory(
      entry,
      currentPath,
      out,
      ctx,
      onScanUpdate,
    );
    return;
  }

  // 4. Dropped a single conversation dir or custom folder: probe direct paths first
  await probeAntigravityDbFiles(entry, currentPath, out, ctx);
  const foundDirect = await probeConversationDir(
    entry,
    currentPath,
    out,
    ctx,
    onScanUpdate,
  );
  if (foundDirect) {
    return;
  }

  // 5. Fallback to general recursive directory traversal (handles environments without getDirectory)
  await walkEntry(entry, parentPath, out, ctx, onScanUpdate);
}

async function parseDiscoveredFiles(
  batch: DiscoveredBatch,
  rootLabel: string,
  onProgress?: (msg: string) => void,
): Promise<LocalImportResult> {
  const startedAt = performance.now();
  const tzOffsetMinutes = getDefaultTzOffsetMinutes();

  // 1. Optional Layer 1: Pure-JS read-only SQLite + WAL metadata parsing
  const { dbFile, walFile } = selectBestDbPair(batch.dbFiles, batch.walFiles);
  let dbMetaMap = new Map<string, ConversationMeta>();
  let dbLoaded = false;

  if (dbFile) {
    onProgress?.("正在本地解析 conversation_summaries.db…");
    try {
      const dbBytes = new Uint8Array(await dbFile.file.arrayBuffer());
      const walBytes = walFile
        ? new Uint8Array(await walFile.file.arrayBuffer())
        : null;
      dbMetaMap = readConversationSummariesFromSqlite(dbBytes, walBytes);
      if (dbMetaMap.size > 0) {
        dbLoaded = true;
      }
    } catch {
      dbMetaMap = new Map();
      dbLoaded = false;
    }
  }

  const allEvents: UsageEvent[] = [];
  const conversations: ConversationMeta[] = [];
  let malformedLinesSkipped = 0;
  let totalSourceDirs = 0;

  if (batch.transcripts.length > 0) {
    // 2a. Primary fast path: parse transcript.jsonl (zero overhead on Chrome/Firefox)
    const byConv = new Map<string, DiscoveredFile>();
    for (let i = 0; i < batch.transcripts.length; i += 1) {
      const item = batch.transcripts[i];
      const convId = extractConversationIdFromPath(item.relativePath, i);
      const existing = byConv.get(convId);
      const isCompact =
        item.relativePath.toLowerCase().endsWith("/transcript.jsonl") ||
        item.relativePath.toLowerCase() === "transcript.jsonl";
      if (!existing || isCompact) {
        byConv.set(convId, item);
      }
    }

    const entries = [...byConv.entries()];
    totalSourceDirs = entries.length;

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
        const dbMeta = dbMetaMap.get(conversationId);

        if (dbMeta) {
          conversations.push({
            ...dbMeta,
            stepCount: dbMeta.stepCount || parsed.events.length,
            lastModifiedTime: dbMeta.lastModifiedTime ?? lastEv?.createdAt ?? null,
          });
        } else {
          // Layer 2 fallback: locally inferred workspace, role, and title from transcript.jsonl
          const inferred = parsed.inferredMeta;
          conversations.push({
            conversationId,
            title: inferred.title,
            workspaceUris: [],
            workspace: inferred.workspace,
            parentConversationId: null,
            nestingDepth: inferred.role === "subagent" ? 1 : 0,
            agentName: "",
            role: inferred.role,
            stepCount: parsed.events.length,
            lastModifiedTime: lastEv?.createdAt ?? null,
          });
        }
      }
    }
  } else if (batch.convDbFiles.length > 0) {
    // 2b. Safari fallback: parse non-hidden conversations/<id>.db (+ -wal) via pure-JS SQLite + Protobuf
    const walByConv = new Map<string, DiscoveredFile>();
    for (const item of batch.convDbWalFiles) {
      const convId = extractConversationIdFromDbPath(item.relativePath);
      if (convId) walByConv.set(convId, item);
    }

    const dbByConv = new Map<string, DiscoveredFile>();
    for (const item of batch.convDbFiles) {
      const convId = extractConversationIdFromDbPath(item.relativePath);
      if (convId && !dbByConv.has(convId)) {
        dbByConv.set(convId, item);
      }
    }

    const convEntries = [...dbByConv.entries()];
    totalSourceDirs = convEntries.length;

    for (let i = 0; i < convEntries.length; i += 1) {
      const [conversationId, { file }] = convEntries[i];
      if (i % 4 === 0 || i === convEntries.length - 1) {
        onProgress?.(`正在解析会话数据库 ${i + 1} / ${convEntries.length}…`);
        await new Promise((r) => setTimeout(r, 0));
      }

      try {
        const dbBytes = new Uint8Array(await file.arrayBuffer());
        const walItem = walByConv.get(conversationId);
        const walBytes = walItem
          ? new Uint8Array(await walItem.file.arrayBuffer())
          : null;
        const evs = readConversationEventsFromDb(
          dbBytes,
          walBytes,
          conversationId,
          { tzOffsetMinutes },
        );
        if (evs.length > 0) {
          allEvents.push(...evs);
          const lastEv = evs[evs.length - 1];
          const dbMeta = dbMetaMap.get(conversationId);
          if (dbMeta) {
            conversations.push({
              ...dbMeta,
              stepCount: dbMeta.stepCount || evs.length,
              lastModifiedTime:
                dbMeta.lastModifiedTime ?? lastEv?.createdAt ?? null,
            });
          } else {
            conversations.push({
              conversationId,
              title: conversationId.slice(0, 8),
              workspaceUris: [],
              workspace: NO_WORKSPACE_LABEL,
              parentConversationId: null,
              nestingDepth: 0,
              agentName: "",
              role: "main",
              stepCount: evs.length,
              lastModifiedTime: lastEv?.createdAt ?? null,
            });
          }
        }
      } catch {
        // Ignore unreadable single conversation DB and continue
      }
    }
  }

  const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
  const usedConvDbFallback =
    batch.transcripts.length === 0 && batch.convDbFiles.length > 0;
  const diagnostics: ScanDiagnostics = {
    dataDir: rootLabel,
    scannedAt: new Date().toISOString(),
    scanDurationMs: durationMs,
    totalBrainDirs: totalSourceDirs,
    transcriptsParsed: conversations.length,
    malformedLinesSkipped,
    dbLoaded,
    ...(dbLoaded
      ? {}
      : {
          dbWarning: usedConvDbFallback
            ? "当前仅读取了 conversations/*.db（未包含 conversation_summaries.db）；如需 100% 精确会话标题、工作区与主/子代理归属，请选择上层 ~/.gemini/antigravity 目录。"
            : "当前仅读取了 brain/ 下的 transcript.jsonl，工作区与主/子代理已从日志自动推断；如需 100% 精确数据库标题与工作区，可选择/拖入上层 ~/.gemini/antigravity 目录（自动本地解析 conversation_summaries.db）。",
        }),
  };

  return {
    events: allEvents,
    conversations,
    diagnostics,
    sourceLabel: rootLabel,
  };
}

/**
 * Synchronously snapshot a browser `DataTransfer` inside the `drop` event handler
 * BEFORE any async scheduling or DOM re-render clears `dataTransfer.items`.
 */
export function captureDroppedDataTransfer(
  dataTransfer: DataTransfer | null | undefined,
): CapturedDropPayload {
  const entries: WebKitFileEntryLike[] = [];
  const items = dataTransfer?.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] as DataTransferItem & {
        webkitGetAsEntry?: () => WebKitFileEntryLike | null;
      };
      try {
        const entry = item.webkitGetAsEntry?.();
        if (entry) {
          entries.push(entry);
        }
      } catch {
        // Ignore non-file drag items
      }
    }
  }

  const files = dataTransfer?.files ? Array.from(dataTransfer.files) : [];

  let rootLabel = "本地拖入目录";
  if (entries.length > 0) {
    rootLabel =
      entries.length === 1
        ? entries[0].name
        : `${entries[0].name} 等 ${entries.length} 项`;
  } else if (files.length > 0) {
    const firstRel = files[0].webkitRelativePath || files[0].name;
    rootLabel = firstRel.split("/")[0] || firstRel;
  }

  return { entries, files, rootLabel };
}

export async function parseCapturedDrop(
  captured: CapturedDropPayload,
  onProgress?: (msg: string) => void,
): Promise<LocalImportResult> {
  const batch: DiscoveredBatch = {
    transcripts: [],
    dbFiles: [],
    walFiles: [],
    convDbFiles: [],
    convDbWalFiles: [],
  };
  const ctx: ScanWalkContext = {
    errors: new Set<string>(),
    droppedDirectoryCount: 0,
    totalEntriesRead: 0,
  };

  if (captured.entries.length > 0) {
    onProgress?.(`正在扫描 ${captured.rootLabel}…`);
    for (const entry of captured.entries) {
      await scanDroppedRootEntry(entry, "", batch, ctx, onProgress);
    }
  }

  // Fallback to captured.files only when webkitGetAsEntry was unavailable
  // OR when standalone JSONL / conversations/*.db files were dropped directly.
  if (
    batch.transcripts.length === 0 &&
    batch.convDbFiles.length === 0 &&
    captured.files.length > 0
  ) {
    const hasUsableFiles = captured.files.some((f) => {
      const rel = f.webkitRelativePath || f.name;
      return (
        isTranscriptPath(rel) ||
        isSingleJsonlFile(rel) ||
        isPerConversationDbPath(rel)
      );
    });
    if (captured.entries.length === 0 || hasUsableFiles) {
      return parseFileList(captured.files, onProgress);
    }
  }

  if (batch.transcripts.length === 0 && batch.convDbFiles.length === 0) {
    const isFileProtocol =
      typeof window !== "undefined" && window.location?.protocol === "file:";
    if (ctx.errors.size > 0) {
      const errNames = [...ctx.errors].join(" / ");
      throw new Error(
        `浏览器安全限制阻止了拖拽读取该目录（${errNames}）。请改点「选择 antigravity 目录」按钮读取，或使用在线版 / 双击 Open-Usage-Tracker.command 打开。`,
      );
    }
    if (
      isFileProtocol &&
      ctx.droppedDirectoryCount > 0 &&
      ctx.totalEntriesRead === 0
    ) {
      throw new Error(
        "浏览器安全限制阻止了在 file:// 本地页面中拖拽读取该目录（读取到 0 项）。请改点「选择 antigravity 目录」按钮读取，或使用在线版 / 双击 Open-Usage-Tracker.command 打开。",
      );
    }
    throw new Error(
      "未找到 transcript.jsonl 或 conversations/*.db 文件。请拖入 ~/.gemini/antigravity、~/.gemini/antigravity/brain 目录或单个 transcript.jsonl 文件。",
    );
  }

  return parseDiscoveredFiles(batch, captured.rootLabel, onProgress);
}

export async function parseDroppedDataTransfer(
  dataTransfer: DataTransfer,
  onProgress?: (msg: string) => void,
): Promise<LocalImportResult> {
  return parseCapturedDrop(captureDroppedDataTransfer(dataTransfer), onProgress);
}

export async function parseFileList(
  fileList: FileList | File[],
  onProgress?: (msg: string) => void,
): Promise<LocalImportResult> {
  const files = Array.from(fileList);
  const batch: DiscoveredBatch = {
    transcripts: [],
    dbFiles: [],
    walFiles: [],
    convDbFiles: [],
    convDbWalFiles: [],
  };
  let rootLabel = "本地选择目录";

  if (files.length > 0) {
    const firstRel = files[0].webkitRelativePath || files[0].name;
    rootLabel = firstRel.split("/")[0] || firstRel;
  }

  onProgress?.(`正在筛选 ${files.length} 个文件…`);

  for (const file of files) {
    const rel = file.webkitRelativePath || file.name;
    if (isConversationDbPath(rel)) {
      batch.dbFiles.push({ file, relativePath: rel });
    } else if (isConversationDbWalPath(rel)) {
      batch.walFiles.push({ file, relativePath: rel });
    } else if (isPerConversationDbPath(rel)) {
      batch.convDbFiles.push({ file, relativePath: rel });
    } else if (isPerConversationDbWalPath(rel)) {
      batch.convDbWalFiles.push({ file, relativePath: rel });
    } else if (isTranscriptPath(rel)) {
      batch.transcripts.push({ file, relativePath: rel });
    }
  }

  // If user selected standalone .jsonl file(s) directly
  if (batch.transcripts.length === 0 && batch.convDbFiles.length === 0) {
    for (const file of files) {
      const rel = file.webkitRelativePath || file.name;
      if (isSingleJsonlFile(rel)) {
        batch.transcripts.push({ file, relativePath: rel });
      }
    }
  }

  if (batch.transcripts.length === 0 && batch.convDbFiles.length === 0) {
    throw new Error(
      "所选目录中未包含 transcript.jsonl 或 conversations/*.db。请选择 ~/.gemini/antigravity 或 ~/.gemini/antigravity/brain 目录。",
    );
  }

  return parseDiscoveredFiles(batch, rootLabel, onProgress);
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
