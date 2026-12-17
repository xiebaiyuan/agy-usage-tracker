# Security, Privacy & Compliance Policy

**`agy-usage-tracker`** is built from the ground up as a **100% local, zero-server, read-only** analytics tool for Google Antigravity usage logs.

> Independent open-source local analytics tool. Not affiliated with, endorsed by, or sponsored by Google.

---

## 1. Privacy Architecture (Zero Server · Zero Telemetry · Strict CSP)

| Property | Guarantee |
| :--- | :--- |
| **Backend Servers** | **None.** There is no cloud service, proxy, database, or analytics server anywhere in this project. |
| **Outbound Network Calls** | **Zero.** Neither the Node.js MCP server (`src/server/`) nor the browser UI (`src/ui/`) imports HTTP/network modules or invokes `fetch()`, `XMLHttpRequest`, `WebSocket`, or `navigator.sendBeacon`. |
| **Content Security Policy** | Both `dist/app.html` and `dist/standalone.html` are 100% self-contained and compatible with strict **`default-src 'none'`** CSP: all CSS, JS, SVG icons, and the data-URI favicon are inlined at build time. |
| **Client-Side Screenshots** | High-DPI 2x PNG exports (`src/ui/screenshot.ts`) are rendered strictly via local Canvas 2D with zero external fonts, zero remote images, and zero SVG `foreignObject`. |
| **Offline Operation** | Works completely offline (airplane mode) in MCP App, standalone HTML, local snapshot, and cached browser tabs. |
| **Data Residency** | Conversation logs are parsed strictly in local memory. Only user-edited pricing preferences are persisted locally (`${PLUGIN_DATA}/pricing.json` in MCP mode, or `window.localStorage` in browser mode). |

---

## 2. Google Antigravity Terms of Service Compliance Boundary

Many unofficial quota monitors or third-party relays have triggered account warnings or suspensions because they reuse OAuth credentials, call undocumented internal endpoints, or run automated polling/keep-alive loops.

`agy-usage-tracker` stays strictly outside every high-risk boundary by design:

| Risk Vector | High-Risk Unofficial Tools | `agy-usage-tracker` (This Project) |
| :--- | :--- | :--- |
| **OAuth Credentials & Tokens** | Extract or reuse Google OAuth refresh tokens, session cookies, or embedded OAuth app credentials | **Never touched.** Does not read auth stores, keychains, cookies, or credential files. |
| **Undocumented Internal RPC / API** | Call private Language Server / Cloud Code / Antigravity internal RPC endpoints | **Never called.** Makes zero network or loopback RPC requests. |
| **Spoofed Official Traffic** | Replay official client headers or masquerade as the first-party desktop client | **Never performed.** Zero outbound HTTP traffic of any kind. |
| **Auto-Wakeup / Quota Polling** | Run background cron/timers to ping models or reset quota windows automatically | **Never performed.** Pure on-demand local file analytics. |
| **Data Source** | Live authenticated remote API queries | **Read-only local files already written to disk by Antigravity:** `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` and read-only SQLite access (`readOnly: true`) to `~/.gemini/antigravity/conversation_summaries.db`. |

Because `agy-usage-tracker` never interacts with authentication material or Google's servers, it cannot generate anomalous traffic patterns or credential-sharing violations.

---

## 3. Line-by-Line Audit Guide

The entire codebase is small, TypeScript-typed, and straightforward to audit directly:

- **`src/core/aggregator.ts`** & **`src/core/pricing.ts`** — Pure deterministic parsing, timezone bucketing, cache hit calculation, and API cost estimation. Zero filesystem or network I/O.
- **`src/server/scanner.ts`** — Read-only scanner for `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` and `node:sqlite` (`DatabaseSync(..., { readOnly: true })`) reader for `conversation_summaries.db`. No write operations and no network imports.
- **`src/server/pricing-store.ts`** — Reads and writes only `${PLUGIN_DATA}/pricing.json` for user-customized unit prices and currency settings.
- **`src/server/index.ts`** — Local stdio MCP App server (SEP-1865). All dashboard interactions use `visibility: ["app"]` tools so UI filtering consumes zero model conversation tokens. `save_screenshot` validates PNG magic bytes (`89 50 4E 47 0D 0A 1A 0A`) and restricts output to sanitized single-segment filenames inside `~/Downloads` (preventing path traversal or overwrites).
- **`src/ui/app.ts`**, **`src/ui/charts.ts`**, **`src/ui/drag-drop.ts`**, **`src/ui/pricing-modal.ts`**, **`src/ui/screenshot.ts`** — Pure client-side rendering and browser-memory file parsing (`webkitdirectory` / drag-and-drop). External documentation links in MCP App mode are delegated safely via SEP-1865 `app.openLink({ url })`; in standalone web mode they use standard `<a target="_blank" rel="noopener noreferrer">`.
- **`scripts/build.mjs`**, **`scripts/snapshot.mjs`**, **`scripts/open.mjs`** — Local esbuild bundler and self-contained offline snapshot generators.
- **`test/ui-build.test.mjs`** — Automated test suite enforcing zero external `<script src>`, `<link rel="stylesheet">`, `@import url(...)`, `<img src="http...">`, `showDirectoryPicker`, and `foreignObject` in built HTML bundles.

---

## 4. Reporting a Vulnerability

If you discover a security or privacy issue (such as XSS in conversation title rendering, path traversal in screenshot/snapshot output, or an unintended external asset reference):

1. **Do not** attach raw `transcript.jsonl` files or `conversation_summaries.db` to any public issue, as your local transcripts may contain private prompts or proprietary code.
2. Report privately via [GitHub Security Advisories](https://github.com/xiebaiyuan/agy-usage-tracker/security/advisories/new), or open a minimal sanitized issue at [github.com/xiebaiyuan/agy-usage-tracker/issues](https://github.com/xiebaiyuan/agy-usage-tracker/issues).
3. Include minimal synthetic reproduction input and affected commit/version.
