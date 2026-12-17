# Antigravity Usage Tracker

[![License: MIT](https://img.shields.io/badge/License-MIT-0F766E.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933.svg)](https://nodejs.org/)
[![Privacy: 100% Local & Offline](https://img.shields.io/badge/Privacy-100%25%20Local%20%26%20Offline-059669.svg)](./SECURITY.md)
[![Live Web App](https://img.shields.io/badge/Live%20Web%20App-GitHub%20Pages-141413.svg)](https://xiebaiyuan.github.io/agy-usage-tracker/)

[English](./README.md) | 简体中文

**100% 纯本地、零服务器、只读合规**的 **Google Antigravity** Token 用量、缓存命中率与 API 费用统计仪表盘 —— 同时支持 **GitHub Pages 零安装在线版**、**Antigravity 原生 MCP App 插件（SEP-1865）** 与 **一键离线 HTML 快照**。

---

## 在线体验（GitHub Pages · 零安装）

直接在浏览器打开：**[https://xiebaiyuan.github.io/agy-usage-tracker/](https://xiebaiyuan.github.io/agy-usage-tracker/)**

- 点击 **「体验示例看板」**，即刻浏览月度热力图、趋势图、单日下钻、价格表与 2x PNG 长图导出；
- 或直接拖入 `~/.gemini/antigravity/` 文件夹（内置零依赖纯前端 SQLite 3 + WAL 只读解析器，自动本地还原 100% 精确的会话标题、工作区与主/子代理归属）或 `brain/` 文件夹（自动从 `transcript.jsonl` 推断工作区、主/子代理与标题；无浏览器确认弹窗，松手即算），或点击 **「本地读取 `antigravity` 目录」**，**全部解析与计费均在浏览器本地内存中完成**，零后端服务器、绝不上传任何数据、可断网使用。

---

## 隐私与 Google Antigravity 服务条款合规保证

市面上不少第三方额度查询或中转工具因复用 OAuth 凭据、调用未公开内部接口或高频自动唤醒刷新额度，容易触发账号风控甚至封号。本项目从架构层面严格守住合规边界：

- **100% 本地运行 · 无后台服务器**：无任何后端服务、无遥测、零外网请求。构建产物 `dist/app.html` 与 `dist/standalone.html` 内联全部 CSS、JS、SVG 图标与 Favicon，严格满足 `default-src 'none'` 内容安全策略（CSP）。
- **只读解析本机已落盘日志**：仅以只读方式读取本机 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` 与 `~/.gemini/antigravity/conversation_summaries.db`（`node:sqlite` 只读模式）。
- **绝不触碰 OAuth 凭据与内部接口**：绝不读取或复用任何 OAuth 凭据/Token、不调用未公开内部 RPC/API、不伪造官方请求、不做定时唤醒刷额度，从机制上避免账号风控与封禁风险。
- **完全开源 · 欢迎逐行审计**：MIT 协议开源，代码精炼清晰；详见 **[`SECURITY.md`](./SECURITY.md)** 的隐私架构与逐行审计指南。

> 独立开源本地只读分析工具，与 Google 无隶属关系。

---

## 核心特性

- **月度区间每日活跃热力图 + 单日下钻**：按日历月分块展示每日消耗强度，支持切换「总 Tokens / 估算费用 / 输入+输出 / 推理步数」；点击任意日期下钻当天会话、模型与推理步明细。
- **日 / 周 / 月交互式趋势图**：纯 SVG 堆叠柱状图，支持切换「Tokens 构成（缓存读取 / 新增输入 / 输出）」与「按模型族分色估算费用」，悬停聚光灯高亮并展示完整浮层。
- **Prompt Cache 命中率与节省估算**：精确统计缓存读取占比，并对照无缓存原价计算实际省下的金额与节省率。
- **模型、工作区与主会话/子代理分析**：按模型族聚合且可展开原始推理档位（如 `xhigh` / `high` / `medium`），支持工作区/项目排行一键筛选与主会话 vs 子代理成本对比。
- **可编辑 API 价格表**：内置 Gemini 4（Neon / Carbon / Hydrogen）、Gemini 3 / 2.5 与 Claude 常见参考单价，支持随时编辑单价、增删自定义模型、切换 `USD $` / `CNY ¥` 与自定义汇率并本地持久化。
- **一键导出 2x Retina 高清 PNG 长图**：纯客户端 Canvas 2D 离线渲染（零 `foreignObject`、无跨域污染风险），自动同步当前浅/深色主题、筛选条件、热力图指标与趋势粒度。MCP App 模式直接保存至 `~/Downloads/agy-usage-YYYYMMDD-HHmm.png`，网页模式一键下载。

---

## 三种使用方式

### 方式 1：Antigravity 原生插件（推荐 · 自动扫描，零对话 Token）

克隆并构建后软链至 Antigravity 插件目录：

```bash
git clone https://github.com/xiebaiyuan/agy-usage-tracker.git
cd agy-usage-tracker
npm install
npm run build
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd)" ~/.gemini/config/plugins/agy-usage-tracker
```

- 在 Antigravity 左侧全局栏打开 **Usage Tracker**（全屏大盘），或在侧边栏 `+` 菜单打开。
- 打开即自动扫描本机 `~/.gemini/antigravity` 并关联 `conversation_summaries.db`（补全会话标题、工作区与主/子代理归属）。
- 面板内所有筛选、单日下钻、价格修改与截图落盘均走 SEP-1865 `app-only` tool，**不消耗任何对话 Token**。

### 方式 2：macOS 双击 `Open-Usage-Tracker.command` 或 `npm run open`

希望免选目录、一键带完整数据库元数据在默认浏览器查看时，直接使用本地启动器：

- **macOS 访达**：双击仓库根目录的 **`Open-Usage-Tracker.command`**（也可右键制作替身放到桌面或 Dock）。
- **终端命令**：
  ```bash
  npm run open
  # 可选参数：
  # npm run open -- --data-dir /path/to/antigravity --out dist/snapshot-latest.html --no-open
  ```

脚本会自动扫描本机 `~/.gemini/antigravity`，生成最新自包含离线快照 `dist/snapshot-latest.html` 并在默认浏览器中打开。

### 方式 3：GitHub Pages 在线版 / 本地 `dist/standalone.html`（拖拽或选目录）

- 直接访问 **[https://xiebaiyuan.github.io/agy-usage-tracker/](https://xiebaiyuan.github.io/agy-usage-tracker/)**，或双击打开本地 `dist/standalone.html`：
- **macOS 一键复制路径直达**：点击 **「复制 `~/.gemini/antigravity`」** → 点击 **「本地读取 `antigravity` 目录」** → 在系统弹窗按 `Cmd + Shift + G` 粘贴回车，选中 `antigravity` 文件夹确认本地读取即可（自动本地解析 `conversation_summaries.db` + `brain/`，100% 完整还原工作区、真实标题与主/子代理；同时兼容仅选 `brain/` 自动推断。采用标准 `webkitdirectory`，不会触发 Chrome 对 `.gemini` 隐藏目录的 `showDirectoryPicker` 拦截；注：系统弹窗里若显示「上传」属于 Chrome/Safari 固定文案，全程仅在浏览器内存只读解析、零网络发送，可先断网测试或直接拖入文件夹跳过弹窗）。
- **直接拖拽（免弹窗，松手即算）**：在访达按 `Cmd + Shift + .` 显示 `.gemini` 后，直接拖入 `~/.gemini/antigravity`（浏览器本地只读解析 `conversation_summaries.db` + `-wal`，精确还原标题、工作区与主/子代理）、`brain`（自动从 `transcript.jsonl` 推断工作区、角色与标题）或单个 `transcript.jsonl` 即可切换数据，无浏览器确认弹窗。
- 自定义价格表与主题偏好保存在浏览器本地 `localStorage`。

---

## 环境要求与开发测试

- **Node.js `>= 22.5.0`**（使用内置 `node:sqlite` 只读模块）

```bash
npm install
npm run typecheck
npm run build
npm test
```

手动导出可分享/留存的离线快照 HTML：

```bash
npm run snapshot -- --out ~/Downloads/agy-usage-snapshot.html
```

---

## 开源协议

[MIT](./LICENSE) © 2026 xiebaiyuan
