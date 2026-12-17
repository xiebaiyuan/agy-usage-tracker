/**
 * Model name normalization, default API pricing table, and cost/savings calculations.
 * Pure TypeScript — ZERO Node.js built-in dependencies.
 */

import type {
  CurrencyCode,
  ModelPriceEntry,
  PricingConfig,
  PricingPatch,
} from "./types.ts";

export const PRICING_SCHEMA_VERSION = 1;
export const DEFAULT_CNY_RATE = 7.2;

export const DEFAULT_FALLBACK_PRICE: ModelPriceEntry = {
  label: "Unknown Model (Fallback)",
  input: 2.0,
  cacheRead: 0.2,
  output: 10.0,
};

/** Default API prices in USD per 1,000,000 tokens. */
export const DEFAULT_MODEL_PRICES: Record<string, ModelPriceEntry> = {
  "gemini-4-neon": {
    label: "Gemini 4 Neon",
    input: 3.0,
    cacheRead: 0.15,
    output: 15.0,
  },
  "gemini-4-carbon": {
    label: "Gemini 4 Carbon",
    input: 4.0,
    cacheRead: 0.2,
    output: 20.0,
  },
  "gemini-4-hydrogen": {
    label: "Gemini 4 Hydrogen",
    input: 1.5,
    cacheRead: 0.075,
    output: 7.5,
  },
  "gemini-3.8-flash": {
    label: "Gemini 3.8 Flash",
    input: 0.75,
    cacheRead: 0.075,
    output: 3.75,
  },
  "gemini-3.6-flash": {
    label: "Gemini 3.6 Flash",
    input: 0.75,
    cacheRead: 0.075,
    output: 3.75,
  },
  "gemini-3.1-pro": {
    label: "Gemini 3.1 Pro",
    input: 2.0,
    cacheRead: 0.2,
    output: 12.0,
  },
  "gemini-2.5-pro": {
    label: "Gemini 2.5 Pro",
    input: 1.25,
    cacheRead: 0.125,
    output: 10.0,
  },
  "gemini-2.5-flash": {
    label: "Gemini 2.5 Flash",
    input: 0.3,
    cacheRead: 0.03,
    output: 2.5,
  },
  "claude-sonnet-4": {
    label: "Claude Sonnet 4",
    input: 3.0,
    cacheRead: 0.3,
    output: 15.0,
  },
  "claude-opus-4": {
    label: "Claude Opus 4",
    input: 15.0,
    cacheRead: 1.5,
    output: 75.0,
  },
  checkpoint: {
    label: "Session Checkpoint",
    input: 1.5,
    cacheRead: 0.075,
    output: 7.5,
  },
};

export interface NormalizedModelInfo {
  rawModel: string | null;
  modelFamily: string;
  effortTier: string | null;
}

export interface ResolvedModelPrice {
  key: string;
  price: ModelPriceEntry;
  isFallback: boolean;
}

export interface TokenCostBreakdown {
  inputCostUsd: number;
  cacheReadCostUsd: number;
  outputCostUsd: number;
  costUsd: number;
  cacheSavingsUsd: number;
}

const EFFORT_TIER_REGEX =
  /-(xhigh|extra-high|extra_high|extra|high|medium|med|low|minimal|thinking)$/i;

const DATE_OR_PREVIEW_SUFFIX_REGEX =
  /-(?:preview|exp|experimental)(?:-[0-9a-z-]+)?$|-(?:\d{8}|\d{4}-\d{2}-\d{2})$/i;

function sanitizeRate(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return fallback;
  }
  return n;
}

function sanitizePriceEntry(
  entry: Partial<ModelPriceEntry> | undefined,
  fallback: ModelPriceEntry,
  key: string,
): ModelPriceEntry {
  const label =
    typeof entry?.label === "string" && entry.label.trim().length > 0
      ? entry.label.trim()
      : fallback.label || key;
  return {
    label,
    input: sanitizeRate(entry?.input, fallback.input),
    cacheRead: sanitizeRate(entry?.cacheRead, fallback.cacheRead),
    output: sanitizeRate(entry?.output, fallback.output),
    ...(entry?.isCustom ? { isCustom: true } : {}),
  };
}

export function createDefaultPricingConfig(): PricingConfig {
  const models: Record<string, ModelPriceEntry> = {};
  for (const [key, entry] of Object.entries(DEFAULT_MODEL_PRICES)) {
    models[key] = { ...entry };
  }
  return {
    version: PRICING_SCHEMA_VERSION,
    currency: "USD",
    cnyRate: DEFAULT_CNY_RATE,
    models,
    fallbackPrice: { ...DEFAULT_FALLBACK_PRICE },
  };
}

export function mergePricingConfig(
  base: PricingConfig,
  patch?: PricingPatch | null,
): PricingConfig {
  const models: Record<string, ModelPriceEntry> = {};
  for (const [k, v] of Object.entries(base.models)) {
    models[k] = { ...v };
  }

  let currency: CurrencyCode = base.currency === "CNY" ? "CNY" : "USD";
  let cnyRate = sanitizeRate(base.cnyRate, DEFAULT_CNY_RATE);
  if (cnyRate <= 0) cnyRate = DEFAULT_CNY_RATE;
  let fallbackPrice: ModelPriceEntry = { ...base.fallbackPrice };

  if (patch) {
    if (patch.currency === "USD" || patch.currency === "CNY") {
      currency = patch.currency;
    }
    if (patch.cnyRate !== undefined) {
      const candidate = sanitizeRate(patch.cnyRate, cnyRate);
      if (candidate > 0) cnyRate = candidate;
    }
    if (patch.fallbackPrice) {
      fallbackPrice = sanitizePriceEntry(
        patch.fallbackPrice,
        fallbackPrice,
        "fallback",
      );
    }
    if (patch.models && typeof patch.models === "object") {
      for (const [rawKey, entry] of Object.entries(patch.models)) {
        const key = rawKey.trim().toLowerCase();
        if (!key || !entry || typeof entry !== "object") continue;
        const existing = models[key] ?? DEFAULT_FALLBACK_PRICE;
        const isDefault = Object.prototype.hasOwnProperty.call(
          DEFAULT_MODEL_PRICES,
          key,
        );
        models[key] = sanitizePriceEntry(
          {
            ...entry,
            isCustom: entry.isCustom ?? !isDefault,
          },
          existing,
          key,
        );
      }
    }
  }

  return {
    version: PRICING_SCHEMA_VERSION,
    currency,
    cnyRate,
    models,
    fallbackPrice,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Normalize a raw transcript model string into a canonical model family + effort tier.
 *
 * Examples:
 * - "gemini-4-neon-xhigh"     -> { modelFamily: "gemini-4-neon", effortTier: "xhigh" }
 * - "gemini-4-neon-high"      -> { modelFamily: "gemini-4-neon", effortTier: "high" }
 * - "models/gemini-2.5-pro"   -> { modelFamily: "gemini-2.5-pro", effortTier: null }
 * - null + type "CHECKPOINT"  -> { modelFamily: "checkpoint", effortTier: null }
 */
export function normalizeModelName(
  rawModel: string | null | undefined,
  eventType?: string,
): NormalizedModelInfo {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed) {
    if (eventType && eventType.toUpperCase() === "CHECKPOINT") {
      return {
        rawModel: null,
        modelFamily: "checkpoint",
        effortTier: null,
      };
    }
    return {
      rawModel: null,
      modelFamily: "unknown",
      effortTier: null,
    };
  }

  // Strip optional resource path prefix like "models/" or "publishers/google/models/"
  const withoutPrefix = trimmed.replace(/^(?:publishers\/[^/]+\/)?models\//i, "");
  const lowered = withoutPrefix.toLowerCase();

  let modelFamily = lowered;
  let effortTier: string | null = null;

  const effortMatch = EFFORT_TIER_REGEX.exec(modelFamily);
  if (effortMatch) {
    const rawTier = effortMatch[1].toLowerCase();
    effortTier =
      rawTier === "extra-high" || rawTier === "extra_high"
        ? "xhigh"
        : rawTier === "med"
          ? "medium"
          : rawTier;
    const stripped = modelFamily.slice(0, effortMatch.index);
    if (stripped.length > 0) {
      modelFamily = stripped;
    }
  }

  return {
    rawModel: trimmed,
    modelFamily,
    effortTier,
  };
}

/**
 * Resolve a model name/family against a PricingConfig.
 * Lookup order:
 * 1. Exact key match (raw lowercased or normalized family)
 * 2. Stripped date/preview suffix exact match
 * 3. Longest prefix match bounded by "-" (e.g. "claude-sonnet-4-20250514" -> "claude-sonnet-4")
 * 4. Fallback price entry (with isFallback: true)
 */
export function resolveModelPrice(
  modelNameOrFamily: string,
  pricing: PricingConfig,
): ResolvedModelPrice {
  const rawLower = modelNameOrFamily.trim().toLowerCase();
  if (rawLower && Object.prototype.hasOwnProperty.call(pricing.models, rawLower)) {
    return {
      key: rawLower,
      price: pricing.models[rawLower],
      isFallback: false,
    };
  }

  const normalized = normalizeModelName(modelNameOrFamily).modelFamily;
  if (Object.prototype.hasOwnProperty.call(pricing.models, normalized)) {
    return {
      key: normalized,
      price: pricing.models[normalized],
      isFallback: false,
    };
  }

  const strippedDate = normalized.replace(DATE_OR_PREVIEW_SUFFIX_REGEX, "");
  if (
    strippedDate !== normalized &&
    Object.prototype.hasOwnProperty.call(pricing.models, strippedDate)
  ) {
    return {
      key: strippedDate,
      price: pricing.models[strippedDate],
      isFallback: false,
    };
  }

  const candidateKeys = Object.keys(pricing.models).sort(
    (a, b) => b.length - a.length,
  );
  for (const key of candidateKeys) {
    if (normalized.startsWith(`${key}-`)) {
      return {
        key,
        price: pricing.models[key],
        isFallback: false,
      };
    }
  }

  return {
    key: normalized || "unknown",
    price: pricing.fallbackPrice,
    isFallback: true,
  };
}

/**
 * Format a human-readable model label when a model is not in the pricing table.
 */
export function getModelDisplayLabel(
  modelFamily: string,
  pricing: PricingConfig,
): string {
  const resolved = resolveModelPrice(modelFamily, pricing);
  if (!resolved.isFallback && resolved.key === modelFamily) {
    return resolved.price.label;
  }
  if (!resolved.isFallback && modelFamily.startsWith(`${resolved.key}-`)) {
    return modelFamily;
  }
  if (modelFamily === "checkpoint") {
    return pricing.models.checkpoint?.label ?? "Session Checkpoint";
  }
  if (modelFamily === "unknown") {
    return "Unknown Model";
  }
  return modelFamily
    .split("-")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

/**
 * Calculate token costs and cache savings in USD.
 * Note: Antigravity's `input_tokens` represents UNCACHED input tokens, separate from `cache_read_tokens`.
 */
export function calculateTokenCost(
  inputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
  price: ModelPriceEntry,
): TokenCostBreakdown {
  const safeInput = Math.max(0, Number.isFinite(inputTokens) ? inputTokens : 0);
  const safeCache = Math.max(
    0,
    Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0,
  );
  const safeOutput = Math.max(
    0,
    Number.isFinite(outputTokens) ? outputTokens : 0,
  );

  const inputCostUsd = (safeInput / 1_000_000) * price.input;
  const cacheReadCostUsd = (safeCache / 1_000_000) * price.cacheRead;
  const outputCostUsd = (safeOutput / 1_000_000) * price.output;
  const costUsd = inputCostUsd + cacheReadCostUsd + outputCostUsd;

  const rateSavings = Math.max(0, price.input - price.cacheRead);
  const cacheSavingsUsd = (safeCache / 1_000_000) * rateSavings;

  return {
    inputCostUsd,
    cacheReadCostUsd,
    outputCostUsd,
    costUsd,
    cacheSavingsUsd,
  };
}

export function convertCurrency(usd: number, pricing: PricingConfig): number {
  return pricing.currency === "CNY" ? usd * pricing.cnyRate : usd;
}

export function formatCurrency(usd: number, pricing: PricingConfig): string {
  const amount = convertCurrency(usd, pricing);
  const symbol = pricing.currency === "CNY" ? "¥" : "$";
  if (amount >= 100) return `${symbol}${amount.toFixed(2)}`;
  if (amount >= 1) return `${symbol}${amount.toFixed(2)}`;
  if (amount >= 0.01) return `${symbol}${amount.toFixed(3)}`;
  if (amount === 0) return `${symbol}0.00`;
  return `${symbol}${amount.toFixed(4)}`;
}
