/**
 * Model API pricing editor modal.
 * Supports editing currency, CNY rate, fallback price, existing model rates,
 * adding custom models, deleting custom models, and resetting to built-in defaults.
 */

import { DEFAULT_MODEL_PRICES, createDefaultPricingConfig } from "../core/pricing.ts";
import type {
  CurrencyCode,
  ModelPriceEntry,
  PricingConfig,
  PricingPatch,
} from "../core/types.ts";
import { escapeHtml } from "./format.ts";

export interface PricingModalSavePayload {
  patch: PricingPatch;
  /** Keys of custom models removed by the user. */
  deletedKeys: string[];
  /** Full rebuilt model map after edits and deletions. */
  fullModels: Record<string, ModelPriceEntry>;
}

export interface PricingModalOptions {
  current: PricingConfig;
  defaults?: PricingConfig;
  /** Optional model family key to pre-fill and highlight (e.g. from "为它定价" button). */
  focusModelKey?: string;
  onSave: (payload: PricingModalSavePayload) => Promise<void>;
  onReset: () => Promise<PricingConfig>;
}

function isModifiedDefault(
  key: string,
  entry: ModelPriceEntry,
  defaults: PricingConfig,
): boolean {
  const def = defaults.models[key];
  if (!def) return false;
  return (
    def.label !== entry.label ||
    Math.abs(def.input - entry.input) > 1e-9 ||
    Math.abs(def.cacheRead - entry.cacheRead) > 1e-9 ||
    Math.abs(def.output - entry.output) > 1e-9
  );
}

export function openPricingModal(options: PricingModalOptions): void {
  // Remove any stale modal
  document.getElementById("pricing-modal-backdrop")?.remove();

  const defaults = options.defaults ?? createDefaultPricingConfig();
  let workingCurrency: CurrencyCode = options.current.currency;
  let workingCnyRate = options.current.cnyRate;
  let workingFallback: ModelPriceEntry = { ...options.current.fallbackPrice };
  const workingModels: Record<string, ModelPriceEntry> = {};
  for (const [k, v] of Object.entries(options.current.models)) {
    workingModels[k] = { ...v };
  }
  const deletedKeys = new Set<string>();

  // If invoked from an unknown/fallback model row, pre-populate it for quick pricing
  let highlightedKey = options.focusModelKey?.trim().toLowerCase() ?? "";
  if (highlightedKey && !workingModels[highlightedKey]) {
    const niceLabel = highlightedKey
      .split("-")
      .map((s) => (s ? s[0].toUpperCase() + s.slice(1) : s))
      .join(" ");
    workingModels[highlightedKey] = {
      label: niceLabel,
      input: workingFallback.input,
      cacheRead: workingFallback.cacheRead,
      output: workingFallback.output,
      isCustom: true,
    };
  }

  const backdrop = document.createElement("div");
  backdrop.id = "pricing-modal-backdrop";
  backdrop.className = "modal-backdrop";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-label", "模型 API 价格表设置");

  const close = (): void => {
    window.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  window.addEventListener("keydown", onKeyDown);

  let busy = false;
  let errorMsg = "";

  const syncInputsToState = (): void => {
    const currEl = backdrop.querySelector<HTMLSelectElement>("#pm-currency");
    if (currEl && (currEl.value === "USD" || currEl.value === "CNY")) {
      workingCurrency = currEl.value;
    }
    const rateEl = backdrop.querySelector<HTMLInputElement>("#pm-cny-rate");
    if (rateEl) {
      const parsed = Number(rateEl.value);
      if (Number.isFinite(parsed) && parsed > 0) workingCnyRate = parsed;
    }
    const fbIn = backdrop.querySelector<HTMLInputElement>("#pm-fb-input");
    const fbCache = backdrop.querySelector<HTMLInputElement>("#pm-fb-cache");
    const fbOut = backdrop.querySelector<HTMLInputElement>("#pm-fb-output");
    if (fbIn && fbCache && fbOut) {
      workingFallback = {
        ...workingFallback,
        input: Math.max(0, Number(fbIn.value) || 0),
        cacheRead: Math.max(0, Number(fbCache.value) || 0),
        output: Math.max(0, Number(fbOut.value) || 0),
      };
    }

    backdrop.querySelectorAll<HTMLTableRowElement>("tr[data-model-key]").forEach((row) => {
      const key = row.dataset.modelKey;
      if (!key || !workingModels[key]) return;
      const label =
        row.querySelector<HTMLInputElement>('[data-field="label"]')?.value.trim() ||
        workingModels[key].label;
      const input = Math.max(
        0,
        Number(row.querySelector<HTMLInputElement>('[data-field="input"]')?.value) || 0,
      );
      const cacheRead = Math.max(
        0,
        Number(row.querySelector<HTMLInputElement>('[data-field="cacheRead"]')?.value) || 0,
      );
      const output = Math.max(
        0,
        Number(row.querySelector<HTMLInputElement>('[data-field="output"]')?.value) || 0,
      );
      workingModels[key] = {
        ...workingModels[key],
        label,
        input,
        cacheRead,
        output,
      };
    });
  };

  const render = (): void => {
    const sortedKeys = Object.keys(workingModels).sort((a, b) => {
      const aBuiltIn = Object.prototype.hasOwnProperty.call(DEFAULT_MODEL_PRICES, a);
      const bBuiltIn = Object.prototype.hasOwnProperty.call(DEFAULT_MODEL_PRICES, b);
      if (aBuiltIn !== bBuiltIn) return aBuiltIn ? -1 : 1;
      if (a === "checkpoint") return 1;
      if (b === "checkpoint") return -1;
      return a.localeCompare(b);
    });

    const rowsHtml = sortedKeys
      .map((key) => {
        const entry = workingModels[key];
        const isBuiltIn = Object.prototype.hasOwnProperty.call(
          DEFAULT_MODEL_PRICES,
          key,
        );
        const modified = isBuiltIn && isModifiedDefault(key, entry, defaults);
        const badgeHtml = !isBuiltIn
          ? '<span class="badge badge-accent">自定义</span>'
          : modified
            ? '<span class="badge badge-warn">已修改</span>'
            : '<span class="badge badge-muted">内置</span>';

        const actionBtn = !isBuiltIn
          ? `<button type="button" class="btn-icon-danger" data-action="delete-model" data-key="${escapeHtml(key)}" title="删除此自定义模型">删除</button>`
          : modified
            ? `<button type="button" class="btn-link" data-action="restore-model" data-key="${escapeHtml(key)}" title="恢复此模型默认单价">还原</button>`
            : '<span class="text-tertiary">—</span>';

        const highlightClass = key === highlightedKey ? "row-highlight" : "";
        return `
          <tr data-model-key="${escapeHtml(key)}" class="${highlightClass}">
            <td class="mono cell-key">
              <div class="key-wrap">
                <span>${escapeHtml(key)}</span>
                ${badgeHtml}
              </div>
            </td>
            <td>
              <input class="table-input" type="text" data-field="label" value="${escapeHtml(entry.label)}" aria-label="显示名称" />
            </td>
            <td class="num">
              <input class="table-input num-input" type="number" step="0.01" min="0" data-field="input" value="${entry.input}" aria-label="输入单价" />
            </td>
            <td class="num">
              <input class="table-input num-input" type="number" step="0.005" min="0" data-field="cacheRead" value="${entry.cacheRead}" aria-label="缓存读取单价" />
            </td>
            <td class="num">
              <input class="table-input num-input" type="number" step="0.01" min="0" data-field="output" value="${entry.output}" aria-label="输出单价" />
            </td>
            <td class="cell-action">${actionBtn}</td>
          </tr>
        `;
      })
      .join("");

    backdrop.innerHTML = `
      <div class="modal-dialog" role="document">
        <div class="modal-header">
          <div>
            <h2 class="modal-title">模型 API 价格表设置</h2>
            <p class="modal-subtitle">单价单位均为 USD / 1M Tokens（每百万 Token 美元）；保存后所有历史与当前统计立即按新价重算。</p>
          </div>
          <button type="button" class="btn-close" data-action="close" aria-label="关闭">✕</button>
        </div>

        <div class="modal-body">
          ${errorMsg ? `<div class="alert-error">${escapeHtml(errorMsg)}</div>` : ""}

          <div class="pm-settings-grid">
            <label class="pm-field">
              <span>显示币种</span>
              <select id="pm-currency" class="ctrl-select">
                <option value="USD" ${workingCurrency === "USD" ? "selected" : ""}>USD ($ 美元)</option>
                <option value="CNY" ${workingCurrency === "CNY" ? "selected" : ""}>CNY (¥ 人民币)</option>
              </select>
            </label>
            <label class="pm-field">
              <span>USD → CNY 汇率</span>
              <input id="pm-cny-rate" class="ctrl-input num-input" type="number" step="0.05" min="0.1" value="${workingCnyRate}" />
            </label>
            <div class="pm-field pm-fallback-box">
              <span>未知模型兜底价 ($/1M)</span>
              <div class="pm-fallback-inputs">
                <label title="未命中价目表模型的输入单价">
                  <small>输入</small>
                  <input id="pm-fb-input" class="table-input num-input" type="number" step="0.05" min="0" value="${workingFallback.input}" />
                </label>
                <label title="未命中价目表模型的缓存读取单价">
                  <small>缓存</small>
                  <input id="pm-fb-cache" class="table-input num-input" type="number" step="0.01" min="0" value="${workingFallback.cacheRead}" />
                </label>
                <label title="未命中价目表模型的输出单价">
                  <small>输出</small>
                  <input id="pm-fb-output" class="table-input num-input" type="number" step="0.1" min="0" value="${workingFallback.output}" />
                </label>
              </div>
            </div>
          </div>

          <div class="table-scroll pm-table-wrap">
            <table class="data-table pm-table">
              <thead>
                <tr>
                  <th>模型 Key</th>
                  <th>显示名称</th>
                  <th class="num">Input ($/1M)</th>
                  <th class="num">Cache Read ($/1M)</th>
                  <th class="num">Output ($/1M)</th>
                  <th class="cell-action">操作</th>
                </tr>
              </thead>
              <tbody>
                ${rowsHtml}
              </tbody>
            </table>
          </div>

          <div class="pm-add-row">
            <div class="pm-add-title">新增自定义模型</div>
            <div class="pm-add-fields">
              <input id="pm-new-key" class="table-input mono" type="text" placeholder="模型 family key，如 deepseek-r1" />
              <input id="pm-new-label" class="table-input" type="text" placeholder="显示名称，如 DeepSeek R1" />
              <input id="pm-new-input" class="table-input num-input" type="number" step="0.01" min="0" placeholder="Input" value="2.0" />
              <input id="pm-new-cache" class="table-input num-input" type="number" step="0.01" min="0" placeholder="Cache" value="0.2" />
              <input id="pm-new-output" class="table-input num-input" type="number" step="0.01" min="0" placeholder="Output" value="10.0" />
              <button type="button" class="btn btn-secondary" data-action="add-model">+ 添加</button>
            </div>
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn btn-ghost-danger" data-action="reset-all" ${busy ? "disabled" : ""}>恢复全部默认</button>
          <div class="modal-footer-right">
            <button type="button" class="btn btn-secondary" data-action="close" ${busy ? "disabled" : ""}>取消</button>
            <button type="button" class="btn btn-primary" data-action="save" ${busy ? "disabled" : ""}>${busy ? "保存中…" : "保存并重算"}</button>
          </div>
        </div>
      </div>
    `;

    // Focus highlighted row if requested
    if (highlightedKey) {
      const targetRow = backdrop.querySelector<HTMLTableRowElement>(
        `tr[data-model-key="${CSS.escape(highlightedKey)}"]`,
      );
      targetRow?.scrollIntoView({ block: "nearest" });
    }
  };

  backdrop.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target === backdrop) {
      if (!busy) close();
      return;
    }

    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    if (action === "close") {
      if (!busy) close();
      return;
    }

    if (action === "delete-model") {
      syncInputsToState();
      const key = actionEl.dataset.key;
      if (key && workingModels[key]) {
        delete workingModels[key];
        deletedKeys.add(key);
        if (highlightedKey === key) highlightedKey = "";
        errorMsg = "";
        render();
      }
      return;
    }

    if (action === "restore-model") {
      syncInputsToState();
      const key = actionEl.dataset.key;
      if (key && defaults.models[key]) {
        workingModels[key] = { ...defaults.models[key] };
        errorMsg = "";
        render();
      }
      return;
    }

    if (action === "add-model") {
      syncInputsToState();
      const rawKey =
        backdrop.querySelector<HTMLInputElement>("#pm-new-key")?.value.trim().toLowerCase() ?? "";
      if (!rawKey) {
        errorMsg = "请填写模型 family key（例如 deepseek-r1 或 gpt-5）。";
        render();
        return;
      }
      if (!/^[a-z0-9._-]+$/.test(rawKey)) {
        errorMsg = "模型 key 仅允许小写字母、数字、点、下划线和连字符。";
        render();
        return;
      }
      const rawLabel =
        backdrop.querySelector<HTMLInputElement>("#pm-new-label")?.value.trim() || rawKey;
      const input = Math.max(
        0,
        Number(backdrop.querySelector<HTMLInputElement>("#pm-new-input")?.value) || 0,
      );
      const cacheRead = Math.max(
        0,
        Number(backdrop.querySelector<HTMLInputElement>("#pm-new-cache")?.value) || 0,
      );
      const output = Math.max(
        0,
        Number(backdrop.querySelector<HTMLInputElement>("#pm-new-output")?.value) || 0,
      );

      workingModels[rawKey] = {
        label: rawLabel,
        input,
        cacheRead,
        output,
        isCustom: !Object.prototype.hasOwnProperty.call(DEFAULT_MODEL_PRICES, rawKey),
      };
      deletedKeys.delete(rawKey);
      highlightedKey = rawKey;
      errorMsg = "";
      render();
      return;
    }

    if (action === "reset-all") {
      if (busy) return;
      busy = true;
      errorMsg = "";
      render();
      try {
        const fresh = await options.onReset();
        workingCurrency = fresh.currency;
        workingCnyRate = fresh.cnyRate;
        workingFallback = { ...fresh.fallbackPrice };
        for (const k of Object.keys(workingModels)) delete workingModels[k];
        for (const [k, v] of Object.entries(fresh.models)) {
          workingModels[k] = { ...v };
        }
        deletedKeys.clear();
        highlightedKey = "";
        busy = false;
        render();
      } catch (err) {
        busy = false;
        errorMsg = err instanceof Error ? err.message : String(err);
        render();
      }
      return;
    }

    if (action === "save") {
      if (busy) return;
      syncInputsToState();
      if (!Number.isFinite(workingCnyRate) || workingCnyRate <= 0) {
        errorMsg = "USD → CNY 汇率必须大于 0。";
        render();
        return;
      }
      busy = true;
      errorMsg = "";
      render();
      try {
        const fullModels: Record<string, ModelPriceEntry> = {};
        for (const [k, v] of Object.entries(workingModels)) {
          fullModels[k] = { ...v };
        }
        await options.onSave({
          patch: {
            currency: workingCurrency,
            cnyRate: workingCnyRate,
            fallbackPrice: { ...workingFallback },
            models: fullModels,
          },
          deletedKeys: [...deletedKeys],
          fullModels,
        });
        close();
      } catch (err) {
        busy = false;
        errorMsg = err instanceof Error ? err.message : String(err);
        render();
      }
    }
  });

  render();
  document.body.appendChild(backdrop);
}
