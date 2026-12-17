---
name: agy-usage-tracker
description: Open the local, read-only Antigravity Usage Tracker dashboard to inspect token consumption, cache hit rates, daily activity heatmaps, workspace/model breakdowns, main vs subagent costs, and custom API pricing. Use when the user asks about their Antigravity token usage, costs, spend, cache savings, or wants to open the Usage Tracker panel.
---

# Antigravity Usage Tracker

Antigravity Usage Tracker is a **100% local, read-only** analytics plugin that reads only `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` and `~/.gemini/antigravity/conversation_summaries.db`. It never reads credentials, never calls external networks, and never calls internal Antigravity RPCs.

## Usage

- Call `open_usage_dashboard` with `{}` (or optional `startMonth`, `endMonth`, `workspace`, `role`, `model`, `dataDir`) to open the interactive Usage Tracker dashboard in the side pane or global view.
- Users can also generate a self-contained offline HTML snapshot from the plugin repository:
  ```bash
  npm run snapshot -- --out ~/Downloads/agy-usage-snapshot.html
  ```
- Pricing preferences (per-model USD per 1M tokens, currency USD/CNY, CNY exchange rate) are persisted locally under `${PLUGIN_DATA}/pricing.json`.
