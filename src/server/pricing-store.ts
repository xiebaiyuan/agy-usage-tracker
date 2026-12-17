/**
 * Persistent storage for custom API pricing & currency settings at ${PLUGIN_DATA}/pricing.json.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createDefaultPricingConfig,
  mergePricingConfig,
} from "../core/pricing.ts";
import type { PricingConfig, PricingPatch } from "../core/types.ts";

export function getDefaultPluginDataDir(): string {
  return path.join(
    os.homedir(),
    ".gemini",
    "config",
    "plugin-data",
    "agy-usage-tracker",
  );
}

export class PricingStore {
  private readonly filePath: string;
  private cached: PricingConfig | null = null;

  constructor(pluginDataDir?: string) {
    const dir =
      pluginDataDir && pluginDataDir.trim()
        ? path.resolve(pluginDataDir.trim())
        : getDefaultPluginDataDir();
    this.filePath = path.join(dir, "pricing.json");
  }

  get path(): string {
    return this.filePath;
  }

  load(): PricingConfig {
    if (this.cached) {
      return this.cached;
    }

    const defaults = createDefaultPricingConfig();
    try {
      if (!fs.existsSync(this.filePath)) {
        this.cached = defaults;
        return defaults;
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as PricingPatch;
      const merged = mergePricingConfig(defaults, parsed);
      // Preserve saved updatedAt if present
      if (
        parsed &&
        typeof (parsed as { updatedAt?: unknown }).updatedAt === "string"
      ) {
        merged.updatedAt = (parsed as { updatedAt: string }).updatedAt;
      }
      this.cached = merged;
      return merged;
    } catch {
      this.cached = defaults;
      return defaults;
    }
  }

  save(patch: PricingPatch): PricingConfig {
    const current = this.load();
    const next = mergePricingConfig(current, patch);
    this.persist(next);
    this.cached = next;
    return next;
  }

  reset(): PricingConfig {
    const defaults = createDefaultPricingConfig();
    defaults.updatedAt = new Date().toISOString();
    try {
      if (fs.existsSync(this.filePath)) {
        fs.unlinkSync(this.filePath);
      }
    } catch {
      // Fallback: overwrite with defaults if unlink fails
      this.persist(defaults);
    }
    this.cached = defaults;
    return defaults;
  }

  private persist(config: PricingConfig): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }
}
