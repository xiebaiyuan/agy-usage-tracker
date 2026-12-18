import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  NO_WORKSPACE_LABEL,
  deriveConversationRole,
  extractWorkspaceName,
} from "../src/core/aggregator.ts";
import {
  normalizeDisplayModelName,
  parseCreateTableColumns,
  readConversationEventsFromDb,
  readConversationSummariesFromSqlite,
} from "../src/core/sqlite-reader.ts";
import { parseFileList } from "../src/ui/drag-drop.ts";

function buildExpectedMetaMap(db) {
  const rows = db
    .prepare(
      `SELECT conversation_id, title, workspace_uris, parent_conversation_id,
              nesting_depth, agent_name, step_count, last_modified_time
       FROM conversation_summaries`,
    )
    .all();

  const map = new Map();
  for (const row of rows) {
    const conversationId =
      typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
    if (!conversationId) continue;
    const rawTitle = typeof row.title === "string" ? row.title.trim() : "";
    const { workspaceUris, workspace } = extractWorkspaceName(row.workspace_uris);
    const rawParent =
      typeof row.parent_conversation_id === "string"
        ? row.parent_conversation_id.trim()
        : "";
    const parentConversationId = rawParent.length > 0 ? rawParent : null;
    const nestingDepth =
      typeof row.nesting_depth === "number" && Number.isFinite(row.nesting_depth)
        ? Math.max(0, Math.floor(row.nesting_depth))
        : 0;
    const agentName =
      typeof row.agent_name === "string" ? row.agent_name.trim() : "";
    const stepCount =
      typeof row.step_count === "number" && Number.isFinite(row.step_count)
        ? Math.max(0, Math.floor(row.step_count))
        : 0;
    const lastModifiedTime =
      typeof row.last_modified_time === "string" &&
      row.last_modified_time.trim().length > 0
        ? row.last_modified_time.trim()
        : null;

    map.set(conversationId, {
      conversationId,
      title: rawTitle || conversationId.slice(0, 8),
      workspaceUris,
      workspace,
      parentConversationId,
      nestingDepth,
      agentName,
      role: deriveConversationRole(parentConversationId, nestingDepth),
      stepCount,
      lastModifiedTime,
    });
  }
  return map;
}

describe("sqlite-reader: pure TypeScript SQLite 3 + WAL parser", () => {
  it("matches node:sqlite 100% across interior/leaf B-Tree pages, overflow chains, CJK text, and uncheckpointed WAL commits", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sqlite-reader-"));
    const dbPath = path.join(tmpDir, "conversation_summaries.db");
    const walPath = `${dbPath}-wal`;
    let db = null;

    try {
      db = new DatabaseSync(dbPath);
      db.exec(`
        PRAGMA page_size = 4096;
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;

        CREATE TABLE \`conversation_summaries\` (
          \`conversation_id\` text,
          \`title\` text NOT NULL DEFAULT "",
          \`preview\` text NOT NULL DEFAULT "",
          \`step_count\` integer NOT NULL DEFAULT 0,
          \`last_modified_time\` datetime NOT NULL,
          \`workspace_uris\` text NOT NULL,
          \`agent_name\` text NOT NULL DEFAULT "",
          \`parent_conversation_id\` text NOT NULL DEFAULT "",
          \`nesting_depth\` integer NOT NULL DEFAULT 0,
          \`score\` real NOT NULL DEFAULT 0.5,
          \`raw_summary\` blob,
          PRIMARY KEY (\`conversation_id\`)
        );
      `);

      const insert = db.prepare(`
        INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, agent_name, parent_conversation_id, nesting_depth, score, raw_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      // Seed 45 checkpointed rows (forces multi-level Table Interior 0x05 + Table Leaf 0x0D pages)
      // plus multi-page overflow records (>12KB text & blob payloads)
      const longOverflowPreview = "溢出页中文测试内容-OverflowPayload-".repeat(420);
      const longOverflowBlob = new Uint8Array(9000);
      for (let i = 0; i < longOverflowBlob.length; i += 1) {
        longOverflowBlob[i] = i & 0xff;
      }

      db.exec("BEGIN");
      for (let i = 1; i <= 45; i += 1) {
        const isSub = i % 3 === 0;
        const id = `conv-base-${String(i).padStart(3, "0")}`;
        const title =
          i === 1
            ? "中文主会话：实现纯前端 SQLite WAL 解析器与溢出页拼接"
            : i === 2
              ? ""
              : `会话 #${i} · ${isSub ? "子代理调研" : "架构重构"}`;
        const preview = i % 7 === 0 ? longOverflowPreview : `摘要预览 ${i}`;
        const uris =
          i % 5 === 0
            ? "[]"
            : JSON.stringify([
                `file:///Users/dev/workspace/github/project-${(i % 4) + 1}`,
                `file:///Users/dev/workspace/secondary-${i}`,
              ]);
        const blob = i % 9 === 0 ? longOverflowBlob : new Uint8Array([1, 2, 3, i & 0xff]);

        insert.run(
          id,
          title,
          preview,
          i * 11,
          `2026-12-16T10:${String(i % 60).padStart(2, "0")}:00Z`,
          uris,
          isSub ? "research" : "",
          isSub ? `conv-base-${String(i - 1).padStart(3, "0")}` : "",
          isSub ? 1 : 0,
          i * 0.25,
          blob,
        );
      }
      db.exec("COMMIT");

      // Checkpoint baseline rows into the main DB file and truncate WAL
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

      // Transaction 1 (uncheckpointed in -wal): insert new rows including a large overflow record
      db.exec("BEGIN");
      insert.run(
        "conv-wal-new-001",
        "WAL 未落盘新增会话：多事务覆盖验证",
        longOverflowPreview,
        77,
        "2026-12-17T12:00:00Z",
        '["file:///Users/dev/workspace/github/agy-usage-tracker"]',
        "",
        "",
        0,
        3.14159,
        longOverflowBlob,
      );
      insert.run(
        "conv-wal-sub-002",
        "WAL 子代理：独立验证溢出页",
        "sub preview",
        19,
        "2026-12-17T12:05:00Z",
        '["file:///Users/dev/workspace/github/agy-usage-tracker"]',
        "verifier",
        "conv-wal-new-001",
        2,
        1.5,
        null,
      );
      db.exec("COMMIT");

      // Transaction 2 (uncheckpointed in -wal): update an existing baseline row
      const update = db.prepare(`
        UPDATE conversation_summaries
        SET title = ?, step_count = ?, workspace_uris = ?, last_modified_time = ?
        WHERE conversation_id = ?
      `);
      update.run(
        "第一次 WAL 更新标题",
        500,
        '["file:///Users/dev/workspace/first-wal-ws"]',
        "2026-12-17T13:00:00Z",
        "conv-base-001",
      );

      // Transaction 3 (uncheckpointed in -wal): update the same row again (later commit wins)
      update.run(
        "最终 WAL 覆盖标题（第二次提交生效）",
        888,
        '["file:///Users/dev/workspace/github/final-wal-repo"]',
        "2026-12-17T14:30:00Z",
        "conv-base-001",
      );

      // Read raw files WHILE db stays open so -wal holds uncheckpointed frames
      const dbBytes = new Uint8Array(fs.readFileSync(dbPath));
      assert.ok(fs.existsSync(walPath), "-wal file must exist while WAL connection is open");
      const walBytes = new Uint8Array(fs.readFileSync(walPath));
      assert.ok(
        walBytes.byteLength > 32 + 4096,
        `expected non-empty uncheckpointed WAL frames, got ${walBytes.byteLength} bytes`,
      );

      const expected = buildExpectedMetaMap(db);
      const actualWithWal = readConversationSummariesFromSqlite(dbBytes, walBytes);
      const actualWithoutWal = readConversationSummariesFromSqlite(dbBytes, null);

      // Confirm WAL truly carried new/updated state absent from main dbBytes alone
      assert.equal(actualWithoutWal.has("conv-wal-new-001"), false);
      assert.equal(
        actualWithoutWal.get("conv-base-001")?.title,
        "中文主会话：实现纯前端 SQLite WAL 解析器与溢出页拼接",
      );

      // Confirm 100% exact field-by-field parity with node:sqlite when WAL is merged
      assert.equal(actualWithWal.size, expected.size);
      for (const [id, exp] of expected.entries()) {
        const act = actualWithWal.get(id);
        assert.ok(act, `missing conversation ${id}`);
        assert.deepEqual(act, exp, `field mismatch for ${id}`);
      }

      // Spot-check updated & newly inserted WAL rows explicitly
      assert.equal(
        actualWithWal.get("conv-base-001")?.title,
        "最终 WAL 覆盖标题（第二次提交生效）",
      );
      assert.equal(actualWithWal.get("conv-base-001")?.workspace, "final-wal-repo");
      assert.equal(actualWithWal.get("conv-base-001")?.stepCount, 888);
      assert.equal(actualWithWal.get("conv-wal-new-001")?.workspace, "agy-usage-tracker");
      assert.equal(actualWithWal.get("conv-wal-sub-002")?.role, "subagent");
      assert.equal(actualWithWal.get("conv-wal-sub-002")?.agentName, "verifier");
      assert.equal(actualWithWal.get("conv-base-005")?.workspace, NO_WORKSPACE_LABEL);
    } finally {
      if (db) db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses quoted, bracketed, commented, and constrained CREATE TABLE statements", () => {
    const ddl = `
      CREATE TABLE \`conversation_summaries\` (
        -- leading comment
        \`conversation_id\` TEXT NOT NULL,
        "title" TEXT DEFAULT ('untitled, (v1)'),
        [workspace_uris] TEXT /* inline comment */ NOT NULL,
        parent_conversation_id TEXT DEFAULT '',
        nesting_depth INTEGER DEFAULT 0 CHECK (nesting_depth >= 0),
        agent_name TEXT DEFAULT "",
        step_count INTEGER DEFAULT 0,
        last_modified_time DATETIME,
        CONSTRAINT pk_conv PRIMARY KEY (\`conversation_id\`),
        UNIQUE (conversation_id, last_modified_time)
      )
    `;
    const parsed = parseCreateTableColumns(ddl);
    assert.deepEqual(parsed.columns, [
      "conversation_id",
      "title",
      "workspace_uris",
      "parent_conversation_id",
      "nesting_depth",
      "agent_name",
      "step_count",
      "last_modified_time",
    ]);
  });

  it("degrades safely without throwing on malformed, empty, or truncated DB/WAL buffers", () => {
    assert.equal(readConversationSummariesFromSqlite(new Uint8Array(0)).size, 0);
    assert.equal(
      readConversationSummariesFromSqlite(new TextEncoder().encode("not a sqlite db")).size,
      0,
    );

    // Valid magic but truncated header / garbage page size
    const badHeader = new Uint8Array(120);
    badHeader.set(new TextEncoder().encode("SQLite format 3\0"), 0);
    assert.equal(readConversationSummariesFromSqlite(badHeader).size, 0);

    // Valid DB paired with corrupted/truncated WAL should not crash
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sqlite-corrupt-"));
    try {
      const dbPath = path.join(tmpDir, "test.db");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          workspace_uris TEXT
        );
        INSERT INTO conversation_summaries VALUES ('c-1', 'Safe Row', '["file:///Users/dev/demo"]');
      `);
      db.close();

      const validDbBytes = new Uint8Array(fs.readFileSync(dbPath));
      const corruptWal = new Uint8Array(200);
      corruptWal.fill(0xab);

      const res = readConversationSummariesFromSqlite(validDbBytes, corruptWal);
      assert.equal(res.size, 1);
      assert.equal(res.get("c-1")?.title, "Safe Row");
      assert.equal(res.get("c-1")?.workspace, "demo");

      // Truncated DB should not throw
      const truncated = validDbBytes.subarray(0, 500);
      assert.doesNotThrow(() => readConversationSummariesFromSqlite(truncated));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("restores exact DB metadata + orphan transcript inference in parseFileList, and infers metadata when DB is absent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-filelist-"));
    try {
      const dbPath = path.join(tmpDir, "conversation_summaries.db");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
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
          'conv-db-main',
          '数据库精确主标题',
          '["file:///Users/dev/workspace/github/exact-repo"]',
          '',
          0,
          '',
          10,
          '2026-12-17T08:00:00Z'
        );
      `);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      // Leave subagent row inside -wal
      db.exec(`
        INSERT INTO conversation_summaries VALUES (
          'conv-db-sub',
          '数据库精确子代理标题',
          '["file:///Users/dev/workspace/github/exact-repo"]',
          'conv-db-main',
          1,
          'code-reviewer',
          4,
          '2026-12-17T08:05:00Z'
        );
      `);

      const dbBytes = new Uint8Array(fs.readFileSync(dbPath));
      const walBytes = new Uint8Array(fs.readFileSync(`${dbPath}-wal`));
      db.close();

      const makeMockFile = (content, name, relativePath) => {
        const file = new File([content], name);
        Object.defineProperty(file, "webkitRelativePath", {
          value: relativePath,
          configurable: true,
        });
        return file;
      };

      const mainLog = [
        JSON.stringify({
          type: "USER_INPUT",
          content: "<USER_REQUEST>\n帮我优化工作区统计逻辑\n</USER_REQUEST>",
          created_at: "2026-12-17T08:00:00Z",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          model: "gemini-4-neon-high",
          input_tokens: 4000,
          cache_read_tokens: 16000,
          output_tokens: 500,
          created_at: "2026-12-17T08:01:00Z",
          tool_calls: [
            {
              name: "read_file",
              args: { Path: "/Users/dev/workspace/github/inferred-main-repo/src/index.ts" },
            },
          ],
        }),
      ].join("\n");

      const subLog = JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-4-hydrogen-medium",
        input_tokens: 2000,
        cache_read_tokens: 8000,
        output_tokens: 300,
        created_at: "2026-12-17T08:04:00Z",
        tool_calls: [
          {
            name: "update_focus",
            args: { focus: "检查 SQLite WAL 帧校验和" },
          },
          {
            name: "read_file",
            args: { Path: "/Users/dev/workspace/github/inferred-sub-repo/src/wal.ts" },
          },
        ],
      });

      const orphanLog = JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-3.8-flash",
        input_tokens: 1500,
        cache_read_tokens: 3500,
        output_tokens: 200,
        created_at: "2026-12-17T08:10:00Z",
        tool_calls: [
          {
            name: "update_focus",
            args: { focus: "孤儿会话自动推断标题" },
          },
          {
            name: "run_command",
            args: {
              CommandLine: "cd /Users/dev/projects/orphan-project && npm test",
            },
          },
        ],
      });

      // Scenario A: full ~/.gemini/antigravity folder with .db + .db-wal + orphan brain dir
      const withDbResult = await parseFileList([
        makeMockFile(dbBytes, "conversation_summaries.db", "antigravity/conversation_summaries.db"),
        makeMockFile(walBytes, "conversation_summaries.db-wal", "antigravity/conversation_summaries.db-wal"),
        makeMockFile(
          mainLog,
          "transcript.jsonl",
          "antigravity/brain/conv-db-main/.system_generated/logs/transcript.jsonl",
        ),
        makeMockFile(
          subLog,
          "transcript.jsonl",
          "antigravity/brain/conv-db-sub/.system_generated/logs/transcript.jsonl",
        ),
        makeMockFile(
          orphanLog,
          "transcript.jsonl",
          "antigravity/brain/conv-orphan-999/.system_generated/logs/transcript.jsonl",
        ),
      ]);

      assert.equal(withDbResult.diagnostics.dbLoaded, true);
      assert.equal(withDbResult.diagnostics.dbWarning, undefined);

      const byIdWithDb = new Map(
        withDbResult.conversations.map((c) => [c.conversationId, c]),
      );
      assert.equal(byIdWithDb.get("conv-db-main")?.title, "数据库精确主标题");
      assert.equal(byIdWithDb.get("conv-db-main")?.workspace, "exact-repo");
      assert.equal(byIdWithDb.get("conv-db-main")?.role, "main");

      assert.equal(byIdWithDb.get("conv-db-sub")?.title, "数据库精确子代理标题");
      assert.equal(byIdWithDb.get("conv-db-sub")?.workspace, "exact-repo");
      assert.equal(byIdWithDb.get("conv-db-sub")?.role, "subagent");
      assert.equal(byIdWithDb.get("conv-db-sub")?.agentName, "code-reviewer");

      // Orphan missing from DB falls back cleanly to transcript inference
      assert.equal(byIdWithDb.get("conv-orphan-999")?.title, "孤儿会话自动推断标题");
      assert.equal(byIdWithDb.get("conv-orphan-999")?.workspace, "orphan-project");
      assert.equal(byIdWithDb.get("conv-orphan-999")?.role, "subagent");

      // Scenario B: brain/ directory only (no DB) -> transcript inference kicks in
      const brainOnlyResult = await parseFileList([
        makeMockFile(
          mainLog,
          "transcript.jsonl",
          "brain/conv-db-main/.system_generated/logs/transcript.jsonl",
        ),
        makeMockFile(
          subLog,
          "transcript.jsonl",
          "brain/conv-db-sub/.system_generated/logs/transcript.jsonl",
        ),
      ]);

      assert.equal(brainOnlyResult.diagnostics.dbLoaded, false);
      assert.ok(brainOnlyResult.diagnostics.dbWarning?.includes("自动推断"));
      assert.ok(brainOnlyResult.diagnostics.dbWarning?.includes("~/.gemini/antigravity"));

      const byIdBrainOnly = new Map(
        brainOnlyResult.conversations.map((c) => [c.conversationId, c]),
      );
      assert.equal(byIdBrainOnly.get("conv-db-main")?.role, "main");
      assert.equal(byIdBrainOnly.get("conv-db-main")?.workspace, "inferred-main-repo");
      assert.equal(byIdBrainOnly.get("conv-db-main")?.title, "帮我优化工作区统计逻辑");

      assert.equal(byIdBrainOnly.get("conv-db-sub")?.role, "subagent");
      assert.equal(byIdBrainOnly.get("conv-db-sub")?.workspace, "inferred-sub-repo");
      assert.equal(byIdBrainOnly.get("conv-db-sub")?.title, "检查 SQLite WAL 帧校验和");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("decodes conversations/<id>.db (+ WAL) protobuf gen_metadata + steps and supports Safari parseFileList fallback with zero transcripts", async () => {
    // Minimal Protobuf wire encoder for test fixtures
    const encodeVarint = (n) => {
      let v = BigInt(n);
      const out = [];
      do {
        let byte = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) byte |= 0x80;
        out.push(byte);
      } while (v > 0n);
      return out;
    };
    const concatBytes = (...chunks) => {
      const total = chunks.reduce((s, c) => s + c.length, 0);
      const buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.length;
      }
      return buf;
    };
    const pbVarint = (fieldNum, val) =>
      new Uint8Array([...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(val)]);
    const pbBytes = (fieldNum, payload) => {
      const b = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
      return concatBytes(
        new Uint8Array([...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(b.length)]),
        b,
      );
    };

    const buildGenMetaBlob = ({ metaModelId, usageModelId, requestId, baseName, displayName }) => {
      const usageSub = concatBytes(
        usageModelId ? pbVarint(1, usageModelId) : new Uint8Array(0),
        requestId ? pbBytes(7, requestId) : new Uint8Array(0),
      );
      const inner = concatBytes(
        metaModelId ? pbVarint(3, metaModelId) : new Uint8Array(0),
        usageSub.length ? pbBytes(4, usageSub) : new Uint8Array(0),
        baseName ? pbBytes(19, baseName) : new Uint8Array(0),
        displayName ? pbBytes(21, displayName) : new Uint8Array(0),
      );
      return pbBytes(1, inner);
    };

    const buildStepMetaBlob = ({
      seconds,
      usageModelId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      requestId,
      stepModelId,
    }) => {
      const tsSub = pbVarint(1, seconds);
      const usageSub = concatBytes(
        usageModelId ? pbVarint(1, usageModelId) : new Uint8Array(0),
        inputTokens ? pbVarint(2, inputTokens) : new Uint8Array(0),
        outputTokens ? pbVarint(3, outputTokens) : new Uint8Array(0),
        cacheReadTokens ? pbVarint(5, cacheReadTokens) : new Uint8Array(0),
        requestId ? pbBytes(7, requestId) : new Uint8Array(0),
      );
      return concatBytes(
        pbBytes(1, tsSub),
        pbBytes(9, usageSub),
        stepModelId ? pbVarint(11, stepModelId) : new Uint8Array(0),
      );
    };

    assert.equal(
      normalizeDisplayModelName("Gemini 4 Neon (XHigh)", "gemini-4-neon"),
      "gemini-4-neon-xhigh",
    );
    assert.equal(
      normalizeDisplayModelName("Gemini 4 Hydrogen (High)", ""),
      "gemini-4-hydrogen-high",
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-conv-db-"));
    const convId = "conv-safari-001";
    const convDbPath = path.join(tmpDir, `${convId}.db`);
    const summaryDbPath = path.join(tmpDir, "conversation_summaries.db");
    let convDb = null;

    try {
      // Build conversation_summaries.db
      const sumDb = new DatabaseSync(summaryDbPath);
      sumDb.exec(`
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
          '${convId}',
          'Safari 本地模式完整会话',
          '["file:///Users/dev/workspace/github/safari-compat-repo"]',
          '',
          0,
          '',
          3,
          '2026-12-18T09:00:00Z'
        );
      `);
      sumDb.close();
      const summaryDbBytes = new Uint8Array(fs.readFileSync(summaryDbPath));

      // Build WAL-mode conversations/<convId>.db matching real Antigravity schema
      convDb = new DatabaseSync(convDbPath);
      convDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE \`gen_metadata\` (
          \`idx\` integer,
          \`data\` blob,
          \`size\` integer NOT NULL DEFAULT 0,
          PRIMARY KEY (\`idx\`)
        );
        CREATE TABLE \`steps\` (
          \`idx\` integer,
          \`step_type\` integer NOT NULL DEFAULT 0,
          \`metadata\` blob,
          PRIMARY KEY (\`idx\`)
        );
      `);

      const insGen = convDb.prepare(
        "INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)",
      );
      const insStep = convDb.prepare(
        "INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)",
      );

      // Baseline checkpointed step (Neon XHigh matched by requestId)
      const g1 = buildGenMetaBlob({
        metaModelId: 1535,
        usageModelId: 1535,
        requestId: "req-neon-1",
        baseName: "gemini-4-neon",
        displayName: "Gemini 4 Neon (XHigh)",
      });
      insGen.run(0, g1, g1.byteLength);
      insStep.run(
        1,
        15,
        buildStepMetaBlob({
          seconds: 1797580800, // 2026-12-18T08:00:00Z
          usageModelId: 1535,
          inputTokens: 12000,
          cacheReadTokens: 88000,
          outputTokens: 1500,
          requestId: "req-neon-1",
        }),
      );
      convDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");

      // Uncheckpointed WAL rows: Hydrogen XHigh (matched by modelId) + CHECKPOINT step
      const g2 = buildGenMetaBlob({
        metaModelId: 1528,
        usageModelId: 1528,
        requestId: "req-hydro-other",
        baseName: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen (XHigh)",
      });
      insGen.run(1, g2, g2.byteLength);
      insStep.run(
        2,
        15,
        buildStepMetaBlob({
          seconds: 1797581100, // 2026-12-18T08:05:00Z
          usageModelId: 0,
          stepModelId: 1528,
          inputTokens: 3000,
          cacheReadTokens: 7000,
          outputTokens: 400,
          requestId: "req-unmapped",
        }),
      );
      insStep.run(
        3,
        23,
        buildStepMetaBlob({
          seconds: 1797581400, // 2026-12-18T08:10:00Z
          usageModelId: 0,
          inputTokens: 500,
          cacheReadTokens: 20000,
          outputTokens: 200,
        }),
      );
      // Corrupt metadata blob row must be tolerated without throwing
      insStep.run(4, 15, new Uint8Array([0xff, 0xff, 0x02, 0x7f]));

      const convDbBytes = new Uint8Array(fs.readFileSync(convDbPath));
      const convWalBytes = new Uint8Array(fs.readFileSync(`${convDbPath}-wal`));
      convDb.close();
      convDb = null;

      // 1. Direct readConversationEventsFromDb verification
      const events = readConversationEventsFromDb(
        convDbBytes,
        convWalBytes,
        convId,
        { tzOffsetMinutes: 0 },
      );
      assert.equal(events.length, 3);

      assert.equal(events[0].stepIndex, 1);
      assert.equal(events[0].rawModel, "gemini-4-neon-xhigh");
      assert.equal(events[0].modelFamily, "gemini-4-neon");
      assert.equal(events[0].effortTier, "xhigh");
      assert.equal(events[0].inputTokens, 12000);
      assert.equal(events[0].cacheReadTokens, 88000);
      assert.equal(events[0].outputTokens, 1500);
      assert.equal(events[0].timestampMs, 1797580800 * 1000);

      assert.equal(events[1].stepIndex, 2);
      assert.equal(events[1].rawModel, "gemini-4-hydrogen-xhigh");
      assert.equal(events[1].modelFamily, "gemini-4-hydrogen");
      assert.equal(events[1].effortTier, "xhigh");
      assert.equal(events[1].inputTokens, 3000);
      assert.equal(events[1].cacheReadTokens, 7000);
      assert.equal(events[1].outputTokens, 400);

      assert.equal(events[2].stepIndex, 3);
      assert.equal(events[2].type, "CHECKPOINT");
      assert.equal(events[2].modelFamily, "checkpoint");
      assert.equal(events[2].billingModelFamily, "gemini-4-neon");
      assert.equal(events[2].cacheReadTokens, 20000);

      // Corrupt / empty DB tolerance
      assert.deepEqual(
        readConversationEventsFromDb(new Uint8Array([1, 2, 3]), null, "bad"),
        [],
      );

      // 2. Safari simulation: parseFileList receives conversation_summaries.db + conversations/*.db
      //    with ZERO transcript.jsonl files (because Safari omits hidden .system_generated)
      const makeMockFile = (content, name, relativePath) => {
        const file = new File([content], name);
        Object.defineProperty(file, "webkitRelativePath", {
          value: relativePath,
          configurable: true,
        });
        return file;
      };

      const safariResult = await parseFileList([
        makeMockFile(
          summaryDbBytes,
          "conversation_summaries.db",
          "antigravity/conversation_summaries.db",
        ),
        makeMockFile(
          convDbBytes,
          `${convId}.db`,
          `antigravity/conversations/${convId}.db`,
        ),
        makeMockFile(
          convWalBytes,
          `${convId}.db-wal`,
          `antigravity/conversations/${convId}.db-wal`,
        ),
      ]);

      assert.equal(safariResult.diagnostics.dbLoaded, true);
      assert.equal(safariResult.diagnostics.dbWarning, undefined);
      assert.equal(safariResult.events.length, 3);
      assert.equal(safariResult.conversations.length, 1);
      assert.equal(safariResult.conversations[0].title, "Safari 本地模式完整会话");
      assert.equal(safariResult.conversations[0].workspace, "safari-compat-repo");
      assert.equal(safariResult.conversations[0].role, "main");
      const totalTokens = safariResult.events.reduce((s, e) => s + e.totalTokens, 0);
      assert.equal(totalTokens, 12000 + 88000 + 1500 + 3000 + 7000 + 400 + 500 + 20000 + 200);
    } finally {
      if (convDb) convDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
