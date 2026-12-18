/**
 * Pure TypeScript transcript parser and multi-dimensional usage aggregation engine.
 * ZERO Node.js built-in dependencies — runs identically in browser and Node.js.
 */

import {
  calculateTokenCost,
  getModelDisplayLabel,
  normalizeModelName,
  resolveModelPrice,
} from "./pricing.ts";
import type {
  AgentRoleBreakdownItem,
  AvailableFilterFacets,
  ConversationMeta,
  ConversationRole,
  ConversationSummaryItem,
  DayDetailConversation,
  DayDetailConversationModel,
  DayDetailPayload,
  DayDetailStep,
  HeatmapDayBucket,
  ModelBreakdownItem,
  PricingConfig,
  RawModelBreakdownItem,
  RoleFilter,
  ScanDiagnostics,
  SummaryKPIs,
  TimeSeriesBucket,
  TokenCostMetrics,
  UsageEvent,
  UsageFilterOptions,
  UsageReportPayload,
  WorkspaceBreakdownItem,
} from "./types.ts";

export const REPORT_SCHEMA_VERSION = 1;
export const NO_WORKSPACE_LABEL = "(No Workspace)";

const MONTH_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export interface ParseTranscriptOptions {
  tzOffsetMinutes?: number;
}

export interface InferredTranscriptMeta {
  role: ConversationRole;
  workspace: string;
  title: string;
  hasUserInput: boolean;
}

export interface ParseTranscriptResult {
  events: UsageEvent[];
  malformedLines: number;
  totalLines: number;
  inferredMeta: InferredTranscriptMeta;
}

interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number;
  dateKey: string;
  monthKey: string;
  weekKey: string;
}

interface MutableMetrics {
  events: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  inputCostUsd: number;
  cacheReadCostUsd: number;
  outputCostUsd: number;
  costUsd: number;
  cacheSavingsUsd: number;
}

function createMutableMetrics(): MutableMetrics {
  return {
    events: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    inputCostUsd: 0,
    cacheReadCostUsd: 0,
    outputCostUsd: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
  };
}

function addMetrics(
  target: MutableMetrics,
  inputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
  inputCostUsd: number,
  cacheReadCostUsd: number,
  outputCostUsd: number,
  costUsd: number,
  cacheSavingsUsd: number,
): void {
  target.events += 1;
  target.inputTokens += inputTokens;
  target.cacheReadTokens += cacheReadTokens;
  target.outputTokens += outputTokens;
  target.inputCostUsd += inputCostUsd;
  target.cacheReadCostUsd += cacheReadCostUsd;
  target.outputCostUsd += outputCostUsd;
  target.costUsd += costUsd;
  target.cacheSavingsUsd += cacheSavingsUsd;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function finalizeMetrics(m: MutableMetrics): TokenCostMetrics {
  const totalInputTokens = m.inputTokens + m.cacheReadTokens;
  const totalTokens = totalInputTokens + m.outputTokens;
  const cacheHitRate =
    totalInputTokens > 0 ? m.cacheReadTokens / totalInputTokens : 0;
  return {
    events: m.events,
    inputTokens: m.inputTokens,
    cacheReadTokens: m.cacheReadTokens,
    outputTokens: m.outputTokens,
    totalInputTokens,
    totalTokens,
    cacheHitRate: Math.round(cacheHitRate * 10_000) / 10_000,
    inputCostUsd: roundUsd(m.inputCostUsd),
    cacheReadCostUsd: roundUsd(m.cacheReadCostUsd),
    outputCostUsd: roundUsd(m.outputCostUsd),
    costUsd: roundUsd(m.costUsd),
    cacheSavingsUsd: roundUsd(m.cacheSavingsUsd),
  };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Default timezone offset in minutes east of UTC (e.g. +480 for UTC+8).
 */
export function getDefaultTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

/**
 * Compute ISO 8601 week key (`YYYY-Www`) from calendar year/month/day.
 */
export function getIsoWeekKey(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day));
  // Thursday in current week decides the ISO week-year.
  const dayNum = date.getUTCDay() || 7; // Mon=1 .. Sun=7
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const isoYear = date.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(
    ((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7,
  );
  return `${isoYear}-W${pad2(weekNo)}`;
}

/**
 * Compute start (Monday) and end (Sunday) YYYY-MM-DD dates for a given ISO week key.
 */
export function getIsoWeekDateBounds(weekKey: string): {
  startDate: string;
  endDate: string;
} {
  const match = /^(\d{4})-W(\d{2})$/.exec(weekKey);
  if (!match) {
    return { startDate: weekKey, endDate: weekKey };
  }
  const isoYear = Number(match[1]);
  const week = Number(match[2]);
  // Jan 4 is always in ISO week 1.
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Monday = new Date(jan4.getTime() - (jan4Day - 1) * 86_400_000);
  const monday = new Date(week1Monday.getTime() + (week - 1) * 7 * 86_400_000);
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  return {
    startDate: `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`,
    endDate: `${sunday.getUTCFullYear()}-${pad2(sunday.getUTCMonth() + 1)}-${pad2(sunday.getUTCDate())}`,
  };
}

export function toZonedDateParts(
  timestampMs: number,
  tzOffsetMinutes: number,
): ZonedDateParts {
  const shifted = new Date(timestampMs + tzOffsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dayOfWeek = shifted.getUTCDay();
  const monthKey = `${year}-${pad2(month)}`;
  const dateKey = `${monthKey}-${pad2(day)}`;
  const weekKey = getIsoWeekKey(year, month, day);
  return { year, month, day, dayOfWeek, dateKey, monthKey, weekKey };
}

function getDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function enumerateMonths(startMonth: string, endMonth: string): string[] {
  const [sy, sm] = startMonth.split("-").map(Number);
  const [ey, em] = endMonth.split("-").map(Number);
  const months: string[] = [];
  let y = sy;
  let m = sm;
  while (y < ey || (y === ey && m <= em)) {
    months.push(`${y}-${pad2(m)}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    // Safety guard against absurd date ranges (max 10 years = 120 months)
    if (months.length >= 120) break;
  }
  return months;
}

function enumerateDaysInMonthRange(
  startMonth: string,
  endMonth: string,
): Array<{
  date: string;
  month: string;
  dayOfWeek: number;
  weekKey: string;
}> {
  const months = enumerateMonths(startMonth, endMonth);
  const days: Array<{
    date: string;
    month: string;
    dayOfWeek: number;
    weekKey: string;
  }> = [];
  for (const monthKey of months) {
    const [y, m] = monthKey.split("-").map(Number);
    const totalDays = getDaysInMonth(y, m);
    for (let d = 1; d <= totalDays; d += 1) {
      const dt = new Date(Date.UTC(y, m - 1, d));
      days.push({
        date: `${monthKey}-${pad2(d)}`,
        month: monthKey,
        dayOfWeek: dt.getUTCDay(),
        weekKey: getIsoWeekKey(y, m, d),
      });
    }
  }
  return days;
}

function shiftMonth(monthKey: string, deltaMonths: number): string {
  const [y, m] = monthKey.split("-").map(Number);
  const total = y * 12 + (m - 1) + deltaMonths;
  const ny = Math.floor(total / 12);
  const nm = (total % 12 + 12) % 12 + 1;
  return `${ny}-${pad2(nm)}`;
}

/**
 * Determine whether a conversation is a main conversation or a subagent.
 */
export function deriveConversationRole(
  parentConversationId: string | null | undefined,
  nestingDepth: number | null | undefined,
): ConversationRole {
  const hasParent =
    typeof parentConversationId === "string" &&
    parentConversationId.trim().length > 0;
  const nested = typeof nestingDepth === "number" && nestingDepth > 0;
  return hasParent || nested ? "subagent" : "main";
}

function extractSegmentFromUri(uri: string): string | null {
  let cleaned = uri.trim();
  if (!cleaned) return null;

  // Strip file:// scheme if present
  cleaned = cleaned.replace(/^file:\/\/(?:localhost)?/i, "");
  // Decode percent-encoding safely
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep undecoded string if malformed percent sequence
  }
  // Normalize separators and trim trailing slashes
  cleaned = cleaned.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned) return null;

  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  return segments[segments.length - 1];
}

/**
 * Parse `workspace_uris` from conversation_summaries.db (JSON array string, string[], or single URI)
 * into normalized URI list and readable project name.
 */
export function extractWorkspaceName(rawWorkspaceUris: unknown): {
  workspaceUris: string[];
  workspace: string;
} {
  let uris: string[] = [];

  if (Array.isArray(rawWorkspaceUris)) {
    uris = rawWorkspaceUris
      .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      .map((u) => u.trim());
  } else if (typeof rawWorkspaceUris === "string") {
    const trimmed = rawWorkspaceUris.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          uris = parsed
            .filter(
              (u): u is string => typeof u === "string" && u.trim().length > 0,
            )
            .map((u) => u.trim());
        }
      } catch {
        // Fallback: treat as raw URI if JSON parse fails
        if (trimmed.length > 0) uris = [trimmed];
      }
    } else if (trimmed.length > 0) {
      uris = [trimmed];
    }
  }

  for (const uri of uris) {
    const name = extractSegmentFromUri(uri);
    if (name) {
      return { workspaceUris: uris, workspace: name };
    }
  }

  return { workspaceUris: uris, workspace: NO_WORKSPACE_LABEL };
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

const INFER_SKIP_DIRS = new Set([
  ".gemini",
  ".claude",
  ".codex",
  ".config",
  ".cache",
  ".local",
  ".npm",
  "tmp",
  "var",
  "private",
  "usr",
  "opt",
  "etc",
  "system",
  "library",
  "applications",
  "downloads",
  "node_modules",
  "users",
  "home",
  "desktop",
  "documents",
  "movies",
  "music",
  "pictures",
  "public",
  "bin",
  "sbin",
  "lib",
  "volumes",
  "root",
  "mnt",
  "proc",
  "sys",
]);

const INFER_CONTAINER_DIRS = new Set([
  "workspace",
  "workspaces",
  "github",
  "gitlab",
  "projects",
  "project",
  "repos",
  "repo",
  "code",
  "src",
  "dev",
  "work",
  "git",
  "sites",
  "apps",
]);

const DIRECT_PATH_ARG_KEYS = [
  "Cwd",
  "cwd",
  "Path",
  "path",
  "TargetFile",
  "SearchPath",
  "DirectoryPath",
] as const;

const DIRECT_PATH_WEIGHT = 3;
const COMMAND_LINE_PATH_WEIGHT = 1;

const NON_FILE_URL_RE =
  /\b(?!file:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>|;&()]+/g;

const CMD_UNIX_PATH_RE =
  /(?:^|[\s"'`=])(\/(?:Users|home)\/[^\s"'`<>|;&()]+)/g;

const CMD_WIN_PATH_RE =
  /(?:^|[\s"'`=])([A-Za-z]:\\[^\s"'`<>|;&()]+|[A-Za-z]:\/(?!\/)[^\s"'`<>|;&()]+)/g;

const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const FORBIDDEN_WORKSPACE_CHARS_RE = /[$^*?:\\<>|"'{}\s]/;
const DOMAIN_LIKE_RE =
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|cn|gov|edu|app|ai|co|me|xyz)$/i;

const NON_WORKSPACE_FILE_EXT_RE =
  /\.(?:txt|md|json|jsonl|log|sh|zsh|bash|py|ts|tsx|js|jsx|mjs|cjs|png|jpe?g|gif|svg|webp|pdf|html?|css|db|sqlite|zip|tar|gz|yaml|yml|toml|ini|env|lock)$/i;

const TITLE_MAX_LEN = 48;

function truncateTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= TITLE_MAX_LEN) return collapsed;
  return `${collapsed.slice(0, TITLE_MAX_LEN - 1).trimEnd()}…`;
}

function extractTitleFromUserInput(content: unknown): string {
  if (typeof content !== "string" || !content.trim()) return "";
  // Remove XML-style wrapper tags such as <USER_REQUEST>...</USER_REQUEST>
  const stripped = content.replace(/<\/?[A-Za-z][A-Za-z0-9_:-]*(?:\s[^>]*)?>/g, "\n");
  const lines = stripped.split(/\r?\n/);
  for (const rawLine of lines) {
    const cleaned = rawLine.replace(/\s+/g, " ").trim();
    if (!cleaned || /^[-=*_#`~]+$/.test(cleaned)) continue;
    return truncateTitle(cleaned);
  }
  return "";
}

/**
 * Infer a readable project/workspace directory name from a local file or directory path
 * (supports macOS `/Users/<user>/...`, Linux `/home/<user>/...`, and Windows `C:\...`).
 * Returns null for URLs, shell variables, system/temp/config dirs, or container-only paths.
 */
export function inferWorkspaceFromPath(rawPath: string): string | null {
  if (typeof rawPath !== "string") return null;
  let cleaned = rawPath.trim();
  if (!cleaned) return null;

  cleaned = cleaned.replace(/^["'`]+|["'`,;:)\]]+$/g, "");
  if (!cleaned) return null;

  // Reject any non-file:// URL scheme (e.g. http://, https://, ssh://, wss://)
  if (SCHEME_PREFIX_RE.test(cleaned) && !/^file:\/\//i.test(cleaned)) {
    return null;
  }

  cleaned = cleaned.replace(/^file:\/\/(?:localhost)?/i, "");

  // Reject any remaining embedded scheme separator (e.g. truncated URLs like s://...)
  if (cleaned.includes("://")) {
    return null;
  }

  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw path if percent-encoding is malformed
  }

  // Normalize file:///C:/... style paths and backslash separators
  cleaned = cleaned.replace(/\\/g, "/");
  if (cleaned.includes("://")) {
    return null;
  }
  if (/^\/[A-Za-z]:\//.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }

  cleaned = cleaned.replace(/\/+/g, "/").replace(/\/+$/, "");
  if (!cleaned) return null;

  const isWinAbs = /^[A-Za-z]:\//.test(cleaned);
  const isUnixAbs = cleaned.startsWith("/");
  if (!isWinAbs && !isUnixAbs) return null;

  const rawSegments = cleaned.split("/").filter(Boolean);
  if (rawSegments.length === 0) return null;

  let startIdx = 0;
  let homeUsername: string | null = null;
  if (isWinAbs) {
    // Strip drive letter (e.g. "C:")
    startIdx = 1;
    if (rawSegments.length < 2) return null;
    // Strip "Users/<username>" if present; require a subdirectory after <username>
    if (rawSegments[1].toLowerCase() === "users") {
      if (rawSegments.length < 4) return null;
      homeUsername = rawSegments[2].toLowerCase();
      startIdx = 3;
    }
  } else {
    // Only accept user home paths on Unix: /Users/<user>/... or /home/<user>/...
    const firstLower = rawSegments[0].toLowerCase();
    if (
      (firstLower !== "users" && firstLower !== "home") ||
      rawSegments.length < 3
    ) {
      return null;
    }
    homeUsername = rawSegments[1].toLowerCase();
    startIdx = 2;
  }

  const rest = rawSegments.slice(startIdx);
  if (rest.length === 0) return null;

  // Walk past consecutive code container directories (e.g. workspace/github/<repo>
  // or workspace/<org-same-as-username>/<repo>)
  let idx = 0;
  let passedContainer = false;
  while (idx < rest.length) {
    const seg = rest[idx];
    const lower = seg.toLowerCase();
    if (INFER_SKIP_DIRS.has(lower) || seg.startsWith(".")) {
      return null;
    }
    if (
      INFER_CONTAINER_DIRS.has(lower) ||
      (passedContainer && homeUsername && lower === homeUsername)
    ) {
      passedContainer = true;
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= rest.length) return null;

  const candidate = rest[idx];
  const candidateLower = candidate.toLowerCase();
  if (
    candidate.length < 2 ||
    candidate === "." ||
    candidate === ".." ||
    candidate.startsWith(".") ||
    FORBIDDEN_WORKSPACE_CHARS_RE.test(candidate) ||
    DOMAIN_LIKE_RE.test(candidate) ||
    (homeUsername !== null && candidateLower === homeUsername) ||
    INFER_SKIP_DIRS.has(candidateLower) ||
    INFER_CONTAINER_DIRS.has(candidateLower)
  ) {
    return null;
  }

  // Avoid mistaking a standalone file directly inside $HOME (without a container dir) as a workspace
  const isLastSegment = idx === rest.length - 1;
  if (isLastSegment && !passedContainer && NON_WORKSPACE_FILE_EXT_RE.test(candidate)) {
    return null;
  }

  return candidate;
}

function parseToolCallArgs(rawArgs: unknown): Record<string, unknown> | null {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function recordWorkspaceHit(
  counts: Map<string, number>,
  rawPath: string,
  weight: number,
): void {
  const ws = inferWorkspaceFromPath(rawPath);
  if (ws) {
    counts.set(ws, (counts.get(ws) ?? 0) + weight);
  }
}

/**
 * Parse a single transcript.jsonl text buffer into normalized UsageEvent[]
 * and locally inferred fallback metadata (role, workspace, concise title).
 * - Malformed JSON lines are counted and skipped safely.
 * - Only token-bearing entries are emitted.
 * - CHECKPOINT entries without a model have `modelFamily: "checkpoint"` and inherit
 *   `billingModelFamily` from the conversation's dominant model when available.
 */
export function parseTranscriptJsonl(
  jsonlText: string,
  conversationId: string,
  options?: ParseTranscriptOptions,
): ParseTranscriptResult {
  const tzOffsetMinutes =
    options?.tzOffsetMinutes ?? getDefaultTzOffsetMinutes();

  const lines = jsonlText.split(/\r?\n/);
  const events: UsageEvent[] = [];
  let malformedLines = 0;
  let totalLines = 0;

  const modelTokenTotals = new Map<string, { tokens: number; count: number }>();

  // Local metadata inference state (never retains raw conversation body)
  let hasUserInput = false;
  let firstUserTitle = "";
  let firstFocusTitle = "";
  const workspaceCounts = new Map<string, number>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    totalLines += 1;

    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        malformedLines += 1;
        continue;
      }
      record = parsed as Record<string, unknown>;
    } catch {
      malformedLines += 1;
      continue;
    }

    const recordType = typeof record.type === "string" ? record.type.trim() : "";
    if (recordType === "USER_INPUT") {
      hasUserInput = true;
      if (!firstUserTitle) {
        firstUserTitle = extractTitleFromUserInput(record.content);
      }
    }

    if (Array.isArray(record.tool_calls)) {
      for (const tc of record.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const toolCall = tc as Record<string, unknown>;
        const args = parseToolCallArgs(toolCall.args ?? toolCall.arguments);
        if (!args) continue;

        if (
          !firstFocusTitle &&
          toolCall.name === "update_focus" &&
          typeof args.focus === "string"
        ) {
          firstFocusTitle = truncateTitle(args.focus);
        }

        for (const key of DIRECT_PATH_ARG_KEYS) {
          const val = args[key];
          if (typeof val === "string" && val.length > 0) {
            recordWorkspaceHit(workspaceCounts, val, DIRECT_PATH_WEIGHT);
          }
        }

        const cmdLine = args.CommandLine;
        if (typeof cmdLine === "string" && cmdLine.length > 0) {
          // Strip non-file:// URLs before extracting local paths so http:// / https://
          // never get misread as Windows drive paths (p://, s://).
          const sanitizedCmd = cmdLine.replace(NON_FILE_URL_RE, " ");
          CMD_UNIX_PATH_RE.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = CMD_UNIX_PATH_RE.exec(sanitizedCmd)) !== null) {
            recordWorkspaceHit(
              workspaceCounts,
              match[1],
              COMMAND_LINE_PATH_WEIGHT,
            );
          }
          CMD_WIN_PATH_RE.lastIndex = 0;
          while ((match = CMD_WIN_PATH_RE.exec(sanitizedCmd)) !== null) {
            recordWorkspaceHit(
              workspaceCounts,
              match[1],
              COMMAND_LINE_PATH_WEIGHT,
            );
          }
        }
      }
    }

    const inputTokens = toNonNegativeInt(record.input_tokens);
    const cacheReadTokens = toNonNegativeInt(record.cache_read_tokens);
    const outputTokens = toNonNegativeInt(record.output_tokens);
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;

    if (totalTokens === 0) {
      continue;
    }

    const createdAt =
      typeof record.created_at === "string" ? record.created_at.trim() : "";
    const timestampMs = createdAt ? Date.parse(createdAt) : Number.NaN;
    if (!Number.isFinite(timestampMs)) {
      malformedLines += 1;
      continue;
    }

    const eventType = recordType.length > 0 ? recordType : "UNKNOWN";

    const rawModelField =
      typeof record.model === "string" ? record.model : null;
    const normalized = normalizeModelName(rawModelField, eventType);

    if (normalized.modelFamily !== "checkpoint" && normalized.modelFamily !== "unknown") {
      const prev = modelTokenTotals.get(normalized.modelFamily) ?? {
        tokens: 0,
        count: 0,
      };
      prev.tokens += totalTokens;
      prev.count += 1;
      modelTokenTotals.set(normalized.modelFamily, prev);
    }

    const parts = toZonedDateParts(timestampMs, tzOffsetMinutes);
    const stepIndex =
      typeof record.step_index === "number" && Number.isFinite(record.step_index)
        ? Math.floor(record.step_index)
        : null;

    events.push({
      conversationId,
      stepIndex,
      type: eventType,
      rawModel: normalized.rawModel,
      modelFamily: normalized.modelFamily,
      effortTier: normalized.effortTier,
      billingModelFamily: normalized.modelFamily,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalTokens,
      createdAt,
      timestampMs,
      dateKey: parts.dateKey,
      monthKey: parts.monthKey,
      weekKey: parts.weekKey,
    });
  }

  // Resolve dominant non-checkpoint model for checkpoint billing attribution
  let dominantModelFamily: string | null = null;
  let bestTokens = -1;
  let bestCount = -1;
  for (const [family, stats] of modelTokenTotals.entries()) {
    if (
      stats.tokens > bestTokens ||
      (stats.tokens === bestTokens && stats.count > bestCount)
    ) {
      dominantModelFamily = family;
      bestTokens = stats.tokens;
      bestCount = stats.count;
    }
  }

  if (dominantModelFamily) {
    for (const ev of events) {
      if (ev.modelFamily === "checkpoint" && !ev.rawModel) {
        ev.billingModelFamily = dominantModelFamily;
      }
    }
  }

  // Resolve highest-frequency inferred workspace
  let inferredWorkspace = NO_WORKSPACE_LABEL;
  let bestWorkspaceHits = 0;
  for (const [ws, count] of workspaceCounts.entries()) {
    if (count > bestWorkspaceHits) {
      bestWorkspaceHits = count;
      inferredWorkspace = ws;
    }
  }

  const inferredTitle =
    firstUserTitle || firstFocusTitle || conversationId.slice(0, 8);

  const inferredMeta: InferredTranscriptMeta = {
    role: hasUserInput ? "main" : "subagent",
    workspace: inferredWorkspace,
    title: inferredTitle,
    hasUserInput,
  };

  return { events, malformedLines, totalLines, inferredMeta };
}

function buildConversationMap(
  conversations: Map<string, ConversationMeta> | ConversationMeta[],
): Map<string, ConversationMeta> {
  if (conversations instanceof Map) {
    return conversations;
  }
  const map = new Map<string, ConversationMeta>();
  for (const c of conversations) {
    map.set(c.conversationId, c);
  }
  return map;
}

function getOrFallbackMeta(
  conversationId: string,
  convMap: Map<string, ConversationMeta>,
): ConversationMeta {
  const existing = convMap.get(conversationId);
  if (existing) return existing;
  return {
    conversationId,
    title: conversationId.slice(0, 8),
    workspaceUris: [],
    workspace: NO_WORKSPACE_LABEL,
    parentConversationId: null,
    nestingDepth: 0,
    agentName: "",
    role: "main",
    stepCount: 0,
    lastModifiedTime: null,
  };
}

function computeHeatmapIntensity(
  totalTokens: number,
  thresholds: [number, number, number],
): 0 | 1 | 2 | 3 | 4 {
  if (totalTokens <= 0) return 0;
  if (totalTokens <= thresholds[0]) return 1;
  if (totalTokens <= thresholds[1]) return 2;
  if (totalTokens <= thresholds[2]) return 3;
  return 4;
}

function computeQuartileThresholds(values: number[]): [number, number, number] {
  const nonZero = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (nonZero.length === 0) return [0, 0, 0];
  const at = (p: number): number => {
    const idx = Math.min(
      nonZero.length - 1,
      Math.max(0, Math.floor((nonZero.length - 1) * p)),
    );
    return nonZero[idx];
  };
  return [at(0.25), at(0.5), at(0.75)];
}

function computeStreaks(
  heatmap: HeatmapDayBucket[],
  todayDateKey: string,
): { longestStreakDays: number; currentStreakDays: number } {
  let longest = 0;
  let running = 0;
  for (const day of heatmap) {
    if (day.totalTokens > 0) {
      running += 1;
      if (running > longest) longest = running;
    } else {
      running = 0;
    }
  }

  // Current streak: consecutive active days ending at today (or yesterday if today has no events yet)
  const byDate = new Map<string, HeatmapDayBucket>();
  for (const day of heatmap) {
    byDate.set(day.date, day);
  }

  let anchorDate: string | null = null;
  const todayBucket = byDate.get(todayDateKey);
  if (todayBucket && todayBucket.totalTokens > 0) {
    anchorDate = todayDateKey;
  } else {
    // Check yesterday
    const [y, m, d] = todayDateKey.split("-").map(Number);
    const yesterday = new Date(Date.UTC(y, m - 1, d - 1));
    const yesterdayKey = `${yesterday.getUTCFullYear()}-${pad2(yesterday.getUTCMonth() + 1)}-${pad2(yesterday.getUTCDate())}`;
    const yesterdayBucket = byDate.get(yesterdayKey);
    if (yesterdayBucket && yesterdayBucket.totalTokens > 0) {
      anchorDate = yesterdayKey;
    }
  }

  let current = 0;
  if (anchorDate) {
    const [y, m, d] = anchorDate.split("-").map(Number);
    let cursor = new Date(Date.UTC(y, m - 1, d));
    while (true) {
      const key = `${cursor.getUTCFullYear()}-${pad2(cursor.getUTCMonth() + 1)}-${pad2(cursor.getUTCDate())}`;
      const bucket = byDate.get(key);
      if (!bucket || bucket.totalTokens <= 0) break;
      current += 1;
      cursor = new Date(cursor.getTime() - 86_400_000);
    }
  }

  return { longestStreakDays: longest, currentStreakDays: current };
}

function buildFacets(
  events: UsageEvent[],
  convMap: Map<string, ConversationMeta>,
  pricing: PricingConfig,
  tzOffsetMinutes: number,
): AvailableFilterFacets {
  const monthsSet = new Set<string>();
  const workspacesSet = new Set<string>();
  const modelMap = new Map<string, Set<string>>();

  for (const ev of events) {
    const parts = toZonedDateParts(ev.timestampMs, tzOffsetMinutes);
    monthsSet.add(parts.monthKey);
    const meta = getOrFallbackMeta(ev.conversationId, convMap);
    workspacesSet.add(meta.workspace);

    let rawSet = modelMap.get(ev.modelFamily);
    if (!rawSet) {
      rawSet = new Set<string>();
      modelMap.set(ev.modelFamily, rawSet);
    }
    if (ev.rawModel) {
      rawSet.add(ev.rawModel);
    }
  }

  const months = [...monthsSet].sort();
  const workspaces = [...workspacesSet].sort((a, b) => {
    if (a === NO_WORKSPACE_LABEL) return 1;
    if (b === NO_WORKSPACE_LABEL) return -1;
    return a.localeCompare(b);
  });

  const models = [...modelMap.entries()]
    .map(([modelFamily, rawSet]) => ({
      modelFamily,
      label: getModelDisplayLabel(modelFamily, pricing),
      rawModels: [...rawSet].sort(),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return { months, workspaces, models };
}

function buildModelBreakdown(
  entries: Array<{
    ev: UsageEvent;
    cost: ReturnType<typeof calculateTokenCost>;
  }>,
  pricing: PricingConfig,
  grandTotalTokens: number,
  grandTotalCostUsd: number,
): ModelBreakdownItem[] {
  const familyBuckets = new Map<
    string,
    {
      metrics: MutableMetrics;
      convs: Set<string>;
      rawMap: Map<
        string,
        {
          effortTier: string | null;
          metrics: MutableMetrics;
          convs: Set<string>;
        }
      >;
    }
  >();

  for (const { ev, cost } of entries) {
    let fb = familyBuckets.get(ev.modelFamily);
    if (!fb) {
      fb = {
        metrics: createMutableMetrics(),
        convs: new Set<string>(),
        rawMap: new Map(),
      };
      familyBuckets.set(ev.modelFamily, fb);
    }
    addMetrics(
      fb.metrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    fb.convs.add(ev.conversationId);

    const rawKey = ev.rawModel ?? ev.modelFamily;
    let rb = fb.rawMap.get(rawKey);
    if (!rb) {
      rb = {
        effortTier: ev.effortTier,
        metrics: createMutableMetrics(),
        convs: new Set<string>(),
      };
      fb.rawMap.set(rawKey, rb);
    }
    addMetrics(
      rb.metrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    rb.convs.add(ev.conversationId);
  }

  const result: ModelBreakdownItem[] = [];
  for (const [modelFamily, fb] of familyBuckets.entries()) {
    const finalized = finalizeMetrics(fb.metrics);
    const resolved = resolveModelPrice(modelFamily, pricing);
    const rawModels: RawModelBreakdownItem[] = [...fb.rawMap.entries()]
      .map(([rawModel, rb]) => ({
        rawModel,
        effortTier: rb.effortTier,
        conversations: rb.convs.size,
        ...finalizeMetrics(rb.metrics),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

    result.push({
      modelFamily,
      label: getModelDisplayLabel(modelFamily, pricing),
      conversations: fb.convs.size,
      shareOfTokens:
        grandTotalTokens > 0
          ? Math.round((finalized.totalTokens / grandTotalTokens) * 10_000) /
            10_000
          : 0,
      shareOfCost:
        grandTotalCostUsd > 0
          ? Math.round((finalized.costUsd / grandTotalCostUsd) * 10_000) /
            10_000
          : 0,
      priceUsed: resolved.price,
      isFallbackPrice: resolved.isFallback,
      rawModels,
      ...finalized,
    });
  }

  result.sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);
  return result;
}

/**
 * Aggregate usage events across all dimensions (heatmap, daily/weekly/monthly series,
 * model breakdown, workspace breakdown, main vs subagent breakdown, top conversations).
 */
export function aggregateUsageReport(
  events: UsageEvent[],
  conversations: Map<string, ConversationMeta> | ConversationMeta[],
  pricing: PricingConfig,
  options?: UsageFilterOptions,
  diagnostics?: ScanDiagnostics,
): UsageReportPayload {
  const tzOffsetMinutes =
    options?.tzOffsetMinutes ?? getDefaultTzOffsetMinutes();
  const convMap = buildConversationMap(conversations);
  const facets = buildFacets(events, convMap, pricing, tzOffsetMinutes);

  const nowParts = toZonedDateParts(Date.now(), tzOffsetMinutes);
  const defaultLatestMonth =
    facets.months.length > 0
      ? facets.months[facets.months.length - 1]
      : nowParts.monthKey;
  const defaultEarliestMonth =
    facets.months.length > 0 ? facets.months[0] : nowParts.monthKey;

  let startMonth =
    options?.startMonth && MONTH_KEY_REGEX.test(options.startMonth)
      ? options.startMonth
      : undefined;
  let endMonth =
    options?.endMonth && MONTH_KEY_REGEX.test(options.endMonth)
      ? options.endMonth
      : undefined;

  if (!startMonth && !endMonth) {
    endMonth = defaultLatestMonth;
    // Cap default span to 12 months so initial heatmap stays compact
    const twelveMonthsBack = shiftMonth(endMonth, -11);
    startMonth =
      defaultEarliestMonth < twelveMonthsBack
        ? twelveMonthsBack
        : defaultEarliestMonth;
  } else if (startMonth && !endMonth) {
    endMonth = defaultLatestMonth >= startMonth ? defaultLatestMonth : startMonth;
  } else if (!startMonth && endMonth) {
    startMonth =
      defaultEarliestMonth <= endMonth ? defaultEarliestMonth : endMonth;
  }

  // Ensure startMonth <= endMonth
  if (startMonth! > endMonth!) {
    const tmp = startMonth!;
    startMonth = endMonth!;
    endMonth = tmp;
  }

  const workspaceFilter =
    options?.workspace && options.workspace !== "all"
      ? options.workspace
      : "all";
  const roleFilter: RoleFilter =
    options?.role === "main" || options?.role === "subagent"
      ? options.role
      : "all";
  const modelFilter =
    options?.model && options.model !== "all" ? options.model : "all";
  const topLimit = Math.max(1, Math.min(200, options?.topConversationsLimit ?? 25));

  // Pre-build calendar buckets so heatmap & time series have zero gaps
  const calendarDays = enumerateDaysInMonthRange(startMonth!, endMonth!);
  const monthKeys = enumerateMonths(startMonth!, endMonth!);

  const dayBuckets = new Map<
    string,
    {
      date: string;
      month: string;
      dayOfWeek: number;
      weekKey: string;
      metrics: MutableMetrics;
      convs: Set<string>;
      mainConvs: Set<string>;
      subConvs: Set<string>;
      modelCostUsd: Map<string, number>;
    }
  >();
  const weekOrder: string[] = [];
  const weekBuckets = new Map<
    string,
    {
      metrics: MutableMetrics;
      convs: Set<string>;
      modelCostUsd: Map<string, number>;
    }
  >();
  const monthBuckets = new Map<
    string,
    {
      metrics: MutableMetrics;
      convs: Set<string>;
      modelCostUsd: Map<string, number>;
    }
  >();

  for (const mk of monthKeys) {
    monthBuckets.set(mk, {
      metrics: createMutableMetrics(),
      convs: new Set<string>(),
      modelCostUsd: new Map<string, number>(),
    });
  }

  for (const d of calendarDays) {
    dayBuckets.set(d.date, {
      ...d,
      metrics: createMutableMetrics(),
      convs: new Set<string>(),
      mainConvs: new Set<string>(),
      subConvs: new Set<string>(),
      modelCostUsd: new Map<string, number>(),
    });
    if (!weekBuckets.has(d.weekKey)) {
      weekOrder.push(d.weekKey);
      weekBuckets.set(d.weekKey, {
        metrics: createMutableMetrics(),
        convs: new Set<string>(),
        modelCostUsd: new Map<string, number>(),
      });
    }
  }

  const summaryMetrics = createMutableMetrics();
  const summaryConvs = new Set<string>();
  const summaryMainConvs = new Set<string>();
  const summarySubConvs = new Set<string>();
  let firstEventAt: string | null = null;
  let lastEventAt: string | null = null;
  let firstEventMs = Number.POSITIVE_INFINITY;
  let lastEventMs = Number.NEGATIVE_INFINITY;

  const filteredWithCosts: Array<{
    ev: UsageEvent;
    cost: ReturnType<typeof calculateTokenCost>;
  }> = [];

  const workspaceBuckets = new Map<
    string,
    {
      metrics: MutableMetrics;
      convs: Set<string>;
      mainConvs: Set<string>;
      subConvs: Set<string>;
      lastActiveAt: string | null;
      lastActiveMs: number;
    }
  >();

  const mainRoleMetrics = createMutableMetrics();
  const subRoleMetrics = createMutableMetrics();
  const agentBuckets = new Map<
    string,
    {
      agentName: string;
      role: ConversationRole;
      metrics: MutableMetrics;
      convs: Set<string>;
    }
  >();

  const convBuckets = new Map<
    string,
    {
      meta: ConversationMeta;
      metrics: MutableMetrics;
      modelTokens: Map<string, number>;
      firstEventAt: string | null;
      lastEventAt: string | null;
      firstMs: number;
      lastMs: number;
    }
  >();

  for (const ev of events) {
    const zoned = toZonedDateParts(ev.timestampMs, tzOffsetMinutes);
    if (zoned.monthKey < startMonth! || zoned.monthKey > endMonth!) {
      continue;
    }

    const meta = getOrFallbackMeta(ev.conversationId, convMap);
    if (workspaceFilter !== "all" && meta.workspace !== workspaceFilter) {
      continue;
    }
    if (roleFilter !== "all" && meta.role !== roleFilter) {
      continue;
    }
    if (
      modelFilter !== "all" &&
      ev.modelFamily !== modelFilter &&
      ev.rawModel !== modelFilter
    ) {
      continue;
    }

    const resolvedPrice = resolveModelPrice(ev.billingModelFamily, pricing);
    const cost = calculateTokenCost(
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      resolvedPrice.price,
    );

    filteredWithCosts.push({ ev, cost });

    // Summary
    addMetrics(
      summaryMetrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    summaryConvs.add(ev.conversationId);
    if (meta.role === "subagent") {
      summarySubConvs.add(ev.conversationId);
    } else {
      summaryMainConvs.add(ev.conversationId);
    }

    if (ev.timestampMs < firstEventMs) {
      firstEventMs = ev.timestampMs;
      firstEventAt = ev.createdAt;
    }
    if (ev.timestampMs > lastEventMs) {
      lastEventMs = ev.timestampMs;
      lastEventAt = ev.createdAt;
    }

    // Day / Week / Month
    const db = dayBuckets.get(zoned.dateKey);
    if (db) {
      addMetrics(
        db.metrics,
        ev.inputTokens,
        ev.cacheReadTokens,
        ev.outputTokens,
        cost.inputCostUsd,
        cost.cacheReadCostUsd,
        cost.outputCostUsd,
        cost.costUsd,
        cost.cacheSavingsUsd,
      );
      db.convs.add(ev.conversationId);
      if (cost.costUsd > 0) {
        db.modelCostUsd.set(
          ev.modelFamily,
          (db.modelCostUsd.get(ev.modelFamily) ?? 0) + cost.costUsd,
        );
      }
      if (meta.role === "subagent") {
        db.subConvs.add(ev.conversationId);
      } else {
        db.mainConvs.add(ev.conversationId);
      }
    }

    const wb = weekBuckets.get(zoned.weekKey);
    if (wb) {
      addMetrics(
        wb.metrics,
        ev.inputTokens,
        ev.cacheReadTokens,
        ev.outputTokens,
        cost.inputCostUsd,
        cost.cacheReadCostUsd,
        cost.outputCostUsd,
        cost.costUsd,
        cost.cacheSavingsUsd,
      );
      wb.convs.add(ev.conversationId);
      if (cost.costUsd > 0) {
        wb.modelCostUsd.set(
          ev.modelFamily,
          (wb.modelCostUsd.get(ev.modelFamily) ?? 0) + cost.costUsd,
        );
      }
    }

    const mb = monthBuckets.get(zoned.monthKey);
    if (mb) {
      addMetrics(
        mb.metrics,
        ev.inputTokens,
        ev.cacheReadTokens,
        ev.outputTokens,
        cost.inputCostUsd,
        cost.cacheReadCostUsd,
        cost.outputCostUsd,
        cost.costUsd,
        cost.cacheSavingsUsd,
      );
      mb.convs.add(ev.conversationId);
      if (cost.costUsd > 0) {
        mb.modelCostUsd.set(
          ev.modelFamily,
          (mb.modelCostUsd.get(ev.modelFamily) ?? 0) + cost.costUsd,
        );
      }
    }

    // Workspace
    let wsb = workspaceBuckets.get(meta.workspace);
    if (!wsb) {
      wsb = {
        metrics: createMutableMetrics(),
        convs: new Set<string>(),
        mainConvs: new Set<string>(),
        subConvs: new Set<string>(),
        lastActiveAt: null,
        lastActiveMs: Number.NEGATIVE_INFINITY,
      };
      workspaceBuckets.set(meta.workspace, wsb);
    }
    addMetrics(
      wsb.metrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    wsb.convs.add(ev.conversationId);
    if (meta.role === "subagent") {
      wsb.subConvs.add(ev.conversationId);
    } else {
      wsb.mainConvs.add(ev.conversationId);
    }
    if (ev.timestampMs > wsb.lastActiveMs) {
      wsb.lastActiveMs = ev.timestampMs;
      wsb.lastActiveAt = ev.createdAt;
    }

    // Role & Agent Name
    if (meta.role === "subagent") {
      addMetrics(
        subRoleMetrics,
        ev.inputTokens,
        ev.cacheReadTokens,
        ev.outputTokens,
        cost.inputCostUsd,
        cost.cacheReadCostUsd,
        cost.outputCostUsd,
        cost.costUsd,
        cost.cacheSavingsUsd,
      );
    } else {
      addMetrics(
        mainRoleMetrics,
        ev.inputTokens,
        ev.cacheReadTokens,
        ev.outputTokens,
        cost.inputCostUsd,
        cost.cacheReadCostUsd,
        cost.outputCostUsd,
        cost.costUsd,
        cost.cacheSavingsUsd,
      );
    }

    const agentLabel =
      meta.role === "main"
        ? "Main Conversation"
        : meta.agentName.trim() || "subagent";
    const agentKey = `${meta.role}:${agentLabel}`;
    let ab = agentBuckets.get(agentKey);
    if (!ab) {
      ab = {
        agentName: agentLabel,
        role: meta.role,
        metrics: createMutableMetrics(),
        convs: new Set<string>(),
      };
      agentBuckets.set(agentKey, ab);
    }
    addMetrics(
      ab.metrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    ab.convs.add(ev.conversationId);

    // Conversation summary
    let cb = convBuckets.get(ev.conversationId);
    if (!cb) {
      cb = {
        meta,
        metrics: createMutableMetrics(),
        modelTokens: new Map<string, number>(),
        firstEventAt: null,
        lastEventAt: null,
        firstMs: Number.POSITIVE_INFINITY,
        lastMs: Number.NEGATIVE_INFINITY,
      };
      convBuckets.set(ev.conversationId, cb);
    }
    addMetrics(
      cb.metrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    cb.modelTokens.set(
      ev.modelFamily,
      (cb.modelTokens.get(ev.modelFamily) ?? 0) + ev.totalTokens,
    );
    if (ev.timestampMs < cb.firstMs) {
      cb.firstMs = ev.timestampMs;
      cb.firstEventAt = ev.createdAt;
    }
    if (ev.timestampMs > cb.lastMs) {
      cb.lastMs = ev.timestampMs;
      cb.lastEventAt = ev.createdAt;
    }
  }

  // Finalize heatmap + daily series
  const rawDayTotals = calendarDays.map((d) => {
    const b = dayBuckets.get(d.date)!;
    return (
      b.metrics.inputTokens + b.metrics.cacheReadTokens + b.metrics.outputTokens
    );
  });
  const thresholds = computeQuartileThresholds(rawDayTotals);

  const heatmap: HeatmapDayBucket[] = [];
  const daily: TimeSeriesBucket[] = [];
  let activeDays = 0;
  let peakDay: { date: string; totalTokens: number; costUsd: number } | null =
    null;

  const serializeModelCosts = (
    map: Map<string, number>,
  ): Record<string, number> | undefined => {
    if (map.size === 0) return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of map.entries()) {
      const rounded = roundUsd(v);
      if (rounded > 0) out[k] = rounded;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  for (const d of calendarDays) {
    const b = dayBuckets.get(d.date)!;
    const finalized = finalizeMetrics(b.metrics);
    if (finalized.totalTokens > 0) {
      activeDays += 1;
      if (!peakDay || finalized.totalTokens > peakDay.totalTokens) {
        peakDay = {
          date: d.date,
          totalTokens: finalized.totalTokens,
          costUsd: finalized.costUsd,
        };
      }
    }
    heatmap.push({
      date: d.date,
      month: d.month,
      dayOfWeek: d.dayOfWeek,
      conversations: b.convs.size,
      mainConversations: b.mainConvs.size,
      subagentConversations: b.subConvs.size,
      intensity: computeHeatmapIntensity(finalized.totalTokens, thresholds),
      ...finalized,
    });
    const dailyModelCosts = serializeModelCosts(b.modelCostUsd);
    daily.push({
      key: d.date,
      label: d.date,
      startDate: d.date,
      endDate: d.date,
      conversations: b.convs.size,
      ...(dailyModelCosts ? { costByModelUsd: dailyModelCosts } : {}),
      ...finalized,
    });
  }

  const weekly: TimeSeriesBucket[] = weekOrder.map((wk) => {
    const wb = weekBuckets.get(wk)!;
    const bounds = getIsoWeekDateBounds(wk);
    const modelCosts = serializeModelCosts(wb.modelCostUsd);
    return {
      key: wk,
      label: wk,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      conversations: wb.convs.size,
      ...(modelCosts ? { costByModelUsd: modelCosts } : {}),
      ...finalizeMetrics(wb.metrics),
    };
  });

  const monthly: TimeSeriesBucket[] = monthKeys.map((mk) => {
    const mb = monthBuckets.get(mk)!;
    const [y, m] = mk.split("-").map(Number);
    const lastDay = getDaysInMonth(y, m);
    const modelCosts = serializeModelCosts(mb.modelCostUsd);
    return {
      key: mk,
      label: mk,
      startDate: `${mk}-01`,
      endDate: `${mk}-${pad2(lastDay)}`,
      conversations: mb.convs.size,
      ...(modelCosts ? { costByModelUsd: modelCosts } : {}),
      ...finalizeMetrics(mb.metrics),
    };
  });

  const summaryFinal = finalizeMetrics(summaryMetrics);
  const { longestStreakDays, currentStreakDays } = computeStreaks(
    heatmap,
    nowParts.dateKey,
  );

  const summary: SummaryKPIs = {
    ...summaryFinal,
    conversations: summaryConvs.size,
    mainConversations: summaryMainConvs.size,
    subagentConversations: summarySubConvs.size,
    activeDays,
    totalDaysInRange: calendarDays.length,
    avgTokensPerActiveDay:
      activeDays > 0 ? Math.round(summaryFinal.totalTokens / activeDays) : 0,
    avgCostPerActiveDayUsd:
      activeDays > 0 ? roundUsd(summaryFinal.costUsd / activeDays) : 0,
    longestStreakDays,
    currentStreakDays,
    peakDay,
    firstEventAt,
    lastEventAt,
  };

  const byModel = buildModelBreakdown(
    filteredWithCosts,
    pricing,
    summaryFinal.totalTokens,
    summaryFinal.costUsd,
  );

  const byWorkspace: WorkspaceBreakdownItem[] = [...workspaceBuckets.entries()]
    .map(([workspace, wsb]) => {
      const fin = finalizeMetrics(wsb.metrics);
      return {
        workspace,
        conversations: wsb.convs.size,
        mainConversations: wsb.mainConvs.size,
        subagentConversations: wsb.subConvs.size,
        shareOfTokens:
          summaryFinal.totalTokens > 0
            ? Math.round((fin.totalTokens / summaryFinal.totalTokens) * 10_000) /
              10_000
            : 0,
        shareOfCost:
          summaryFinal.costUsd > 0
            ? Math.round((fin.costUsd / summaryFinal.costUsd) * 10_000) / 10_000
            : 0,
        lastActiveAt: wsb.lastActiveAt,
        ...fin,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const byAgentName: AgentRoleBreakdownItem[] = [...agentBuckets.values()]
    .map((ab) => ({
      agentName: ab.agentName,
      role: ab.role,
      conversations: ab.convs.size,
      ...finalizeMetrics(ab.metrics),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const topConversations: ConversationSummaryItem[] = [...convBuckets.values()]
    .map((cb) => {
      const sortedModels = [...cb.modelTokens.entries()].sort(
        (a, b) => b[1] - a[1],
      );
      const primaryModel = sortedModels[0]?.[0] ?? "unknown";
      return {
        conversationId: cb.meta.conversationId,
        title: cb.meta.title,
        workspace: cb.meta.workspace,
        role: cb.meta.role,
        agentName: cb.meta.agentName,
        parentConversationId: cb.meta.parentConversationId,
        nestingDepth: cb.meta.nestingDepth,
        primaryModel,
        modelsUsed: sortedModels.map(([m]) => m),
        firstEventAt: cb.firstEventAt,
        lastEventAt: cb.lastEventAt,
        ...finalizeMetrics(cb.metrics),
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
    .slice(0, topLimit);

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    tzOffsetMinutes,
    appliedFilters: {
      startMonth: startMonth!,
      endMonth: endMonth!,
      workspace: workspaceFilter,
      role: roleFilter,
      model: modelFilter,
    },
    facets,
    pricing,
    ...(diagnostics ? { diagnostics } : {}),
    summary,
    heatmap,
    daily,
    weekly,
    monthly,
    byModel,
    byWorkspace,
    byRole: {
      main: {
        conversations: summaryMainConvs.size,
        ...finalizeMetrics(mainRoleMetrics),
      },
      subagent: {
        conversations: summarySubConvs.size,
        ...finalizeMetrics(subRoleMetrics),
      },
      byAgentName,
    },
    topConversations,
  };
}

/**
 * Drill down into a single calendar day (YYYY-MM-DD in target timezone),
 * returning all conversations active on that day with per-model summaries and step-level details.
 */
export function getDayDetails(
  date: string,
  events: UsageEvent[],
  conversations: Map<string, ConversationMeta> | ConversationMeta[],
  pricing: PricingConfig,
  options?: Omit<UsageFilterOptions, "startMonth" | "endMonth" | "topConversationsLimit">,
): DayDetailPayload {
  if (!DATE_KEY_REGEX.test(date)) {
    throw new Error(`Invalid date format "${date}". Expected YYYY-MM-DD.`);
  }

  const tzOffsetMinutes =
    options?.tzOffsetMinutes ?? getDefaultTzOffsetMinutes();
  const convMap = buildConversationMap(conversations);

  const workspaceFilter =
    options?.workspace && options.workspace !== "all"
      ? options.workspace
      : "all";
  const roleFilter: RoleFilter =
    options?.role === "main" || options?.role === "subagent"
      ? options.role
      : "all";
  const modelFilter =
    options?.model && options.model !== "all" ? options.model : "all";

  const dayMetrics = createMutableMetrics();
  const allConvs = new Set<string>();
  const mainConvs = new Set<string>();
  const subConvs = new Set<string>();

  const matchedWithCosts: Array<{
    ev: UsageEvent;
    cost: ReturnType<typeof calculateTokenCost>;
  }> = [];

  const convGroups = new Map<
    string,
    {
      meta: ConversationMeta;
      metrics: MutableMetrics;
      firstEventAt: string;
      lastEventAt: string;
      firstMs: number;
      lastMs: number;
      modelMap: Map<string, { metrics: MutableMetrics; rawModels: Set<string> }>;
      steps: Array<{ ts: number; step: DayDetailStep }>;
    }
  >();

  for (const ev of events) {
    const zoned = toZonedDateParts(ev.timestampMs, tzOffsetMinutes);
    if (zoned.dateKey !== date) continue;

    const meta = getOrFallbackMeta(ev.conversationId, convMap);
    if (workspaceFilter !== "all" && meta.workspace !== workspaceFilter) {
      continue;
    }
    if (roleFilter !== "all" && meta.role !== roleFilter) {
      continue;
    }
    if (
      modelFilter !== "all" &&
      ev.modelFamily !== modelFilter &&
      ev.rawModel !== modelFilter
    ) {
      continue;
    }

    const resolvedPrice = resolveModelPrice(ev.billingModelFamily, pricing);
    const cost = calculateTokenCost(
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      resolvedPrice.price,
    );

    matchedWithCosts.push({ ev, cost });

    addMetrics(
      dayMetrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    allConvs.add(ev.conversationId);
    if (meta.role === "subagent") {
      subConvs.add(ev.conversationId);
    } else {
      mainConvs.add(ev.conversationId);
    }

    let group = convGroups.get(ev.conversationId);
    if (!group) {
      group = {
        meta,
        metrics: createMutableMetrics(),
        firstEventAt: ev.createdAt,
        lastEventAt: ev.createdAt,
        firstMs: ev.timestampMs,
        lastMs: ev.timestampMs,
        modelMap: new Map(),
        steps: [],
      };
      convGroups.set(ev.conversationId, group);
    }

    addMetrics(
      group.metrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );

    if (ev.timestampMs < group.firstMs) {
      group.firstMs = ev.timestampMs;
      group.firstEventAt = ev.createdAt;
    }
    if (ev.timestampMs > group.lastMs) {
      group.lastMs = ev.timestampMs;
      group.lastEventAt = ev.createdAt;
    }

    let mEntry = group.modelMap.get(ev.modelFamily);
    if (!mEntry) {
      mEntry = {
        metrics: createMutableMetrics(),
        rawModels: new Set<string>(),
      };
      group.modelMap.set(ev.modelFamily, mEntry);
    }
    addMetrics(
      mEntry.metrics,
      ev.inputTokens,
      ev.cacheReadTokens,
      ev.outputTokens,
      cost.inputCostUsd,
      cost.cacheReadCostUsd,
      cost.outputCostUsd,
      cost.costUsd,
      cost.cacheSavingsUsd,
    );
    if (ev.rawModel) {
      mEntry.rawModels.add(ev.rawModel);
    }

    group.steps.push({
      ts: ev.timestampMs,
      step: {
        stepIndex: ev.stepIndex,
        type: ev.type,
        createdAt: ev.createdAt,
        rawModel: ev.rawModel,
        modelFamily: ev.modelFamily,
        billingModelFamily: ev.billingModelFamily,
        effortTier: ev.effortTier,
        inputTokens: ev.inputTokens,
        cacheReadTokens: ev.cacheReadTokens,
        outputTokens: ev.outputTokens,
        totalTokens: ev.totalTokens,
        costUsd: roundUsd(cost.costUsd),
        cacheSavingsUsd: roundUsd(cost.cacheSavingsUsd),
      },
    });
  }

  const summaryFinal = finalizeMetrics(dayMetrics);
  const byModel = buildModelBreakdown(
    matchedWithCosts,
    pricing,
    summaryFinal.totalTokens,
    summaryFinal.costUsd,
  );

  const dayConversations: DayDetailConversation[] = [...convGroups.values()]
    .map((group) => {
      const models: DayDetailConversationModel[] = [...group.modelMap.entries()]
        .map(([modelFamily, mEntry]) => ({
          modelFamily,
          label: getModelDisplayLabel(modelFamily, pricing),
          rawModels: [...mEntry.rawModels].sort(),
          ...finalizeMetrics(mEntry.metrics),
        }))
        .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

      group.steps.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        return (a.step.stepIndex ?? 0) - (b.step.stepIndex ?? 0);
      });

      return {
        conversationId: group.meta.conversationId,
        title: group.meta.title,
        workspace: group.meta.workspace,
        role: group.meta.role,
        agentName: group.meta.agentName,
        parentConversationId: group.meta.parentConversationId,
        nestingDepth: group.meta.nestingDepth,
        firstEventAt: group.firstEventAt,
        lastEventAt: group.lastEventAt,
        models,
        steps: group.steps.map((s) => s.step),
        ...finalizeMetrics(group.metrics),
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  return {
    date,
    tzOffsetMinutes,
    pricing,
    summary: {
      ...summaryFinal,
      conversations: allConvs.size,
      mainConversations: mainConvs.size,
      subagentConversations: subConvs.size,
    },
    byModel,
    conversations: dayConversations,
  };
}
