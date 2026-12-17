/**
 * Shared domain types for Antigravity Usage Tracker.
 * Pure TypeScript — ZERO Node.js built-in dependencies so browser and Node share one engine.
 */

export type ConversationRole = "main" | "subagent";
export type RoleFilter = "all" | "main" | "subagent";
export type CurrencyCode = "USD" | "CNY";
export type EventType = "PLANNER_RESPONSE" | "CHECKPOINT" | (string & {});

export interface ModelPriceEntry {
  /** Human-readable display label (e.g. "Gemini 4 Neon"). */
  label: string;
  /** USD per 1,000,000 uncached input tokens. */
  input: number;
  /** USD per 1,000,000 cached input tokens. */
  cacheRead: number;
  /** USD per 1,000,000 output tokens. */
  output: number;
  /** Whether this model entry was user-defined or customized. */
  isCustom?: boolean;
}

export interface PricingConfig {
  version: number;
  currency: CurrencyCode;
  /** USD -> CNY conversion rate (default 7.2). */
  cnyRate: number;
  /** Map of normalized modelFamily key -> price entry. */
  models: Record<string, ModelPriceEntry>;
  /** Fallback price when a model cannot be matched in `models`. */
  fallbackPrice: ModelPriceEntry;
  /** ISO 8601 timestamp of last update. */
  updatedAt?: string;
}

export interface PricingPatch {
  currency?: CurrencyCode;
  cnyRate?: number;
  models?: Record<string, ModelPriceEntry>;
  fallbackPrice?: ModelPriceEntry;
}

export interface ConversationMeta {
  conversationId: string;
  title: string;
  workspaceUris: string[];
  /** Human-readable workspace name (e.g. "agy-usage-tracker" or "(No Workspace)"). */
  workspace: string;
  parentConversationId: string | null;
  nestingDepth: number;
  agentName: string;
  role: ConversationRole;
  stepCount: number;
  lastModifiedTime: string | null;
}

export interface UsageEvent {
  conversationId: string;
  stepIndex: number | null;
  type: EventType;
  /** Raw model string from transcript.jsonl (null for CHECKPOINT without model). */
  rawModel: string | null;
  /** Normalized model family key (e.g. "gemini-4-neon" or "checkpoint"). */
  modelFamily: string;
  /** Reasoning / effort suffix stripped from rawModel (e.g. "xhigh", "high", "medium", "low"). */
  effortTier: string | null;
  /**
   * Model family key used for cost calculation.
   * For CHECKPOINT events without a model, inherits the conversation's dominant model family
   * when present, otherwise falls back to "checkpoint".
   */
  billingModelFamily: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** ISO 8601 timestamp string from transcript.jsonl. */
  createdAt: string;
  /** Parsed epoch milliseconds. */
  timestampMs: number;
  /** YYYY-MM-DD in the timezone used during parsing. */
  dateKey: string;
  /** YYYY-MM in the timezone used during parsing. */
  monthKey: string;
  /** ISO week key YYYY-Www in the timezone used during parsing. */
  weekKey: string;
}

export interface TokenCostMetrics {
  events: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalInputTokens: number;
  totalTokens: number;
  /** Ratio in [0, 1]: cacheReadTokens / (inputTokens + cacheReadTokens). */
  cacheHitRate: number;
  inputCostUsd: number;
  cacheReadCostUsd: number;
  outputCostUsd: number;
  costUsd: number;
  /** Estimated USD saved vs paying full uncached input price for cacheReadTokens. */
  cacheSavingsUsd: number;
}

export interface UsageFilterOptions {
  /** Inclusive start month in YYYY-MM format. */
  startMonth?: string;
  /** Inclusive end month in YYYY-MM format. */
  endMonth?: string;
  /** Workspace display name or "all". */
  workspace?: string;
  /** "all" | "main" | "subagent". */
  role?: RoleFilter;
  /** Model family key OR rawModel string, or "all". */
  model?: string;
  /** Minutes east of UTC (e.g. +480 for UTC+8). Defaults to runtime local offset. */
  tzOffsetMinutes?: number;
  /** Maximum number of top conversations returned in the report (default 25). */
  topConversationsLimit?: number;
}

export interface HeatmapDayBucket extends TokenCostMetrics {
  date: string;
  month: string;
  /** 0 = Sunday .. 6 = Saturday. */
  dayOfWeek: number;
  conversations: number;
  mainConversations: number;
  subagentConversations: number;
  /** 0 = no activity, 1..4 = quartile intensity buckets based on totalTokens. */
  intensity: 0 | 1 | 2 | 3 | 4;
}

export interface TimeSeriesBucket extends TokenCostMetrics {
  key: string;
  label: string;
  startDate: string;
  endDate: string;
  conversations: number;
  /** Optional per-model-family cost breakdown in USD for stacked cost charts. */
  costByModelUsd?: Record<string, number>;
}

export interface RawModelBreakdownItem extends TokenCostMetrics {
  rawModel: string;
  effortTier: string | null;
  conversations: number;
}

export interface ModelBreakdownItem extends TokenCostMetrics {
  modelFamily: string;
  label: string;
  conversations: number;
  shareOfTokens: number;
  shareOfCost: number;
  priceUsed: ModelPriceEntry;
  isFallbackPrice: boolean;
  rawModels: RawModelBreakdownItem[];
}

export interface WorkspaceBreakdownItem extends TokenCostMetrics {
  workspace: string;
  conversations: number;
  mainConversations: number;
  subagentConversations: number;
  shareOfTokens: number;
  shareOfCost: number;
  lastActiveAt: string | null;
}

export interface AgentRoleBreakdownItem extends TokenCostMetrics {
  agentName: string;
  role: ConversationRole;
  conversations: number;
}

export interface RoleBreakdown {
  main: TokenCostMetrics & { conversations: number };
  subagent: TokenCostMetrics & { conversations: number };
  byAgentName: AgentRoleBreakdownItem[];
}

export interface ConversationSummaryItem extends TokenCostMetrics {
  conversationId: string;
  title: string;
  workspace: string;
  role: ConversationRole;
  agentName: string;
  parentConversationId: string | null;
  nestingDepth: number;
  primaryModel: string;
  modelsUsed: string[];
  firstEventAt: string | null;
  lastEventAt: string | null;
}

export interface SummaryKPIs extends TokenCostMetrics {
  conversations: number;
  mainConversations: number;
  subagentConversations: number;
  activeDays: number;
  totalDaysInRange: number;
  avgTokensPerActiveDay: number;
  avgCostPerActiveDayUsd: number;
  longestStreakDays: number;
  currentStreakDays: number;
  peakDay: {
    date: string;
    totalTokens: number;
    costUsd: number;
  } | null;
  firstEventAt: string | null;
  lastEventAt: string | null;
}

export interface AvailableFilterFacets {
  months: string[];
  workspaces: string[];
  models: Array<{
    modelFamily: string;
    label: string;
    rawModels: string[];
  }>;
}

export interface ScanDiagnostics {
  dataDir: string;
  scannedAt: string;
  scanDurationMs: number;
  totalBrainDirs: number;
  transcriptsParsed: number;
  malformedLinesSkipped: number;
  dbLoaded: boolean;
  dbWarning?: string;
  cached?: boolean;
}

export interface UsageReportPayload {
  schemaVersion: number;
  generatedAt: string;
  tzOffsetMinutes: number;
  appliedFilters: {
    startMonth: string;
    endMonth: string;
    workspace: string;
    role: RoleFilter;
    model: string;
  };
  facets: AvailableFilterFacets;
  pricing: PricingConfig;
  diagnostics?: ScanDiagnostics;
  summary: SummaryKPIs;
  heatmap: HeatmapDayBucket[];
  daily: TimeSeriesBucket[];
  weekly: TimeSeriesBucket[];
  monthly: TimeSeriesBucket[];
  byModel: ModelBreakdownItem[];
  byWorkspace: WorkspaceBreakdownItem[];
  byRole: RoleBreakdown;
  topConversations: ConversationSummaryItem[];
}

export interface DayDetailStep {
  stepIndex: number | null;
  type: EventType;
  createdAt: string;
  rawModel: string | null;
  modelFamily: string;
  billingModelFamily: string;
  effortTier: string | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  cacheSavingsUsd: number;
}

export interface DayDetailConversationModel extends TokenCostMetrics {
  modelFamily: string;
  label: string;
  rawModels: string[];
}

export interface DayDetailConversation extends TokenCostMetrics {
  conversationId: string;
  title: string;
  workspace: string;
  role: ConversationRole;
  agentName: string;
  parentConversationId: string | null;
  nestingDepth: number;
  firstEventAt: string;
  lastEventAt: string;
  models: DayDetailConversationModel[];
  steps: DayDetailStep[];
}

export interface DayDetailPayload {
  date: string;
  tzOffsetMinutes: number;
  pricing: PricingConfig;
  summary: TokenCostMetrics & {
    conversations: number;
    mainConversations: number;
    subagentConversations: number;
  };
  byModel: ModelBreakdownItem[];
  conversations: DayDetailConversation[];
}

export interface SnapshotBundle {
  schemaVersion: number;
  generatedAt: string;
  sourceLabel: string;
  tzOffsetMinutes: number;
  pricing: PricingConfig;
  diagnostics?: ScanDiagnostics;
  conversations: ConversationMeta[];
  events: UsageEvent[];
}
