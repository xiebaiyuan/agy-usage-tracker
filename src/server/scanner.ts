/**
 * Read-only local scanner for Antigravity usage data.
 * Reads ONLY:
 *   - <dataDir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl
 *   - <dataDir>/conversation_summaries.db (via native node:sqlite in readOnly mode)
 *
 * Never reads credentials, never accesses the network, never calls internal RPCs.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  NO_WORKSPACE_LABEL,
  deriveConversationRole,
  extractWorkspaceName,
  getDefaultTzOffsetMinutes,
  parseTranscriptJsonl,
} from "../core/aggregator.ts";
import type {
  ConversationMeta,
  ScanDiagnostics,
  UsageEvent,
} from "../core/types.ts";

export interface ScanOptions {
  dataDir?: string;
  forceRefresh?: boolean;
  tzOffsetMinutes?: number;
  /** In-memory snapshot TTL in milliseconds (default 5000). */
  cacheTtlMs?: number;
}

export interface ScanResult {
  dataDir: string;
  conversations: Map<string, ConversationMeta>;
  events: UsageEvent[];
  diagnostics: ScanDiagnostics;
}

interface CachedTranscript {
  mtimeMs: number;
  size: number;
  events: UsageEvent[];
  malformedLines: number;
}

interface CachedDbState {
  signature: string;
  conversations: Map<string, ConversationMeta>;
  dbLoaded: boolean;
  dbWarning?: string;
}

interface DirCache {
  transcripts: Map<string, CachedTranscript>;
  dbState: CachedDbState | null;
  lastScanAtMs: number;
  lastResult: ScanResult | null;
}

const DEFAULT_CACHE_TTL_MS = 5_000;

export function getDefaultAntigravityDataDir(): string {
  return path.join(os.homedir(), ".gemini", "antigravity");
}

export function resolveDataDir(rawPath?: string): string {
  if (!rawPath || !rawPath.trim()) {
    return getDefaultAntigravityDataDir();
  }
  let trimmed = rawPath.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith("file://")) {
    try {
      trimmed = fileURLToPath(trimmed);
    } catch {
      trimmed = decodeURIComponent(trimmed.replace(/^file:\/\//, ""));
    }
  }
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function getFileSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

interface RawSummaryRow {
  conversation_id?: unknown;
  title?: unknown;
  workspace_uris?: unknown;
  parent_conversation_id?: unknown;
  nesting_depth?: unknown;
  agent_name?: unknown;
  step_count?: unknown;
  last_modified_time?: unknown;
}

const DESIRED_DB_COLUMNS = [
  "conversation_id",
  "title",
  "workspace_uris",
  "parent_conversation_id",
  "nesting_depth",
  "agent_name",
  "step_count",
  "last_modified_time",
] as const;

async function readConversationSummariesDb(
  dbPath: string,
): Promise<{
  conversations: Map<string, ConversationMeta>;
  dbLoaded: boolean;
  dbWarning?: string;
}> {
  const conversations = new Map<string, ConversationMeta>();
  if (!fs.existsSync(dbPath)) {
    return {
      conversations,
      dbLoaded: false,
      dbWarning: `conversation_summaries.db not found at ${dbPath}; using transcript-only metadata`,
    };
  }

  let DatabaseSyncCtor: typeof import("node:sqlite").DatabaseSync;
  try {
    const mod = await import("node:sqlite");
    DatabaseSyncCtor = mod.DatabaseSync;
  } catch (err) {
    return {
      conversations,
      dbLoaded: false,
      dbWarning: `node:sqlite unavailable (${err instanceof Error ? err.message : String(err)}); using transcript-only metadata`,
    };
  }

  let db: InstanceType<typeof import("node:sqlite").DatabaseSync> | null = null;
  try {
    db = new DatabaseSyncCtor(dbPath, { readOnly: true });

    const tableExists = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'",
      )
      .get() as { name?: string } | undefined;

    if (!tableExists?.name) {
      return {
        conversations,
        dbLoaded: false,
        dbWarning:
          "Table conversation_summaries not found in database; using transcript-only metadata",
      };
    }

    const pragmaRows = db
      .prepare("PRAGMA table_info(conversation_summaries)")
      .all() as Array<{ name?: string }>;
    const availableCols = new Set(
      pragmaRows.map((r) => String(r.name ?? "").trim()).filter(Boolean),
    );

    if (!availableCols.has("conversation_id")) {
      return {
        conversations,
        dbLoaded: false,
        dbWarning:
          "conversation_summaries table lacks conversation_id column; using transcript-only metadata",
      };
    }

    const selectCols = DESIRED_DB_COLUMNS.filter((c) => availableCols.has(c));
    const rows = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`)
      .all() as RawSummaryRow[];

    for (const row of rows) {
      const conversationId =
        typeof row.conversation_id === "string"
          ? row.conversation_id.trim()
          : "";
      if (!conversationId) continue;

      const rawTitle =
        typeof row.title === "string" ? row.title.trim() : "";
      const { workspaceUris, workspace } = extractWorkspaceName(
        row.workspace_uris,
      );
      const rawParent =
        typeof row.parent_conversation_id === "string"
          ? row.parent_conversation_id.trim()
          : "";
      const parentConversationId = rawParent.length > 0 ? rawParent : null;
      const nestingDepth =
        typeof row.nesting_depth === "number" &&
        Number.isFinite(row.nesting_depth)
          ? Math.max(0, Math.floor(row.nesting_depth))
          : 0;
      const agentName =
        typeof row.agent_name === "string" ? row.agent_name.trim() : "";
      const stepCount =
        typeof row.step_count === "number" && Number.isFinite(row.step_count)
          ? Math.max(0, Math.floor(row.step_count))
          : 0;
      const lastModifiedTime =
        typeof row.last_modified_time === "string" &&
        row.last_modified_time.trim().length > 0
          ? row.last_modified_time.trim()
          : null;

      conversations.set(conversationId, {
        conversationId,
        title: rawTitle || conversationId.slice(0, 8),
        workspaceUris,
        workspace,
        parentConversationId,
        nestingDepth,
        agentName,
        role: deriveConversationRole(parentConversationId, nestingDepth),
        stepCount,
        lastModifiedTime,
      });
    }

    return { conversations, dbLoaded: true };
  } catch (err) {
    return {
      conversations,
      dbLoaded: false,
      dbWarning: `Failed to read conversation_summaries.db (${err instanceof Error ? err.message : String(err)}); using transcript-only metadata`,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

export class UsageScanner {
  private readonly dirCaches = new Map<string, DirCache>();

  clearCache(dataDir?: string): void {
    if (dataDir) {
      this.dirCaches.delete(resolveDataDir(dataDir));
    } else {
      this.dirCaches.clear();
    }
  }

  async scan(options?: ScanOptions): Promise<ScanResult> {
    const startMs = Date.now();
    const dataDir = resolveDataDir(options?.dataDir);
    const forceRefresh = Boolean(options?.forceRefresh);
    const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const tzOffsetMinutes =
      options?.tzOffsetMinutes ?? getDefaultTzOffsetMinutes();

    let cache = this.dirCaches.get(dataDir);
    if (!cache) {
      cache = {
        transcripts: new Map(),
        dbState: null,
        lastScanAtMs: 0,
        lastResult: null,
      };
      this.dirCaches.set(dataDir, cache);
    }

    if (
      !forceRefresh &&
      cache.lastResult &&
      Date.now() - cache.lastScanAtMs < cacheTtlMs
    ) {
      return {
        ...cache.lastResult,
        diagnostics: {
          ...cache.lastResult.diagnostics,
          cached: true,
        },
      };
    }

    if (forceRefresh) {
      cache.transcripts.clear();
      cache.dbState = null;
    }

    // 1. Read conversation_summaries.db (with WAL-aware signature caching)
    const dbPath = path.join(dataDir, "conversation_summaries.db");
    const dbSignature = `${getFileSignature(dbPath)}|${getFileSignature(`${dbPath}-wal`)}`;

    let dbState = cache.dbState;
    if (!dbState || dbState.signature !== dbSignature) {
      const loaded = await readConversationSummariesDb(dbPath);
      dbState = {
        signature: dbSignature,
        conversations: loaded.conversations,
        dbLoaded: loaded.dbLoaded,
        dbWarning: loaded.dbWarning,
      };
      cache.dbState = dbState;
    }

    // Clone map so fallback entries for brain-only dirs don't mutate DB cache
    const conversations = new Map<string, ConversationMeta>(
      dbState.conversations,
    );

    // 2. Scan <dataDir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl
    const brainDir = path.join(dataDir, "brain");
    const allEvents: UsageEvent[] = [];
    let totalBrainDirs = 0;
    let transcriptsParsed = 0;
    let malformedLinesSkipped = 0;

    const seenTranscriptIds = new Set<string>();

    if (fs.existsSync(brainDir)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        entries = [];
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".")) continue;
        totalBrainDirs += 1;

        const conversationId = entry.name;
        const transcriptPath = path.join(
          brainDir,
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );

        let st: fs.Stats;
        try {
          st = fs.statSync(transcriptPath);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }

        seenTranscriptIds.add(conversationId);
        transcriptsParsed += 1;

        let cached = cache.transcripts.get(conversationId);
        if (
          !cached ||
          cached.mtimeMs !== st.mtimeMs ||
          cached.size !== st.size
        ) {
          try {
            const raw = fs.readFileSync(transcriptPath, "utf8");
            const parsed = parseTranscriptJsonl(raw, conversationId, {
              tzOffsetMinutes,
            });
            cached = {
              mtimeMs: st.mtimeMs,
              size: st.size,
              events: parsed.events,
              malformedLines: parsed.malformedLines,
            };
            cache.transcripts.set(conversationId, cached);
          } catch {
            continue;
          }
        }

        malformedLinesSkipped += cached.malformedLines;
        for (const ev of cached.events) {
          allEvents.push(ev);
        }

        if (!conversations.has(conversationId)) {
          conversations.set(conversationId, {
            conversationId,
            title: conversationId.slice(0, 8),
            workspaceUris: [],
            workspace: NO_WORKSPACE_LABEL,
            parentConversationId: null,
            nestingDepth: 0,
            agentName: "",
            role: "main",
            stepCount: cached.events.length,
            lastModifiedTime: new Date(st.mtimeMs).toISOString(),
          });
        }
      }
    }

    // Evict stale cache entries for deleted brain directories
    for (const id of cache.transcripts.keys()) {
      if (!seenTranscriptIds.has(id)) {
        cache.transcripts.delete(id);
      }
    }

    const scanDurationMs = Math.max(0, Date.now() - startMs);
    const result: ScanResult = {
      dataDir,
      conversations,
      events: allEvents,
      diagnostics: {
        dataDir,
        scannedAt: new Date().toISOString(),
        scanDurationMs,
        totalBrainDirs,
        transcriptsParsed,
        malformedLinesSkipped,
        dbLoaded: dbState.dbLoaded,
        ...(dbState.dbWarning ? { dbWarning: dbState.dbWarning } : {}),
        cached: false,
      },
    };

    cache.lastScanAtMs = Date.now();
    cache.lastResult = result;
    return result;
  }
}

const defaultScanner = new UsageScanner();

export async function scanAntigravityUsage(
  options?: ScanOptions,
): Promise<ScanResult> {
  return defaultScanner.scan(options);
}
