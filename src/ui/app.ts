/**
 * Antigravity Usage Tracker — Main Frontend Application.
 *
 * Dual-mode architecture determined at build time via `__AGY_BUILD_MODE__`:
 * - "mcp-app":    SEP-1865 MCP App communicating with the local MCP server via `@modelcontextprotocol/ext-apps`.
 * - "standalone": Zero-dependency single-file HTML supporting offline SnapshotBundle,
 *                 drag-and-drop directory scanning, webkitdirectory picker, and demo dataset.
 */

import {
  aggregateUsageReport,
  getDayDetails,
  getDefaultTzOffsetMinutes,
} from "../core/aggregator.ts";
import {
  createDefaultPricingConfig,
  mergePricingConfig,
} from "../core/pricing.ts";
import type {
  ConversationMeta,
  CurrencyCode,
  DayDetailPayload,
  ModelBreakdownItem,
  PricingConfig,
  PricingPatch,
  RoleFilter,
  ScanDiagnostics,
  SnapshotBundle,
  UsageEvent,
  UsageReportPayload,
} from "../core/types.ts";
import {
  type HeatmapMetric,
  type TrendGranularity,
  type TrendMetric,
  bindHeatmapInteractions,
  bindTrendChartInteractions,
  hideTooltip,
  renderDayDrilldownHtml,
  renderHeatmapHtml,
  renderTrendChart,
} from "./charts.ts";
import {
  captureDroppedDataTransfer,
  createDemoSnapshotBundle,
  parseCapturedDrop,
  parseFileList,
} from "./drag-drop.ts";
import {
  escapeHtml,
  formatCompactNumber,
  formatFullNumber,
  formatMoney,
  formatPercent,
  formatRelativeDate,
  getCurrentMonthKey,
  getModelColor,
  shiftMonthKey,
} from "./format.ts";
import {
  type PricingModalSavePayload,
  openPricingModal,
} from "./pricing-modal.ts";
import {
  exportScreenshotBase64,
  exportScreenshotBlob,
  formatScreenshotFilename,
  renderDashboardScreenshot,
} from "./screenshot.ts";

declare const __AGY_BUILD_MODE__: "mcp-app" | "standalone";
const IS_MCP_APP = __AGY_BUILD_MODE__ === "mcp-app";

const STORAGE_KEY_PRICING = "agy-usage-tracker:pricing:v1";
const STORAGE_KEY_THEME = "agy-usage-tracker:theme:v1";
const ANTIGRAVITY_DEFAULT_PATH = "~/.gemini/antigravity";
const REPO_URL = "https://github.com/xiebaiyuan/agy-usage-tracker";
const HOMEPAGE_URL = "https://xiebaiyuan.github.io/agy-usage-tracker/";
const SECURITY_URL =
  "https://github.com/xiebaiyuan/agy-usage-tracker/blob/main/SECURITY.md";

interface FilterState {
  startMonth?: string;
  endMonth?: string;
  workspace: string;
  role: RoleFilter;
  model: string;
  dataDir?: string;
}

interface StandaloneDataset {
  sourceLabel: string;
  tzOffsetMinutes: number;
  events: UsageEvent[];
  conversations: ConversationMeta[];
  diagnostics?: ScanDiagnostics;
  isDemo?: boolean;
  isSnapshot?: boolean;
}

interface McpAppHandle {
  callServerTool: (params: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<{
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  }>;
  openLink?: (params: { url: string }) => Promise<{ isError?: boolean }>;
}

interface AppState {
  mode: "mcp-app" | "standalone";
  loading: boolean;
  loadingText: string;
  error: string | null;
  report: UsageReportPayload | null;
  filters: FilterState;
  showDataDirBar: boolean;
  heatmapMetric: HeatmapMetric;
  trendGranularity: TrendGranularity;
  trendMetric: TrendMetric;
  selectedDate: string | null;
  dayDetails: DayDetailPayload | null;
  dayDetailsLoading: boolean;
  dayDetailsError: string | null;
  expandedModels: Set<string>;
  theme: "light" | "dark";
  // Standalone local state
  dataset: StandaloneDataset | null;
  localPricing: PricingConfig;
  pathCopied: boolean;
  capturingScreenshot: boolean;
}

// --- Safe localStorage helpers (tolerate opaque / sandboxed origins) ---

function safeGetStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

function safeRemoveStorage(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore
  }
}

function loadSavedPricing(base: PricingConfig): PricingConfig {
  const raw = safeGetStorage(STORAGE_KEY_PRICING);
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw) as PricingPatch;
    if (parsed && typeof parsed === "object") {
      return mergePricingConfig(base, parsed);
    }
  } catch {
    // Ignore malformed saved pricing
  }
  return base;
}

function saveLocalPricing(config: PricingConfig): void {
  safeSetStorage(STORAGE_KEY_PRICING, JSON.stringify(config));
}

function detectInitialTheme(): "light" | "dark" {
  const saved = safeGetStorage(STORAGE_KEY_THEME);
  if (saved === "light" || saved === "dark") return saved;
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function setDocumentTheme(theme: "light" | "dark"): void {
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.style.colorScheme = theme;
}

function extractToolError(result: {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}): string {
  const scError = result.structuredContent?.error;
  if (typeof scError === "string" && scError) return scError;
  const textItem = result.content?.find((c) => typeof c.text === "string");
  if (textItem?.text) return textItem.text;
  return "工具调用失败";
}

function isUsageReportPayload(data: unknown): data is UsageReportPayload {
  return (
    !!data &&
    typeof data === "object" &&
    "summary" in data &&
    "heatmap" in data &&
    "appliedFilters" in data &&
    "pricing" in data
  );
}

// --- Main Application Controller ---

const state: AppState = {
  mode: __AGY_BUILD_MODE__,
  loading: IS_MCP_APP,
  loadingText: IS_MCP_APP ? "正在连接 Antigravity 宿主并读取本地用量…" : "",
  error: null,
  report: null,
  filters: {
    workspace: "all",
    role: "all",
    model: "all",
  },
  showDataDirBar: false,
  heatmapMetric: "totalTokens",
  trendGranularity: "daily",
  trendMetric: "tokens",
  selectedDate: null,
  dayDetails: null,
  dayDetailsLoading: false,
  dayDetailsError: null,
  expandedModels: new Set<string>(),
  theme: detectInitialTheme(),
  dataset: null,
  localPricing: loadSavedPricing(createDefaultPricingConfig()),
  pathCopied: false,
  capturingScreenshot: false,
};

let mcpApp: McpAppHandle | null = null;
let trendResizeObserver: ResizeObserver | null = null;
let lastResizeWidth = 0;
let copyFeedbackTimer: number | null = null;
let toastTimer: number | null = null;

function getTzOffset(): number {
  return state.dataset?.tzOffsetMinutes ?? getDefaultTzOffsetMinutes();
}

// --- Data Operations (Dual-Mode Adapter) ---

async function refreshReport(forceRefresh = false): Promise<void> {
  if (IS_MCP_APP) {
    if (!mcpApp) return;
    state.loading = true;
    state.loadingText = forceRefresh ? "正在重新扫描本地日志…" : "正在更新统计报表…";
    state.error = null;
    renderApp();

    try {
      const args: Record<string, unknown> = {
        tzOffsetMinutes: getTzOffset(),
        workspace: state.filters.workspace,
        role: state.filters.role,
        model: state.filters.model,
      };
      if (state.filters.startMonth) args.startMonth = state.filters.startMonth;
      if (state.filters.endMonth) args.endMonth = state.filters.endMonth;
      if (state.filters.dataDir) args.dataDir = state.filters.dataDir;
      if (forceRefresh) args.forceRefresh = true;

      const res = await mcpApp.callServerTool({
        name: "get_usage_report",
        arguments: args,
      });
      if (res.isError) {
        throw new Error(extractToolError(res));
      }
      if (!isUsageReportPayload(res.structuredContent)) {
        throw new Error("服务端返回的数据格式异常。");
      }
      state.report = res.structuredContent;
      state.filters.startMonth = res.structuredContent.appliedFilters.startMonth;
      state.filters.endMonth = res.structuredContent.appliedFilters.endMonth;
      state.filters.workspace = res.structuredContent.appliedFilters.workspace;
      state.filters.role = res.structuredContent.appliedFilters.role;
      state.filters.model = res.structuredContent.appliedFilters.model;
      state.loading = false;
      state.error = null;

      // Clear selected date if outside new month range
      if (state.selectedDate) {
        const selMonth = state.selectedDate.slice(0, 7);
        if (
          selMonth < state.report.appliedFilters.startMonth ||
          selMonth > state.report.appliedFilters.endMonth
        ) {
          state.selectedDate = null;
          state.dayDetails = null;
        }
      }
      renderApp();

      if (state.selectedDate) {
        await loadDayDetails(state.selectedDate);
      }
    } catch (err) {
      state.loading = false;
      state.error = err instanceof Error ? err.message : String(err);
      renderApp();
    }
    return;
  }

  // Standalone browser computation
  if (!state.dataset) {
    state.report = null;
    state.loading = false;
    renderApp();
    return;
  }

  state.loading = false;
  state.error = null;
  state.report = aggregateUsageReport(
    state.dataset.events,
    state.dataset.conversations,
    state.localPricing,
    {
      startMonth: state.filters.startMonth,
      endMonth: state.filters.endMonth,
      workspace: state.filters.workspace,
      role: state.filters.role,
      model: state.filters.model,
      tzOffsetMinutes: state.dataset.tzOffsetMinutes,
    },
    state.dataset.diagnostics,
  );
  state.filters.startMonth = state.report.appliedFilters.startMonth;
  state.filters.endMonth = state.report.appliedFilters.endMonth;

  if (state.selectedDate) {
    const selMonth = state.selectedDate.slice(0, 7);
    if (
      selMonth < state.report.appliedFilters.startMonth ||
      selMonth > state.report.appliedFilters.endMonth
    ) {
      state.selectedDate = null;
      state.dayDetails = null;
    } else {
      state.dayDetails = getDayDetails(
        state.selectedDate,
        state.dataset.events,
        state.dataset.conversations,
        state.localPricing,
        {
          workspace: state.filters.workspace,
          role: state.filters.role,
          model: state.filters.model,
          tzOffsetMinutes: state.dataset.tzOffsetMinutes,
        },
      );
    }
  }
  renderApp();
}

async function loadDayDetails(date: string): Promise<void> {
  state.selectedDate = date;
  state.dayDetailsError = null;

  if (IS_MCP_APP) {
    if (!mcpApp) return;
    state.dayDetailsLoading = true;
    renderApp();
    try {
      const args: Record<string, unknown> = {
        date,
        workspace: state.filters.workspace,
        role: state.filters.role,
        model: state.filters.model,
        tzOffsetMinutes: getTzOffset(),
      };
      if (state.filters.dataDir) args.dataDir = state.filters.dataDir;

      const res = await mcpApp.callServerTool({
        name: "get_day_details",
        arguments: args,
      });
      if (res.isError) {
        throw new Error(extractToolError(res));
      }
      state.dayDetails = res.structuredContent as unknown as DayDetailPayload;
      state.dayDetailsLoading = false;
      renderApp();
    } catch (err) {
      state.dayDetailsLoading = false;
      state.dayDetailsError = err instanceof Error ? err.message : String(err);
      renderApp();
    }
    return;
  }

  if (!state.dataset) return;
  try {
    state.dayDetails = getDayDetails(
      date,
      state.dataset.events,
      state.dataset.conversations,
      state.localPricing,
      {
        workspace: state.filters.workspace,
        role: state.filters.role,
        model: state.filters.model,
        tzOffsetMinutes: state.dataset.tzOffsetMinutes,
      },
    );
    state.dayDetailsLoading = false;
    state.dayDetailsError = null;
  } catch (err) {
    state.dayDetailsLoading = false;
    state.dayDetailsError = err instanceof Error ? err.message : String(err);
  }
  renderApp();
}

async function switchCurrency(currency: CurrencyCode): Promise<void> {
  if (IS_MCP_APP) {
    if (!mcpApp) return;
    try {
      const res = await mcpApp.callServerTool({
        name: "save_pricing",
        arguments: { currency },
      });
      if (res.isError) {
        throw new Error(extractToolError(res));
      }
      await refreshReport(false);
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
      renderApp();
    }
    return;
  }

  state.localPricing = mergePricingConfig(state.localPricing, { currency });
  saveLocalPricing(state.localPricing);
  await refreshReport(false);
}

async function openPricingEditor(focusModelKey?: string): Promise<void> {
  if (IS_MCP_APP) {
    if (!mcpApp) return;
    let current = state.report?.pricing ?? createDefaultPricingConfig();
    let defaults = createDefaultPricingConfig();
    try {
      const res = await mcpApp.callServerTool({
        name: "get_pricing",
        arguments: {},
      });
      if (!res.isError && res.structuredContent) {
        const sc = res.structuredContent as {
          pricing?: PricingConfig;
          defaults?: PricingConfig;
        };
        if (sc.pricing) current = sc.pricing;
        if (sc.defaults) defaults = sc.defaults;
      }
    } catch {
      // Fallback to report pricing
    }

    openPricingModal({
      current,
      defaults,
      focusModelKey,
      onSave: async (payload: PricingModalSavePayload) => {
        if (!mcpApp) return;
        // If any custom model was deleted, reset first so PricingStore drops removed keys
        if (payload.deletedKeys.length > 0) {
          const resetRes = await mcpApp.callServerTool({
            name: "reset_pricing",
            arguments: {},
          });
          if (resetRes.isError) {
            throw new Error(extractToolError(resetRes));
          }
        }
        const saveRes = await mcpApp.callServerTool({
          name: "save_pricing",
          arguments: {
            currency: payload.patch.currency,
            cnyRate: payload.patch.cnyRate,
            fallbackPrice: payload.patch.fallbackPrice,
            models: payload.fullModels,
          },
        });
        if (saveRes.isError) {
          throw new Error(extractToolError(saveRes));
        }
        await refreshReport(false);
      },
      onReset: async () => {
        if (!mcpApp) return createDefaultPricingConfig();
        const resetRes = await mcpApp.callServerTool({
          name: "reset_pricing",
          arguments: {},
        });
        if (resetRes.isError) {
          throw new Error(extractToolError(resetRes));
        }
        const fresh =
          (resetRes.structuredContent as { pricing?: PricingConfig } | undefined)
            ?.pricing ?? createDefaultPricingConfig();
        await refreshReport(false);
        return fresh;
      },
    });
    return;
  }

  // Standalone mode
  openPricingModal({
    current: state.localPricing,
    defaults: createDefaultPricingConfig(),
    focusModelKey,
    onSave: async (payload: PricingModalSavePayload) => {
      // Rebuild from defaults so deleted custom keys are cleanly removed
      const next = mergePricingConfig(createDefaultPricingConfig(), {
        currency: payload.patch.currency,
        cnyRate: payload.patch.cnyRate,
        fallbackPrice: payload.patch.fallbackPrice,
        models: payload.fullModels,
      });
      state.localPricing = next;
      saveLocalPricing(next);
      await refreshReport(false);
    },
    onReset: async () => {
      safeRemoveStorage(STORAGE_KEY_PRICING);
      state.localPricing = createDefaultPricingConfig();
      await refreshReport(false);
      return state.localPricing;
    },
  });
}

// --- Standalone Dataset Loading ---

function loadSnapshotBundle(bundle: SnapshotBundle, isDemo = false): void {
  const basePricing = bundle.pricing ?? createDefaultPricingConfig();
  state.localPricing = loadSavedPricing(basePricing);
  state.dataset = {
    sourceLabel: bundle.sourceLabel || "离线快照",
    tzOffsetMinutes: bundle.tzOffsetMinutes ?? getDefaultTzOffsetMinutes(),
    events: bundle.events ?? [],
    conversations: bundle.conversations ?? [],
    diagnostics: bundle.diagnostics,
    isDemo,
    isSnapshot: !isDemo,
  };
  state.filters = {
    workspace: "all",
    role: "all",
    model: "all",
  };
  state.selectedDate = null;
  state.dayDetails = null;
  state.expandedModels.clear();
  void refreshReport(false);
}

async function importLocalSource(
  loader: (onProgress: (msg: string) => void) => Promise<{
    events: UsageEvent[];
    conversations: ConversationMeta[];
    diagnostics: ScanDiagnostics;
    sourceLabel: string;
  }>,
): Promise<boolean> {
  state.loading = true;
  state.loadingText = "正在扫描本地目录…";
  state.error = null;
  renderApp();

  try {
    const result = await loader((msg) => {
      state.loadingText = msg;
      const statusEl = document.getElementById("agy-loading-text");
      if (statusEl) statusEl.textContent = msg;
    });

    state.dataset = {
      sourceLabel: result.sourceLabel,
      tzOffsetMinutes: getDefaultTzOffsetMinutes(),
      events: result.events,
      conversations: result.conversations,
      diagnostics: result.diagnostics,
      isDemo: false,
      isSnapshot: false,
    };
    state.filters = {
      workspace: "all",
      role: "all",
      model: "all",
    };
    state.selectedDate = null;
    state.dayDetails = null;
    state.expandedModels.clear();
    await refreshReport(false);
    return true;
  } catch (err) {
    state.loading = false;
    state.error = err instanceof Error ? err.message : String(err);
    renderApp();
    return false;
  }
}

async function copyAntigravityPath(): Promise<void> {
  let copied = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(ANTIGRAVITY_DEFAULT_PATH);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = ANTIGRAVITY_DEFAULT_PATH;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.left = "-9999px";
      textarea.style.top = "0";
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      copied = document.execCommand("copy");
      textarea.remove();
    } catch {
      copied = false;
    }
  }

  if (!copied) {
    state.error = `当前环境不支持自动剪贴板，请手动复制路径：${ANTIGRAVITY_DEFAULT_PATH}`;
    renderApp();
    return;
  }

  state.pathCopied = true;
  if (copyFeedbackTimer !== null) {
    window.clearTimeout(copyFeedbackTimer);
  }
  updateCopyButtonsUi();
  copyFeedbackTimer = window.setTimeout(() => {
    state.pathCopied = false;
    copyFeedbackTimer = null;
    updateCopyButtonsUi();
  }, 2800);
}

function updateCopyButtonsUi(): void {
  document
    .querySelectorAll<HTMLButtonElement>('[data-action="copy-path"]')
    .forEach((btn) => {
      const variant = btn.dataset.variant;
      if (state.pathCopied) {
        btn.classList.add("is-copied");
        btn.textContent =
          variant === "inline"
            ? "✓ 已复制，弹窗按 ⌘⇧G 粘贴"
            : variant === "compact"
              ? "已复制！按 ⌘⇧G 粘贴"
              : "✓ 已复制！弹窗按 ⌘⇧G 粘贴回车";
      } else {
        btn.classList.remove("is-copied");
        btn.textContent =
          variant === "compact"
            ? "复制路径"
            : `复制 ${ANTIGRAVITY_DEFAULT_PATH}`;
      }
    });
}

function showToast(
  message: string,
  kind: "success" | "error" = "success",
): void {
  let el = document.getElementById("agy-toast") as HTMLDivElement | null;
  if (!el) {
    el = document.createElement("div");
    el.id = "agy-toast";
    el.className = "agy-toast";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.remove("is-success", "is-error", "is-visible");
  el.classList.add(kind === "error" ? "is-error" : "is-success");
  // Force reflow so rapid consecutive toasts animate cleanly
  void el.offsetWidth;
  el.classList.add("is-visible");

  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    el?.classList.remove("is-visible");
    toastTimer = null;
  }, 3600);
}

function updateScreenshotButtonsUi(): void {
  document
    .querySelectorAll<HTMLButtonElement>('[data-action="save-screenshot"]')
    .forEach((btn) => {
      btn.disabled = state.capturingScreenshot;
      const label = btn.querySelector<HTMLElement>(".btn-screenshot-label");
      if (label) {
        label.textContent = state.capturingScreenshot ? "生成中…" : "截图保存";
      }
    });
}

async function handleSaveScreenshot(): Promise<void> {
  if (state.capturingScreenshot || !state.report) return;
  state.capturingScreenshot = true;
  updateScreenshotButtonsUi();

  try {
    // Allow button busy label to paint before synchronous Canvas 2D drawing
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 16);
      }
    });

    const canvas = renderDashboardScreenshot({
      report: state.report,
      theme: state.theme,
      heatmapMetric: state.heatmapMetric,
      trendGranularity: state.trendGranularity,
      trendMetric: state.trendMetric,
    });
    const filename = formatScreenshotFilename();

    if (IS_MCP_APP) {
      if (!mcpApp) {
        throw new Error("未连接到 MCP App 宿主，无法保存截图。");
      }
      const pngBase64 = exportScreenshotBase64(canvas);
      const res = await mcpApp.callServerTool({
        name: "save_screenshot",
        arguments: { pngBase64, filename },
      });
      if (res.isError) {
        throw new Error(extractToolError(res));
      }
      const savedName =
        typeof res.structuredContent?.filename === "string"
          ? res.structuredContent.filename
          : filename;
      showToast(`已保存截图至 ~/Downloads/${savedName}`, "success");
      return;
    }

    // Standalone mode: download PNG via Blob URL with DataURL fallback
    try {
      const blob = await exportScreenshotBlob(canvas);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      showToast(`已下载截图 ${filename}`, "success");
    } catch {
      const dataUrl = canvas.toDataURL("image/png");
      window.open(dataUrl, "_blank", "noopener");
      showToast(`已生成截图 ${filename}（已在新标签打开）`, "success");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showToast(`截图保存失败：${msg}`, "error");
  } finally {
    state.capturingScreenshot = false;
    updateScreenshotButtonsUi();
  }
}

// --- Quick Range Helpers ---

type RangePreset = "this-month" | "3m" | "6m" | "12m" | "all";

function getAnchorMonth(report: UsageReportPayload): string {
  const months = report.facets.months;
  if (months.length > 0) return months[months.length - 1];
  return getCurrentMonthKey(report.tzOffsetMinutes);
}

function getActivePreset(report: UsageReportPayload): RangePreset | null {
  const { startMonth, endMonth } = report.appliedFilters;
  const months = report.facets.months;
  const anchor = getAnchorMonth(report);
  const earliest = months.length > 0 ? months[0] : anchor;

  if (startMonth === anchor && endMonth === anchor) return "this-month";
  if (endMonth === anchor && startMonth === shiftMonthKey(anchor, -2)) return "3m";
  if (endMonth === anchor && startMonth === shiftMonthKey(anchor, -5)) return "6m";
  if (endMonth === anchor && startMonth === shiftMonthKey(anchor, -11)) return "12m";
  if (startMonth === earliest && endMonth === anchor) return "all";
  return null;
}

function applyRangePreset(preset: RangePreset): void {
  const report = state.report;
  if (!report) return;
  const anchor = getAnchorMonth(report);
  const earliest =
    report.facets.months.length > 0 ? report.facets.months[0] : anchor;

  if (preset === "this-month") {
    state.filters.startMonth = anchor;
    state.filters.endMonth = anchor;
  } else if (preset === "3m") {
    state.filters.startMonth = shiftMonthKey(anchor, -2);
    state.filters.endMonth = anchor;
  } else if (preset === "6m") {
    state.filters.startMonth = shiftMonthKey(anchor, -5);
    state.filters.endMonth = anchor;
  } else if (preset === "12m") {
    state.filters.startMonth = shiftMonthKey(anchor, -11);
    state.filters.endMonth = anchor;
  } else {
    state.filters.startMonth = earliest;
    state.filters.endMonth = anchor;
  }
  void refreshReport(false);
}

// --- Rendering Helpers ---

const BRAND_SVG = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 6-7"/><circle cx="20" cy="7" r="1.5" fill="currentColor"/></svg>`;
const FOLDER_SVG = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`;
const CAMERA_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>`;
const LOCAL_LOCK_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
const SHIELD_CHECK_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`;
const CODE_AUDIT_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
const GITHUB_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5a12 12 0 0 0-3.79 23.39c.6.11.82-.26.82-.58v-2.03c-3.34.73-4.04-1.61-4.04-1.61-.55-1.38-1.33-1.75-1.33-1.75-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.49.99.11-.78.42-1.3.76-1.6-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.13-.3-.54-1.52.12-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.66.25 2.88.12 3.18.77.84 1.24 1.91 1.24 3.22 0 4.61-2.81 5.62-5.49 5.92.43.37.82 1.1.82 2.22v3.29c0 .32.22.7.82.58A12 12 0 0 0 12 .5Z"/></svg>`;

async function openExternalUrl(url: string): Promise<void> {
  if (IS_MCP_APP) {
    if (mcpApp?.openLink) {
      try {
        const res = await mcpApp.openLink({ url });
        if (res?.isError) {
          showToast(`宿主未允许打开外链：${url}`, "error");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`打开外链失败：${msg}`, "error");
      }
      return;
    }
    showToast(`当前宿主不支持直接打开外链，请访问：${url}`, "error");
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function renderExternalLink(
  url: string,
  labelHtml: string,
  className: string,
  title?: string,
): string {
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  return `<a class="${className}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" data-external-url="${escapeHtml(url)}"${titleAttr}>${labelHtml}</a>`;
}

function renderTrustFooter(): string {
  return `
    <section class="trust-footer" aria-label="隐私与合规透明声明">
      <div class="trust-footer-head">
        <div class="trust-eyebrow">
          <span class="trust-status-dot" aria-hidden="true"></span>
          <span>纯本地 · 零服务器 · 合规可审计</span>
        </div>
        <div class="trust-head-links">
          ${renderExternalLink(
            REPO_URL,
            `${GITHUB_SVG}<span>github.com/xiebaiyuan/agy-usage-tracker</span>`,
            "trust-pill-link mono",
            "在 GitHub 查看完整开源代码",
          )}
          ${renderExternalLink(
            SECURITY_URL,
            `<span>SECURITY.md</span>`,
            "trust-pill-link mono",
            "查看隐私架构与合规边界审计说明",
          )}
          ${renderExternalLink(
            HOMEPAGE_URL,
            `<span>在线版</span>`,
            "trust-pill-link",
            "访问 GitHub Pages 零安装在线版",
          )}
        </div>
      </div>

      <div class="trust-grid">
        <div class="trust-card">
          <div class="trust-card-head">
            <span class="trust-icon">${LOCAL_LOCK_SVG}</span>
            <h3 class="trust-card-title">100% 本地运行 · 无后台服务器</h3>
          </div>
          <p class="trust-card-desc">
            所有日志解析、统计与计费均在本机 / 浏览器内存中完成，无任何后端服务器、不上传任何数据、无遥测，可断网使用。
          </p>
        </div>

        <div class="trust-card">
          <div class="trust-card-head">
            <span class="trust-icon">${SHIELD_CHECK_SVG}</span>
            <h3 class="trust-card-title">符合 Google Antigravity 服务条款边界</h3>
          </div>
          <p class="trust-card-desc">
            仅只读解析本机已落盘的对话日志，绝不读取/复用 OAuth 凭据、不调用未公开内部 RPC/API、不伪造官方请求或定时唤醒刷额度，从机制上避免因第三方 OAuth 代理或违规接口引发的账号风控/封号。
          </p>
        </div>

        <div class="trust-card">
          <div class="trust-card-head">
            <span class="trust-icon">${CODE_AUDIT_SVG}</span>
            <h3 class="trust-card-title">完全开源 · 欢迎逐行审计</h3>
          </div>
          <p class="trust-card-desc">
            MIT 协议完全开源，严格遵守 <code>default-src 'none'</code> 零外链策略；欢迎查阅
            ${renderExternalLink(REPO_URL, "github.com/xiebaiyuan/agy-usage-tracker", "trust-inline-link mono")}
            与
            ${renderExternalLink(SECURITY_URL, "SECURITY.md", "trust-inline-link mono")}
            逐行核验。
          </p>
        </div>
      </div>

      <div class="trust-disclaimer">
        <span>独立开源本地只读分析工具，与 Google 无隶属关系。</span>
        <span class="mono">MIT License · Zero Server · Read-Only</span>
      </div>
    </section>
  `;
}

function renderTopbar(report: UsageReportPayload | null): string {
  if (!IS_MCP_APP && !report) {
    return `
      <header class="topbar topbar-minimal">
        <div class="topbar-left">
          <div class="brand-mark">${BRAND_SVG}</div>
          <h1 class="topbar-title">Antigravity Usage Tracker</h1>
        </div>
        <div class="topbar-actions">
          ${renderExternalLink(
            REPO_URL,
            `${GITHUB_SVG}<span>GitHub</span>`,
            "btn btn-ghost btn-compact",
            "在 GitHub 查看完整开源代码",
          )}
          <button type="button" class="btn btn-ghost btn-compact" data-action="toggle-theme" title="切换浅色 / 深色主题">${state.theme === "dark" ? "☀ 浅色" : "☾ 深色"}</button>
        </div>
      </header>
    `;
  }

  const modeBadge = IS_MCP_APP
    ? '<span class="badge badge-accent">MCP App · 本地只读</span>'
    : state.dataset?.isDemo
      ? '<span class="badge badge-warn">示例数据模式</span>'
      : state.dataset?.isSnapshot
        ? '<span class="badge badge-accent">离线快照</span>'
        : state.dataset
          ? '<span class="badge badge-accent">本地目录导入</span>'
          : '<span class="badge badge-muted">独立模式</span>';

  let statusLine = "100% 本地统计，不上传任何会话内容";
  if (report) {
    const diag = report.diagnostics;
    const parts: string[] = [];
    if (diag) {
      parts.push(`${formatFullNumber(diag.transcriptsParsed)} 个会话`);
      parts.push(diag.dbLoaded ? "DB 元数据已关联" : "日志推断元数据");
      if (diag.scanDurationMs > 0 && !state.dataset?.isDemo) {
        parts.push(`扫描 ${diag.scanDurationMs}ms`);
      }
    } else {
      parts.push(`${formatFullNumber(report.summary.conversations)} 个会话`);
    }
    if (!IS_MCP_APP && state.dataset?.sourceLabel) {
      parts.push(state.dataset.sourceLabel);
    } else if (IS_MCP_APP && state.filters.dataDir) {
      parts.push(`目录: ${state.filters.dataDir}`);
    }
    statusLine = parts.join(" · ");
  }

  const currency = report?.pricing.currency ?? state.localPricing.currency;
  const currencySwitch = report
    ? `
      <div class="segmented" role="group" aria-label="币种切换">
        <button type="button" class="seg-btn ${currency === "USD" ? "is-active" : ""}" data-action="currency" data-value="USD">USD $</button>
        <button type="button" class="seg-btn ${currency === "CNY" ? "is-active" : ""}" data-action="currency" data-value="CNY">CNY ¥</button>
      </div>
    `
    : "";

  const screenshotBtn = report
    ? `<button type="button" class="btn btn-screenshot" data-action="save-screenshot" ${state.capturingScreenshot ? "disabled" : ""} title="将当前视图导出为高清 2x PNG 长图">${CAMERA_SVG}<span class="btn-screenshot-label">${state.capturingScreenshot ? "生成中…" : "截图保存"}</span></button>`
    : "";

  const pricingBtn = `
    <button type="button" class="btn" data-action="open-pricing">价格表设置</button>
  `;

  // Standalone topbar navigation: always allow switching folder inside dashboard;
  // in demo or local-import modes, also provide a compact return-to-onboarding button.
  const isSnapshotMode = !IS_MCP_APP && state.dataset?.isSnapshot === true;
  const standaloneNavBtns =
    !IS_MCP_APP && report
      ? `
      <label for="agy-folder-input" class="btn btn-compact" role="button" tabindex="0" data-action="pick-folder" title="支持直接拖入或本地选择 ~/.gemini/antigravity 或 brain/ 目录切换数据">切换目录</label>
      ${
        !isSnapshotMode
          ? '<button type="button" class="btn btn-compact btn-ghost" data-action="back-onboarding" title="返回首页引导页，重新选择本地目录或查看说明">返回首页</button>'
          : ""
      }
    `
      : "";

  const modeActions = IS_MCP_APP
    ? `
      <button type="button" class="btn" data-action="toggle-datadir" title="切换自定义 Antigravity 数据目录">数据目录</button>
      <button type="button" class="btn" data-action="refresh" ${state.loading ? "disabled" : ""}>刷新</button>
    `
    : `
      ${standaloneNavBtns}
      <button type="button" class="btn" data-action="toggle-theme" title="切换浅色 / 深色主题">${state.theme === "dark" ? "☀ 浅色" : "☾ 深色"}</button>
    `;

  return `
    <header class="topbar">
      <div class="topbar-left">
        <div class="brand-mark">${BRAND_SVG}</div>
        <div class="topbar-title-group">
          <div class="topbar-title-row">
            <h1 class="topbar-title">Antigravity Usage Tracker</h1>
            ${modeBadge}
          </div>
          <div class="topbar-meta">${escapeHtml(statusLine)}</div>
        </div>
      </div>
      <div class="topbar-actions">
        ${screenshotBtn}
        ${currencySwitch}
        ${pricingBtn}
        ${modeActions}
      </div>
    </header>
  `;
}

function renderDataDirBar(): string {
  if (!IS_MCP_APP || !state.showDataDirBar) return "";
  return `
    <div class="datadir-bar">
      <span class="filter-label">数据目录</span>
      <input
        id="agy-datadir-input"
        class="ctrl-input mono"
        type="text"
        value="${escapeHtml(state.filters.dataDir ?? "")}"
        placeholder="留空默认 ~/.gemini/antigravity，或输入自定义路径"
      />
      <button type="button" class="btn btn-primary" data-action="apply-datadir">应用并扫描</button>
      ${
        state.filters.dataDir
          ? '<button type="button" class="btn btn-ghost" data-action="clear-datadir">恢复默认</button>'
          : ""
      }
      <button type="button" class="btn-close" data-action="toggle-datadir" aria-label="收起">✕</button>
    </div>
  `;
}

function renderOnboarding(): string {
  const copyBtnText = state.pathCopied
    ? "✓ 已复制，弹窗按 ⌘⇧G 粘贴"
    : `复制 ${ANTIGRAVITY_DEFAULT_PATH}`;

  return `
    <div class="app-shell app-shell-onboarding">
      ${renderTopbar(null)}
      <main class="onboarding-stage">
        ${state.error ? `<div class="alert-error onboarding-error">${escapeHtml(state.error)}</div>` : ""}
        <section class="onboarding-shell" aria-label="选择本地 Antigravity 目录">
          <div class="dropzone-card" id="agy-onboarding-dropzone">
            <div class="dropzone-icon">
              ${FOLDER_SVG}
            </div>
            <h2 class="dropzone-title">本地分析 Antigravity 用量与费用</h2>
            <p class="dropzone-desc">
              拖入 <code>${ANTIGRAVITY_DEFAULT_PATH}</code> 文件夹，或直接选择目录
            </p>
            <div class="dropzone-actions">
              <label for="agy-folder-input" class="btn btn-primary btn-onboarding" role="button" tabindex="0" data-action="pick-folder">选择 antigravity 目录</label>
              <button type="button" class="btn btn-secondary btn-onboarding" data-action="load-demo">查看示例</button>
            </div>
            <div class="dropzone-aux-links">
              <button type="button" class="aux-text-btn ${state.pathCopied ? "is-copied" : ""}" data-action="copy-path" data-variant="inline">${escapeHtml(copyBtnText)}</button>
              <span class="aux-dot" aria-hidden="true">·</span>
              <label for="agy-file-input" class="aux-text-btn" role="button" tabindex="0" data-action="pick-file">读取单个 JSONL</label>
            </div>
            <p class="dropzone-footnote">
              系统弹窗若显示「上传」为浏览器固定文案，全程零网络发送，可断网验证。
            </p>
          </div>
        </section>

        <footer class="onboarding-trust-strip" aria-label="隐私与合规说明">
          <div class="onboarding-trust-items">
            <span class="onboarding-trust-item">${LOCAL_LOCK_SVG}<span>纯本地运行 · 无后台服务器</span></span>
            <span class="onboarding-trust-sep" aria-hidden="true">·</span>
            <span class="onboarding-trust-item">${SHIELD_CHECK_SVG}<span>不碰 OAuth 与内部接口 · 符合 Google 条款</span></span>
            <span class="onboarding-trust-sep" aria-hidden="true">·</span>
            <span class="onboarding-trust-item">
              ${CODE_AUDIT_SVG}
              <span>开源可审计</span>
              ${renderExternalLink(REPO_URL, "github.com/xiebaiyuan/agy-usage-tracker", "onboarding-trust-link mono", "在 GitHub 查看完整开源代码")}
              ${renderExternalLink(SECURITY_URL, "SECURITY.md", "onboarding-trust-link mono", "查看隐私架构与合规边界审计说明")}
            </span>
          </div>
          <div class="onboarding-trust-note">独立开源只读工具，与 Google 无隶属关系</div>
        </footer>
      </main>
    </div>
  `;
}

function renderFilterBar(report: UsageReportPayload): string {
  const { startMonth, endMonth, workspace, role, model } = report.appliedFilters;
  const activePreset = getActivePreset(report);
  const presets: Array<{ id: RangePreset; label: string }> = [
    { id: "this-month", label: "本月" },
    { id: "3m", label: "近3月" },
    { id: "6m", label: "近6月" },
    { id: "12m", label: "近12月" },
    { id: "all", label: "全部" },
  ];

  const workspaceOptions = [
    `<option value="all" ${workspace === "all" ? "selected" : ""}>全部工作区 (${report.facets.workspaces.length})</option>`,
    ...report.facets.workspaces.map(
      (ws) =>
        `<option value="${escapeHtml(ws)}" ${workspace === ws ? "selected" : ""}>${escapeHtml(ws)}</option>`,
    ),
  ].join("");

  const modelOptions = [
    `<option value="all" ${model === "all" ? "selected" : ""}>全部模型 (${report.facets.models.length})</option>`,
    ...report.facets.models.map(
      (m) =>
        `<option value="${escapeHtml(m.modelFamily)}" ${model === m.modelFamily ? "selected" : ""}>${escapeHtml(m.label)}</option>`,
    ),
  ].join("");

  const hasDimensionFilter =
    workspace !== "all" || role !== "all" || model !== "all";

  return `
    <section class="filter-bar" aria-label="统计筛选">
      <div class="filter-group">
        <div class="segmented" role="group" aria-label="快捷时间区间">
          ${presets
            .map(
              (p) =>
                `<button type="button" class="seg-btn ${activePreset === p.id ? "is-active" : ""}" data-action="preset" data-value="${p.id}">${p.label}</button>`,
            )
            .join("")}
        </div>
        <div class="month-range">
          <input
            id="filter-start-month"
            class="ctrl-input month-input mono"
            type="month"
            value="${escapeHtml(startMonth)}"
            aria-label="起始月份"
          />
          <span class="text-tertiary">–</span>
          <input
            id="filter-end-month"
            class="ctrl-input month-input mono"
            type="month"
            value="${escapeHtml(endMonth)}"
            aria-label="结束月份"
          />
        </div>
      </div>

      <div class="filter-group">
        <select id="filter-workspace" class="ctrl-select filter-select" aria-label="工作区筛选">
          ${workspaceOptions}
        </select>

        <div class="segmented" role="group" aria-label="会话角色筛选">
          <button type="button" class="seg-btn ${role === "all" ? "is-active" : ""}" data-action="role" data-value="all">全部</button>
          <button type="button" class="seg-btn ${role === "main" ? "is-active" : ""}" data-action="role" data-value="main">主会话</button>
          <button type="button" class="seg-btn ${role === "subagent" ? "is-active" : ""}" data-action="role" data-value="subagent">子代理</button>
        </div>

        <select id="filter-model" class="ctrl-select filter-select" aria-label="模型筛选">
          ${modelOptions}
        </select>

        ${
          hasDimensionFilter
            ? '<button type="button" class="btn btn-sm btn-ghost" data-action="reset-filters">重置筛选</button>'
            : ""
        }
      </div>
    </section>
  `;
}

function renderKpiCards(report: UsageReportPayload): string {
  const { summary, pricing } = report;
  const altCurrency: CurrencyCode = pricing.currency === "USD" ? "CNY" : "USD";
  const withoutCacheUsd = summary.costUsd + summary.cacheSavingsUsd;
  const savedPct =
    withoutCacheUsd > 0 ? summary.cacheSavingsUsd / withoutCacheUsd : 0;

  const mainConvRatio =
    summary.conversations > 0
      ? (summary.mainConversations / summary.conversations) * 100
      : 0;
  const subConvRatio =
    summary.conversations > 0
      ? (summary.subagentConversations / summary.conversations) * 100
      : 0;

  return `
    <section class="kpi-grid" aria-label="核心指标">
      <div class="kpi-card kpi-card-featured">
        <div class="kpi-label">
          <span class="kpi-eyebrow">估算费用</span>
          <span class="badge badge-outline mono">${escapeHtml(pricing.currency)}</span>
        </div>
        <div class="kpi-value mono">${escapeHtml(formatMoney(summary.costUsd, pricing))}</div>
        <div class="kpi-sub mono">
          ≈ ${escapeHtml(formatMoney(summary.costUsd, pricing, altCurrency))} · 日均 ${escapeHtml(formatMoney(summary.avgCostPerActiveDayUsd, pricing))}
        </div>
      </div>

      <div class="kpi-card kpi-card-savings">
        <div class="kpi-label">
          <span class="kpi-eyebrow">缓存节省金额</span>
          <span class="badge badge-sub mono">-${escapeHtml(formatPercent(savedPct, 0))}</span>
        </div>
        <div class="kpi-value mono is-positive">${escapeHtml(formatMoney(summary.cacheSavingsUsd, pricing))}</div>
        <div class="kpi-sub mono">
          无缓存原价 ${escapeHtml(formatMoney(withoutCacheUsd, pricing))}
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span class="kpi-eyebrow">总 Tokens</span>
          <span class="mono text-tertiary">${formatFullNumber(summary.events)} 步</span>
        </div>
        <div class="kpi-value mono" title="${formatFullNumber(summary.totalTokens)} Tokens">${escapeHtml(formatCompactNumber(summary.totalTokens))}</div>
        <div class="kpi-breakdown mono">
          <span class="dot-label"><span class="color-dot" style="background:#3B82F6"></span>入 ${formatCompactNumber(summary.inputTokens)}</span>
          <span class="dot-label"><span class="color-dot" style="background:#10B981"></span>缓 ${formatCompactNumber(summary.cacheReadTokens)}</span>
          <span class="dot-label"><span class="color-dot" style="background:#F59E0B"></span>出 ${formatCompactNumber(summary.outputTokens)}</span>
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span class="kpi-eyebrow">缓存命中率</span>
          <span class="mono text-tertiary">占总输入</span>
        </div>
        <div class="kpi-value mono">${escapeHtml(formatPercent(summary.cacheHitRate))}</div>
        <div class="progress-track progress-track-bezel" aria-hidden="true">
          <div class="progress-fill" style="width:${(summary.cacheHitRate * 100).toFixed(1)}%"></div>
        </div>
        <div class="kpi-sub mono">
          ${formatCompactNumber(summary.cacheReadTokens)} / ${formatCompactNumber(summary.totalInputTokens)} 输入 tok
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span class="kpi-eyebrow">活跃与会话</span>
          <span class="mono text-tertiary">${summary.activeDays}/${summary.totalDaysInRange} 天</span>
        </div>
        <div class="kpi-value mono">${formatFullNumber(summary.conversations)} <span class="kpi-unit">会话</span></div>
        <div class="kpi-mini-ratio" aria-hidden="true">
          <div class="role-seg-main" style="width:${mainConvRatio.toFixed(1)}%"></div>
          <div class="role-seg-sub" style="width:${subConvRatio.toFixed(1)}%"></div>
        </div>
        <div class="kpi-sub mono">
          主 ${summary.mainConversations} · 子 ${summary.subagentConversations}${summary.longestStreakDays > 0 ? ` · 连击 ${summary.longestStreakDays} 天` : ""}
        </div>
      </div>
    </section>
  `;
}

function renderModelTable(report: UsageReportPayload): string {
  const { byModel, pricing } = report;
  if (byModel.length === 0) {
    return `
      <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <h2 class="panel-title">模型消耗与缓存明细</h2>
          </div>
        </div>
        <div class="empty-inline">当前筛选条件下暂无模型消耗记录。</div>
      </section>
    `;
  }

  const rowsHtml = byModel
    .map((m: ModelBreakdownItem, idx: number) => {
      const hasMultipleRaw =
        m.rawModels.length > 1 ||
        (m.rawModels.length === 1 && m.rawModels[0].rawModel !== m.modelFamily);
      const isExpanded = state.expandedModels.has(m.modelFamily);
      const color = getModelColor(m.modelFamily, idx);
      const sharePct = Math.round(m.shareOfCost * 1000) / 10;

      const fallbackTag = m.isFallbackPrice
        ? `<span class="badge badge-warn">估算兜底价</span>
           <button type="button" class="btn-link" data-action="price-model" data-model="${escapeHtml(m.modelFamily)}">为它定价</button>`
        : "";

      const mainRow = `
        <tr class="${hasMultipleRaw ? "model-row-toggle" : ""}" ${hasMultipleRaw ? `data-action="toggle-model" data-model="${escapeHtml(m.modelFamily)}"` : ""}>
          <td>
            <div class="key-wrap">
              ${
                hasMultipleRaw
                  ? `<span class="expand-caret ${isExpanded ? "is-open" : ""}">▸</span>`
                  : '<span class="expand-caret"></span>'
              }
              <span class="color-dot" style="background:${color}"></span>
              <span class="strong">${escapeHtml(m.label)}</span>
              ${
                hasMultipleRaw
                  ? `<span class="badge badge-outline mono">${m.rawModels.length} 档位</span>`
                  : ""
              }
              ${fallbackTag}
            </div>
          </td>
          <td class="num mono">${formatFullNumber(m.events)}</td>
          <td class="num mono">${formatCompactNumber(m.inputTokens)}</td>
          <td class="num mono">${formatCompactNumber(m.cacheReadTokens)}</td>
          <td class="num mono">${formatCompactNumber(m.outputTokens)}</td>
          <td class="num">
            <div class="inline-bar-cell">
              <div class="mini-bar-track"><div class="mini-bar-fill" style="width:${(m.cacheHitRate * 100).toFixed(1)}%;background:var(--positive)"></div></div>
              <span class="mono">${formatPercent(m.cacheHitRate)}</span>
            </div>
          </td>
          <td class="num mono strong">${escapeHtml(formatMoney(m.costUsd, pricing))}</td>
          <td class="num mono text-positive">${escapeHtml(formatMoney(m.cacheSavingsUsd, pricing))}</td>
          <td class="num">
            <div class="inline-bar-cell">
              <div class="mini-bar-track"><div class="mini-bar-fill" style="width:${Math.min(100, sharePct)}%;background:${color}"></div></div>
              <span class="mono">${sharePct.toFixed(1)}%</span>
            </div>
          </td>
        </tr>
      `;

      const rawRows =
        hasMultipleRaw && isExpanded
          ? m.rawModels
              .map(
                (rm) => `
            <tr class="raw-model-row">
              <td class="raw-model-indent">
                <span class="mono">${escapeHtml(rm.rawModel)}</span>
                ${
                  rm.effortTier
                    ? `<span class="badge badge-outline mono" style="margin-left:6px">${escapeHtml(rm.effortTier)}</span>`
                    : ""
                }
              </td>
              <td class="num mono">${formatFullNumber(rm.events)}</td>
              <td class="num mono">${formatCompactNumber(rm.inputTokens)}</td>
              <td class="num mono">${formatCompactNumber(rm.cacheReadTokens)}</td>
              <td class="num mono">${formatCompactNumber(rm.outputTokens)}</td>
              <td class="num mono">${formatPercent(rm.cacheHitRate)}</td>
              <td class="num mono">${escapeHtml(formatMoney(rm.costUsd, pricing))}</td>
              <td class="num mono text-positive">${escapeHtml(formatMoney(rm.cacheSavingsUsd, pricing))}</td>
              <td class="num mono text-tertiary">${rm.conversations} 会话</td>
            </tr>
          `,
              )
              .join("")
          : "";

      return mainRow + rawRows;
    })
    .join("");

  return `
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <h2 class="panel-title">模型消耗与缓存明细</h2>
          <p class="panel-subtitle">按模型族聚合；点击带「档位」徽章的行可展开原始推理档位明细（如 xhigh / high / medium）</p>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>模型族</th>
              <th class="num">步数</th>
              <th class="num">新增输入</th>
              <th class="num">缓存读取</th>
              <th class="num">输出</th>
              <th class="num">缓存命中率</th>
              <th class="num">估算费用</th>
              <th class="num">缓存节省</th>
              <th class="num">费用占比</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </section>
  `;
}

function renderWorkspaceAndRolePanels(report: UsageReportPayload): string {
  const { byWorkspace, byRole, pricing, appliedFilters } = report;
  const maxWsCost = Math.max(...byWorkspace.map((w) => w.costUsd), 0.0001);

  const wsListHtml =
    byWorkspace.length === 0
      ? '<div class="empty-inline">暂无工作区数据。</div>'
      : byWorkspace
          .slice(0, 12)
          .map((w) => {
            const pct = Math.max(2, Math.round((w.costUsd / maxWsCost) * 100));
            const isSelected = appliedFilters.workspace === w.workspace;
            return `
              <button type="button" class="ws-item ${isSelected ? "is-selected" : ""}" data-action="filter-workspace" data-workspace="${escapeHtml(w.workspace)}" title="点击筛选工作区 ${escapeHtml(w.workspace)}">
                <div class="ws-item-top">
                  <span class="ws-name">${escapeHtml(w.workspace)}</span>
                  <span class="mono strong">${escapeHtml(formatMoney(w.costUsd, pricing))}</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill progress-fill-accent" style="width:${pct}%"></div>
                </div>
                <div class="ws-meta mono">
                  <span>${w.conversations} 会话（主 ${w.mainConversations} · 子 ${w.subagentConversations}）</span>
                  <span>${formatCompactNumber(w.totalTokens)} tok · 命中 ${formatPercent(w.cacheHitRate)}</span>
                </div>
              </button>
            `;
          })
          .join("");

  const totalRoleTokens = byRole.main.totalTokens + byRole.subagent.totalTokens;
  const mainRatio =
    totalRoleTokens > 0 ? byRole.main.totalTokens / totalRoleTokens : 0;
  const subRatio =
    totalRoleTokens > 0 ? byRole.subagent.totalTokens / totalRoleTokens : 0;

  const agentRowsHtml =
    byRole.byAgentName.length === 0
      ? '<div class="empty-inline">暂无角色分布数据。</div>'
      : byRole.byAgentName
          .slice(0, 10)
          .map(
            (a) => `
          <div class="agent-row">
            <div class="agent-row-left">
              <span class="badge ${a.role === "subagent" ? "badge-sub" : "badge-main"}">${a.role === "subagent" ? "子代理" : "主会话"}</span>
              <span class="agent-name mono" title="${escapeHtml(a.agentName)}">${escapeHtml(a.agentName)}</span>
            </div>
            <div class="agent-row-right mono">
              <span>${a.conversations} 会话</span>
              <span>${formatCompactNumber(a.totalTokens)}</span>
              <strong style="color:var(--text-main)">${escapeHtml(formatMoney(a.costUsd, pricing))}</strong>
            </div>
          </div>
        `,
          )
          .join("");

  return `
    <section class="split-grid">
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <h2 class="panel-title">工作区 / 项目排行</h2>
            <p class="panel-subtitle">点击任意项目可直接筛选该工作区（再次点击取消）</p>
          </div>
          ${
            appliedFilters.workspace !== "all"
              ? '<button type="button" class="btn-link" data-action="filter-workspace" data-workspace="all">查看全部</button>'
              : ""
          }
        </div>
        <div class="bar-list">${wsListHtml}</div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <h2 class="panel-title">主会话 vs 子代理分布</h2>
            <p class="panel-subtitle">对比主对话与委派子代理（Agent）的消耗与费用占比</p>
          </div>
        </div>

        <div class="role-ratio-bar" aria-label="主会话与子代理 Token 占比">
          <div class="role-seg-main" style="width:${(mainRatio * 100).toFixed(1)}%" title="主会话 ${formatPercent(mainRatio)}"></div>
          <div class="role-seg-sub" style="width:${(subRatio * 100).toFixed(1)}%" title="子代理 ${formatPercent(subRatio)}"></div>
        </div>

        <div class="role-cards-grid">
          <div class="role-stat-card">
            <div class="role-stat-head">
              <span class="dot-label"><span class="color-dot" style="background:#3B82F6"></span>主会话</span>
              <span class="mono text-tertiary">${formatPercent(mainRatio)}</span>
            </div>
            <div class="role-stat-val mono">${escapeHtml(formatMoney(byRole.main.costUsd, pricing))}</div>
            <div class="role-stat-sub mono">${byRole.main.conversations} 会话 · ${formatCompactNumber(byRole.main.totalTokens)} tok</div>
          </div>

          <div class="role-stat-card">
            <div class="role-stat-head">
              <span class="dot-label"><span class="color-dot" style="background:#10B981"></span>子代理</span>
              <span class="mono text-tertiary">${formatPercent(subRatio)}</span>
            </div>
            <div class="role-stat-val mono">${escapeHtml(formatMoney(byRole.subagent.costUsd, pricing))}</div>
            <div class="role-stat-sub mono">${byRole.subagent.conversations} 会话 · ${formatCompactNumber(byRole.subagent.totalTokens)} tok</div>
          </div>
        </div>

        <div class="agent-list">${agentRowsHtml}</div>
      </div>
    </section>
  `;
}

function renderTopConversations(report: UsageReportPayload): string {
  const items = report.topConversations.slice(0, 10);
  if (items.length === 0) return "";
  const { pricing, tzOffsetMinutes } = report;

  const rows = items
    .map(
      (c) => `
      <tr>
        <td style="max-width:300px">
          <div class="strong" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(c.title)}">${escapeHtml(c.title || c.conversationId.slice(0, 8))}</div>
          <div class="sub-mono">${escapeHtml(c.workspace)} · ${escapeHtml(formatRelativeDate(c.lastEventAt, tzOffsetMinutes))}</div>
        </td>
        <td>
          <span class="badge ${c.role === "subagent" ? "badge-sub" : "badge-main"}">
            ${c.role === "subagent" ? escapeHtml(c.agentName || "子代理") : "主会话"}
          </span>
        </td>
        <td class="mono">${escapeHtml(c.primaryModel)}</td>
        <td class="num mono">${formatFullNumber(c.events)}</td>
        <td class="num mono">${formatCompactNumber(c.totalTokens)}</td>
        <td class="num mono">${formatPercent(c.cacheHitRate)}</td>
        <td class="num mono strong">${escapeHtml(formatMoney(c.costUsd, pricing))}</td>
      </tr>
    `,
    )
    .join("");

  return `
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <h2 class="panel-title">高消耗会话 Top ${items.length}</h2>
          <p class="panel-subtitle">当前筛选区间内按估算费用排序的会话列表</p>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>会话标题</th>
              <th>角色</th>
              <th>主模型</th>
              <th class="num">步数</th>
              <th class="num">总 Tokens</th>
              <th class="num">缓存命中率</th>
              <th class="num">估算费用</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>
  `;
}

function renderDashboard(report: UsageReportPayload): string {
  const diag = report.diagnostics;
  const dbWarningHtml =
    diag && !diag.dbLoaded
      ? `<div class="notice-banner"><span>⚠ ${escapeHtml(
          diag.dbWarning ||
            "当前仅读取了 brain/ 下的 transcript.jsonl，工作区与主/子代理已从日志自动推断；如需 100% 精确数据库标题与工作区，可选择/拖入上层 ~/.gemini/antigravity 目录（自动本地解析 conversation_summaries.db）。",
        )}</span></div>`
      : "";

  const hmMetricOptions: Array<{ id: HeatmapMetric; label: string }> = [
    { id: "totalTokens", label: "总 Tokens" },
    { id: "costUsd", label: "估算费用" },
    { id: "ioTokens", label: "输入+输出" },
    { id: "events", label: "推理步数" },
  ];

  const granOptions: Array<{ id: TrendGranularity; label: string }> = [
    { id: "daily", label: "按日" },
    { id: "weekly", label: "按周" },
    { id: "monthly", label: "按月" },
  ];

  return `
    <div class="app-shell">
      ${renderTopbar(report)}
      ${renderDataDirBar()}
      ${state.error ? `<div class="alert-error">${escapeHtml(state.error)}</div>` : ""}
      ${dbWarningHtml}
      ${renderFilterBar(report)}
      ${renderKpiCards(report)}

      <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <h2 class="panel-title">月度区间每日活跃热力图</h2>
            <p class="panel-subtitle">${escapeHtml(report.appliedFilters.startMonth)} 至 ${escapeHtml(report.appliedFilters.endMonth)} · 活跃 ${report.summary.activeDays} 天${report.summary.peakDay ? ` · 峰值 ${escapeHtml(report.summary.peakDay.date)} (${formatCompactNumber(report.summary.peakDay.totalTokens)} tok)` : ""}</p>
          </div>
          <div class="panel-controls">
            <div class="segmented" role="group" aria-label="热力图指标">
              ${hmMetricOptions
                .map(
                  (opt) =>
                    `<button type="button" class="seg-btn ${state.heatmapMetric === opt.id ? "is-active" : ""}" data-action="hm-metric" data-value="${opt.id}">${opt.label}</button>`,
                )
                .join("")}
            </div>
          </div>
        </div>
        <div id="agy-heatmap-container">
          ${renderHeatmapHtml(report.heatmap, state.heatmapMetric, state.selectedDate, report.pricing)}
        </div>
        <div id="agy-drilldown-container">
          ${renderDayDrilldownHtml(state.selectedDate, state.dayDetailsLoading, state.dayDetailsError, state.dayDetails, report.pricing)}
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <h2 class="panel-title">消耗趋势分析</h2>
            <p class="panel-subtitle">${state.trendMetric === "tokens" ? "堆叠构成：缓存读取 / 新增输入 / 输出 Tokens" : "堆叠构成：按模型族拆分估算费用"}</p>
          </div>
          <div class="panel-controls">
            <div class="segmented" role="group" aria-label="时间粒度">
              ${granOptions
                .map(
                  (opt) =>
                    `<button type="button" class="seg-btn ${state.trendGranularity === opt.id ? "is-active" : ""}" data-action="trend-granularity" data-value="${opt.id}">${opt.label}</button>`,
                )
                .join("")}
            </div>
            <div class="segmented" role="group" aria-label="趋势指标">
              <button type="button" class="seg-btn ${state.trendMetric === "tokens" ? "is-active" : ""}" data-action="trend-metric" data-value="tokens">Tokens 构成</button>
              <button type="button" class="seg-btn ${state.trendMetric === "cost" ? "is-active" : ""}" data-action="trend-metric" data-value="cost">估算费用</button>
            </div>
          </div>
        </div>
        <div id="agy-trend-container"></div>
      </section>

      ${renderModelTable(report)}
      ${renderWorkspaceAndRolePanels(report)}
      ${renderTopConversations(report)}

      <footer class="dashboard-footer mono">
        <span>本地只读统计 · 费用基于当前价格表估算（USD → CNY = ${report.pricing.cnyRate}）</span>
        <span>${IS_MCP_APP ? "SEP-1865 MCP App" : "Standalone Single-File HTML · 支持随时拖入新目录切换数据"}</span>
      </footer>
      ${renderTrustFooter()}
    </div>
  `;
}

function mountCharts(report: UsageReportPayload): void {
  const hmContainer = document.getElementById("agy-heatmap-container");
  if (hmContainer) {
    bindHeatmapInteractions(hmContainer, report.heatmap, report.pricing, (date) => {
      if (state.selectedDate === date) {
        state.selectedDate = null;
        state.dayDetails = null;
        renderApp();
      } else {
        void loadDayDetails(date);
      }
    });
  }

  const trendContainer = document.getElementById("agy-trend-container");
  if (trendContainer) {
    const drawTrend = (): void => {
      const series =
        state.trendGranularity === "daily"
          ? report.daily
          : state.trendGranularity === "weekly"
            ? report.weekly
            : report.monthly;
      const meta = renderTrendChart(
        trendContainer,
        series,
        report.byModel,
        state.trendGranularity,
        state.trendMetric,
        report.pricing,
      );
      bindTrendChartInteractions(trendContainer, meta, report.pricing, (date) => {
        if (state.selectedDate === date) {
          state.selectedDate = null;
          state.dayDetails = null;
          renderApp();
        } else {
          void loadDayDetails(date);
        }
      });
    };

    drawTrend();
    lastResizeWidth = trendContainer.clientWidth;

    if (trendResizeObserver) {
      trendResizeObserver.disconnect();
      trendResizeObserver = null;
    }
    if (typeof ResizeObserver !== "undefined") {
      trendResizeObserver = new ResizeObserver((entries) => {
        const w = Math.round(entries[0]?.contentRect.width ?? 0);
        if (w > 0 && Math.abs(w - lastResizeWidth) >= 16) {
          lastResizeWidth = w;
          drawTrend();
        }
      });
      trendResizeObserver.observe(trendContainer);
    }
  }
}

function renderApp(): void {
  hideTooltip();
  const root = document.getElementById("app");
  if (!root) return;

  if (state.loading && !state.report) {
    root.innerHTML = `
      <div class="app-shell">
        ${renderTopbar(null)}
        <div class="loading-shell">
          <div class="spinner"></div>
          <div id="agy-loading-text">${escapeHtml(state.loadingText || "正在加载数据…")}</div>
        </div>
      </div>
    `;
    return;
  }

  if (!state.report) {
    if (!IS_MCP_APP) {
      root.innerHTML = renderOnboarding();
      return;
    }
    root.innerHTML = `
      <div class="app-shell">
        ${renderTopbar(null)}
        ${renderDataDirBar()}
        ${state.error ? `<div class="alert-error">${escapeHtml(state.error)}</div>` : ""}
        <div class="panel empty-inline">
          <p>暂无可展示的统计报表。</p>
          <button type="button" class="btn btn-primary" data-action="refresh">重新加载</button>
        </div>
        ${renderTrustFooter()}
      </div>
    `;
    return;
  }

  root.innerHTML = renderDashboard(state.report);
  mountCharts(state.report);
}

// --- Hidden File Inputs & Global Drag-Drop (Standalone) ---

function ensureStandaloneOverlayAndInputs(): {
  folderInput: HTMLInputElement;
  fileInput: HTMLInputElement;
} {
  let folderInput = document.getElementById(
    "agy-folder-input",
  ) as HTMLInputElement | null;
  if (!folderInput) {
    folderInput = document.createElement("input");
    folderInput.id = "agy-folder-input";
    folderInput.type = "file";
    folderInput.multiple = true;
    folderInput.setAttribute("webkitdirectory", "");
    folderInput.setAttribute("directory", "");
    folderInput.setAttribute("mozdirectory", "");
    folderInput.className = "sr-file-input";
    document.body.appendChild(folderInput);
    folderInput.addEventListener("change", () => {
      if (folderInput?.files && folderInput.files.length > 0) {
        const files = Array.from(folderInput.files);
        folderInput.value = "";
        void importLocalSource((onProgress) => parseFileList(files, onProgress));
      }
    });
  }

  let fileInput = document.getElementById(
    "agy-file-input",
  ) as HTMLInputElement | null;
  if (!fileInput) {
    fileInput = document.createElement("input");
    fileInput.id = "agy-file-input";
    fileInput.type = "file";
    fileInput.accept = ".jsonl,application/jsonl,text/plain";
    fileInput.multiple = true;
    fileInput.className = "sr-file-input";
    document.body.appendChild(fileInput);
    fileInput.addEventListener("change", () => {
      if (fileInput?.files && fileInput.files.length > 0) {
        const files = Array.from(fileInput.files);
        fileInput.value = "";
        void importLocalSource((onProgress) => parseFileList(files, onProgress));
      }
    });
  }

  if (!document.getElementById("agy-drop-overlay")) {
    const overlay = document.createElement("div");
    overlay.id = "agy-drop-overlay";
    overlay.className = "drop-overlay";
    overlay.innerHTML = `
      <div class="drop-overlay-box">
        <h3>松开鼠标以载入本地 Antigravity 日志</h3>
        <p>推荐拖入 <code>~/.gemini/antigravity</code>（自动解析 DB 元数据）、<code>brain</code> 目录或单个 <code>transcript.jsonl</code></p>
      </div>
    `;
    document.body.appendChild(overlay);

    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
      e.preventDefault();
      dragDepth += 1;
      overlay.classList.add("is-active");
    });
    window.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("dragleave", (e) => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        overlay.classList.remove("is-active");
      }
    });
    window.addEventListener("drop", (e) => {
      e.preventDefault();
      dragDepth = 0;
      overlay.classList.remove("is-active");
      if (e.dataTransfer) {
        const captured = captureDroppedDataTransfer(e.dataTransfer);
        void importLocalSource((onProgress) =>
          parseCapturedDrop(captured, onProgress),
        );
      }
    });
  }

  return { folderInput, fileInput };
}

// --- Delegated UI Event Handling ---

function bindGlobalEvents(): void {
  const root = document.getElementById("app");
  if (!root) return;

  root.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const externalLink = target.closest<HTMLAnchorElement>("a[data-external-url]");
    if (externalLink) {
      const url = externalLink.dataset.externalUrl || externalLink.href;
      if (IS_MCP_APP && url) {
        event.preventDefault();
        void openExternalUrl(url);
        return;
      }
    }

    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    if (action === "currency") {
      const val = actionEl.dataset.value;
      if (val === "USD" || val === "CNY") {
        void switchCurrency(val);
      }
      return;
    }

    if (action === "open-pricing") {
      void openPricingEditor();
      return;
    }

    if (action === "save-screenshot") {
      void handleSaveScreenshot();
      return;
    }

    if (action === "price-model") {
      event.stopPropagation();
      const modelKey = actionEl.dataset.model;
      void openPricingEditor(modelKey);
      return;
    }

    if (action === "refresh") {
      void refreshReport(true);
      return;
    }

    if (action === "toggle-datadir") {
      state.showDataDirBar = !state.showDataDirBar;
      renderApp();
      return;
    }

    if (action === "apply-datadir") {
      const input = document.getElementById(
        "agy-datadir-input",
      ) as HTMLInputElement | null;
      const nextDir = input?.value.trim() || undefined;
      state.filters.dataDir = nextDir;
      state.filters.startMonth = undefined;
      state.filters.endMonth = undefined;
      state.filters.workspace = "all";
      state.filters.model = "all";
      state.selectedDate = null;
      state.dayDetails = null;
      state.showDataDirBar = false;
      void refreshReport(true);
      return;
    }

    if (action === "clear-datadir") {
      state.filters.dataDir = undefined;
      state.filters.startMonth = undefined;
      state.filters.endMonth = undefined;
      state.selectedDate = null;
      state.dayDetails = null;
      state.showDataDirBar = false;
      void refreshReport(true);
      return;
    }

    if (action === "pick-folder" && !IS_MCP_APP) {
      const { folderInput } = ensureStandaloneOverlayAndInputs();
      // Native <label for="agy-folder-input"> activates the file input directly (Safari-safe, avoids double dialog)
      if (actionEl.tagName !== "LABEL") {
        folderInput.click();
      }
      return;
    }

    if (action === "copy-path" && !IS_MCP_APP) {
      void copyAntigravityPath();
      return;
    }

    if (action === "pick-file" && !IS_MCP_APP) {
      const { fileInput } = ensureStandaloneOverlayAndInputs();
      if (actionEl.tagName !== "LABEL") {
        fileInput.click();
      }
      return;
    }

    if (action === "load-demo" && !IS_MCP_APP) {
      loadSnapshotBundle(createDemoSnapshotBundle(), true);
      return;
    }

    if (action === "back-onboarding" && !IS_MCP_APP) {
      if (trendResizeObserver) {
        trendResizeObserver.disconnect();
        trendResizeObserver = null;
      }
      state.dataset = null;
      state.report = null;
      state.loading = false;
      state.error = null;
      state.selectedDate = null;
      state.dayDetails = null;
      state.dayDetailsLoading = false;
      state.dayDetailsError = null;
      state.expandedModels.clear();
      state.filters = {
        workspace: "all",
        role: "all",
        model: "all",
      };
      renderApp();
      return;
    }

    if (action === "toggle-theme" && !IS_MCP_APP) {
      state.theme = state.theme === "dark" ? "light" : "dark";
      setDocumentTheme(state.theme);
      safeSetStorage(STORAGE_KEY_THEME, state.theme);
      renderApp();
      return;
    }

    if (action === "preset") {
      const val = actionEl.dataset.value as RangePreset | undefined;
      if (val) applyRangePreset(val);
      return;
    }

    if (action === "role") {
      const val = actionEl.dataset.value;
      if (val === "all" || val === "main" || val === "subagent") {
        state.filters.role = val;
        void refreshReport(false);
      }
      return;
    }

    if (action === "reset-filters") {
      state.filters.workspace = "all";
      state.filters.role = "all";
      state.filters.model = "all";
      void refreshReport(false);
      return;
    }

    if (action === "hm-metric") {
      const val = actionEl.dataset.value as HeatmapMetric | undefined;
      if (val) {
        state.heatmapMetric = val;
        renderApp();
      }
      return;
    }

    if (action === "close-drilldown") {
      state.selectedDate = null;
      state.dayDetails = null;
      state.dayDetailsError = null;
      renderApp();
      return;
    }

    if (action === "trend-granularity") {
      const val = actionEl.dataset.value as TrendGranularity | undefined;
      if (val) {
        state.trendGranularity = val;
        renderApp();
      }
      return;
    }

    if (action === "trend-metric") {
      const val = actionEl.dataset.value as TrendMetric | undefined;
      if (val) {
        state.trendMetric = val;
        renderApp();
      }
      return;
    }

    if (action === "toggle-model") {
      const key = actionEl.dataset.model;
      if (key) {
        if (state.expandedModels.has(key)) {
          state.expandedModels.delete(key);
        } else {
          state.expandedModels.add(key);
        }
        renderApp();
      }
      return;
    }

    if (action === "filter-workspace") {
      const ws = actionEl.dataset.workspace;
      if (ws) {
        state.filters.workspace =
          state.filters.workspace === ws ? "all" : ws;
        void refreshReport(false);
      }
    }
  });

  root.addEventListener("change", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    if (target.id === "filter-start-month") {
      const val = (target as HTMLInputElement).value;
      if (val) {
        state.filters.startMonth = val;
        if (state.filters.endMonth && val > state.filters.endMonth) {
          state.filters.endMonth = val;
        }
        void refreshReport(false);
      }
      return;
    }

    if (target.id === "filter-end-month") {
      const val = (target as HTMLInputElement).value;
      if (val) {
        state.filters.endMonth = val;
        if (state.filters.startMonth && val < state.filters.startMonth) {
          state.filters.startMonth = val;
        }
        void refreshReport(false);
      }
      return;
    }

    if (target.id === "filter-workspace") {
      state.filters.workspace = (target as HTMLSelectElement).value || "all";
      void refreshReport(false);
      return;
    }

    if (target.id === "filter-model") {
      state.filters.model = (target as HTMLSelectElement).value || "all";
      void refreshReport(false);
    }
  });
}

// --- Bootstrap ---

async function bootstrapMcpApp(): Promise<void> {
  if (__AGY_BUILD_MODE__ !== "mcp-app") return;

  const {
    App,
    applyDocumentTheme,
    applyHostFonts,
    applyHostStyleVariables,
  } = await import("@modelcontextprotocol/ext-apps");

  const app = new App(
    { name: "agy-usage-tracker", version: "0.1.0" },
    {},
    { autoResize: true },
  );

  let receivedInitialResult = false;

  const applyContext = (ctx?: {
    theme?: "light" | "dark";
    styles?: {
      variables?: Parameters<typeof applyHostStyleVariables>[0];
      css?: { fonts?: string };
    };
  }): void => {
    if (!ctx) return;
    if (ctx.theme === "light" || ctx.theme === "dark") {
      state.theme = ctx.theme;
      applyDocumentTheme(ctx.theme);
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (ctx.styles?.css?.fonts) {
      applyHostFonts(ctx.styles.css.fonts);
    }
  };

  // SEP-1865 strict lifecycle: register handlers BEFORE await app.connect()
  app.ontoolinput = (params) => {
    const args = params.arguments as Record<string, unknown> | undefined;
    if (!args) return;
    if (typeof args.dataDir === "string" && args.dataDir.trim()) {
      state.filters.dataDir = args.dataDir.trim();
    }
    if (typeof args.startMonth === "string") {
      state.filters.startMonth = args.startMonth;
    }
    if (typeof args.endMonth === "string") {
      state.filters.endMonth = args.endMonth;
    }
    if (typeof args.workspace === "string") {
      state.filters.workspace = args.workspace;
    }
    if (
      args.role === "all" ||
      args.role === "main" ||
      args.role === "subagent"
    ) {
      state.filters.role = args.role;
    }
    if (typeof args.model === "string") {
      state.filters.model = args.model;
    }
  };

  app.ontoolresult = (params) => {
    receivedInitialResult = true;
    if (params.isError) {
      state.loading = false;
      state.error = extractToolError(
        params as unknown as {
          isError?: boolean;
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: Record<string, unknown>;
        },
      );
      renderApp();
      return;
    }
    const payload = params.structuredContent;
    if (isUsageReportPayload(payload)) {
      state.report = payload;
      state.filters.startMonth = payload.appliedFilters.startMonth;
      state.filters.endMonth = payload.appliedFilters.endMonth;
      state.filters.workspace = payload.appliedFilters.workspace;
      state.filters.role = payload.appliedFilters.role;
      state.filters.model = payload.appliedFilters.model;
      state.loading = false;
      state.error = null;
      renderApp();
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyContext(ctx);
  };

  mcpApp = app as unknown as McpAppHandle;

  try {
    await app.connect();
    applyContext(app.getHostContext());

    // Fallback fetch if host didn't push an initial toolresult shortly after connect
    setTimeout(() => {
      if (!receivedInitialResult && !state.report) {
        void refreshReport(false);
      }
    }, 300);
  } catch (err) {
    state.loading = false;
    state.error = `无法连接到 MCP App 宿主：${err instanceof Error ? err.message : String(err)}`;
    renderApp();
  }
}

function bootstrapStandalone(): void {
  setDocumentTheme(state.theme);
  ensureStandaloneOverlayAndInputs();

  const snapshot = (
    window as unknown as { __AGY_SNAPSHOT__?: SnapshotBundle }
  ).__AGY_SNAPSHOT__;

  if (snapshot && Array.isArray(snapshot.events)) {
    loadSnapshotBundle(snapshot, false);
  } else {
    state.loading = false;
    renderApp();
  }
}

function init(): void {
  setDocumentTheme(state.theme);
  bindGlobalEvents();
  renderApp();

  if (IS_MCP_APP) {
    void bootstrapMcpApp();
  } else {
    bootstrapStandalone();
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
