import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_CNY_RATE,
  DEFAULT_FALLBACK_PRICE,
  DEFAULT_MODEL_PRICES,
  calculateTokenCost,
  convertCurrency,
  createDefaultPricingConfig,
  formatCurrency,
  mergePricingConfig,
  normalizeModelName,
  resolveModelPrice,
} from "../src/core/pricing.ts";

describe("pricing: model normalization", () => {
  it("strips reasoning/effort tier suffixes and preserves rawModel", () => {
    const cases = [
      ["gemini-4-neon-xhigh", "gemini-4-neon", "xhigh"],
      ["gemini-4-neon-high", "gemini-4-neon", "high"],
      ["gemini-4-hydrogen-medium", "gemini-4-hydrogen", "medium"],
      ["gemini-4-hydrogen-med", "gemini-4-hydrogen", "medium"],
      ["gemini-4-carbon-low", "gemini-4-carbon", "low"],
      ["gemini-4-carbon-extra", "gemini-4-carbon", "extra"],
      ["gemini-4-carbon-extra-high", "gemini-4-carbon", "xhigh"],
      ["claude-sonnet-4-thinking", "claude-sonnet-4", "thinking"],
      ["models/gemini-2.5-pro-high", "gemini-2.5-pro", "high"],
      ["Gemini-3.8-Flash", "gemini-3.8-flash", null],
    ];

    for (const [raw, expectedFamily, expectedTier] of cases) {
      const result = normalizeModelName(raw, "PLANNER_RESPONSE");
      assert.equal(result.modelFamily, expectedFamily, `family for ${raw}`);
      assert.equal(result.effortTier, expectedTier, `tier for ${raw}`);
      assert.equal(result.rawModel, raw, `rawModel for ${raw}`);
    }
  });

  it("maps null/empty model on CHECKPOINT to checkpoint and otherwise unknown", () => {
    const cp = normalizeModelName(null, "CHECKPOINT");
    assert.deepEqual(cp, {
      rawModel: null,
      modelFamily: "checkpoint",
      effortTier: null,
    });

    const unk = normalizeModelName("", "PLANNER_RESPONSE");
    assert.deepEqual(unk, {
      rawModel: null,
      modelFamily: "unknown",
      effortTier: null,
    });
  });
});

describe("pricing: resolution, cost & cache savings", () => {
  it("contains all required default model entries with exact rates", () => {
    const cfg = createDefaultPricingConfig();
    assert.equal(cfg.currency, "USD");
    assert.equal(cfg.cnyRate, DEFAULT_CNY_RATE);
    assert.deepEqual(cfg.models["gemini-4-neon"], {
      label: "Gemini 4 Neon",
      input: 3.0,
      cacheRead: 0.15,
      output: 15.0,
    });
    assert.deepEqual(cfg.models["gemini-4-hydrogen"], {
      label: "Gemini 4 Hydrogen",
      input: 1.5,
      cacheRead: 0.075,
      output: 7.5,
    });
    assert.deepEqual(cfg.models["claude-opus-4"], {
      label: "Claude Opus 4",
      input: 15.0,
      cacheRead: 1.5,
      output: 75.0,
    });
    assert.ok(cfg.models.checkpoint);
    assert.equal(Object.keys(cfg.models).length, Object.keys(DEFAULT_MODEL_PRICES).length);
  });

  it("resolves dated/preview variants via prefix and falls back on unknown models", () => {
    const cfg = createDefaultPricingConfig();

    const exact = resolveModelPrice("gemini-4-neon-xhigh", cfg);
    assert.equal(exact.isFallback, false);
    assert.equal(exact.key, "gemini-4-neon");

    const dated = resolveModelPrice("claude-sonnet-4-20250514", cfg);
    assert.equal(dated.isFallback, false);
    assert.equal(dated.key, "claude-sonnet-4");

    const preview = resolveModelPrice("gemini-2.5-pro-preview-06-05", cfg);
    assert.equal(preview.isFallback, false);
    assert.equal(preview.key, "gemini-2.5-pro");

    const unknown = resolveModelPrice("mystery-model-9000", cfg);
    assert.equal(unknown.isFallback, true);
    assert.deepEqual(unknown.price, DEFAULT_FALLBACK_PRICE);
  });

  it("calculates exact USD cost and cache savings", () => {
    const neon = DEFAULT_MODEL_PRICES["gemini-4-neon"];
    // 500k uncached input @ $3/1M = $1.50
    // 2,000k cache read  @ $0.15/1M = $0.30 (vs $6.00 uncached -> $5.70 saved)
    // 100k output        @ $15/1M = $1.50
    // Total = $3.30
    const res = calculateTokenCost(500_000, 2_000_000, 100_000, neon);
    assert.ok(Math.abs(res.inputCostUsd - 1.5) < 1e-9);
    assert.ok(Math.abs(res.cacheReadCostUsd - 0.3) < 1e-9);
    assert.ok(Math.abs(res.outputCostUsd - 1.5) < 1e-9);
    assert.ok(Math.abs(res.costUsd - 3.3) < 1e-9);
    assert.ok(Math.abs(res.cacheSavingsUsd - 5.7) < 1e-9);

    // Guards against negative / NaN values
    const safe = calculateTokenCost(-100, Number.NaN, Number.POSITIVE_INFINITY, neon);
    assert.equal(safe.costUsd, 0);
    assert.equal(safe.cacheSavingsUsd, 0);
  });

  it("supports custom model overrides, adding new models, and CNY formatting", () => {
    const base = createDefaultPricingConfig();
    const merged = mergePricingConfig(base, {
      currency: "CNY",
      cnyRate: 7.3,
      models: {
        "gemini-4-neon": {
          label: "Neon Custom",
          input: 2.5,
          cacheRead: 0.1,
          output: 12.0,
        },
        "deepseek-r1": {
          label: "DeepSeek R1",
          input: 0.55,
          cacheRead: 0.14,
          output: 2.19,
        },
      },
    });

    assert.equal(merged.currency, "CNY");
    assert.equal(merged.cnyRate, 7.3);
    assert.equal(merged.models["gemini-4-neon"].input, 2.5);
    assert.equal(merged.models["deepseek-r1"].output, 2.19);
    assert.equal(merged.models["deepseek-r1"].isCustom, true);
    // Built-in untouched models remain intact
    assert.equal(merged.models["gemini-4-carbon"].input, 4.0);

    const resolvedCustom = resolveModelPrice("deepseek-r1-high", merged);
    assert.equal(resolvedCustom.isFallback, false);
    assert.equal(resolvedCustom.key, "deepseek-r1");

    assert.ok(Math.abs(convertCurrency(10, merged) - 73) < 1e-9);
    assert.equal(formatCurrency(10, merged), "¥73.00");
    assert.equal(formatCurrency(10, base), "$10.00");
  });
});
