import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  NO_WORKSPACE_LABEL,
  aggregateUsageReport,
  deriveConversationRole,
  extractWorkspaceName,
  getDayDetails,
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
