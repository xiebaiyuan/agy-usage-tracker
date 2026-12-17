# Antigravity Usage Tracker

[![License: MIT](https://img.shields.io/badge/License-MIT-0F766E.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933.svg)](https://nodejs.org/)
[![Privacy: 100% Local & Offline](https://img.shields.io/badge/Privacy-100%25%20Local%20%26%20Offline-059669.svg)](./SECURITY.md)
[![Live Web App](https://img.shields.io/badge/Live%20Web%20App-GitHub%20Pages-141413.svg)](https://xiebaiyuan.github.io/agy-usage-tracker/)

English | [简体中文](./README.zh-CN.md)

A **100% local, zero-server, read-only** token usage, prompt cache hit rate, and API cost analytics dashboard for **Google Antigravity** — available as a **Live Web App (GitHub Pages)**, an **Antigravity Native MCP App Plugin (SEP-1865)**, and a **one-click offline HTML snapshot generator**.

---

## Live Web App (Zero Install)

Open **[https://xiebaiyuan.github.io/agy-usage-tracker/](https://xiebaiyuan.github.io/agy-usage-tracker/)** directly in your browser:

- Click **Explore Demo Dashboard** (`体验示例看板`) to try all charts, drill-downs, pricing controls, and PNG exports immediately.
- Or drag-and-drop your local `~/.gemini/antigravity/` folder (automatically parses `conversation_summaries.db` + `-wal` locally in pure browser TypeScript for 100% exact titles, workspaces, and main/subagent attribution) or `brain/` folder (automatically infers workspaces, main vs subagent roles, and titles from `transcript.jsonl`), or click **Read Local `antigravity` Folder** (`本地读取 antigravity 目录`) — **all parsing happens strictly in browser memory** with zero network requests and full offline support.

---

## Privacy & Google Antigravity ToS Compliance

`agy-usage-tracker` is engineered to stay strictly within safe, compliant boundaries — fundamentally different from high-risk third-party OAuth relays or internal API scrapers:

- **100% Local & Zero Server**: No backend, no telemetry, no outbound network requests. Both `dist/app.html` and `dist/standalone.html` inline all CSS, JS, SVGs, and favicon to satisfy strict `default-src 'none'` CSP.
- **Compliant Read-Only Design**: Reads only local files already written to disk by Antigravity (`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` and read-only SQLite `conversation_summaries.db`).
- **Zero Credential or Internal API Abuse**: Never reads or reuses Google OAuth credentials, never calls undocumented internal RPC/API endpoints, never spoofs official client requests, and never runs automated wakeup/polling loops — eliminating the root causes of account risk or suspension associated with unofficial OAuth proxies.
- **Open Source & Auditable**: MIT licensed and intentionally compact so every line of scanner, aggregator, and UI code can be audited. See **[`SECURITY.md`](./SECURITY.md)** for the full architecture and audit guide.

> Independent open-source local read-only analytics tool. Not affiliated with Google.

---

## Key Features

- **Monthly Calendar Heatmap & Single-Day Drill-Down**: Visualize daily intensity across calendar months by Total Tokens, Estimated Cost, Input+Output Tokens, or Inference Steps. Click any active day to inspect per-conversation, per-model, and per-step breakdowns.
- **Interactive Daily / Weekly / Monthly Trend Charts**: Pure SVG stacked bar charts comparing Token composition (`Cache Read` / `New Input` / `Output`) or Estimated Cost broken down by model family, with spotlight hover tooltips.
- **Prompt Cache Analytics**: Track exact cache hit rate and estimated dollar/CNY savings compared to uncached API pricing.
- **Model, Workspace & Main-vs-Subagent Breakdowns**: Group usage by model family with expandable reasoning effort tiers (`xhigh` / `high` / `medium` / `low`), rank workspaces/projects with click-to-filter, and compare main conversations against delegated subagents.
- **Editable API Pricing Table**: Built-in reference rates for Gemini 4 (Neon / Carbon / Hydrogen), Gemini 3 / 2.5, and Claude models. Edit unit prices, add/delete custom models, toggle `USD $` / `CNY ¥`, and customize the exchange rate with local persistence.
- **One-Click 2x Retina PNG Long Screenshot**: Pure client-side Canvas 2D renderer matching your active light/dark theme, filters, heatmap metric, and trend granularity — zero `foreignObject`, 100% offline. Saves directly to `~/Downloads/agy-usage-YYYYMMDD-HHmm.png` in MCP App mode or downloads instantly in the browser.

---

## Three Ways to Use

### Option 1: Antigravity Native Plugin (Recommended · Automatic Scan, Zero Chat Tokens)

Install once as a local Antigravity MCP App plugin (`global` + `aux_pane` entrypoints):

```bash
git clone https://github.com/xiebaiyuan/agy-usage-tracker.git
cd agy-usage-tracker
npm install
npm run build
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd)" ~/.gemini/config/plugins/agy-usage-tracker
```

- Open **Usage Tracker** from the Antigravity left sidebar (full-screen view) or the side pane `+` menu.
- Automatically reads `~/.gemini/antigravity` including `conversation_summaries.db` (titles, workspaces, main vs subagent attribution).
- Interactive filtering, day drill-downs, pricing edits, and screenshot saving all use SEP-1865 `app-only` tools (`visibility: ["app"]`) and consume **zero** conversation tokens.

### Option 2: macOS One-Click Launcher (`Open-Usage-Tracker.command`) or CLI (`npm run open`)

Best when you want instant full metadata (`conversation_summaries.db`) in your default browser without manually picking folders:

- **macOS Finder**: Double-click **`Open-Usage-Tracker.command`** in the repository root (you can also create a Finder Alias on your Desktop or Dock).
- **Terminal**:
  ```bash
  npm run open
  # Optional flags:
  # npm run open -- --data-dir /path/to/antigravity --out dist/snapshot-latest.html --no-open
  ```

This scans your local `~/.gemini/antigravity` directory, builds a fresh self-contained `dist/snapshot-latest.html`, and opens it in your default browser.

### Option 3: Live Web App (GitHub Pages) or Local `dist/standalone.html`

- Visit **[https://xiebaiyuan.github.io/agy-usage-tracker/](https://xiebaiyuan.github.io/agy-usage-tracker/)** or open local `dist/standalone.html` directly in any modern browser.
- **Fast macOS hidden-folder shortcut**: Click **Copy `~/.gemini/antigravity`** → click **Read Local `antigravity` Folder** (`本地读取 antigravity 目录`) → press `Cmd + Shift + G` in the macOS file dialog, paste and hit Enter, then confirm local read on `antigravity` (automatically parses `conversation_summaries.db` + `brain/` in browser memory for 100% exact workspaces, titles, and main/subagent attribution; selecting only `brain/` is also supported with automatic inference). (Uses standard `webkitdirectory`, avoiding Chrome's `showDirectoryPicker` restriction on hidden `.gemini` folders. Note: if the Chrome/Safari system dialog labels the confirmation button "Upload", that is a fixed browser string that web pages cannot change — zero data is ever transmitted, and you can test offline or drag-and-drop to skip the dialog.)
- **Drag-and-Drop (No Browser Dialog)**: Press `Cmd + Shift + .` in Finder to reveal `.gemini`, then drag `~/.gemini/antigravity/` (automatically parses `conversation_summaries.db` + `-wal` in zero-dependency browser JS for exact titles, workspaces, and main/subagent roles), `brain/` (auto-infers workspaces, roles, and titles from `transcript.jsonl`), or any `transcript.jsonl` directly into the window — no browser confirmation prompt, parses immediately on drop.
- Custom pricing and theme preferences are stored locally in browser `localStorage`.

---

## Requirements & Development

- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite` for read-only metadata reading)

```bash
npm install
npm run typecheck
npm run build
npm test
```

Generate a portable offline snapshot manually:

```bash
npm run snapshot -- --out ~/Downloads/agy-usage-snapshot.html
```

---

## License

[MIT](./LICENSE) © 2026 xiebaiyuan
