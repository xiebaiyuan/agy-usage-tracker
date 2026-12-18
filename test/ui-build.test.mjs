import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { aggregateUsageReport, getDayDetails } from "../src/core/aggregator.ts";
import { createDefaultPricingConfig } from "../src/core/pricing.ts";
import {
  renderDayDrilldownHtml,
  renderHeatmapHtml,
} from "../src/ui/charts.ts";
import {
  captureDroppedDataTransfer,
  createDemoSnapshotBundle,
  extractConversationIdFromPath,
  parseCapturedDrop,
} from "../src/ui/drag-drop.ts";
import {
  escapeHtml,
  formatCompactNumber,
  formatDateZh,
  formatMoney,
  formatMonthZh,
  getModelColor,
  shiftMonthKey,
} from "../src/ui/format.ts";
import { formatScreenshotFilename } from "../src/ui/screenshot.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appHtmlPath = path.join(root, "dist/app.html");
const standaloneHtmlPath = path.join(root, "dist/standalone.html");

function assertSelfContainedHtml(html, label) {
  assert.match(html, /^<!doctype html>/i, `${label} should start with <!doctype html>`);
  assert.ok(html.includes("<style>"), `${label} should inline CSS in <style>`);
  assert.ok(html.includes("<script>"), `${label} should inline classic IIFE <script>`);
  assert.doesNotMatch(
    html,
    /<script\b[^>]*\btype\s*=\s*["']module["']/i,
    `${label} must not use <script type="module"> (incompatible with Safari file://)`,
  );
  assert.ok(html.includes("</html>"), `${label} should close </html>`);

  // Strictly CSP default-src 'none' compatible: zero external scripts, stylesheets, or font imports
  assert.doesNotMatch(
    html,
    /<script\b[^>]*\bsrc\s*=/i,
    `${label} must not reference external scripts`,
  );
  assert.doesNotMatch(
    html,
    /<link\b[^>]*\bstylesheet\b/i,
    `${label} must not reference external stylesheets`,
  );
  assert.doesNotMatch(
    html,
    /@import\s+url\(/i,
    `${label} must not import external fonts/CSS`,
  );
  assert.doesNotMatch(
    html,
    /<img\b[^>]*\bsrc\s*=\s*["']https?:/i,
    `${label} must not embed remote images`,
  );
  assert.match(
    html,
    /<link\b[^>]*rel=["']icon["'][^>]*href=["']data:image\/svg\+xml,/i,
    `${label} should inline SVG data URI favicon without external links`,
  );
}

function assertTrustAndComplianceStatements(html, label) {
  assert.ok(
    html.includes("https://github.com/xiebaiyuan/agy-usage-tracker"),
    `${label} must include public GitHub repository URL`,
  );
  assert.ok(
    html.includes("https://github.com/xiebaiyuan/agy-usage-tracker/blob/main/SECURITY.md"),
    `${label} must include SECURITY.md link`,
  );
  assert.ok(
    html.includes("trust-footer"),
    `${label} must include trust-footer section`,
  );
  assert.ok(
    html.includes("OAuth") && html.includes("Google Antigravity"),
    `${label} must state local read-only / Google Antigravity ToS compliance boundary`,
  );
  assert.match(
    html,
    /100% Local & Offline (?:·|\\xB7|\\u00[bB]7) No Server (?:·|\\xB7|\\u00[bB]7) Compliant Read-Only (?:·|\\xB7|\\u00[bB]7) github\.com\/xiebaiyuan\/agy-usage-tracker/,
    `${label} must include updated screenshot footer watermark`,
  );
}

describe("ui build artifacts: self-contained MCP App & Standalone HTML", () => {
  it("builds dist/app.html as a self-contained SEP-1865 MCP App without placeholders", () => {
    assert.ok(fs.existsSync(appHtmlPath), "dist/app.html must exist (run npm run build)");
    const html = fs.readFileSync(appHtmlPath, "utf8");
    const size = Buffer.byteLength(html, "utf8");

    assertSelfContainedHtml(html, "dist/app.html");
    assert.ok(size > 30_000, `dist/app.html looks too small (${size} bytes)`);
    assert.ok(size < 1_500_000, `dist/app.html exceeds reasonable size (${size} bytes)`);

    assert.ok(!html.includes("/*__APP_STYLES__*/"), "CSS placeholder must be replaced");
    assert.ok(!html.includes("/*__APP_BUNDLE__*/"), "JS placeholder must be replaced");
    assert.ok(!html.includes("/*__SNAPSHOT_DATA__*/"), "app.html must strip snapshot placeholder");

    // Verify MCP App protocol & tool names are bundled
    assert.ok(html.includes("get_usage_report"), "app.html should call get_usage_report");
    assert.ok(html.includes("get_day_details"), "app.html should call get_day_details");
    assert.ok(html.includes("save_pricing"), "app.html should call save_pricing");
    assert.ok(html.includes("reset_pricing"), "app.html should call reset_pricing");
    assert.ok(html.includes("save_screenshot"), "app.html should call save_screenshot");
    assert.ok(html.includes("save-screenshot"), "app.html should render screenshot button");
    assert.ok(!html.includes("foreignObject"), "app.html must use Canvas 2D without SVG foreignObject");
    assert.ok(!html.includes("showDirectoryPicker"), "app.html must not invoke showDirectoryPicker");
    assert.ok(html.includes("ui/initialize"), "app.html should bundle MCP App handshake");
    assert.ok(html.includes("openLink"), "app.html should support SEP-1865 app.openLink for external URLs");
    assertTrustAndComplianceStatements(html, "dist/app.html");
  });

  it("builds dist/standalone.html as a lean zero-SDK single-file HTML ready for snapshot injection", () => {
    assert.ok(
      fs.existsSync(standaloneHtmlPath),
      "dist/standalone.html must exist (run npm run build)",
    );
    const html = fs.readFileSync(standaloneHtmlPath, "utf8");
    const size = Buffer.byteLength(html, "utf8");

    assertSelfContainedHtml(html, "dist/standalone.html");
    assert.ok(size > 30_000, `dist/standalone.html looks too small (${size} bytes)`);
    assert.ok(size < 300_000, `dist/standalone.html should stay lean without MCP SDK (${size} bytes)`);

    assert.ok(!html.includes("/*__APP_STYLES__*/"), "CSS placeholder must be replaced");
    assert.ok(!html.includes("/*__APP_BUNDLE__*/"), "JS placeholder must be replaced");
    assert.ok(
      html.includes("/*__SNAPSHOT_DATA__*/"),
      "standalone.html must retain /*__SNAPSHOT_DATA__*/ marker for snapshot.mjs",
    );

    // MCP App SDK must be stripped from standalone build
    assert.ok(
      !html.includes("ui/initialize"),
      "standalone.html should not bundle MCP App handshake SDK",
    );
    assert.ok(html.includes("__AGY_SNAPSHOT__"), "standalone.html should read __AGY_SNAPSHOT__");
    assert.ok(html.includes("webkitdirectory"), "standalone.html should support folder selection");
    assert.ok(
      !html.includes("showDirectoryPicker"),
      "standalone.html must not invoke showDirectoryPicker (blocked by Chrome on hidden ~/.gemini dirs)",
    );
    assert.ok(
      html.includes('"~/.gemini/antigravity"') &&
        !html.includes('"~/.gemini/antigravity/brain"'),
      "standalone.html should default one-click copy path to ~/.gemini/antigravity",
    );
    assert.ok(
      html.includes("save-screenshot") && html.includes("agy-usage-"),
      "standalone.html should include client-side PNG screenshot export",
    );
    assert.ok(
      !html.includes("foreignObject"),
      "standalone.html must not use SVG foreignObject (tainted canvas risk)",
    );
    const decodedHtml = html
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    assert.ok(
      !html.includes("17 8 12 3 7 8"),
      "standalone.html must not render an upward upload arrow icon in onboarding",
    );
    assert.ok(
      html.includes("M4 20h16a2 2 0 0 0 2-2V8"),
      "standalone.html should render a local folder SVG icon in onboarding",
    );
    assert.ok(
      decodedHtml.includes("本地分析 Antigravity 用量与费用") &&
        decodedHtml.includes("选择 antigravity 目录") &&
        decodedHtml.includes("查看示例") &&
        decodedHtml.includes("读取单个 JSONL") &&
        decodedHtml.includes("系统弹窗若显示「上传」为浏览器固定文案，全程零网络发送，可断网验证。"),
      "standalone.html should render minimalist onboarding controls and browser fixed-wording footnote",
    );
    assert.ok(
      decodedHtml.includes("onboarding-trust-strip") &&
        decodedHtml.includes("纯本地运行 · 无后台服务器") &&
        decodedHtml.includes("不碰 OAuth 与内部接口 · 符合 Google 条款") &&
        !decodedHtml.includes("local-only-callout") &&
        !decodedHtml.includes("onboarding-trust-pills"),
      "standalone.html should replace bulky onboarding callout/pills with compact trust strip",
    );
    assert.ok(
      decodedHtml.includes("切换目录") &&
        decodedHtml.includes("back-onboarding") &&
        decodedHtml.includes("返回首页"),
      "standalone.html should provide topbar switch-folder and return-to-onboarding actions",
    );
    assert.ok(
      html.includes("conversation_summaries.db-wal") &&
        html.includes("conversation_summaries") &&
        html.includes("gen_metadata") &&
        decodedHtml.includes("日志推断元数据") &&
        !decodedHtml.includes("仅 JSONL 日志"),
      "standalone.html should bundle pure-JS SQLite + Protobuf readers and inferred-metadata status copy",
    );
    assert.ok(
      html.includes('for="agy-folder-input"') &&
        html.includes('for="agy-file-input"') &&
        html.includes(".sr-file-input{") &&
        html.includes('"sr-file-input"') &&
        !/agy-(?:folder|file)-input[^;{}]{0,220}display\s*=\s*["']none["']/i.test(html),
      "standalone.html should use Safari-friendly <label for> controls and visually hidden .sr-file-input",
    );
    assertTrustAndComplianceStatements(html, "dist/standalone.html");
  });

  it("injects a valid offline snapshot HTML via scripts/snapshot.mjs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ui-snap-test-"));
    try {
      const convDir = path.join(
        tmpDir,
        "antigravity",
        "brain",
        "conv-test-001",
        ".system_generated",
        "logs",
      );
      fs.mkdirSync(convDir, { recursive: true });
      fs.writeFileSync(
        path.join(convDir, "transcript.jsonl"),
        [
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            step_index: 1,
            model: "gemini-4-neon-xhigh",
            input_tokens: 12000,
            cache_read_tokens: 88000,
            output_tokens: 1500,
            created_at: "2026-12-16T09:30:00Z",
          }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            step_index: 2,
            model: "gemini-4-hydrogen-medium",
            input_tokens: 5000,
            cache_read_tokens: 25000,
            output_tokens: 800,
            created_at: "2026-12-16T09:35:00Z",
          }),
        ].join("\n"),
        "utf8",
      );

      const outFile = path.join(tmpDir, "snapshot.html");
      execFileSync(
        process.execPath,
        [
          path.join(root, "scripts/snapshot.mjs"),
          "--data-dir",
          path.join(tmpDir, "antigravity"),
          "--plugin-data",
          path.join(tmpDir, "plugin-data"),
          "--out",
          outFile,
        ],
        { cwd: root, stdio: "pipe" },
      );

      const snapshotHtml = fs.readFileSync(outFile, "utf8");
      assertSelfContainedHtml(snapshotHtml, "generated snapshot.html");
      assert.ok(
        !snapshotHtml.includes("/*__SNAPSHOT_DATA__*/"),
        "snapshot marker should be replaced",
      );

      const match = /window\.__AGY_SNAPSHOT__\s*=\s*(\{[\s\S]*?\});/.exec(snapshotHtml);
      assert.ok(match, "snapshot HTML must inject window.__AGY_SNAPSHOT__ JSON");
      const bundle = JSON.parse(match[1]);
      assert.equal(bundle.events.length, 2);
      assert.equal(bundle.conversations.length, 1);
      assert.equal(bundle.conversations[0].conversationId, "conv-test-001");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generates latest snapshot end-to-end via scripts/open.mjs --no-open", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ui-open-test-"));
    try {
      const convDir = path.join(
        tmpDir,
        "antigravity",
        "brain",
        "conv-open-001",
        ".system_generated",
        "logs",
      );
      fs.mkdirSync(convDir, { recursive: true });
      fs.writeFileSync(
        path.join(convDir, "transcript.jsonl"),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          model: "gemini-4-neon-high",
          input_tokens: 6000,
          cache_read_tokens: 24000,
          output_tokens: 900,
          created_at: "2026-12-17T02:00:00Z",
        }),
        "utf8",
      );

      const outFile = path.join(tmpDir, "snapshot-latest.html");
      execFileSync(
        process.execPath,
        [
          path.join(root, "scripts/open.mjs"),
          "--data-dir",
          path.join(tmpDir, "antigravity"),
          "--plugin-data",
          path.join(tmpDir, "plugin-data"),
          "--out",
          outFile,
          "--no-open",
        ],
        { cwd: root, stdio: "pipe" },
      );

      assert.ok(fs.existsSync(outFile), "scripts/open.mjs must write target HTML");
      const html = fs.readFileSync(outFile, "utf8");
      assertSelfContainedHtml(html, "open.mjs snapshot HTML");
      const match = /window\.__AGY_SNAPSHOT__\s*=\s*(\{[\s\S]*?\});/.exec(html);
      assert.ok(match, "open.mjs snapshot HTML must contain injected __AGY_SNAPSHOT__");
      const bundle = JSON.parse(match[1]);
      assert.equal(bundle.events.length, 1);
      assert.equal(bundle.conversations[0].conversationId, "conv-open-001");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ships executable macOS .command launchers (root and bin) with valid bash syntax", () => {
    for (const rel of ["bin/open-usage-tracker.command", "Open-Usage-Tracker.command"]) {
      const cmdPath = path.join(root, rel);
      assert.ok(fs.existsSync(cmdPath), `${rel} must exist`);
      const stat = fs.statSync(cmdPath);
      assert.ok((stat.mode & 0o111) !== 0, `${rel} must be executable`);
      execFileSync("bash", ["-n", cmdPath], { cwd: root, stdio: "pipe" });
    }
  });
});

describe("ui helpers: format, drag-drop, demo bundle, and HTML escaping", () => {
  it("formats numbers, currencies, months, dates, and escapes HTML safely", () => {
    const usdPricing = createDefaultPricingConfig();
    const cnyPricing = { ...usdPricing, currency: "CNY", cnyRate: 7.2 };

    assert.equal(escapeHtml('<script>"a"&\'b\'</script>'), "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;");
    assert.equal(formatCompactNumber(1_250_000_000), "1.25B");
    assert.equal(formatCompactNumber(14_600_000), "14.60M");
    assert.equal(formatCompactNumber(2400), "2.4K");
    assert.equal(formatCompactNumber(512), "512");
    assert.equal(formatMoney(12.345, usdPricing), "$12.35");
    assert.equal(formatMoney(10, cnyPricing), "¥72.00");
    assert.equal(formatMonthZh("2026-12"), "2026 年 12 月");
    assert.equal(formatDateZh("2026-12-17"), "2026年12月17日 周四");
    assert.equal(shiftMonthKey("2026-01", -2), "2025-11");
    assert.equal(shiftMonthKey("2026-11", 3), "2027-02");
    assert.match(getModelColor("gemini-4-neon"), /^#[0-9a-f]{6}$/i);
    assert.match(getModelColor("custom-new-model-v9"), /^#[0-9a-f]{6}$/i);
    assert.match(
      formatScreenshotFilename(new Date(2026, 11, 17, 9, 5)),
      /^agy-usage-20261217-0905\.png$/,
    );
  });

  it("extracts conversationId from nested Antigravity directory structures", () => {
    assert.equal(
      extractConversationIdFromPath(
        "antigravity/brain/075e1e8f-f2cf-46fd-a825-ee2e6e5438ce/.system_generated/logs/transcript.jsonl",
        0,
      ),
      "075e1e8f-f2cf-46fd-a825-ee2e6e5438ce",
    );
    assert.equal(
      extractConversationIdFromPath(
        "conv-abc/.system_generated/logs/transcript.jsonl",
        1,
      ),
      "conv-abc",
    );
    assert.equal(
      extractConversationIdFromPath("my-session/transcript.jsonl", 2),
      "my-session",
    );
    assert.equal(
      extractConversationIdFromPath("standalone-log.jsonl", 3),
      "standalone-log",
    );
  });

  it("generates a rich demo bundle with per-model cost series and safe heatmap/drilldown rendering", () => {
    const bundle = createDemoSnapshotBundle();
    assert.ok(bundle.events.length > 100, "demo bundle should have substantial events");
    assert.ok(bundle.conversations.length > 20, "demo bundle should have multiple conversations");

    const report = aggregateUsageReport(
      bundle.events,
      bundle.conversations,
      bundle.pricing,
      { tzOffsetMinutes: bundle.tzOffsetMinutes },
      bundle.diagnostics,
    );
    assert.ok(report.summary.totalTokens > 0);
    assert.ok(report.summary.mainConversations > 0);
    assert.ok(report.summary.subagentConversations > 0);
    assert.ok(report.byWorkspace.length >= 3);
    assert.ok(report.byModel.length >= 3);
    assert.ok(
      report.daily.some((d) => d.costByModelUsd && Object.keys(d.costByModelUsd).length > 0),
      "daily time series should include costByModelUsd for stacked model cost chart",
    );

    const activeDay = report.heatmap.find((d) => d.totalTokens > 0);
    assert.ok(activeDay);

    const hmHtml = renderHeatmapHtml(
      report.heatmap,
      "totalTokens",
      activeDay.date,
      report.pricing,
    );
    assert.ok(hmHtml.includes(`data-hm-date="${activeDay.date}"`));
    assert.ok(hmHtml.includes("hm-selected"));

    // Verify XSS escaping in day drilldown rendering
    const details = getDayDetails(
      activeDay.date,
      bundle.events,
      bundle.conversations.map((c) => ({
        ...c,
        title: `<img src=x onerror=alert(1)> ${c.title}`,
      })),
      bundle.pricing,
      { tzOffsetMinutes: bundle.tzOffsetMinutes },
    );
    const drillHtml = renderDayDrilldownHtml(
      activeDay.date,
      false,
      null,
      details,
      report.pricing,
    );
    assert.ok(!drillHtml.includes("<img src=x"), "HTML tags in titles must be escaped");
    assert.ok(drillHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));
  });

  it("handles dropped directories when readEntries hides .system_generated, when DataTransfer clears async, and surfaces SecurityError", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-drop-test-"));
    try {
      // Build a tiny real SQLite DB to test DB + brain fast-path resolution
      const dbPath = path.join(tmpDir, "conversation_summaries.db");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          workspace_uris TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          agent_name TEXT,
          step_count INTEGER,
          last_modified_time TEXT
        );
        INSERT INTO conversation_summaries VALUES (
          'conv-drop-001',
          '拖拽直达测试会话',
          '["file:///Users/dev/workspace/github/drop-target-repo"]',
          '',
          0,
          '',
          5,
          '2026-12-18T03:00:00Z'
        );
      `);
      db.close();
      const dbBytes = new Uint8Array(fs.readFileSync(dbPath));

      const transcriptContent = JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-4-neon-high",
        input_tokens: 3000,
        cache_read_tokens: 12000,
        output_tokens: 400,
        created_at: "2026-12-18T03:00:00Z",
      });

      const makeNotFound = () => {
        const err = new Error("not found");
        err.name = "NotFoundError";
        return err;
      };

      const makeMockFileEntry = (name, content) => ({
        isFile: true,
        isDirectory: false,
        name,
        file: (ok) => ok(new File([content], name)),
      });

      /**
       * Mock directory whose `readEntries()` deliberately hides dot-entries
       * (simulating browsers that omit `.system_generated`), while `getDirectory`/`getFile`
       * resolve explicit child names.
       */
      const makeMockDirEntry = (name, childrenMap, { onReadEntries } = {}) => ({
        isFile: false,
        isDirectory: true,
        name,
        createReader: () => {
          let consumed = false;
          return {
            readEntries: (ok, fail) => {
              if (onReadEntries) {
                onReadEntries(ok, fail);
                return;
              }
              if (consumed) {
                ok([]);
                return;
              }
              consumed = true;
              const visible = Object.values(childrenMap).filter(
                (entry) => !entry.name.startsWith("."),
              );
              ok(visible);
            },
          };
        },
        getDirectory: (childName, _opts, ok, fail) => {
          const hit = childrenMap[childName];
          if (hit && hit.isDirectory) ok(hit);
          else fail?.(makeNotFound());
        },
        getFile: (childName, _opts, ok, fail) => {
          const hit = childrenMap[childName];
          if (hit && hit.isFile) ok(hit);
          else fail?.(makeNotFound());
        },
      });

      const forbiddenSibling = makeMockDirEntry(
        "plugin_data",
        {},
        {
          onReadEntries: () => {
            throw new Error("should not scan unrelated sibling directories under antigravity/");
          },
        },
      );

      const logsDir = makeMockDirEntry("logs", {
        "transcript.jsonl": makeMockFileEntry("transcript.jsonl", transcriptContent),
      });
      const hiddenSysDir = makeMockDirEntry(".system_generated", {
        logs: logsDir,
      });
      const convDir = makeMockDirEntry("conv-drop-001", {
        ".system_generated": hiddenSysDir,
      });
      const brainDir = makeMockDirEntry("brain", {
        "conv-drop-001": convDir,
      });
      const antigravityDir = makeMockDirEntry("antigravity", {
        "conversation_summaries.db": makeMockFileEntry("conversation_summaries.db", dbBytes),
        brain: brainDir,
        plugin_data: forbiddenSibling,
      });

      // 1. Simulate browser DataTransfer whose items get cleared right after drop returns
      const mutableItems = [{ webkitGetAsEntry: () => antigravityDir }];
      const mutableFiles = [new File([], "antigravity")];
      const fakeDataTransfer = {
        items: mutableItems,
        files: mutableFiles,
      };

      const captured = captureDroppedDataTransfer(fakeDataTransfer);
      // Browser clears DataTransfer synchronously after drop event tick
      mutableItems.length = 0;
      mutableFiles.length = 0;

      const parsedAntigravity = await parseCapturedDrop(captured);
      assert.equal(parsedAntigravity.diagnostics.dbLoaded, true);
      assert.equal(parsedAntigravity.diagnostics.dbWarning, undefined);
      assert.equal(parsedAntigravity.events.length, 1);
      assert.equal(parsedAntigravity.conversations.length, 1);
      assert.equal(parsedAntigravity.conversations[0].title, "拖拽直达测试会话");
      assert.equal(parsedAntigravity.conversations[0].workspace, "drop-target-repo");

      // 2. Dropping a single conversation directory where readEntries hides .system_generated
      const singleConvCaptured = captureDroppedDataTransfer({
        items: [{ webkitGetAsEntry: () => convDir }],
        files: [],
      });
      const parsedSingleConv = await parseCapturedDrop(singleConvCaptured);
      assert.equal(parsedSingleConv.events.length, 1);
      assert.equal(parsedSingleConv.conversations[0].conversationId, "conv-drop-001");

      // 3. Browser SecurityError during readEntries surfaces a clear actionable error
      const blockedDir = makeMockDirEntry(
        "antigravity",
        {},
        {
          onReadEntries: (_ok, fail) => {
            const err = new Error("Operation is insecure");
            err.name = "SecurityError";
            fail(err);
          },
        },
      );
      const blockedCaptured = captureDroppedDataTransfer({
        items: [{ webkitGetAsEntry: () => blockedDir }],
        files: [new File([], "antigravity")],
      });
      await assert.rejects(
        () => parseCapturedDrop(blockedCaptured),
        (err) => {
          assert.ok(err instanceof Error);
          assert.ok(err.message.includes("SecurityError"), err.message);
          assert.ok(err.message.includes("浏览器安全限制"), err.message);
          assert.ok(err.message.includes("Open-Usage-Tracker.command"), err.message);
          return true;
        },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
