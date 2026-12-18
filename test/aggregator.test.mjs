import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  NO_WORKSPACE_LABEL,
  aggregateUsageReport,
  deriveConversationRole,
  extractWorkspaceName,
  getDayDetails,
  inferWorkspaceFromPath,
  parseTranscriptJsonl,
} from "../src/core/aggregator.ts";
import { createDefaultPricingConfig } from "../src/core/pricing.ts";

describe("aggregator: metadata helpers", () => {
  it("extracts readable workspace names from JSON array, plain URI, encoded path, or empty", () => {
    assert.equal(
      extractWorkspaceName('["file:///Users/alice/workspace/agy-usage-tracker"]').workspace,
      "agy-usage-tracker",
    );
    assert.equal(
      extractWorkspaceName('["file:///Users/alice/My%20Project/"]').workspace,
      "My Project",
    );
    assert.equal(
      extractWorkspaceName("file:///Users/alice/code/demo").workspace,
      "demo",
    );
    assert.equal(extractWorkspaceName("").workspace, NO_WORKSPACE_LABEL);
    assert.equal(extractWorkspaceName("[]").workspace, NO_WORKSPACE_LABEL);
    assert.equal(extractWorkspaceName(null).workspace, NO_WORKSPACE_LABEL);
  });

  it("classifies main vs subagent accurately including empty-string parent_conversation_id", () => {
    assert.equal(deriveConversationRole("", 0), "main");
    assert.equal(deriveConversationRole(null, 0), "main");
    assert.equal(deriveConversationRole("parent-123", 0), "subagent");
    assert.equal(deriveConversationRole("", 1), "subagent");
    assert.equal(deriveConversationRole("parent-123", 2), "subagent");
  });
});

describe("aggregator: JSONL parsing", () => {
  it("skips malformed lines and zero-token entries, and attributes checkpoints to dominant model", () => {
    const jsonl = [
      "not-valid-json",
      "[]",
      JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-15T10:00:00Z" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-4-neon-xhigh",
        input_tokens: 10000,
        cache_read_tokens: 40000,
        output_tokens: 500,
        created_at: "2026-12-15T10:01:00Z",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        model: "gemini-4-hydrogen-high",
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 100,
        created_at: "2026-12-15T10:02:00Z",
      }),
      JSON.stringify({
        type: "CHECKPOINT",
        step_index: 3,
        model: null,
        input_tokens: 2000,
        cache_read_tokens: 50000,
        output_tokens: 1000,
        created_at: "2026-12-15T10:05:00Z",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 100,
        created_at: "invalid-date",
      }),
    ].join("\n");

    const parsed = parseTranscriptJsonl(jsonl, "conv-1", { tzOffsetMinutes: 0 });
    assert.equal(parsed.malformedLines, 3);
    assert.equal(parsed.events.length, 3);

    const [ev1, ev2, cp] = parsed.events;
    assert.equal(ev1.modelFamily, "gemini-4-neon");
    assert.equal(ev1.effortTier, "xhigh");
    assert.equal(ev1.billingModelFamily, "gemini-4-neon");

    assert.equal(ev2.modelFamily, "gemini-4-hydrogen");
    assert.equal(ev2.effortTier, "high");

    assert.equal(cp.modelFamily, "checkpoint");
    assert.equal(cp.rawModel, null);
    // Dominant model in conv-1 is gemini-4-neon (50,500 tokens vs 3,100)
    assert.equal(cp.billingModelFamily, "gemini-4-neon");
  });

  it("falls back checkpoint billingModelFamily to checkpoint when no other model exists", () => {
    const jsonl = JSON.stringify({
      type: "CHECKPOINT",
      step_index: 1,
      model: null,
      input_tokens: 5000,
      cache_read_tokens: 10000,
      output_tokens: 500,
      created_at: "2026-12-16T18:30:00Z",
    });

    const utcParsed = parseTranscriptJsonl(jsonl, "conv-cp", {
      tzOffsetMinutes: 0,
    });
    assert.equal(utcParsed.events[0].billingModelFamily, "checkpoint");
    assert.equal(utcParsed.events[0].dateKey, "2026-12-16");

    // In UTC+8, 18:30Z is 02:30 next day (2026-12-17)
    const cstParsed = parseTranscriptJsonl(jsonl, "conv-cp", {
      tzOffsetMinutes: 480,
    });
    assert.equal(cstParsed.events[0].dateKey, "2026-12-17");
  });

  it("infers workspace names across macOS, Linux, Windows paths while skipping system/config dirs", () => {
    assert.equal(
      inferWorkspaceFromPath("/Users/alice/workspace/github/agy-usage-tracker/src/core/aggregator.ts"),
      "agy-usage-tracker",
    );
    assert.equal(
      inferWorkspaceFromPath("/home/bob/projects/gitlab/vision-kit/README.md"),
      "vision-kit",
    );
    assert.equal(
      inferWorkspaceFromPath("C:\\Users\\carol\\repos\\my-service\\cmd\\main.go"),
      "my-service",
    );
    assert.equal(
      inferWorkspaceFromPath("D:\\code\\desktop-app\\package.json"),
      "desktop-app",
    );
    assert.equal(
      inferWorkspaceFromPath("/Users/alice/.gemini/antigravity/brain/abc/task.md"),
      null,
    );
    assert.equal(inferWorkspaceFromPath("/Users/alice/Downloads/report.pdf"), null);
    assert.equal(inferWorkspaceFromPath("/tmp/scratch-build/out.txt"), null);
    assert.equal(inferWorkspaceFromPath("/var/folders/xx/temp"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice/node_modules/esbuild/lib.js"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice/workspace"), null);

    // Reject URLs, shell variables, ports, wildcards, single-char segments, domains, and bare user homes
    assert.equal(inferWorkspaceFromPath("https://github.com/foo/bar"), null);
    assert.equal(inferWorkspaceFromPath("http://${ANTIGRAVITY_LS_ADDRESS}/exa"), null);
    assert.equal(inferWorkspaceFromPath("https://raw.githubusercontent.com/a/b"), null);
    assert.equal(inferWorkspaceFromPath("https://registry.npmjs.org/pkg"), null);
    assert.equal(inferWorkspaceFromPath("http://maven.example.com:8666/x"), null);
    assert.equal(inferWorkspaceFromPath("s://github.com/foo/bar"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice"), null);
    assert.equal(inferWorkspaceFromPath("/Users"), null);
    assert.equal(inferWorkspaceFromPath("/home/bob"), null);
    assert.equal(inferWorkspaceFromPath("C:\\Users\\alice"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice/n/file.ts"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice/s*/file.ts"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice/${ANTIGRAVITY_LS_ADDRESS}/x"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice/github.com/org/repo"), null);
    assert.equal(inferWorkspaceFromPath("/Users/alice/Desktop/notes.txt"), null);
    assert.equal(inferWorkspaceFromPath("/etc/hosts"), null);
    assert.equal(inferWorkspaceFromPath("/usr/local/bin/node"), null);
    assert.equal(
      inferWorkspaceFromPath("/Users/alice/workspace/alice/real-repo/src/index.ts"),
      "real-repo",
    );
    assert.equal(inferWorkspaceFromPath("/Users/alice/workspace/alice"), null);
  });

  it("never misclassifies URLs, env vars, ports, wildcards, or usernames in CommandLine and weights structured args higher", () => {
    const dirtyCmdOnlyJsonl = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      model: "gemini-4-neon-high",
      input_tokens: 1200,
      cache_read_tokens: 3000,
      output_tokens: 200,
      created_at: "2026-12-17T10:00:00Z",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: [
              'curl -s "http://${ANTIGRAVITY_LS_ADDRESS}/exa"',
              "curl -fsSL https://raw.githubusercontent.com/a/b/main/install.sh",
              "npm view --registry=https://registry.npmjs.org/pkg",
              "git clone https://github.com/foo/bar.git",
              "curl http://maven.example.com:8666/x",
              "ls /Users/alice && grep 's*' /tmp/n",
            ].join(" && "),
          },
        },
      ],
    });

    const parsedDirty = parseTranscriptJsonl(dirtyCmdOnlyJsonl, "dirty-cmd-1", {
      tzOffsetMinutes: 0,
    });
    assert.equal(parsedDirty.inferredMeta.workspace, NO_WORKSPACE_LABEL);

    // Structured tool path (weight 3) beats two CommandLine path hits (weight 1 + 1 = 2)
    const weightedJsonl = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      model: "gemini-4-neon-high",
      input_tokens: 1200,
      cache_read_tokens: 3000,
      output_tokens: 200,
      created_at: "2026-12-17T10:05:00Z",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine:
              "ls /Users/dev/workspace/other-repo/a && ls /Users/dev/workspace/other-repo/b && curl https://github.com/x/y",
          },
        },
        {
          name: "edit_file",
          args: {
            Path: "/Users/dev/workspace/github/primary-repo/src/main.ts",
          },
        },
      ],
    });

    const parsedWeighted = parseTranscriptJsonl(weightedJsonl, "weighted-1", {
      tzOffsetMinutes: 0,
    });
    assert.equal(parsedWeighted.inferredMeta.workspace, "primary-repo");
  });

  it("infers main/subagent role, highest-frequency workspace, and concise title from transcript.jsonl", () => {
    const longPrompt =
      "<USER_REQUEST>\n\n  请帮我彻底重构前端图表渲染引擎并支持暗黑模式与高清截图导出以及零依赖 SQLite 解析器  \n第二行不应进入标题\n</USER_REQUEST>";
    const mainJsonl = [
      JSON.stringify({
        type: "USER_INPUT",
        content: longPrompt,
        created_at: "2026-12-16T09:00:00Z",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-4-neon-high",
        input_tokens: 1000,
        cache_read_tokens: 5000,
        output_tokens: 200,
        created_at: "2026-12-16T09:01:00Z",
        tool_calls: [
          { name: "read_file", args: { Path: "/Users/dev/.gemini/antigravity/brain/x/a.md" } },
          { name: "read_file", args: { Path: "/Users/dev/workspace/other-repo/README.md" } },
          { name: "read_file", args: { Path: "/Users/dev/workspace/github/target-repo/src/a.ts" } },
          { name: "edit_file", args: { TargetFile: "/Users/dev/workspace/github/target-repo/src/b.ts" } },
          {
            name: "run_command",
            args: {
              CommandLine: "cd /Users/dev/workspace/github/target-repo && npm test",
            },
          },
        ],
      }),
    ].join("\n");

    const parsedMain = parseTranscriptJsonl(mainJsonl, "abcdef12-3456", {
      tzOffsetMinutes: 0,
    });
    assert.equal(parsedMain.inferredMeta.role, "main");
    assert.equal(parsedMain.inferredMeta.hasUserInput, true);
    assert.equal(parsedMain.inferredMeta.workspace, "target-repo");
    assert.ok(parsedMain.inferredMeta.title.startsWith("请帮我彻底重构前端图表渲染引擎"));
    assert.ok(!parsedMain.inferredMeta.title.includes("<USER_REQUEST>"));
    assert.ok(!parsedMain.inferredMeta.title.includes("第二行"));
    assert.ok(parsedMain.inferredMeta.title.length <= 48);

    // Subagent without USER_INPUT uses update_focus for title
    const subJsonl = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      model: "gemini-4-hydrogen-medium",
      input_tokens: 800,
      cache_read_tokens: 2000,
      output_tokens: 150,
      created_at: "2026-12-16T09:05:00Z",
      tool_calls: [
        { name: "update_focus", args: { focus: "Analyzing SQLite overflow chains" } },
        { name: "read_file", args: { Path: "/tmp/temporary-only/foo.txt" } },
      ],
    });
    const parsedSub = parseTranscriptJsonl(subJsonl, "12345678-9999", {
      tzOffsetMinutes: 0,
    });
    assert.equal(parsedSub.inferredMeta.role, "subagent");
    assert.equal(parsedSub.inferredMeta.hasUserInput, false);
    assert.equal(parsedSub.inferredMeta.workspace, NO_WORKSPACE_LABEL);
    assert.equal(parsedSub.inferredMeta.title, "Analyzing SQLite overflow chains");

    // Subagent with neither USER_INPUT nor update_focus falls back to short conversationId
    const bareSubJsonl = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      model: "gemini-3.8-flash",
      input_tokens: 500,
      cache_read_tokens: 0,
      output_tokens: 50,
      created_at: "2026-12-16T09:10:00Z",
    });
    const parsedBare = parseTranscriptJsonl(bareSubJsonl, "deadbeef-0000-1111", {
      tzOffsetMinutes: 0,
    });
    assert.equal(parsedBare.inferredMeta.role, "subagent");
    assert.equal(parsedBare.inferredMeta.title, "deadbeef");
    assert.equal(parsedBare.inferredMeta.workspace, NO_WORKSPACE_LABEL);
  });
});

describe("aggregator: multi-dimensional report & day drill-down", () => {
  const pricing = createDefaultPricingConfig();

  const conversations = [
    {
      conversationId: "main-1",
      title: "Build Usage Tracker",
      workspaceUris: ["file:///Users/dev/agy-usage-tracker"],
      workspace: "agy-usage-tracker",
      parentConversationId: null,
      nestingDepth: 0,
      agentName: "",
      role: "main",
      stepCount: 20,
      lastModifiedTime: "2026-12-16T12:00:00Z",
    },
    {
      conversationId: "sub-1",
      title: "Research Scanner",
      workspaceUris: ["file:///Users/dev/agy-usage-tracker"],
      workspace: "agy-usage-tracker",
      parentConversationId: "main-1",
      nestingDepth: 1,
      agentName: "research",
      role: "subagent",
      stepCount: 10,
      lastModifiedTime: "2026-12-16T12:10:00Z",
    },
    {
      conversationId: "main-2",
      title: "Fix OCR Pipeline",
      workspaceUris: ["file:///Users/dev/ocr-engine"],
      workspace: "ocr-engine",
      parentConversationId: null,
      nestingDepth: 0,
      agentName: "",
      role: "main",
      stepCount: 8,
      lastModifiedTime: "2026-11-28T08:00:00Z",
    },
  ];

  const events = [
    ...parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          model: "gemini-4-neon-xhigh",
          input_tokens: 100_000,
          cache_read_tokens: 900_000,
          output_tokens: 10_000,
          created_at: "2026-12-15T10:00:00Z",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          model: "gemini-4-neon-high",
          input_tokens: 200_000,
          cache_read_tokens: 800_000,
          output_tokens: 20_000,
          created_at: "2026-12-16T10:00:00Z",
        }),
      ].join("\n"),
      "main-1",
      { tzOffsetMinutes: 0 },
    ).events,
    ...parseTranscriptJsonl(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-4-hydrogen-xhigh",
        input_tokens: 50_000,
        cache_read_tokens: 450_000,
        output_tokens: 5_000,
        created_at: "2026-12-16T11:00:00Z",
      }),
      "sub-1",
      { tzOffsetMinutes: 0 },
    ).events,
    ...parseTranscriptJsonl(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "claude-sonnet-4",
        input_tokens: 40_000,
        cache_read_tokens: 60_000,
        output_tokens: 4_000,
        created_at: "2026-11-28T08:00:00Z",
      }),
      "main-2",
      { tzOffsetMinutes: 0 },
    ).events,
  ];

  it("pads full calendar months in heatmap and aligns daily/weekly/monthly sums with summary", () => {
    const report = aggregateUsageReport(events, conversations, pricing, {
      startMonth: "2026-11",
      endMonth: "2026-12",
      tzOffsetMinutes: 0,
    });

    // Nov (30) + Dec (31) = 61 days
    assert.equal(report.heatmap.length, 61);
    assert.equal(report.daily.length, 61);
    assert.equal(report.monthly.length, 2);
    assert.equal(report.summary.activeDays, 3);
    assert.equal(report.summary.longestStreakDays, 2); // Dec 15 + Dec 16
    assert.equal(report.summary.conversations, 3);
    assert.equal(report.summary.mainConversations, 2);
    assert.equal(report.summary.subagentConversations, 1);

    const sumDailyTokens = report.daily.reduce((s, d) => s + d.totalTokens, 0);
    const sumWeeklyTokens = report.weekly.reduce((s, w) => s + w.totalTokens, 0);
    const sumMonthlyTokens = report.monthly.reduce((s, m) => s + m.totalTokens, 0);
    assert.equal(sumDailyTokens, report.summary.totalTokens);
    assert.equal(sumWeeklyTokens, report.summary.totalTokens);
    assert.equal(sumMonthlyTokens, report.summary.totalTokens);

    // Check model breakdown has nested rawModels for neon (xhigh + high)
    const neon = report.byModel.find((m) => m.modelFamily === "gemini-4-neon");
    assert.ok(neon);
    assert.equal(neon.rawModels.length, 2);

    // Check workspace breakdown
    assert.equal(report.byWorkspace.length, 2);
    assert.equal(report.byWorkspace[0].workspace, "agy-usage-tracker");
    assert.equal(report.byWorkspace[0].mainConversations, 1);
    assert.equal(report.byWorkspace[0].subagentConversations, 1);

    // Check role & agent breakdown
    assert.equal(report.byRole.main.conversations, 2);
    assert.equal(report.byRole.subagent.conversations, 1);
    assert.ok(report.byRole.byAgentName.some((a) => a.agentName === "research"));
  });

  it("applies workspace, role, and model filters while keeping facets unfiltered", () => {
    const filtered = aggregateUsageReport(events, conversations, pricing, {
      startMonth: "2026-11",
      endMonth: "2026-12",
      role: "subagent",
      workspace: "agy-usage-tracker",
      tzOffsetMinutes: 0,
    });

    assert.equal(filtered.summary.conversations, 1);
    assert.equal(filtered.summary.events, 1);
    assert.equal(filtered.byModel[0].modelFamily, "gemini-4-hydrogen");

    // Facets must still show all available months, workspaces, and models
    assert.deepEqual(filtered.facets.months, ["2026-11", "2026-12"]);
    assert.deepEqual(filtered.facets.workspaces, ["agy-usage-tracker", "ocr-engine"]);
    assert.equal(filtered.facets.models.length, 3);
  });

  it("drills down into a single calendar day with per-conversation models and steps", () => {
    const day = getDayDetails("2026-12-16", events, conversations, pricing, {
      tzOffsetMinutes: 0,
    });

    assert.equal(day.date, "2026-12-16");
    assert.equal(day.summary.conversations, 2);
    assert.equal(day.summary.mainConversations, 1);
    assert.equal(day.summary.subagentConversations, 1);
    assert.equal(day.conversations.length, 2);
    assert.equal(day.conversations[0].conversationId, "main-1");
    assert.equal(day.conversations[0].steps.length, 1);
    assert.equal(day.conversations[0].steps[0].rawModel, "gemini-4-neon-high");

    assert.throws(
      () => getDayDetails("2026/12/16", events, conversations, pricing),
      /Invalid date format/,
    );
  });
});
