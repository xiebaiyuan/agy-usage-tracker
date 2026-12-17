import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { APP_URI, createUsageTrackerServer } from "../src/server/index.ts";
import { PricingStore } from "../src/server/pricing-store.ts";
import { UsageScanner } from "../src/server/scanner.ts";

function createTempAntigravityFixture(rootDir) {
  const dbPath = path.join(rootDir, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL DEFAULT ""
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, workspace_uris, parent_conversation_id,
      nesting_depth, agent_name, step_count, last_modified_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    "conv-main-001",
    "Implement Core Engine",
    '["file:///Users/test/workspace/agy-usage-tracker"]',
    "",
    0,
    "",
    12,
    "2026-12-16 10:00:00+00:00",
  );
  insert.run(
    "conv-sub-002",
    "Verify Scanner Edge Cases",
    '["file:///Users/test/workspace/agy-usage-tracker"]',
    "conv-main-001",
    1,
    "verifier",
    6,
    "2026-12-16 10:15:00+00:00",
  );
  db.close();

  const writeTranscript = (convId, lines) => {
    const logDir = path.join(rootDir, "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.join("\n"), "utf8");
  };

  writeTranscript("conv-main-001", [
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      model: "gemini-4-neon-xhigh",
      input_tokens: 50000,
      cache_read_tokens: 150000,
      output_tokens: 2000,
      created_at: "2026-12-16T09:30:00Z",
    }),
    JSON.stringify({
      type: "CHECKPOINT",
      step_index: 2,
      model: null,
      input_tokens: 5000,
      cache_read_tokens: 100000,
      output_tokens: 1000,
      created_at: "2026-12-16T09:45:00Z",
    }),
    "{corrupted json line",
  ]);

  writeTranscript("conv-sub-002", [
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      model: "gemini-4-hydrogen-high",
      input_tokens: 20000,
      cache_read_tokens: 80000,
      output_tokens: 1500,
      created_at: "2026-12-16T10:10:00Z",
    }),
  ]);

  // Extra brain dir missing from SQLite DB to test graceful fallback metadata synthesis
  writeTranscript("conv-orphan-003", [
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      model: "gemini-3.8-flash",
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 500,
      created_at: "2026-12-15T08:00:00Z",
    }),
  ]);
}

describe("scanner, pricing-store & MCP App server", () => {
  let tmpRoot;
  let fixtureDir;
  let pluginDataDir;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-test-"));
    fixtureDir = path.join(tmpRoot, "antigravity");
    pluginDataDir = path.join(tmpRoot, "plugin-data");
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.mkdirSync(pluginDataDir, { recursive: true });
    createTempAntigravityFixture(fixtureDir);
  });

  after(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("scans transcripts + real SQLite DB, handles orphans, caching, and forceRefresh", async () => {
    const scanner = new UsageScanner();
    const res1 = await scanner.scan({ dataDir: fixtureDir, tzOffsetMinutes: 0 });

    assert.equal(res1.diagnostics.dbLoaded, true);
    assert.equal(res1.diagnostics.cached, false);
    assert.equal(res1.diagnostics.totalBrainDirs, 3);
    assert.equal(res1.diagnostics.transcriptsParsed, 3);
    assert.equal(res1.diagnostics.malformedLinesSkipped, 1);
    assert.equal(res1.events.length, 4);

    const mainMeta = res1.conversations.get("conv-main-001");
    assert.equal(mainMeta?.role, "main");
    assert.equal(mainMeta?.workspace, "agy-usage-tracker");
    assert.equal(mainMeta?.title, "Implement Core Engine");

    const subMeta = res1.conversations.get("conv-sub-002");
    assert.equal(subMeta?.role, "subagent");
    assert.equal(subMeta?.agentName, "verifier");

    const orphanMeta = res1.conversations.get("conv-orphan-003");
    assert.equal(orphanMeta?.role, "main");
    assert.equal(orphanMeta?.workspace, "(No Workspace)");

    // Second call within TTL hits in-memory cache
    const res2 = await scanner.scan({ dataDir: fixtureDir, tzOffsetMinutes: 0 });
    assert.equal(res2.diagnostics.cached, true);

    // Append a new line and verify forceRefresh picks it up
    const mainTranscript = path.join(
      fixtureDir,
      "brain",
      "conv-main-001",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.appendFileSync(
      mainTranscript,
      `\n${JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        model: "gemini-4-neon-xhigh",
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 300,
        created_at: "2026-12-16T11:00:00Z",
      })}`,
      "utf8",
    );

    const res3 = await scanner.scan({
      dataDir: fixtureDir,
      forceRefresh: true,
      tzOffsetMinutes: 0,
    });
    assert.equal(res3.diagnostics.cached, false);
    assert.equal(res3.events.length, 5);
  });

  it("degrades gracefully when conversation_summaries.db is missing or corrupt", async () => {
    const noDbDir = path.join(tmpRoot, "no-db");
    const logDir = path.join(noDbDir, "brain", "abc-1", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 1000,
        cache_read_tokens: 5000,
        output_tokens: 200,
        created_at: "2026-12-16T05:00:00Z",
      }),
      "utf8",
    );

    const scanner = new UsageScanner();
    const resMissing = await scanner.scan({ dataDir: noDbDir });
    assert.equal(resMissing.diagnostics.dbLoaded, false);
    assert.ok(resMissing.diagnostics.dbWarning);
    assert.equal(resMissing.events.length, 1);

    // Now write a corrupted DB file
    fs.writeFileSync(
      path.join(noDbDir, "conversation_summaries.db"),
      "NOT A VALID SQLITE FILE",
      "utf8",
    );
    const resCorrupt = await scanner.scan({ dataDir: noDbDir, forceRefresh: true });
    assert.equal(resCorrupt.diagnostics.dbLoaded, false);
    assert.ok(resCorrupt.diagnostics.dbWarning);
    assert.equal(resCorrupt.events.length, 1);
  });

  it("persists and resets custom pricing in PricingStore", () => {
    const store1 = new PricingStore(pluginDataDir);
    const initial = store1.load();
    assert.equal(initial.currency, "USD");

    const updated = store1.save({
      currency: "CNY",
      cnyRate: 7.25,
      models: {
        "custom-model": {
          label: "Custom Model",
          input: 1.0,
          cacheRead: 0.1,
          output: 5.0,
        },
      },
    });
    assert.equal(updated.currency, "CNY");
    assert.equal(updated.cnyRate, 7.25);
    assert.equal(updated.models["custom-model"].output, 5.0);

    // Fresh store instance reads persisted file from disk
    const store2 = new PricingStore(pluginDataDir);
    const reloaded = store2.load();
    assert.equal(reloaded.currency, "CNY");
    assert.equal(reloaded.cnyRate, 7.25);
    assert.equal(reloaded.models["custom-model"].label, "Custom Model");

    const reset = store2.reset();
    assert.equal(reset.currency, "USD");
    assert.equal(reset.cnyRate, 7.2);
    assert.equal(reset.models["custom-model"], undefined);
  });

  it("serves MCP App resource and all tools end-to-end over InMemoryTransport", async () => {
    const screenshotDir = path.join(tmpRoot, "downloads");
    const { server } = createUsageTrackerServer({
      pluginDataDir,
      antigravityDir: fixtureDir,
      appHtmlPath: path.join(tmpRoot, "non-existent-app.html"),
      screenshotDir,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      // 1. Resource check (fallback placeholder HTML when dist/app.html missing)
      const resources = await client.listResources();
      assert.ok(resources.resources.some((r) => r.uri === APP_URI));
      const readRes = await client.readResource({ uri: APP_URI });
      assert.equal(readRes.contents[0].mimeType, "text/html;profile=mcp-app");
      assert.ok(readRes.contents[0].text.includes("Antigravity Usage Tracker"));

      // 2. Tools check
      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "get_day_details",
        "get_pricing",
        "get_usage_report",
        "open_usage_dashboard",
        "reset_pricing",
        "save_pricing",
        "save_screenshot",
      ]);

      // 3. open_usage_dashboard with empty {}
      const dashRes = await client.callTool({
        name: "open_usage_dashboard",
        arguments: {},
      });
      assert.ok(!dashRes.isError);
      const report = dashRes.structuredContent;
      assert.equal(report.summary.conversations, 3);
      assert.ok(report.summary.totalTokens > 0);
      assert.ok(JSON.stringify(report).length < 1_000_000);

      // 4. get_day_details
      const dayRes = await client.callTool({
        name: "get_day_details",
        arguments: { date: "2026-12-16", tzOffsetMinutes: 0 },
      });
      assert.ok(!dayRes.isError);
      assert.equal(dayRes.structuredContent.conversations.length, 2);

      // 5. pricing round-trip via MCP tools
      const saveRes = await client.callTool({
        name: "save_pricing",
        arguments: { currency: "CNY", cnyRate: 7.35 },
      });
      assert.equal(saveRes.structuredContent.pricing.currency, "CNY");

      const getPricingRes = await client.callTool({
        name: "get_pricing",
        arguments: {},
      });
      assert.equal(getPricingRes.structuredContent.pricing.cnyRate, 7.35);

      const resetRes = await client.callTool({
        name: "reset_pricing",
        arguments: {},
      });
      assert.equal(resetRes.structuredContent.pricing.currency, "USD");

      // 6. save_screenshot: valid PNG, duplicate suffix, path traversal sanitization, and invalid payload rejection
      const tinyPngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

      const shot1 = await client.callTool({
        name: "save_screenshot",
        arguments: {
          pngBase64: tinyPngBase64,
          filename: "agy-usage-20261217-1200.png",
        },
      });
      assert.ok(!shot1.isError, "valid PNG should save cleanly");
      assert.equal(shot1.structuredContent.filename, "agy-usage-20261217-1200.png");
      assert.equal(
        shot1.structuredContent.savedPath,
        path.join(screenshotDir, "agy-usage-20261217-1200.png"),
      );
      assert.ok(fs.existsSync(shot1.structuredContent.savedPath));
      assert.equal(
        shot1.structuredContent.bytes,
        Buffer.from(tinyPngBase64, "base64").length,
      );

      // Duplicate filename appends numeric suffix without overwriting
      const shot2 = await client.callTool({
        name: "save_screenshot",
        arguments: {
          pngBase64: tinyPngBase64,
          filename: "agy-usage-20261217-1200.png",
        },
      });
      assert.ok(!shot2.isError);
      assert.equal(shot2.structuredContent.filename, "agy-usage-20261217-1200-2.png");
      assert.ok(fs.existsSync(shot2.structuredContent.savedPath));

      // Path traversal attempt is sanitized strictly inside screenshotDir
      const traversal = await client.callTool({
        name: "save_screenshot",
        arguments: {
          pngBase64: tinyPngBase64,
          filename: "../../etc/evil.png",
        },
      });
      assert.ok(!traversal.isError);
      assert.equal(
        path.dirname(traversal.structuredContent.savedPath),
        path.resolve(screenshotDir),
      );
      assert.equal(traversal.structuredContent.filename, "evil.png");

      // Non-PNG bytes rejected
      const badMagic = await client.callTool({
        name: "save_screenshot",
        arguments: {
          pngBase64: Buffer.from("NOT_A_REAL_PNG_FILE_CONTENT_12345").toString("base64"),
          filename: "fake.png",
        },
      });
      assert.equal(badMagic.isError, true);

      // Malformed base64 rejected
      const badBase64 = await client.callTool({
        name: "save_screenshot",
        arguments: {
          pngBase64: "!!!not-valid-base64-payload!!!",
          filename: "bad.png",
        },
      });
      assert.equal(badBase64.isError, true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
