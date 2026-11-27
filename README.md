# Thaliris Observatory

A local, single-user web app to watch and drive coding agents: **Claude Code**, **Codex** (CLI /
Desktop) and the **Thaliris** orchestration ledger, side by side.

* Who is running right now and what are they doing (live sessions, subagents, last tool call)
* Sessions, subagent trees and full timelines (prompts, replies, tool calls with durations)
* Token usage and estimated cost by hour/day/model/project/session, with provenance labels
* Quota: Codex 5h/weekly windows (native), Claude via an opt-in statusline capture or a 5h-block estimate
* Per-request context composition (what fills the context window; estimates reconciled to native totals)
* Data-flow graph (user → sessions → subagents → models/tools, Thaliris tasks → handoffs)
* Thaliris tasks: requirements, handoffs linked to the actual Claude/Codex child sessions,
  observations, judgments; core status, native completion, tests and acceptance kept separate
* Headless runs on demand: `claude -p` (stream-json) and `codex exec --json`, live event stream, stop

Everything stays on your machine: the server binds `127.0.0.1`, reads harness data **read-only**,
and keeps its own cache in `~/.thaliris-observatory/`.

## 一键启动

双击仓库根目录的 **`Observatory.cmd`**；或先运行一次 `npm run shortcut`，之后双击桌面上的 **Thaliris Observatory** 快捷方式。
首次运行会自动 `npm install` 并构建界面；之后只在依赖或界面源码（`web/src`、`web/index.html`、`shared/api.ts` 等）变化时才重新安装/构建。

* 服务窗口标题为 “Thaliris Observatory”，窗口里是服务日志；**关闭该窗口即停止服务**。
* 服务就绪（`/api/health` 应答）后自动用默认浏览器打开 http://127.0.0.1:7842（端口取自 `~/.thaliris-observatory/config.json`）。
* 已有 Observatory 在运行时，只会再打开浏览器，不会启动第二个实例；端口被其他程序占用时会明确提示。
* 需要 Node.js 24+，缺少时给出中文提示。`npm run shortcut` 不会覆盖桌面上已有的同名快捷方式。

## Requirements

Node.js **24+** (uses built-in TypeScript type stripping, `node:sqlite` and zstd). npm. No Docker.

## Run

```sh
npm install
npm start            # builds web/ if web/dist is missing, then serves http://127.0.0.1:7842
```

Other commands:

```sh
npm test             # server typecheck + node:test suite (synthetic fixtures only) + web typecheck
npm run build -w web # rebuild the UI into web/dist (npm start only builds it when dist is missing)
npm run dev          # API server (watch) + Vite dev server on http://localhost:5173 (proxies /api)
npm run update-prices   # refresh the trimmed LiteLLM price snapshot used for cost estimates
```

`npm start` and `Observatory.cmd` rebuild `web/dist` automatically when it is missing or older than `web/src`, `web/index.html`,
`web/package.json` or `shared/api.ts`; `npm run launch` is the one-click flow (install check, already-running detection, open browser) without the `.cmd`.

## Views

The UI is Chinese by default (technical terms such as token, handoff, Controller, cache stay as-is),
dark by default with a light theme (sidebar toggle: 跟随系统 → 深色 → 浅色), and works down to phone width.

| View | Route | What it answers | Data |
|---|---|---|---|
| 总览 | `/` | What is running right now per harness, what each live session/subagent is doing (current tool), quota gauges with reset countdown and pace marker, 24h / 7d usage and cost, active Thaliris tasks, runs | `/api/overview`, `/api/usage?groupBy=harness`, SSE |
| 会话 | `/sessions` | All sessions as a parent → subagent tree (virtualized); filter by harness, status, time, project, Thaliris task, text; sort by activity/token/cost. Filters live in the URL (`?task=…`). Filtering, subtree sums and paging run on the server (50 top-level rows per page, children only when expanded) | `/api/sessions/tree`, `/api/sessions/facets` |
| 会话详情 | `/sessions/:harness/:id` | Timeline (user / assistant / reasoning / tool calls with input + output, errors highlighted, jump to child subagent session; paged and virtualized for ~10k-event sessions), per-request token and cost charts, **上下文组成** (stacked segments per request vs. the context window, with a per-request breakdown), tool stats, children | `/api/sessions/:h/:id` (paged), `/context` |
| Thaliris 调度 | `/thaliris`, `/thaliris/:id` | Task list (running now / last activity computed on the server); per task the four separate facts in Chinese (核心状态 · 原生完成 · 测试 · 产品验收 — never merged into one "done"; unreported = 未知), dispatch tree + timeline (Controller → handoffs, role, model requested/actual, effort, native status, linked session), requirements × judgments matrix, observations, active work, pending, records | `/api/thaliris/tasks[/:id]`, `/api/sessions?thalirisTaskId=…&fields=lean` |
| 数据流向 | `/flow` | Sankey: user → top-level session → subagents (grouped by role) → models, by token volume; or → tools by call count. Thaliris task → session links | `/api/flow` |
| 消耗 | `/usage` | Tokens / cost / requests over time by harness or token type; breakdown by model, project, session | `/api/usage` |
| 额度 | `/quota` | Codex 5h/7d windows (native) and Claude (statusline capture if installed, otherwise the 5h-block estimate with **unknown** percent and how to enable capture); history chart | `/api/quota` |
| 工具调用 | `/tools` | Cross-session tool stats, error rates, average durations, recent calls | `/api/tools` |
| 控制 / Runs | `/runs`, `/runs/:id` | Launch a headless `claude -p` / `codex exec` run (safe mode preselected; dangerous modes only listed as disabled unless the server allows them; explicit confirm step), live event stream, stop | `/api/runs/options`, `POST /api/runs`, `/api/runs/:id/events`, `POST /api/runs/:id/stop` |
| 数据源 / 健康 | `/health` | Collector status, undecodable `.zst` files, index progress, SSE connection | `/api/health`, SSE |

Every number carries its provenance: **原生** (reported by the harness), **估算** (computed by the
Observatory: price-table cost, bytes/4 context segments, 5h-block estimate) or **未知** (shown as 未知,
never as 0). The sidebar's **演示模式** hides titles, prompts, paths and transcript text, for screenshots
or screen sharing.

Screenshots (taken in 演示模式 on real local data, so user content is masked):
[overview](docs/screenshots/overview-dark.jpg) ·
[context composition](docs/screenshots/context-composition-dark.jpg) ·
[data flow](docs/screenshots/flow-dark.jpg) ·
[usage (light)](docs/screenshots/usage-light.jpg) ·
[quota (light)](docs/screenshots/quota-light.jpg)

Configuration lives in `~/.thaliris-observatory/config.json` (created on first start; override the
directory with `OBSERVATORY_HOME`, the port with `OBSERVATORY_PORT`). See
[docs/architecture.md](docs/architecture.md) for the API contract, security model and all options.

## Docs

* [docs/architecture.md](docs/architecture.md) — design, invariants, indexing, API notes
* [docs/data-sources.md](docs/data-sources.md) — the on-disk formats read (generalized schema guide)
* [docs/opt-in.md](docs/opt-in.md) — Claude quota statusline capture (manual install), OTel notes
* [docs/research.md](docs/research.md) — survey of existing tools that informed the design
* API types: [shared/api.ts](shared/api.ts)

## Layout

```
server/   Node 24 TypeScript (no build step): collectors, index, HTTP/SSE, headless runs, tests
shared/   API types shared by server and web
web/      frontend (Vite + React + TS), built to web/dist and served by the server
scripts/  start/dev helpers, price refresh, opt-in statusline capture
docs/
```

Cost figures are estimates from a vendored snapshot of LiteLLM's
`model_prices_and_context_window.json` (MIT, see the source URL and fetch date inside
`server/src/model/prices.json`).

## 启动入口

- **Windows 一键启动（生产入口）**：双击 `Observatory.cmd`，必要时会构建最新的 `web/dist`，然后启动本地 server 并打开浏览器。
- **热修复开发入口（不构建）**：双击 `Observatory-Dev.cmd`，或运行 `npm run dev:open`。它直接启动 Node 24 server watch + Vite HMR，源码保存后浏览器自动更新，不会触发 `web/dist` 构建。
- **Electron 桌面开发**：运行 `npm run desktop`；Windows 安装包使用 `npm run dist`。
# 许愿层接入

Claude / Antigravity 可通过同一个薄 MCP 连接 Observatory 中持久绑定的 Codex Controller，并按需请求无主线程历史的只读独立检查。安装、工具与真实验收见 [许愿工作流](docs/wish-workflow.md)。

