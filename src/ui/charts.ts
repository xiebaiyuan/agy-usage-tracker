/**
 * Monthly calendar heatmap, single-day drill-down panel, and responsive SVG trend chart.
 */

import { getModelDisplayLabel } from "../core/pricing.ts";
import type {
  DayDetailPayload,
  HeatmapDayBucket,
  ModelBreakdownItem,
  PricingConfig,
  TimeSeriesBucket,
} from "../core/types.ts";
import {
  escapeHtml,
  formatAxisNumber,
  formatCompactNumber,
  formatDateZh,
  formatFullNumber,
  formatMoney,
  formatMoneyAxis,
  formatMonthZh,
  formatPercent,
  formatShortLabel,
  formatTimeHm,
  getModelColor,
} from "./format.ts";

export type HeatmapMetric = "totalTokens" | "costUsd" | "ioTokens" | "events";
export type TrendGranularity = "daily" | "weekly" | "monthly";
export type TrendMetric = "tokens" | "cost";

const WEEKDAY_HEADERS = ["一", "二", "三", "四", "五", "六", "日"];

/** Global floating tooltip management (viewport-clamped). */
function getTooltipEl(): HTMLDivElement {
  let el = document.getElementById("agy-floating-tooltip") as HTMLDivElement | null;
  if (!el) {
    el = document.createElement("div");
    el.id = "agy-floating-tooltip";
    el.className = "floating-tooltip";
    el.setAttribute("role", "tooltip");
    document.body.appendChild(el);
  }
  return el;
}

export function hideTooltip(): void {
  const el = document.getElementById("agy-floating-tooltip");
  if (el) {
    el.classList.remove("is-visible");
  }
}

export function showTooltip(html: string, clientX: number, clientY: number): void {
  const el = getTooltipEl();
  el.innerHTML = html;
  el.classList.add("is-visible");

  const margin = 12;
  const offset = 14;
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = clientX + offset;
  let top = clientY + offset;

  if (left + rect.width + margin > vw) {
    left = Math.max(margin, clientX - rect.width - offset);
  }
  if (top + rect.height + margin > vh) {
    top = Math.max(margin, clientY - rect.height - offset);
  }

  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function getHeatmapMetricValue(day: HeatmapDayBucket, metric: HeatmapMetric): number {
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

function getLevel(value: number, thresholds: [number, number, number]): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

function formatMonthTotalLabel(
  days: HeatmapDayBucket[],
  metric: HeatmapMetric,
  pricing: PricingConfig,
): string {
  let sum = 0;
  for (const d of days) sum += getHeatmapMetricValue(d, metric);
  if (sum <= 0) return "无记录";
  if (metric === "costUsd") return formatMoney(sum, pricing);
  if (metric === "events") return `${formatFullNumber(sum)} 步`;
  return `${formatCompactNumber(sum)} tok`;
}

export function renderHeatmapHtml(
  heatmap: HeatmapDayBucket[],
  metric: HeatmapMetric,
  selectedDate: string | null,
  pricing: PricingConfig,
): string {
  if (heatmap.length === 0) {
    return `<div class="empty-inline">当前筛选区间内暂无热力图数据。</div>`;
  }

  const values = heatmap.map((d) => getHeatmapMetricValue(d, metric));
  const thresholds = computeThresholds(values);

  // Group days by month in chronological order
  const monthsOrder: string[] = [];
  const monthMap = new Map<string, HeatmapDayBucket[]>();
  for (const day of heatmap) {
    let list = monthMap.get(day.month);
    if (!list) {
      list = [];
      monthMap.set(day.month, list);
      monthsOrder.push(day.month);
    }
    list.push(day);
  }

  const cardsHtml = monthsOrder
    .map((monthKey) => {
      const days = monthMap.get(monthKey) ?? [];
      if (days.length === 0) return "";
      const firstDow = days[0].dayOfWeek; // 0=Sun..6=Sat
      const leadingBlanks = (firstDow + 6) % 7; // Monday-first offset (0..6)

      const blankCells = Array.from(
        { length: leadingBlanks },
        () => '<span class="hm-cell hm-blank" aria-hidden="true"></span>',
      ).join("");

      const dayCells = days
        .map((d) => {
          const val = getHeatmapMetricValue(d, metric);
          const lvl = getLevel(val, thresholds);
          const dayNum = Number(d.date.slice(8, 10));
          const isSelected = selectedDate === d.date;
          const hasActivity = d.totalTokens > 0;
          const classes = [
            "hm-cell",
            `hm-lvl-${lvl}`,
            hasActivity ? "hm-clickable" : "hm-empty",
            isSelected ? "hm-selected" : "",
          ]
            .filter(Boolean)
            .join(" ");

          return `<button type="button" class="${classes}" data-hm-date="${escapeHtml(d.date)}" aria-label="${escapeHtml(d.date)}" aria-pressed="${isSelected ? "true" : "false"}"><span>${dayNum}</span></button>`;
        })
        .join("");

      const weekdayRow = WEEKDAY_HEADERS.map(
        (w) => `<span class="hm-dow">${w}</span>`,
      ).join("");

      return `
        <div class="hm-month-card">
          <div class="hm-month-head">
            <span class="hm-month-title">${escapeHtml(formatMonthZh(monthKey))}</span>
            <span class="hm-month-total mono">${escapeHtml(formatMonthTotalLabel(days, metric, pricing))}</span>
          </div>
          <div class="hm-weekdays">${weekdayRow}</div>
          <div class="hm-days-grid">
            ${blankCells}${dayCells}
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="hm-months-grid">${cardsHtml}</div>
    <div class="hm-footer">
      <span class="hm-hint">点击任意有数据的日期，可在下方展开当日会话与模型花费明细</span>
      <div class="hm-legend" aria-label="强度图例">
        <span>少</span>
        <span class="hm-legend-swatch hm-lvl-0"></span>
        <span class="hm-legend-swatch hm-lvl-1"></span>
        <span class="hm-legend-swatch hm-lvl-2"></span>
        <span class="hm-legend-swatch hm-lvl-3"></span>
        <span class="hm-legend-swatch hm-lvl-4"></span>
        <span>多</span>
      </div>
    </div>
  `;
}

export function bindHeatmapInteractions(
  container: HTMLElement,
  heatmap: HeatmapDayBucket[],
  pricing: PricingConfig,
  onSelectDate: (date: string) => void,
): void {
  const byDate = new Map<string, HeatmapDayBucket>();
  for (const d of heatmap) byDate.set(d.date, d);

  const buildDayTooltipHtml = (day: HeatmapDayBucket): string => {
    const title = formatDateZh(day.date);
    if (day.totalTokens <= 0) {
      return `
        <div class="tt-title">${escapeHtml(title)}</div>
        <div class="tt-empty">当日无 Token 消耗记录</div>
      `;
    }
    return `
      <div class="tt-title">${escapeHtml(title)}</div>
      <div class="tt-grid">
        <span>估算费用</span><strong class="mono">${escapeHtml(formatMoney(day.costUsd, pricing))}</strong>
        <span>总 Tokens</span><strong class="mono">${escapeHtml(formatFullNumber(day.totalTokens))}</strong>
        <span>新增输入</span><span class="mono">${escapeHtml(formatCompactNumber(day.inputTokens))}</span>
        <span>缓存读取</span><span class="mono">${escapeHtml(formatCompactNumber(day.cacheReadTokens))}</span>
        <span>输出 Tokens</span><span class="mono">${escapeHtml(formatCompactNumber(day.outputTokens))}</span>
        <span>缓存命中率</span><span class="mono tt-green">${escapeHtml(formatPercent(day.cacheHitRate))}</span>
        <span>缓存节省</span><span class="mono tt-green">${escapeHtml(formatMoney(day.cacheSavingsUsd, pricing))}</span>
        <span>推理步数</span><span class="mono">${escapeHtml(formatFullNumber(day.events))}</span>
        <span>活跃会话</span><span class="mono">${day.conversations}（主 ${day.mainConversations} · 子 ${day.subagentConversations}）</span>
      </div>
      <div class="tt-foot">点击查看当日会话明细</div>
    `;
  };

  container.onmousemove = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    const cell = target?.closest<HTMLElement>("[data-hm-date]");
    if (!cell) {
      hideTooltip();
      return;
    }
    const date = cell.dataset.hmDate;
    const day = date ? byDate.get(date) : undefined;
    if (!day) {
      hideTooltip();
      return;
    }
    showTooltip(buildDayTooltipHtml(day), event.clientX, event.clientY);
  };

  container.onmouseleave = () => {
    hideTooltip();
  };

  container.onclick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    const cell = target?.closest<HTMLElement>("[data-hm-date]");
    if (!cell) return;
    const date = cell.dataset.hmDate;
    if (!date) return;
    const day = byDate.get(date);
    if (!day || day.totalTokens <= 0) return;
    hideTooltip();
    onSelectDate(date);
  };
}

export function renderDayDrilldownHtml(
  selectedDate: string | null,
  loading: boolean,
  error: string | null,
  details: DayDetailPayload | null,
  pricing: PricingConfig,
): string {
  if (!selectedDate) return "";

  if (loading) {
    return `
      <div class="drilldown-panel">
        <div class="drilldown-head">
          <div>
            <h3 class="drilldown-title">${escapeHtml(formatDateZh(selectedDate))} · 单日明细</h3>
          </div>
          <button type="button" class="btn-close" data-action="close-drilldown" aria-label="关闭单日明细">✕</button>
        </div>
        <div class="drilldown-loading">正在加载当日会话详情…</div>
      </div>
    `;
  }

  if (error) {
    return `
      <div class="drilldown-panel">
        <div class="drilldown-head">
          <h3 class="drilldown-title">${escapeHtml(formatDateZh(selectedDate))} · 单日明细</h3>
          <button type="button" class="btn-close" data-action="close-drilldown" aria-label="关闭单日明细">✕</button>
        </div>
        <div class="alert-error">${escapeHtml(error)}</div>
      </div>
    `;
  }

  if (!details || details.conversations.length === 0) {
    return `
      <div class="drilldown-panel">
        <div class="drilldown-head">
          <h3 class="drilldown-title">${escapeHtml(formatDateZh(selectedDate))} · 单日明细</h3>
          <button type="button" class="btn-close" data-action="close-drilldown" aria-label="关闭单日明细">✕</button>
        </div>
        <div class="empty-inline">该日期在当前筛选条件下没有消耗记录。</div>
      </div>
    `;
  }

  const s = details.summary;
  const convCards = details.conversations
    .map((conv) => {
      const startHm = formatTimeHm(conv.firstEventAt, details.tzOffsetMinutes);
      const endHm = formatTimeHm(conv.lastEventAt, details.tzOffsetMinutes);
      const timeRange =
        startHm && endHm ? (startHm === endHm ? startHm : `${startHm} – ${endHm}`) : "";

      const roleBadge =
        conv.role === "subagent"
          ? `<span class="badge badge-sub">子代理${conv.agentName ? ` · ${escapeHtml(conv.agentName)}` : ""}</span>`
          : '<span class="badge badge-main">主会话</span>';

      const modelRows = conv.models
        .map(
          (m) => `
          <tr>
            <td>
              <span class="dot-label">
                <span class="color-dot" style="background:${getModelColor(m.modelFamily)}"></span>
                <span>${escapeHtml(m.label)}</span>
              </span>
              ${
                m.rawModels.length > 0
                  ? `<div class="sub-mono">${escapeHtml(m.rawModels.join(", "))}</div>`
                  : ""
              }
            </td>
            <td class="num mono">${formatFullNumber(m.events)}</td>
            <td class="num mono">${formatCompactNumber(m.inputTokens)}</td>
            <td class="num mono">${formatCompactNumber(m.cacheReadTokens)}</td>
            <td class="num mono">${formatCompactNumber(m.outputTokens)}</td>
            <td class="num mono">${formatPercent(m.cacheHitRate)}</td>
            <td class="num mono strong">${escapeHtml(formatMoney(m.costUsd, pricing))}</td>
          </tr>
        `,
        )
        .join("");

      const stepsHtml =
        conv.steps.length > 0
          ? `
          <details class="step-details">
            <summary>查看步骤时间线（${conv.steps.length} 步）</summary>
            <div class="table-scroll">
              <table class="data-table data-table-compact">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>类型</th>
                    <th>模型</th>
                    <th class="num">输入</th>
                    <th class="num">缓存</th>
                    <th class="num">输出</th>
                    <th class="num">费用</th>
                  </tr>
                </thead>
                <tbody>
                  ${conv.steps
                    .map(
                      (st) => `
                    <tr>
                      <td class="mono">${escapeHtml(formatTimeHm(st.createdAt, details.tzOffsetMinutes))}</td>
                      <td class="mono">${escapeHtml(st.type)}</td>
                      <td class="mono">${escapeHtml(st.rawModel ?? st.modelFamily)}</td>
                      <td class="num mono">${formatCompactNumber(st.inputTokens)}</td>
                      <td class="num mono">${formatCompactNumber(st.cacheReadTokens)}</td>
                      <td class="num mono">${formatCompactNumber(st.outputTokens)}</td>
                      <td class="num mono">${escapeHtml(formatMoney(st.costUsd, pricing))}</td>
                    </tr>
                  `,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          </details>
        `
          : "";

      return `
        <article class="drilldown-conv-card">
          <div class="drilldown-conv-top">
            <div class="drilldown-conv-meta">
              <div class="drilldown-conv-title" title="${escapeHtml(conv.title)}">${escapeHtml(conv.title || conv.conversationId.slice(0, 8))}</div>
              <div class="drilldown-conv-tags">
                ${roleBadge}
                <span class="badge badge-muted">${escapeHtml(conv.workspace)}</span>
                ${timeRange ? `<span class="badge badge-outline mono">${escapeHtml(timeRange)}</span>` : ""}
                <span class="badge badge-outline mono" title="Conversation ID">${escapeHtml(conv.conversationId.slice(0, 8))}</span>
              </div>
            </div>
            <div class="drilldown-conv-stats">
              <div class="drilldown-cost mono">${escapeHtml(formatMoney(conv.costUsd, pricing))}</div>
              <div class="drilldown-sub mono">${formatCompactNumber(conv.totalTokens)} tok · 命中 ${formatPercent(conv.cacheHitRate)} · ${conv.events} 步</div>
            </div>
          </div>
          <div class="table-scroll">
            <table class="data-table data-table-compact">
              <thead>
                <tr>
                  <th>模型</th>
                  <th class="num">步数</th>
                  <th class="num">新增输入</th>
                  <th class="num">缓存读取</th>
                  <th class="num">输出</th>
                  <th class="num">命中率</th>
                  <th class="num">费用</th>
                </tr>
              </thead>
              <tbody>${modelRows}</tbody>
            </table>
          </div>
          ${stepsHtml}
        </article>
      `;
    })
    .join("");

  return `
    <div class="drilldown-panel">
      <div class="drilldown-head">
        <div>
          <h3 class="drilldown-title">${escapeHtml(formatDateZh(details.date))} · 当日花费来源</h3>
          <div class="drilldown-summary-strip mono">
            <span>估算费用 <strong>${escapeHtml(formatMoney(s.costUsd, pricing))}</strong></span>
            <span>缓存节省 <strong class="text-positive">${escapeHtml(formatMoney(s.cacheSavingsUsd, pricing))}</strong></span>
            <span>总 Tokens <strong>${escapeHtml(formatCompactNumber(s.totalTokens))}</strong></span>
            <span>命中率 <strong>${escapeHtml(formatPercent(s.cacheHitRate))}</strong></span>
            <span>会话 <strong>${s.conversations}</strong>（主 ${s.mainConversations} · 子 ${s.subagentConversations}）</span>
            <span>步数 <strong>${formatFullNumber(s.events)}</strong></span>
          </div>
        </div>
        <button type="button" class="btn-close" data-action="close-drilldown" aria-label="关闭单日明细">✕</button>
      </div>
      <div class="drilldown-conv-list">
        ${convCards}
      </div>
    </div>
  `;
}

/** Nice axis ceiling rounding for clean ticks. */
function niceCeiling(maxVal: number): number {
  if (!Number.isFinite(maxVal) || maxVal <= 0) return 1;
  const exp = Math.floor(Math.log10(maxVal));
  const base = 10 ** exp;
  const fraction = maxVal / base;
  let niceFrac = 10;
  if (fraction <= 1) niceFrac = 1;
  else if (fraction <= 1.5) niceFrac = 1.5;
  else if (fraction <= 2) niceFrac = 2;
  else if (fraction <= 2.5) niceFrac = 2.5;
  else if (fraction <= 3) niceFrac = 3;
  else if (fraction <= 4) niceFrac = 4;
  else if (fraction <= 5) niceFrac = 5;
  else if (fraction <= 6) niceFrac = 6;
  else if (fraction <= 8) niceFrac = 8;
  return niceFrac * base;
}

function formatXAxisTick(
  bucket: TimeSeriesBucket,
  granularity: TrendGranularity,
  totalCount: number,
): string {
  if (granularity === "monthly") {
    return bucket.key;
  }
  if (granularity === "weekly") {
    return bucket.key.slice(5); // "W48"
  }
  // daily: show MM-DD
  if (totalCount > 45) {
    return bucket.key.slice(5);
  }
  return bucket.key.slice(5);
}

interface CostSeriesDef {
  key: string;
  label: string;
  color: string;
}

const TOKEN_SERIES = [
  { key: "cacheReadTokens", label: "缓存读取", color: "#10B981" },
  { key: "inputTokens", label: "新增输入", color: "#3B82F6" },
  { key: "outputTokens", label: "输出 Tokens", color: "#F59E0B" },
] as const;

const COST_COMPONENT_FALLBACK_SERIES = [
  { key: "inputCostUsd", label: "输入费用", color: "#3B82F6" },
  { key: "cacheReadCostUsd", label: "缓存费用", color: "#10B981" },
  { key: "outputCostUsd", label: "输出费用", color: "#F59E0B" },
] as const;

export interface TrendChartRenderMeta {
  buckets: TimeSeriesBucket[];
  granularity: TrendGranularity;
  metric: TrendMetric;
  costSeries: CostSeriesDef[];
  useModelCostStack: boolean;
}

export function renderTrendChart(
  container: HTMLElement,
  buckets: TimeSeriesBucket[],
  byModel: ModelBreakdownItem[],
  granularity: TrendGranularity,
  metric: TrendMetric,
  pricing: PricingConfig,
): TrendChartRenderMeta {
  const hasAnyData = buckets.some((b) =>
    metric === "cost" ? b.costUsd > 0 : b.totalTokens > 0,
  );

  if (buckets.length === 0 || !hasAnyData) {
    container.innerHTML = `<div class="empty-inline">当前筛选区间内暂无趋势数据。</div>`;
    return {
      buckets,
      granularity,
      metric,
      costSeries: [],
      useModelCostStack: false,
    };
  }

  // Determine model series for stacked cost chart (top 5 models + "other")
  const useModelCostStack = buckets.some(
    (b) => b.costByModelUsd && Object.keys(b.costByModelUsd).length > 0,
  );
  const topModelFamilies = byModel.slice(0, 5).map((m) => m.modelFamily);
  const topModelSet = new Set(topModelFamilies);
  const hasOtherModel =
    useModelCostStack &&
    buckets.some(
      (b) =>
        b.costByModelUsd &&
        Object.keys(b.costByModelUsd).some((k) => !topModelSet.has(k)),
    );

  const costSeries: CostSeriesDef[] = useModelCostStack
    ? [
        ...topModelFamilies.map((mf, i) => ({
          key: mf,
          label: getModelDisplayLabel(mf, pricing),
          color: getModelColor(mf, i),
        })),
        ...(hasOtherModel
          ? [{ key: "__other__", label: "其他模型", color: "#94a3b8" }]
          : []),
      ]
    : COST_COMPONENT_FALLBACK_SERIES.map((s) => ({ ...s }));

  // Measure available width so SVG text is never stretched
  const measuredWidth = Math.max(300, Math.round(container.clientWidth || 720));
  const svgWidth = measuredWidth;
  const svgHeight = measuredWidth < 460 ? 220 : 252;
  const padLeft = measuredWidth < 460 ? 48 : 58;
  const padRight = 14;
  const padTop = 16;
  const padBottom = 34;
  const plotW = Math.max(120, svgWidth - padLeft - padRight);
  const plotH = Math.max(100, svgHeight - padTop - padBottom);

  const totals = buckets.map((b) =>
    metric === "cost" ? b.costUsd : b.totalTokens,
  );
  const maxRaw = Math.max(...totals, 0);
  // For cost in CNY, compute nice ceiling in display currency then divide back to USD so ticks are clean integers
  const rate = metric === "cost" && pricing.currency === "CNY" ? pricing.cnyRate : 1;
  const yMaxDisplay = niceCeiling(maxRaw * rate);
  const yMax = yMaxDisplay / rate;

  const tickCount = 4;
  const gridLines: string[] = [];
  for (let i = 0; i <= tickCount; i += 1) {
    const ratio = i / tickCount;
    const val = yMax * (1 - ratio);
    const y = padTop + plotH * ratio;
    const label =
      metric === "cost"
        ? formatMoneyAxis(val, pricing)
        : formatAxisNumber(val);
    gridLines.push(`
      <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${svgWidth - padRight}" y2="${y.toFixed(1)}" class="chart-grid-line" />
      <text x="${padLeft - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="chart-axis-text">${escapeHtml(label)}</text>
    `);
  }

  const n = buckets.length;
  const slotW = plotW / n;
  const barW = Math.max(2, Math.min(34, slotW * (n > 40 ? 0.78 : 0.62)));

  // Smart X-axis tick skipping
  const minLabelGap = granularity === "monthly" ? 66 : 52;
  const maxLabels = Math.max(2, Math.floor(plotW / minLabelGap));
  const step = Math.max(1, Math.ceil(n / maxLabels));

  const barsHtml: string[] = [];
  const xLabelsHtml: string[] = [];

  for (let i = 0; i < n; i += 1) {
    const b = buckets[i];
    const slotX = padLeft + i * slotW;
    const barX = slotX + (slotW - barW) / 2;

    const segments: Array<{ value: number; color: string }> = [];
    if (metric === "tokens") {
      segments.push(
        { value: b.cacheReadTokens, color: TOKEN_SERIES[0].color },
        { value: b.inputTokens, color: TOKEN_SERIES[1].color },
        { value: b.outputTokens, color: TOKEN_SERIES[2].color },
      );
    } else if (useModelCostStack && b.costByModelUsd) {
      let otherVal = 0;
      for (const [k, v] of Object.entries(b.costByModelUsd)) {
        if (!topModelSet.has(k)) otherVal += v;
      }
      for (const def of costSeries) {
        const val =
          def.key === "__other__"
            ? otherVal
            : (b.costByModelUsd[def.key] ?? 0);
        if (val > 0) segments.push({ value: val, color: def.color });
      }
    } else {
      segments.push(
        { value: b.inputCostUsd, color: COST_COMPONENT_FALLBACK_SERIES[0].color },
        { value: b.cacheReadCostUsd, color: COST_COMPONENT_FALLBACK_SERIES[1].color },
        { value: b.outputCostUsd, color: COST_COMPONENT_FALLBACK_SERIES[2].color },
      );
    }

    let acc = 0;
    const activeSegments = segments.filter((s) => s.value > 0);
    const rects: string[] = [];
    activeSegments.forEach((seg, segIdx) => {
      const yBottom = padTop + plotH * (1 - acc / yMax);
      acc += seg.value;
      const yTop = padTop + plotH * (1 - acc / yMax);
      const h = Math.max(1, yBottom - yTop);
      const isTopSegment = segIdx === activeSegments.length - 1;
      const rx = isTopSegment ? Math.min(3.5, barW / 2, h / 2) : 1;
      rects.push(
        `<rect x="${barX.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${seg.color}" rx="${rx.toFixed(1)}" />`,
      );
    });

    barsHtml.push(`
      <g class="chart-col" data-col-idx="${i}">
        <rect class="chart-hover-band" x="${slotX.toFixed(1)}" y="${padTop}" width="${slotW.toFixed(1)}" height="${plotH}" rx="4" />
        ${rects.join("")}
      </g>
    `);

    const isLast = i === n - 1;
    const shouldLabel =
      i % step === 0 || (isLast && (n - 1) % step >= Math.ceil(step * 0.6));
    if (shouldLabel) {
      const cx = slotX + slotW / 2;
      const textAnchor = i === 0 ? "start" : isLast ? "end" : "middle";
      const tx = i === 0 ? Math.max(padLeft, cx) : isLast ? Math.min(svgWidth - padRight, cx) : cx;
      xLabelsHtml.push(
        `<text x="${tx.toFixed(1)}" y="${svgHeight - 10}" text-anchor="${textAnchor}" class="chart-axis-text">${escapeHtml(formatXAxisTick(b, granularity, n))}</text>`,
      );
    }
  }

  const legendItems =
    metric === "tokens"
      ? TOKEN_SERIES.map((s) => ({ label: s.label, color: s.color }))
      : costSeries.map((s) => ({ label: s.label, color: s.color }));

  const legendHtml = legendItems
    .map(
      (item) => `
      <span class="chart-legend-item">
        <span class="color-dot" style="background:${item.color}"></span>
        <span>${escapeHtml(item.label)}</span>
      </span>
    `,
    )
    .join("");

  container.innerHTML = `
    <div class="svg-chart-wrap">
      <svg class="trend-svg" viewBox="0 0 ${svgWidth} ${svgHeight}" width="100%" height="${svgHeight}" role="img" aria-label="Token 与费用消耗趋势图">
        <g class="chart-grid">${gridLines.join("")}</g>
        <g class="chart-bars">${barsHtml.join("")}</g>
        <g class="chart-x-axis">${xLabelsHtml.join("")}</g>
      </svg>
    </div>
    <div class="chart-legend">${legendHtml}</div>
  `;

  return {
    buckets,
    granularity,
    metric,
    costSeries,
    useModelCostStack,
  };
}

export function bindTrendChartInteractions(
  container: HTMLElement,
  meta: TrendChartRenderMeta,
  pricing: PricingConfig,
  onClickDate?: (date: string) => void,
): void {
  const buildBucketTooltip = (b: TimeSeriesBucket): string => {
    const title =
      meta.granularity === "daily"
        ? formatDateZh(b.key)
        : meta.granularity === "weekly"
          ? `${b.key}（${b.startDate} ~ ${b.endDate}）`
          : formatMonthZh(b.key);

    if (b.totalTokens <= 0) {
      return `
        <div class="tt-title">${escapeHtml(title)}</div>
        <div class="tt-empty">该时段无消耗记录</div>
      `;
    }

    if (meta.metric === "cost" && meta.useModelCostStack && b.costByModelUsd) {
      const sortedModels = Object.entries(b.costByModelUsd)
        .filter(([, v]) => v > 0)
        .sort((a, c) => c[1] - a[1]);
      const modelLines = sortedModels
        .slice(0, 6)
        .map(([mf, usd]) => {
          const label = formatShortLabel(getModelDisplayLabel(mf, pricing), 22);
          return `
            <span class="dot-label"><span class="color-dot" style="background:${getModelColor(mf)}"></span>${escapeHtml(label)}</span>
            <span class="mono">${escapeHtml(formatMoney(usd, pricing))}</span>
          `;
        })
        .join("");

      const extraNote =
        meta.granularity === "daily" && onClickDate
          ? '<div class="tt-foot">点击柱子可下钻查看当日明细</div>'
          : "";

      return `
        <div class="tt-title">${escapeHtml(title)}</div>
        <div class="tt-grid">
          <span>估算总费用</span><strong class="mono">${escapeHtml(formatMoney(b.costUsd, pricing))}</strong>
          <span>缓存节省</span><span class="mono tt-green">${escapeHtml(formatMoney(b.cacheSavingsUsd, pricing))}</span>
          <span>总 Tokens</span><span class="mono">${escapeHtml(formatCompactNumber(b.totalTokens))}</span>
          ${modelLines}
        </div>
        ${extraNote}
      `;
    }

    const extraNote =
      meta.granularity === "daily" && onClickDate
        ? '<div class="tt-foot">点击柱子可下钻查看当日明细</div>'
        : "";

    return `
      <div class="tt-title">${escapeHtml(title)}</div>
      <div class="tt-grid">
        <span>总 Tokens</span><strong class="mono">${escapeHtml(formatFullNumber(b.totalTokens))}</strong>
        <span class="dot-label"><span class="color-dot" style="background:#10B981"></span>缓存读取</span><span class="mono">${escapeHtml(formatCompactNumber(b.cacheReadTokens))}</span>
        <span class="dot-label"><span class="color-dot" style="background:#3B82F6"></span>新增输入</span><span class="mono">${escapeHtml(formatCompactNumber(b.inputTokens))}</span>
        <span class="dot-label"><span class="color-dot" style="background:#F59E0B"></span>输出 Tokens</span><span class="mono">${escapeHtml(formatCompactNumber(b.outputTokens))}</span>
        <span>缓存命中率</span><span class="mono tt-green">${escapeHtml(formatPercent(b.cacheHitRate))}</span>
        <span>估算费用</span><strong class="mono">${escapeHtml(formatMoney(b.costUsd, pricing))}</strong>
        <span>活跃会话 / 步数</span><span class="mono">${b.conversations} 会话 · ${formatFullNumber(b.events)} 步</span>
      </div>
      ${extraNote}
    `;
  };

  let activeCol: Element | null = null;
  const barsGroup = container.querySelector(".chart-bars");

  container.onmousemove = (event: MouseEvent) => {
    const target = event.target as Element | null;
    const col = target?.closest("[data-col-idx]");
    if (activeCol && activeCol !== col) {
      activeCol.classList.remove("is-hovered");
    }
    if (!col) {
      activeCol = null;
      barsGroup?.classList.remove("has-hover");
      hideTooltip();
      return;
    }
    activeCol = col;
    col.classList.add("is-hovered");
    barsGroup?.classList.add("has-hover");
    const idx = Number((col as HTMLElement).dataset.colIdx);
    const bucket = meta.buckets[idx];
    if (!bucket) {
      hideTooltip();
      return;
    }
    showTooltip(buildBucketTooltip(bucket), event.clientX, event.clientY);
  };

  container.onmouseleave = () => {
    if (activeCol) {
      activeCol.classList.remove("is-hovered");
      activeCol = null;
    }
    barsGroup?.classList.remove("has-hover");
    hideTooltip();
  };

  container.onclick = (event: MouseEvent) => {
    if (meta.granularity !== "daily" || !onClickDate) return;
    const target = event.target as Element | null;
    const col = target?.closest("[data-col-idx]");
    if (!col) return;
    const idx = Number((col as HTMLElement).dataset.colIdx);
    const bucket = meta.buckets[idx];
    if (!bucket || bucket.totalTokens <= 0) return;
    hideTooltip();
    onClickDate(bucket.key);
  };
}
