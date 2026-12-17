/**
 * Formatting, escaping, date helpers, and deterministic color palette for the dashboard UI.
 */

import { convertCurrency } from "../core/pricing.ts";
import type { CurrencyCode, PricingConfig } from "../core/types.ts";

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function escapeHtml(value: string | number | null | undefined): string {
  const str = value == null ? "" : String(value);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatCompactNumber(value: number): string {
  const n = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 100_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 100_000) return `${(n / 1_000).toFixed(0)}K`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatAxisNumber(value: number): string {
  const n = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(n);
  if (abs === 0) return "0";
  if (abs >= 1_000_000_000) {
    const v = n / 1_000_000_000;
    return `${v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, "")}B`;
  }
  if (abs >= 1_000_000) {
    const v = n / 1_000_000;
    return `${v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 1_000) {
    const v = n / 1_000;
    return `${v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(n));
}

export function formatFullNumber(value: number): string {
  const n = Number.isFinite(value) ? Math.round(value) : 0;
  return n.toLocaleString("en-US");
}

export function formatPercent(ratio: number, digits = 1): string {
  const safe = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  return `${(safe * 100).toFixed(digits)}%`;
}

export function formatMoney(
  usd: number,
  pricing: PricingConfig,
  overrideCurrency?: CurrencyCode,
): string {
  const currency = overrideCurrency ?? pricing.currency;
  const rate =
    currency === "CNY"
      ? Number.isFinite(pricing.cnyRate) && pricing.cnyRate > 0
        ? pricing.cnyRate
        : 7.2
      : 1;
  const amount = Math.max(0, Number.isFinite(usd) ? usd : 0) * rate;
  const symbol = currency === "CNY" ? "¥" : "$";
  if (amount === 0) return `${symbol}0.00`;
  if (amount >= 1000) {
    return `${symbol}${amount.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  if (amount >= 1) return `${symbol}${amount.toFixed(2)}`;
  if (amount >= 0.01) return `${symbol}${amount.toFixed(3)}`;
  return `${symbol}${amount.toFixed(4)}`;
}

export function formatMoneyAxis(usd: number, pricing: PricingConfig): string {
  const amount = Math.max(0, convertCurrency(Number.isFinite(usd) ? usd : 0, pricing));
  const symbol = pricing.currency === "CNY" ? "¥" : "$";
  if (amount === 0) return `${symbol}0`;
  if (amount >= 1000) {
    const k = amount / 1000;
    return `${symbol}${k >= 10 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  if (amount >= 10) return `${symbol}${Math.round(amount)}`;
  if (amount >= 1) return `${symbol}${amount.toFixed(1).replace(/\.0$/, "")}`;
  if (amount >= 0.1) return `${symbol}${amount.toFixed(2)}`;
  return `${symbol}${amount.toFixed(3)}`;
}

export function formatMonthZh(monthKey: string): string {
  const [y, m] = monthKey.split("-");
  if (!y || !m) return monthKey;
  return `${y} 年 ${Number(m)} 月`;
}

export function formatDateZh(dateKey: string): string {
  const parts = dateKey.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return dateKey;
  }
  const [y, m, d] = parts;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = WEEKDAY_ZH[dt.getUTCDay()] ?? "";
  return `${y}年${m}月${d}日 ${weekday}`;
}

export function formatTimeHm(iso: string | null, tzOffsetMinutes: number): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const shifted = new Date(ms + tzOffsetMinutes * 60_000);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatRelativeDate(iso: string | null, tzOffsetMinutes: number): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const shifted = new Date(ms + tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shiftMonthKey(monthKey: string, deltaMonths: number): string {
  const [y, m] = monthKey.split("-").map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m)) return monthKey;
  const total = y * 12 + (m - 1) + deltaMonths;
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  return `${ny}-${String(nm).padStart(2, "0")}`;
}

export function getCurrentMonthKey(tzOffsetMinutes: number): string {
  const shifted = new Date(Date.now() + tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/** Curated low-saturation modern engineering palette (high contrast in both light and dark modes). */
const KNOWN_MODEL_COLORS: Record<string, string> = {
  "gemini-4-neon": "#10B981", // jade emerald
  "gemini-4-carbon": "#3B82F6", // crisp indigo-blue
  "gemini-4-hydrogen": "#06B6D4", // refined cyan
  "gemini-3.8-flash": "#14B8A6", // soft teal
  "gemini-3.6-flash": "#22C55E", // fresh green
  "gemini-3.1-pro": "#8B5CF6", // violet
  "gemini-2.5-pro": "#6366F1", // muted indigo
  "gemini-2.5-flash": "#0EA5E9", // sky blue
  "claude-sonnet-4": "#F59E0B", // warm amber
  "claude-opus-4": "#F43F5E", // coral rose
  checkpoint: "#78716C", // warm stone
  other: "#9CA3AF",
};

const FALLBACK_PALETTE = [
  "#10B981",
  "#3B82F6",
  "#F59E0B",
  "#8B5CF6",
  "#F43F5E",
  "#06B6D4",
  "#14B8A6",
  "#6366F1",
  "#EC4899",
  "#78716C",
];

export function getModelColor(modelFamily: string, indexHint?: number): string {
  const key = modelFamily.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(KNOWN_MODEL_COLORS, key)) {
    return KNOWN_MODEL_COLORS[key];
  }
  for (const [known, color] of Object.entries(KNOWN_MODEL_COLORS)) {
    if (key.startsWith(`${known}-`)) return color;
  }
  if (typeof indexHint === "number" && indexHint >= 0) {
    return FALLBACK_PALETTE[indexHint % FALLBACK_PALETTE.length];
  }
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return FALLBACK_PALETTE[Math.abs(hash) % FALLBACK_PALETTE.length];
}

export function formatShortLabel(text: string, maxLen = 42): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}
