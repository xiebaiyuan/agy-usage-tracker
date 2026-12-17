/**
 * Pure Canvas 2D high-DPI (2x Retina) dashboard screenshot renderer.
 * - Zero external dependencies, zero SVG foreignObject (never taints canvas).
 * - 100% CSP `default-src 'none'` compatible and offline.
 */

import { getModelDisplayLabel } from "../core/pricing.ts";
import type {
  CurrencyCode,
  HeatmapDayBucket,
  ModelBreakdownItem,
  PricingConfig,
  TimeSeriesBucket,
  UsageReportPayload,
} from "../core/types.ts";
import type {
  HeatmapMetric,
  TrendGranularity,
  TrendMetric,
} from "./charts.ts";
import {
  formatAxisNumber,
  formatCompactNumber,
  formatFullNumber,
  formatMoney,
  formatMoneyAxis,
  formatMonthZh,
  formatPercent,
  getModelColor,
} from "./format.ts";

export interface ScreenshotRenderParams {
  report: UsageReportPayload;
  theme: "light" | "dark";
  heatmapMetric: HeatmapMetric;
  trendGranularity: TrendGranularity;
  trendMetric: TrendMetric;
}

interface ThemePalette {
  pageBg: string;
  cardBg: string;
  subtleBg: string;
  border: string;
  borderSoft: string;
  cardShadow: string;
  insetHighlight: string;
  glow1: string;
  glow2: string;
  textMain: string;
  textSec: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  positive: string;
  positiveSoft: string;
  blue: string;
  amber: string;
  hm: [string, string, string, string, string];
  hmText0: string;
  hmTextLight: string;
  hmTextDark: string;
}

const LIGHT_PALETTE: ThemePalette = {
  pageBg: "#F7F6F2",
  cardBg: "#FFFFFF",
  subtleBg: "#F0EFEA",
  border: "rgba(20, 20, 19, 0.09)",
  borderSoft: "rgba(20, 20, 19, 0.055)",
  cardShadow: "rgba(20, 20, 19, 0.06)",
  insetHighlight: "rgba(255, 255, 255, 0.92)",
  glow1: "rgba(16, 185, 129, 0.05)",
  glow2: "rgba(59, 130, 246, 0.04)",
  textMain: "#141413",
  textSec: "#575651",
  textMuted: "#8A8882",
  accent: "#0F766E",
  accentSoft: "rgba(15, 118, 110, 0.10)",
  positive: "#059669",
  positiveSoft: "rgba(16, 185, 129, 0.12)",
  blue: "#3B82F6",
  amber: "#F59E0B",
  hm: ["#ECEBE5", "#CCEFE1", "#76D7B2", "#1FAA7E", "#047857"],
  hmText0: "#9B9890",
  hmTextLight: "#064E3B",
  hmTextDark: "#FFFFFF",
};

const DARK_PALETTE: ThemePalette = {
  pageBg: "#09090B",
  cardBg: "#111114",
  subtleBg: "#18181C",
  border: "rgba(255, 255, 255, 0.09)",
  borderSoft: "rgba(255, 255, 255, 0.055)",
  cardShadow: "rgba(0, 0, 0, 0.45)",
  insetHighlight: "rgba(255, 255, 255, 0.065)",
  glow1: "rgba(16, 185, 129, 0.055)",
  glow2: "rgba(59, 130, 246, 0.045)",
  textMain: "#F4F4F5",
  textSec: "#A1A1AA",
  textMuted: "#71717A",
  accent: "#10B981",
  accentSoft: "rgba(16, 185, 129, 0.15)",
  positive: "#34D399",
  positiveSoft: "rgba(52, 211, 153, 0.14)",
  blue: "#3B82F6",
  amber: "#F59E0B",
  hm: ["#1B1B20", "#0E382C", "#0F624C", "#109772", "#34D399"],
  hmText0: "#52525B",
  hmTextLight: "#D1FAE5",
  hmTextDark: "#05221A",
};

const FONT_SANS =
  '"SF Pro Display", "PingFang SC", -apple-system, BlinkMacSystemFont, "Hiragino Sans GB", sans-serif';
const FONT_MONO = '"SF Mono", "JetBrains Mono", ui-monospace, monospace';

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

const HEATMAP_METRIC_LABELS: Record<HeatmapMetric, string> = {
  totalTokens: "总 Tokens",
  costUsd: "估算费用",
  ioTokens: "输入+输出",
  events: "推理步数",
};

const GRANULARITY_LABELS: Record<TrendGranularity, string> = {
  daily: "按日",
  weekly: "按周",
  monthly: "按月",
};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function formatScreenshotFilename(now = new Date()): string {
  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  return `agy-usage-${y}${m}${d}-${hh}${mm}.png`;
}

function formatLocalTimestamp(now = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

function fillRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string,
  stroke?: string,
  lineWidth = 1,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function drawCardSurface(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  pal: ThemePalette,
): void {
  ctx.save();
  ctx.shadowColor = pal.cardShadow;
  ctx.shadowBlur = 22;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 8;
  fillRoundRect(ctx, x, y, w, h, r, pal.cardBg);
  ctx.restore();

  // Crisp outer 1px bezel border
  ctx.beginPath();
  const radius = Math.min(r, w / 2, h / 2);
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Precision inner top highlight line
  ctx.strokeStyle = pal.insetHighlight;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + radius, y + 1);
  ctx.lineTo(x + w - radius, y + 1);
  ctx.stroke();
}

function truncateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (maxWidth <= 0) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  const ellipsisW = ctx.measureText(ellipsis).width;
  if (ellipsisW >= maxWidth) return ellipsis;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid)).width + ellipsisW <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo) + ellipsis;
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  bg: string,
  fg: string,
  border?: string,
): number {
  ctx.font = `500 11px ${FONT_SANS}`;
  const textW = ctx.measureText(text).width;
  const padX = 9;
  const w = Math.ceil(textW + padX * 2);
  const h = 22;
  fillRoundRect(ctx, x, y, w, h, 11, bg, border, 1);
  ctx.fillStyle = fg;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillText(text, x + padX, y + h / 2 + 0.5);
  return w;
}

function getHeatmapValue(day: HeatmapDayBucket, metric: HeatmapMetric): number {
  switch (metric) {
    case "costUsd":
      return day.costUsd;
    case "ioTokens":
      return day.inputTokens + day.outputTokens;
    case "events":
      return day.events;
    case "totalTokens":
    default:
      return day.totalTokens;
  }
}

function computeThresholds(values: number[]): [number, number, number] {
  const nonZero = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (nonZero.length === 0) return [0, 0, 0];
  const pick = (p: number): number => {
    const idx = Math.min(
      nonZero.length - 1,
      Math.max(0, Math.floor((nonZero.length - 1) * p)),
    );
    return nonZero[idx];
  };
  return [pick(0.25), pick(0.5), pick(0.75)];
}

function getHeatmapLevel(
  val: number,
  thresholds: [number, number, number],
): 0 | 1 | 2 | 3 | 4 {
  if (val <= 0) return 0;
  if (val <= thresholds[0]) return 1;
  if (val <= thresholds[1]) return 2;
  if (val <= thresholds[2]) return 3;
  return 4;
}

function formatMonthTotal(
  days: HeatmapDayBucket[],
  metric: HeatmapMetric,
  pricing: PricingConfig,
): string {
  let sum = 0;
  for (const d of days) sum += getHeatmapValue(d, metric);
  if (sum <= 0) return "无记录";
  if (metric === "costUsd") return formatMoney(sum, pricing);
  if (metric === "events") return `${formatFullNumber(sum)} 步`;
  return `${formatCompactNumber(sum)} tok`;
}

function niceCeiling(maxVal: number): number {
  if (!Number.isFinite(maxVal) || maxVal <= 0) return 1;
  const exp = Math.floor(Math.log10(maxVal));
  const base = 10 ** exp;
  const frac = maxVal / base;
  let nice = 10;
  if (frac <= 1) nice = 1;
  else if (frac <= 1.5) nice = 1.5;
  else if (frac <= 2) nice = 2;
  else if (frac <= 2.5) nice = 2.5;
  else if (frac <= 3) nice = 3;
  else if (frac <= 4) nice = 4;
  else if (frac <= 5) nice = 5;
  else if (frac <= 6) nice = 6;
  else if (frac <= 8) nice = 8;
  return nice * base;
}

function groupHeatmapByMonth(
  heatmap: HeatmapDayBucket[],
): Array<{ month: string; days: HeatmapDayBucket[]; weeks: number }> {
  const order: string[] = [];
  const map = new Map<string, HeatmapDayBucket[]>();
  for (const d of heatmap) {
    let arr = map.get(d.month);
    if (!arr) {
      arr = [];
      map.set(d.month, arr);
      order.push(d.month);
    }
    arr.push(d);
  }
  return order.map((month) => {
    const days = map.get(month) ?? [];
    const leading = days.length > 0 ? (days[0].dayOfWeek + 6) % 7 : 0;
    const weeks = Math.max(4, Math.ceil((leading + days.length) / 7));
    return { month, days, weeks };
  });
}

export function renderDashboardScreenshot(
  params: ScreenshotRenderParams,
): HTMLCanvasElement {
  const { report, theme, heatmapMetric, trendGranularity, trendMetric } = params;
  const pal = theme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
  const { pricing, summary, appliedFilters } = report;

  const W = 1200;
  const SCALE = 2;
  const PAD_X = 36;
  const CONTENT_W = W - PAD_X * 2; // 1128
  const SECTION_GAP = 20;

  // --- Pre-measure section heights so canvas height fits cleanly with zero clipping ---
  const headerH = 96;
  const kpiH = 124;

  const monthGroups = groupHeatmapByMonth(report.heatmap);
  const hmCols = Math.max(1, Math.min(4, monthGroups.length || 1));
  const hmRows = Math.max(1, Math.ceil(monthGroups.length / hmCols));
  const hmCellSize = 27;
  const hmCellGap = 4;
  const hmCardH = 48 + 6 * hmCellSize + 5 * hmCellGap + 12; // accommodates up to 6 week rows uniformly
  const hmGridGap = 12;
  const hmPanelH =
    monthGroups.length === 0
      ? 116
      : 62 + hmRows * hmCardH + (hmRows - 1) * hmGridGap + 24;

  const trendPanelH = 324;

  const displayedModels: ModelBreakdownItem[] = report.byModel.slice(0, 14);
  const modelRowH = 38;
  const modelPanelH =
    displayedModels.length === 0
      ? 116
      : 64 + 32 + displayedModels.length * modelRowH + 16;

  const displayedWorkspaces = report.byWorkspace.slice(0, 8);
  const wsItemH = 56;
  const wsColH =
    displayedWorkspaces.length === 0
      ? 136
      : 64 + displayedWorkspaces.length * (wsItemH + 9) + 12;

  const displayedAgents = report.byRole.byAgentName.slice(0, 6);
  const roleColH = 64 + 22 + 80 + Math.max(1, displayedAgents.length) * 35 + 22;
  const bottomPanelH = Math.max(wsColH, roleColH, 236);

  const footerH = 34;
  const totalH =
    28 +
    headerH +
    SECTION_GAP +
    kpiH +
    SECTION_GAP +
    hmPanelH +
    SECTION_GAP +
    trendPanelH +
    SECTION_GAP +
    modelPanelH +
    SECTION_GAP +
    bottomPanelH +
    16 +
    footerH +
    20;

  const canvas = document.createElement("canvas");
  canvas.width = W * SCALE;
  canvas.height = totalH * SCALE;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("当前浏览器不支持 Canvas 2D 渲染，无法生成截图。");
  }
  ctx.scale(SCALE, SCALE);

  // Page background + subtle top ambient radial glows matching live UI
  ctx.fillStyle = pal.pageBg;
  ctx.fillRect(0, 0, W, totalH);

  const glow1 = ctx.createRadialGradient(W * 0.16, -20, 10, W * 0.16, -20, 560);
  glow1.addColorStop(0, pal.glow1);
  glow1.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = glow1;
  ctx.fillRect(0, 0, W, 520);

  const glow2 = ctx.createRadialGradient(W * 0.85, -10, 10, W * 0.85, -10, 500);
  glow2.addColorStop(0, pal.glow2);
  glow2.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = glow2;
  ctx.fillRect(0, 0, W, 520);

  let y = 28;

  // =========================================================================
  // 1. FLOATING HEADER CARD
  // =========================================================================
  drawCardSurface(ctx, PAD_X, y, CONTENT_W, headerH, 16, pal);

  // Double-bezel brand emblem
  fillRoundRect(ctx, PAD_X + 18, y + 18, 38, 38, 10, pal.subtleBg, pal.border, 1);
  fillRoundRect(ctx, PAD_X + 21, y + 21, 32, 32, 7, pal.accentSoft);
  ctx.strokeStyle = pal.accent;
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(PAD_X + 28, y + 43);
  ctx.lineTo(PAD_X + 34, y + 37);
  ctx.lineTo(PAD_X + 39, y + 41);
  ctx.lineTo(PAD_X + 46, y + 30);
  ctx.stroke();

  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = pal.textMain;
  ctx.font = `650 19px ${FONT_SANS}`;
  ctx.fillText("Usage Tracker · Antigravity 本地用量报告", PAD_X + 68, y + 17);

  // Right metadata: generated timestamp + currency
  ctx.textAlign = "right";
  ctx.fillStyle = pal.textMuted;
  ctx.font = `500 11.5px ${FONT_MONO}`;
  const genText = `生成于 ${formatLocalTimestamp()}`;
  ctx.fillText(genText, PAD_X + CONTENT_W - 18, y + 20);
  const currText =
    pricing.currency === "CNY"
      ? `币种 CNY ¥ · 1 USD = ${pricing.cnyRate} CNY`
      : `币种 USD $ · 汇率参考 ${pricing.cnyRate}`;
  ctx.fillText(currText, PAD_X + CONTENT_W - 18, y + 39);

  // Filter badges row
  let bx = PAD_X + 68;
  const by = y + 52;
  const roleLabel =
    appliedFilters.role === "main"
      ? "仅主会话"
      : appliedFilters.role === "subagent"
        ? "仅子代理"
        : "主会话 + 子代理";
  const badges: Array<{ text: string; accent?: boolean }> = [
    { text: `${appliedFilters.startMonth} 至 ${appliedFilters.endMonth}`, accent: true },
    {
      text:
        appliedFilters.workspace === "all"
          ? `工作区：全部 (${report.facets.workspaces.length})`
          : `工作区：${appliedFilters.workspace}`,
    },
    { text: `角色：${roleLabel}` },
    ...(appliedFilters.model !== "all"
      ? [{ text: `模型：${getModelDisplayLabel(appliedFilters.model, pricing)}` }]
      : []),
  ];
  for (const b of badges) {
    const bw = drawBadge(
      ctx,
      b.text,
      bx,
      by,
      b.accent ? pal.accentSoft : pal.subtleBg,
      b.accent ? pal.accent : pal.textSec,
      b.accent ? pal.accent : pal.border,
    );
    bx += bw + 8;
  }

  y += headerH + SECTION_GAP;

  // =========================================================================
  // 2. KPI BENTO CARDS ROW (5 cards)
  // =========================================================================
  const kpiGap = 12;
  const kpiCardW = (CONTENT_W - kpiGap * 4) / 5;
  const altCurrency: CurrencyCode = pricing.currency === "USD" ? "CNY" : "USD";
  const withoutCacheUsd = summary.costUsd + summary.cacheSavingsUsd;
  const savedPct =
    withoutCacheUsd > 0 ? summary.cacheSavingsUsd / withoutCacheUsd : 0;

  const drawKpiCard = (
    idx: number,
    label: string,
    rightTag: string,
    value: string,
    sub1: string,
    sub2: string,
    opts?: {
      featured?: "cost" | "savings";
      positive?: boolean;
      progressRatio?: number;
      dots?: Array<{ color: string; text: string }>;
    },
  ): void => {
    const cx = PAD_X + idx * (kpiCardW + kpiGap);
    drawCardSurface(ctx, cx, y, kpiCardW, kpiH, 12, pal);

    // Top semantic accent line for hero KPI cards
    if (opts?.featured) {
      const grad = ctx.createLinearGradient(cx + 12, y, cx + kpiCardW - 12, y);
      if (opts.featured === "cost") {
        grad.addColorStop(0, pal.textMain);
        grad.addColorStop(0.55, pal.accent);
        grad.addColorStop(1, "rgba(0,0,0,0)");
      } else {
        grad.addColorStop(0, pal.positive);
        grad.addColorStop(1, "rgba(0,0,0,0)");
      }
      ctx.fillStyle = grad;
      ctx.fillRect(cx + 10, y + 0.5, kpiCardW - 20, 2);
    }

    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillStyle = pal.textSec;
    ctx.font = `600 11px ${FONT_SANS}`;
    ctx.fillText(label, cx + 16, y + 16);

    if (rightTag) {
      ctx.textAlign = "right";
      ctx.fillStyle = opts?.positive ? pal.positive : pal.textMuted;
      ctx.font = `600 11px ${FONT_MONO}`;
      ctx.fillText(rightTag, cx + kpiCardW - 16, y + 16);
    }

    ctx.textAlign = "left";
    ctx.fillStyle = opts?.positive ? pal.positive : pal.textMain;
    ctx.font = `650 26px ${FONT_MONO}`;
    ctx.fillText(truncateText(ctx, value, kpiCardW - 32), cx + 16, y + 40);

    if (typeof opts?.progressRatio === "number") {
      const barY = y + 80;
      const barW = kpiCardW - 32;
      fillRoundRect(ctx, cx + 16, barY, barW, 7, 3.5, pal.subtleBg, pal.borderSoft, 1);
      const fillW = Math.max(0, Math.min(barW - 2, (barW - 2) * opts.progressRatio));
      if (fillW > 0) {
        fillRoundRect(ctx, cx + 17, barY + 1, fillW, 5, 2.5, pal.positive);
      }
      ctx.fillStyle = pal.textMuted;
      ctx.font = `400 11px ${FONT_MONO}`;
      ctx.fillText(truncateText(ctx, sub1, barW), cx + 16, y + 96);
      return;
    }

    if (opts?.dots && opts.dots.length > 0) {
      let dx = cx + 16;
      const dy = y + 82;
      ctx.font = `400 10.5px ${FONT_MONO}`;
      for (const item of opts.dots) {
        fillRoundRect(ctx, dx, dy + 2, 7, 7, 2, item.color);
        ctx.fillStyle = pal.textSec;
        ctx.fillText(item.text, dx + 10, dy);
        dx += 10 + ctx.measureText(item.text).width + 8;
      }
      if (sub2) {
        ctx.fillStyle = pal.textMuted;
        ctx.font = `400 10.5px ${FONT_MONO}`;
        ctx.fillText(truncateText(ctx, sub2, kpiCardW - 32), cx + 16, y + 99);
      }
      return;
    }

    ctx.fillStyle = pal.textMuted;
    ctx.font = `400 11px ${FONT_MONO}`;
    ctx.fillText(truncateText(ctx, sub1, kpiCardW - 32), cx + 16, y + 79);
    if (sub2) {
      ctx.fillText(truncateText(ctx, sub2, kpiCardW - 32), cx + 16, y + 97);
    }
  };

  drawKpiCard(
    0,
    "估算费用",
    pricing.currency,
    formatMoney(summary.costUsd, pricing),
    `≈ ${formatMoney(summary.costUsd, pricing, altCurrency)}`,
    `活跃日均 ${formatMoney(summary.avgCostPerActiveDayUsd, pricing)}`,
    { featured: "cost" },
  );

  drawKpiCard(
    1,
    "缓存节省金额",
    `-${formatPercent(savedPct, 0)}`,
    formatMoney(summary.cacheSavingsUsd, pricing),
    `无缓存原价 ${formatMoney(withoutCacheUsd, pricing)}`,
    `节省率 ${formatPercent(savedPct, 1)}`,
    { featured: "savings", positive: true },
  );

  drawKpiCard(
    2,
    "总 Tokens",
    `${formatFullNumber(summary.events)} 步`,
    formatCompactNumber(summary.totalTokens),
    "",
    `精确 ${formatFullNumber(summary.totalTokens)}`,
    {
      dots: [
        { color: pal.blue, text: `入${formatCompactNumber(summary.inputTokens)}` },
        { color: pal.positive, text: `缓${formatCompactNumber(summary.cacheReadTokens)}` },
        { color: pal.amber, text: `出${formatCompactNumber(summary.outputTokens)}` },
      ],
    },
  );

  drawKpiCard(
    3,
    "缓存命中率",
    "占总输入",
    formatPercent(summary.cacheHitRate),
    `${formatCompactNumber(summary.cacheReadTokens)} / ${formatCompactNumber(summary.totalInputTokens)} tok`,
    "",
    { progressRatio: summary.cacheHitRate },
  );

  drawKpiCard(
    4,
    "活跃与会话",
    `${summary.activeDays}/${summary.totalDaysInRange} 天`,
    `${formatFullNumber(summary.conversations)} 会话`,
    `主会话 ${summary.mainConversations} · 子代理 ${summary.subagentConversations}`,
    summary.longestStreakDays > 0
      ? `最长连续活跃 ${summary.longestStreakDays} 天`
      : "暂无连续活跃记录",
  );

  y += kpiH + SECTION_GAP;

  // =========================================================================
  // 3. MONTHLY HEATMAP PANEL
  // =========================================================================
  drawCardSurface(ctx, PAD_X, y, CONTENT_W, hmPanelH, 16, pal);
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = pal.textMain;
  ctx.font = `650 15px ${FONT_SANS}`;
  ctx.fillText("月度区间每日活跃热力图", PAD_X + 18, y + 16);

  ctx.fillStyle = pal.textMuted;
  ctx.font = `400 11.5px ${FONT_SANS}`;
  const hmSub = `指标：${HEATMAP_METRIC_LABELS[heatmapMetric]} · 活跃 ${summary.activeDays} 天${summary.peakDay ? ` · 峰值 ${summary.peakDay.date} (${formatCompactNumber(summary.peakDay.totalTokens)} tok)` : ""}`;
  ctx.fillText(hmSub, PAD_X + 18, y + 36);

  // Legend on top right of heatmap panel
  const legendRight = PAD_X + CONTENT_W - 18;
  ctx.textAlign = "right";
  ctx.fillStyle = pal.textMuted;
  ctx.font = `400 11px ${FONT_SANS}`;
  ctx.fillText("多", legendRight, y + 22);
  let lx = legendRight - 22;
  for (let lvl = 4; lvl >= 0; lvl -= 1) {
    fillRoundRect(ctx, lx - 12, y + 22, 12, 12, 3, pal.hm[lvl]);
    lx -= 16;
  }
  ctx.fillText("少", lx - 2, y + 22);

  if (monthGroups.length === 0) {
    ctx.textAlign = "center";
    ctx.fillStyle = pal.textMuted;
    ctx.font = `400 12.5px ${FONT_SANS}`;
    ctx.fillText("当前筛选区间内暂无热力图数据", PAD_X + CONTENT_W / 2, y + 66);
  } else {
    const allVals = report.heatmap.map((d) => getHeatmapValue(d, heatmapMetric));
    const thresholds = computeThresholds(allVals);
    const gridInnerW = CONTENT_W - 36;
    const mCardW = (gridInnerW - (hmCols - 1) * hmGridGap) / hmCols;
    const cellW = Math.min(hmCellSize, Math.floor((mCardW - 20 - 6 * hmCellGap) / 7));
    const gridRealW = cellW * 7 + hmCellGap * 6;

    monthGroups.forEach((group, idx) => {
      const col = idx % hmCols;
      const row = Math.floor(idx / hmCols);
      const mx = PAD_X + 18 + col * (mCardW + hmGridGap);
      const my = y + 60 + row * (hmCardH + hmGridGap);

      fillRoundRect(ctx, mx, my, mCardW, hmCardH, 7, pal.pageBg, pal.borderSoft, 1);

      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      ctx.fillStyle = pal.textMain;
      ctx.font = `600 12px ${FONT_SANS}`;
      ctx.fillText(formatMonthZh(group.month), mx + 10, my + 9);

      ctx.textAlign = "right";
      ctx.fillStyle = pal.textMuted;
      ctx.font = `400 11px ${FONT_MONO}`;
      ctx.fillText(
        formatMonthTotal(group.days, heatmapMetric, pricing),
        mx + mCardW - 10,
        my + 10,
      );

      const gridLeft = mx + Math.floor((mCardW - gridRealW) / 2);
      // Weekday header row
      ctx.textAlign = "center";
      ctx.fillStyle = pal.textMuted;
      ctx.font = `400 10px ${FONT_SANS}`;
      for (let wIdx = 0; wIdx < 7; wIdx += 1) {
        ctx.fillText(
          WEEKDAYS[wIdx],
          gridLeft + wIdx * (cellW + hmCellGap) + cellW / 2,
          my + 29,
        );
      }

      const leading = group.days.length > 0 ? (group.days[0].dayOfWeek + 6) % 7 : 0;
      const daysTop = my + 45;
      group.days.forEach((d, dIdx) => {
        const slot = leading + dIdx;
        const cCol = slot % 7;
        const cRow = Math.floor(slot / 7);
        const cx = gridLeft + cCol * (cellW + hmCellGap);
        const cy = daysTop + cRow * (cellW + hmCellGap);
        const lvl = getHeatmapLevel(getHeatmapValue(d, heatmapMetric), thresholds);

        fillRoundRect(ctx, cx, cy, cellW, cellW, 5, pal.hm[lvl]);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle =
          lvl === 0
            ? pal.hmText0
            : lvl <= 2
              ? pal.hmTextLight
              : pal.hmTextDark;
        ctx.font = `${lvl === 4 ? 600 : 400} 9.5px ${FONT_MONO}`;
        ctx.fillText(String(Number(d.date.slice(8, 10))), cx + cellW / 2, cy + cellW / 2 + 0.5);
      });
    });
  }

  y += hmPanelH + SECTION_GAP;

  // =========================================================================
  // 4. TREND STACKED BAR CHART PANEL
  // =========================================================================
  drawCardSurface(ctx, PAD_X, y, CONTENT_W, trendPanelH, 16, pal);

  const series: TimeSeriesBucket[] =
    trendGranularity === "daily"
      ? report.daily
      : trendGranularity === "weekly"
        ? report.weekly
        : report.monthly;

  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = pal.textMain;
  ctx.font = `650 15px ${FONT_SANS}`;
  ctx.fillText("消耗趋势分析", PAD_X + 18, y + 16);

  ctx.fillStyle = pal.textMuted;
  ctx.font = `400 11.5px ${FONT_SANS}`;
  const trendSubtitle = `${GRANULARITY_LABELS[trendGranularity]} · ${
    trendMetric === "tokens"
      ? "Tokens 构成堆叠（缓存读取 / 新增输入 / 输出）"
      : "估算费用堆叠（按模型族分色）"
  }`;
  ctx.fillText(trendSubtitle, PAD_X + 18, y + 36);

  const hasTrendData = series.some((b) =>
    trendMetric === "cost" ? b.costUsd > 0 : b.totalTokens > 0,
  );

  if (series.length === 0 || !hasTrendData) {
    ctx.textAlign = "center";
    ctx.fillStyle = pal.textMuted;
    ctx.font = `400 12.5px ${FONT_SANS}`;
    ctx.fillText("当前筛选区间内暂无趋势数据", PAD_X + CONTENT_W / 2, y + 160);
  } else {
    const plotLeft = PAD_X + 74;
    const plotRight = PAD_X + CONTENT_W - 22;
    const plotTop = y + 68;
    const plotBottom = y + trendPanelH - 58;
    const plotW = plotRight - plotLeft;
    const plotH = plotBottom - plotTop;

    const useModelCostStack =
      trendMetric === "cost" &&
      series.some((b) => b.costByModelUsd && Object.keys(b.costByModelUsd).length > 0);
    const topModels = report.byModel.slice(0, 5).map((m) => m.modelFamily);
    const topModelSet = new Set(topModels);
    const hasOther =
      useModelCostStack &&
      series.some(
        (b) =>
          b.costByModelUsd &&
          Object.keys(b.costByModelUsd).some((k) => !topModelSet.has(k)),
      );

    const costSeriesDefs = useModelCostStack
      ? [
          ...topModels.map((mf, i) => ({
            key: mf,
            label: getModelDisplayLabel(mf, pricing),
            color: getModelColor(mf, i),
          })),
          ...(hasOther
            ? [{ key: "__other__", label: "其他模型", color: "#94a3b8" }]
            : []),
        ]
      : [
          { key: "inputCostUsd", label: "输入费用", color: pal.blue },
          { key: "cacheReadCostUsd", label: "缓存费用", color: pal.positive },
          { key: "outputCostUsd", label: "输出费用", color: pal.amber },
        ];

    const maxRaw = Math.max(
      ...series.map((b) => (trendMetric === "cost" ? b.costUsd : b.totalTokens)),
      0,
    );
    const rate = trendMetric === "cost" && pricing.currency === "CNY" ? pricing.cnyRate : 1;
    const yMax = niceCeiling(maxRaw * rate) / rate;

    // Horizontal dashed gridlines & Y ticks
    const tickCount = 4;
    ctx.font = `400 10.5px ${FONT_MONO}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (let i = 0; i <= tickCount; i += 1) {
      const ratio = i / tickCount;
      const val = yMax * (1 - ratio);
      const gy = plotTop + plotH * ratio;
      ctx.strokeStyle = pal.borderSoft;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.moveTo(plotLeft, gy);
      ctx.lineTo(plotRight, gy);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = pal.textMuted;
      const tickLabel =
        trendMetric === "cost"
          ? formatMoneyAxis(val, pricing)
          : formatAxisNumber(val);
      ctx.fillText(tickLabel, plotLeft - 10, gy);
    }

    const n = series.length;
    const slotW = plotW / n;
    const barW = Math.max(3, Math.min(36, slotW * (n > 40 ? 0.76 : 0.62)));
    const minLabelGap = trendGranularity === "monthly" ? 72 : 56;
    const maxLabels = Math.max(2, Math.floor(plotW / minLabelGap));
    const step = Math.max(1, Math.ceil(n / maxLabels));

    for (let i = 0; i < n; i += 1) {
      const b = series[i];
      const slotX = plotLeft + i * slotW;
      const barX = slotX + (slotW - barW) / 2;

      const segments: Array<{ value: number; color: string }> = [];
      if (trendMetric === "tokens") {
        segments.push(
          { value: b.cacheReadTokens, color: pal.positive },
          { value: b.inputTokens, color: pal.blue },
          { value: b.outputTokens, color: pal.amber },
        );
      } else if (useModelCostStack && b.costByModelUsd) {
        let otherVal = 0;
        for (const [k, v] of Object.entries(b.costByModelUsd)) {
          if (!topModelSet.has(k)) otherVal += v;
        }
        for (const def of costSeriesDefs) {
          const val =
            def.key === "__other__" ? otherVal : (b.costByModelUsd[def.key] ?? 0);
          if (val > 0) segments.push({ value: val, color: def.color });
        }
      } else {
        segments.push(
          { value: b.inputCostUsd, color: pal.blue },
          { value: b.cacheReadCostUsd, color: pal.positive },
          { value: b.outputCostUsd, color: pal.amber },
        );
      }

      let acc = 0;
      const activeSegs = segments.filter((s) => s.value > 0);
      activeSegs.forEach((seg, segIdx) => {
        const yBot = plotTop + plotH * (1 - acc / yMax);
        acc += seg.value;
        const yTop = plotTop + plotH * (1 - acc / yMax);
        const h = Math.max(1, yBot - yTop);
        const isTop = segIdx === activeSegs.length - 1;
        if (isTop && h >= 4) {
          fillRoundRect(ctx, barX, yTop, barW, h, Math.min(3.5, barW / 2), seg.color);
        } else {
          ctx.fillStyle = seg.color;
          ctx.fillRect(barX, yTop, barW, h);
        }
      });

      const isLast = i === n - 1;
      const showLabel =
        i % step === 0 || (isLast && (n - 1) % step >= Math.ceil(step * 0.6));
      if (showLabel) {
        const tickText =
          trendGranularity === "monthly" ? b.key : b.key.slice(5);
        const cx = slotX + slotW / 2;
        ctx.fillStyle = pal.textMuted;
        ctx.font = `400 10.5px ${FONT_MONO}`;
        ctx.textBaseline = "top";
        ctx.textAlign = i === 0 ? "left" : isLast ? "right" : "center";
        const tx =
          i === 0 ? Math.max(plotLeft, cx) : isLast ? Math.min(plotRight, cx) : cx;
        ctx.fillText(tickText, tx, plotBottom + 8);
      }
    }

    // Legend row at bottom of trend panel
    const legendItems =
      trendMetric === "tokens"
        ? [
            { label: "缓存读取", color: pal.positive },
            { label: "新增输入", color: pal.blue },
            { label: "输出 Tokens", color: pal.amber },
          ]
        : costSeriesDefs.map((d) => ({ label: d.label, color: d.color }));

    let legX = PAD_X + 18;
    const legY = y + trendPanelH - 25;
    ctx.font = `400 11.5px ${FONT_SANS}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const item of legendItems) {
      fillRoundRect(ctx, legX, legY - 4, 9, 9, 2, item.color);
      ctx.fillStyle = pal.textSec;
      ctx.fillText(item.label, legX + 14, legY + 0.5);
      legX += 14 + ctx.measureText(item.label).width + 18;
    }
  }

  y += trendPanelH + SECTION_GAP;

  // =========================================================================
  // 5. MODEL BREAKDOWN TABLE PANEL
  // =========================================================================
  drawCardSurface(ctx, PAD_X, y, CONTENT_W, modelPanelH, 16, pal);
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = pal.textMain;
  ctx.font = `650 15px ${FONT_SANS}`;
  ctx.fillText("模型消耗与缓存明细", PAD_X + 18, y + 16);

  ctx.fillStyle = pal.textMuted;
  ctx.font = `400 11.5px ${FONT_SANS}`;
  ctx.fillText(
    `共 ${report.byModel.length} 个模型族${report.byModel.length > displayedModels.length ? `（展示前 ${displayedModels.length} 项）` : ""}`,
    PAD_X + 18,
    y + 36,
  );

  if (displayedModels.length === 0) {
    ctx.textAlign = "center";
    ctx.fillStyle = pal.textMuted;
    ctx.font = `400 12.5px ${FONT_SANS}`;
    ctx.fillText("当前筛选条件下暂无模型消耗记录", PAD_X + CONTENT_W / 2, y + 66);
  } else {
    const tLeft = PAD_X + 18;
    const tRight = PAD_X + CONTENT_W - 18;
    const colX = {
      name: tLeft,
      steps: tLeft + 340,
      input: tLeft + 440,
      cache: tLeft + 550,
      output: tLeft + 655,
      hit: tLeft + 790,
      cost: tLeft + 905,
      saved: tLeft + 1015,
      share: tRight,
    };

    const headY = y + 64;
    ctx.font = `600 11px ${FONT_SANS}`;
    ctx.fillStyle = pal.textMuted;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText("模型族", colX.name, headY + 10);
    ctx.textAlign = "right";
    ctx.fillText("步数", colX.steps, headY + 10);
    ctx.fillText("新增输入", colX.input, headY + 10);
    ctx.fillText("缓存读取", colX.cache, headY + 10);
    ctx.fillText("输出", colX.output, headY + 10);
    ctx.fillText("缓存命中率", colX.hit, headY + 10);
    ctx.fillText("估算费用", colX.cost, headY + 10);
    ctx.fillText("缓存节省", colX.saved, headY + 10);
    ctx.fillText("费用占比", colX.share, headY + 10);

    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(tLeft, headY + 24);
    ctx.lineTo(tRight, headY + 24);
    ctx.stroke();

    displayedModels.forEach((m, idx) => {
      const ry = headY + 24 + idx * modelRowH;
      const midY = ry + modelRowH / 2;
      const color = getModelColor(m.modelFamily, idx);

      if (idx > 0) {
        ctx.strokeStyle = pal.borderSoft;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(tLeft, ry);
        ctx.lineTo(tRight, ry);
        ctx.stroke();
      }

      // Color dot + model label
      fillRoundRect(ctx, colX.name, midY - 4, 8, 8, 2, color);
      ctx.textAlign = "left";
      ctx.fillStyle = pal.textMain;
      ctx.font = `600 12px ${FONT_SANS}`;
      const displayName = m.isFallbackPrice ? `${m.label} (兜底价)` : m.label;
      ctx.fillText(truncateText(ctx, displayName, 265), colX.name + 15, midY);

      ctx.textAlign = "right";
      ctx.font = `400 11.5px ${FONT_MONO}`;
      ctx.fillStyle = pal.textSec;
      ctx.fillText(formatFullNumber(m.events), colX.steps, midY);
      ctx.fillText(formatCompactNumber(m.inputTokens), colX.input, midY);
      ctx.fillText(formatCompactNumber(m.cacheReadTokens), colX.cache, midY);
      ctx.fillText(formatCompactNumber(m.outputTokens), colX.output, midY);

      // Cache hit mini bar + percent
      const hitBarW = 46;
      const hitTextW = 46;
      const hitBarX = colX.hit - hitTextW - hitBarW - 6;
      fillRoundRect(ctx, hitBarX, midY - 3, hitBarW, 6, 3, pal.subtleBg);
      fillRoundRect(
        ctx,
        hitBarX,
        midY - 3,
        Math.max(0, hitBarW * m.cacheHitRate),
        6,
        3,
        pal.positive,
      );
      ctx.fillStyle = pal.textSec;
      ctx.fillText(formatPercent(m.cacheHitRate), colX.hit, midY);

      ctx.fillStyle = pal.textMain;
      ctx.font = `600 12px ${FONT_MONO}`;
      ctx.fillText(formatMoney(m.costUsd, pricing), colX.cost, midY);

      ctx.fillStyle = pal.positive;
      ctx.font = `400 11.5px ${FONT_MONO}`;
      ctx.fillText(formatMoney(m.cacheSavingsUsd, pricing), colX.saved, midY);

      ctx.fillStyle = pal.textSec;
      ctx.fillText(`${(m.shareOfCost * 100).toFixed(1)}%`, colX.share, midY);
    });
  }

  y += modelPanelH + SECTION_GAP;

  // =========================================================================
  // 6. BOTTOM TWO COLUMNS: WORKSPACE RANKING & MAIN VS SUBAGENT
  // =========================================================================
  const colGap = 16;
  const halfW = (CONTENT_W - colGap) / 2;

  // Left: Workspaces
  drawCardSurface(ctx, PAD_X, y, halfW, bottomPanelH, 16, pal);
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = pal.textMain;
  ctx.font = `650 15px ${FONT_SANS}`;
  ctx.fillText("工作区 / 项目排行", PAD_X + 18, y + 16);
  ctx.fillStyle = pal.textMuted;
  ctx.font = `400 11.5px ${FONT_SANS}`;
  ctx.fillText(
    `共 ${report.byWorkspace.length} 个工作区（按估算费用排序）`,
    PAD_X + 18,
    y + 36,
  );

  if (displayedWorkspaces.length === 0) {
    ctx.textAlign = "center";
    ctx.fillStyle = pal.textMuted;
    ctx.font = `400 12.5px ${FONT_SANS}`;
    ctx.fillText("暂无工作区数据", PAD_X + halfW / 2, y + 92);
  } else {
    const maxWsCost = Math.max(...displayedWorkspaces.map((w) => w.costUsd), 0.0001);
    let wy = y + 60;
    const itemW = halfW - 36;
    for (const ws of displayedWorkspaces) {
      fillRoundRect(ctx, PAD_X + 18, wy, itemW, wsItemH, 7, pal.pageBg, pal.borderSoft, 1);
      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      ctx.fillStyle = pal.textMain;
      ctx.font = `600 12px ${FONT_SANS}`;
      ctx.fillText(truncateText(ctx, ws.workspace, itemW - 110), PAD_X + 28, wy + 8);

      ctx.textAlign = "right";
      ctx.font = `600 12px ${FONT_MONO}`;
      ctx.fillText(formatMoney(ws.costUsd, pricing), PAD_X + 18 + itemW - 10, wy + 8);

      const barW = itemW - 20;
      fillRoundRect(ctx, PAD_X + 28, wy + 27, barW, 5, 2.5, pal.subtleBg);
      fillRoundRect(
        ctx,
        PAD_X + 28,
        wy + 27,
        Math.max(4, barW * (ws.costUsd / maxWsCost)),
        5,
        2.5,
        pal.accent,
      );

      ctx.textAlign = "left";
      ctx.fillStyle = pal.textMuted;
      ctx.font = `400 10.5px ${FONT_MONO}`;
      ctx.fillText(
        `${ws.conversations} 会话（主 ${ws.mainConversations} · 子 ${ws.subagentConversations}）`,
        PAD_X + 28,
        wy + 37,
      );
      ctx.textAlign = "right";
      ctx.fillText(
        `${formatCompactNumber(ws.totalTokens)} tok · 命中 ${formatPercent(ws.cacheHitRate)}`,
        PAD_X + 18 + itemW - 10,
        wy + 37,
      );
      wy += wsItemH + 8;
    }
  }

  // Right: Main vs Subagent
  const rx = PAD_X + halfW + colGap;
  drawCardSurface(ctx, rx, y, halfW, bottomPanelH, 16, pal);
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = pal.textMain;
  ctx.font = `650 15px ${FONT_SANS}`;
  ctx.fillText("主会话 vs 子代理分布", rx + 18, y + 16);
  ctx.fillStyle = pal.textMuted;
  ctx.font = `400 11.5px ${FONT_SANS}`;
  ctx.fillText("对比主对话与委派子代理的 Token 与费用占比", rx + 18, y + 36);

  const { byRole } = report;
  const totalRoleTokens = byRole.main.totalTokens + byRole.subagent.totalTokens;
  const mainRatio = totalRoleTokens > 0 ? byRole.main.totalTokens / totalRoleTokens : 0;
  const subRatio = totalRoleTokens > 0 ? byRole.subagent.totalTokens / totalRoleTokens : 0;

  const rBarW = halfW - 36;
  const rBarY = y + 60;
  fillRoundRect(ctx, rx + 18, rBarY, rBarW, 10, 5, pal.subtleBg);
  const mainW = rBarW * mainRatio;
  if (mainW > 0) {
    fillRoundRect(ctx, rx + 18, rBarY, mainW, 10, 5, pal.blue);
  }
  if (rBarW - mainW > 0 && subRatio > 0) {
    fillRoundRect(
      ctx,
      rx + 18 + Math.max(0, mainW - 2),
      rBarY,
      Math.min(rBarW, rBarW - mainW + 2),
      10,
      5,
      pal.positive,
    );
  }

  const statCardW = (rBarW - 10) / 2;
  const statY = rBarY + 20;
  const drawRoleStat = (
    sx: number,
    dotColor: string,
    title: string,
    ratio: number,
    costUsd: number,
    convs: number,
    tokens: number,
  ): void => {
    fillRoundRect(ctx, sx, statY, statCardW, 68, 7, pal.pageBg, pal.borderSoft, 1);
    fillRoundRect(ctx, sx + 10, statY + 12, 8, 8, 2, dotColor);
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillStyle = pal.textSec;
    ctx.font = `500 11.5px ${FONT_SANS}`;
    ctx.fillText(title, sx + 23, statY + 10);
    ctx.textAlign = "right";
    ctx.fillStyle = pal.textMuted;
    ctx.font = `500 11px ${FONT_MONO}`;
    ctx.fillText(formatPercent(ratio), sx + statCardW - 10, statY + 10);

    ctx.textAlign = "left";
    ctx.fillStyle = pal.textMain;
    ctx.font = `700 16px ${FONT_MONO}`;
    ctx.fillText(formatMoney(costUsd, pricing), sx + 10, statY + 28);

    ctx.fillStyle = pal.textMuted;
    ctx.font = `400 10.5px ${FONT_MONO}`;
    ctx.fillText(
      `${convs} 会话 · ${formatCompactNumber(tokens)} tok`,
      sx + 10,
      statY + 49,
    );
  };

  drawRoleStat(
    rx + 18,
    pal.blue,
    "主会话",
    mainRatio,
    byRole.main.costUsd,
    byRole.main.conversations,
    byRole.main.totalTokens,
  );
  drawRoleStat(
    rx + 18 + statCardW + 10,
    pal.positive,
    "子代理",
    subRatio,
    byRole.subagent.costUsd,
    byRole.subagent.conversations,
    byRole.subagent.totalTokens,
  );

  let ay = statY + 80;
  for (const agent of displayedAgents) {
    fillRoundRect(ctx, rx + 18, ay, rBarW, 28, 6, pal.pageBg, pal.borderSoft, 1);
    const isSub = agent.role === "subagent";
    const tagBg = isSub ? pal.positiveSoft : "rgba(37, 99, 235, 0.12)";
    const tagFg = isSub ? pal.positive : pal.blue;
    fillRoundRect(ctx, rx + 26, ay + 6, 44, 16, 8, tagBg);
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillStyle = tagFg;
    ctx.font = `500 10px ${FONT_SANS}`;
    ctx.fillText(isSub ? "子代理" : "主会话", rx + 48, ay + 14.5);

    ctx.textAlign = "left";
    ctx.fillStyle = pal.textMain;
    ctx.font = `500 11.5px ${FONT_MONO}`;
    ctx.fillText(truncateText(ctx, agent.agentName, rBarW - 245), rx + 78, ay + 14.5);

    ctx.textAlign = "right";
    ctx.fillStyle = pal.textMuted;
    ctx.font = `400 11px ${FONT_MONO}`;
    ctx.fillText(
      `${agent.conversations} 会话 · ${formatCompactNumber(agent.totalTokens)}`,
      rx + 18 + rBarW - 86,
      ay + 14.5,
    );

    ctx.fillStyle = pal.textMain;
    ctx.font = `600 11.5px ${FONT_MONO}`;
    ctx.fillText(formatMoney(agent.costUsd, pricing), rx + 18 + rBarW - 10, ay + 14.5);
    ay += 34;
  }

  y += bottomPanelH + 18;

  // =========================================================================
  // 7. FOOTER WATERMARK
  // =========================================================================
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = pal.textMuted;
  ctx.font = `400 10.5px ${FONT_MONO}`;
  ctx.fillText(
    "100% Local & Offline · No Server · Compliant Read-Only · github.com/xiebaiyuan/agy-usage-tracker",
    PAD_X,
    y + 6,
  );

  ctx.textAlign = "right";
  ctx.fillText(
    `${summary.conversations} 会话 · ${formatFullNumber(summary.events)} 步 · ${formatCompactNumber(summary.totalTokens)} Tokens`,
    PAD_X + CONTENT_W,
    y + 6,
  );

  return canvas;
}

export function exportScreenshotBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error("Canvas 导出 PNG Blob 失败。"));
          }
        },
        "image/png",
      );
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function exportScreenshotBase64(canvas: HTMLCanvasElement): string {
  const dataUrl = canvas.toDataURL("image/png");
  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) {
    throw new Error("Canvas 导出 PNG DataURL 失败。");
  }
  return dataUrl.slice(prefix.length);
}
