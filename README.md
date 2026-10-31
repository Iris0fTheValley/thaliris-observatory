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

## Requirements

Node.js **24+** (uses built-in TypeScript type stripping, `node:sqlite` and zstd). npm. No Docker.

## Run

```sh
npm install
npm start            # builds web/ if web/dist is missing, then serves http://127.0.0.1:7842
```

Other commands:

```sh
npm test             # server typecheck + node:test suite (synthetic fixtures only)
npm run dev          # server (watch) + web dev server, if web/ defines "dev"
npm run update-prices   # refresh the trimmed LiteLLM price snapshot used for cost estimates
```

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
web/      frontend (Vite + React), built to web/dist and served by the server
scripts/  start/dev helpers, price refresh, opt-in statusline capture
docs/
```

Cost figures are estimates from a vendored snapshot of LiteLLM's
`model_prices_and_context_window.json` (MIT, see the source URL and fetch date inside
`server/src/model/prices.json`).
