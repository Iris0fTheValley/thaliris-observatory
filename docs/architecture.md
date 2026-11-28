# Architecture

Thaliris Observatory is a local, single-user web app. One Node 24 process (`server/`) reads the
on-disk records of Claude Code, Codex and Thaliris read-only, keeps an incremental index in its own
data directory, serves a JSON + SSE API and the built web UI (`web/dist`) on `127.0.0.1`, and can
launch headless runs when the user explicitly asks for one.

```
 ~/.claude/projects/**.jsonl ─┐                       ┌─ GET /api/* (JSON)
 ~/.claude/sessions/<pid>.json ┤   collectors (RO)     ├─ GET /api/events (SSE)
 ~/.codex/sessions/**rollout-* ┼─► incremental index ──┼─ GET /api/runs/:id/events (SSE)
 ~/.codex/state_5.sqlite (RO)  ┤   (cache in           ├─ POST /api/runs, /api/runs/:id/stop (token)
 <ws>/.context/** + ~/.thaliris┘    OBSERVATORY_HOME)  └─ static web/dist (+ token meta tag)
                                                         │
                         headless launcher ◄─────────────┘  claude -p --output-format stream-json --verbose
                                                            codex exec --json
```

## Hard invariants (as implemented)

| Invariant | Where |
|---|---|
| Binds `127.0.0.1` only | `server/src/http/server.ts` `listen()` |
| Every request: `Host` must be `127.0.0.1:<port>` / `localhost:<port>` (DNS-rebinding guard, 421 otherwise); `Origin`, when present, must be the same origin (403). No CORS headers; `OPTIONS` → 405 | `http/security.ts` |
| Mutations (any non-GET/HEAD) need `X-Observatory-Token` (per-process random, constant-time compare), `Content-Type: application/json` for bodies, and are refused for `Sec-Fetch-Site: cross-site` | `http/security.ts`, `http/server.ts` |
| Token reaches the UI only through the served `index.html` as `<meta name="observatory-token" content="…">` (CSP `script-src 'self'`, so no inline script) | `serveStatic()` |
| Collectors never write to `~/.claude`, `~/.codex`, `~/.thaliris` or a workspace ledger; Codex SQLite is opened `readOnly` (fallback: a private copy in our cache dir) | `collectors/*` |
| Never reads Thaliris authority state (`~/.thaliris/**/task-authority*`, project identity, host-maintenance) nor `auth.json` / `.credentials.json`, nor the `<pid>.*.key` files beside the Claude session registry | `collectors/thaliris.ts`, `collectors/claude.ts` |
| App state only in `OBSERVATORY_HOME` (default `~/.thaliris-observatory`): `config.json`, `cache/index-v*.json`, `runs/<id>/`, `quota/claude-statusline.jsonl` (written by the opt-in script) | `config.ts`, `index/indexer.ts`, `runs/launcher.ts` |
| Every number carries provenance; unknown is `null` + `unknown`, never `0` | `model/pricing.ts` (`CostAcc`), `collectors/quota.ts` |
| Core status / native completion / tests / product acceptance are separate fields | `ThalirisTaskDetail.facts`, `.factsDetail` |
| Runs only start on `POST /api/runs`; safe defaults (Claude permission mode `default`, Codex sandbox `read-only`); `bypassPermissions` and `danger-full-access` are refused unless `allowDangerousRunModes: true` in config | `runs/launcher.ts` |
| No Docker, no build step for the server (Node 24 type stripping, erasable TS only), npm only | `server/package.json` |

## Indexing

* **Progressive.** `main.ts` starts listening first and only then calls `indexer.start()`. The index
  reports `IndexProgress` (`/api/health`, `/api/overview`, SSE `index_progress`). Claude transcripts are
  indexed first, then Codex rollouts newest-first.
* **Incremental.** Plain `.jsonl` files are tailed by byte offset; a trailing line without `\n` is left
  for the next pass (the writer may still be appending). Only appended bytes are parsed after the first
  pass. A file that shrank is re-parsed from 0. `.jsonl.zst` rollouts are decoded whole and cached by
  size+mtime.
* **Cheap.** Huge records that carry no metrics are skipped before `JSON.parse` by peeking at the line
  prefix (Claude `api-request-blob`, `queue-operation`, `last-prompt`…; Codex `world_state`,
  `inter_agent_communication_metadata`, `reasoning`, `item_completed`).
* **Cached.** Per-file aggregates (`SessionState`: usage, deduplicated requests, compact tool events,
  recent tools, rate-limit snapshots…) are written to `cache/index-v<PARSER_VERSION>.json`; bumping
  `PARSER_VERSION` invalidates it.
* **Live updates.** `fs.watch` (recursive) on `~/.claude/projects` and `~/.codex/sessions` plus a 3 s
  stat poll of recently-active files, a 60 s full discovery, 5 s Claude registry poll, 10 s Thaliris
  reload, 20 s Windows process snapshot. Changes are debounced (500 ms) into SSE events.
* **Detail views** (`/api/sessions/:h/:id`, `/context`) re-parse one transcript fully on demand (LRU
  of 6 parses keyed by path+size+mtime). Tool outputs in the timeline are capped at 64 KiB per event
  (`outputTruncated: true`).

Measured on the development machine (Windows, ~950 transcript files, ~760 MB on disk incl. ~180 MB
zstd): a cold index takes ~3.5 s; overview/sessions/usage queries answer in ≤ 60 ms; the largest
Codex session detail (~75 MB rollout, ~9.5k timeline events) parses in ~0.25–0.4 s.

## Usage, cost and quota rules

* **Claude:** one API response is split into one line per content block, each repeating the same
  `usage` → requests are deduplicated by `message.id`. `Usage.input` = uncached input;
  `cacheWrite` = `cache_creation_input_tokens`; `Usage.cacheWrite1h` (optional) is the subset written to the
  1-hour cache tier (`cache_creation.ephemeral_1h_input_tokens`), which Claude Code uses by default and
  bills at 2x input (the 5-minute tier is 1.25x). Pricing the 1h tokens at the 5m rate under-estimated a
  one-request opus-5-5 run by ~38% (0.196 vs native 0.314); with the split the estimate equals the native
  `cost-state.totalCostUSD`/`result.total_cost_usd` to the last digit. Transcripts without a `cache_creation`
  split are priced at the 5m rate (the split is unknown there, so such estimates may still be low).
* **Codex:** `token_usage_record` (per response, with `thread_id`/`turn_id`) is the usage source; only
  records whose `thread_id` equals the file's thread are counted. Files without any such record fall
  back to deltas of `token_count.info.total_token_usage` (duplicate totals skipped). The two streams
  are never summed. `input_tokens` includes cached tokens, so `Usage.input = input − cached − cacheWrite`.
  The model of a request is joined from `turn_context` by `turn_id`; requests seen before any
  model line inherit the session model.
* **Cost** is an *estimate* from the vendored, trimmed LiteLLM price table
  (`server/src/model/prices.json`, source URL + fetch date inside; refresh with `npm run update-prices`).
  Long-context tiers (`*_above_<N>k_tokens`) apply when the request's prompt tokens exceed N. A model
  missing from the table yields `usd: null, provenance: 'unknown'`; aggregates over partly-unpriced
  requests stay `estimate` with a `note`.
  The 1h cache-write rate is `cache_creation_input_token_cost_above_1hr` (tiered variant
  `..._above_1hr_above_<N>k_tokens`); an Anthropic entry lacking it falls back to 2x input.
* **Known estimate-vs-native residuals** (the estimate is built only from calls that reach the transcript):
  calls Claude Code makes but never logs there (e.g. a background haiku title/summary call) appear in the
  stream `result.modelUsage` / `cost-state.modelUsage` and so in the native total, not in the estimate;
  server-side tool fees (web search requests) are not priced; `cost-state` is cumulative, written
  periodically and may lag. This is why `SessionSummary.nativeCost` is exposed next to `cost`; the gap is
  shown, not hidden or back-filled. The reconciled sample run had no such residual (single opus-5-5 call).
* **Codex quota** (native): latest `rate_limits` snapshot per `limit_id` across all rollouts; each
  window is labelled from `window_minutes` (300 → `5h`, 10080 → `7d`, else `<n>m`), never from
  primary/secondary. A window whose `resets_at` has passed is returned with `stale: true` and a note.
* **Claude quota:** native only if the user installed the opt-in statusline capture
  (`docs/opt-in.md`). Always also returned: a ccusage-style **5h block estimate** (block starts at the
  floored hour of the first request, lasts 5 h; a request past the block end starts a new block) with
  `tokens` and `costUsd`; `usedPercent` is `null/unknown` unless `claudeBlockBudget` is configured.

## Liveness

* Claude top-level: `~/.claude/sessions/<pid>.json` (sessionId, status busy/idle) verified against the
  live process (Windows: `Win32_Process` creation time vs. `procStart`, 5 s tolerance; elsewhere
  `kill(pid, 0)`). Without a registry entry: `live` only if the transcript changed in the last 2 min.
* Claude subagents: `ended` when `agent-<id>.meta.json` has `finished: true` or the last stop reason is
  `end_turn`; otherwise by file activity.
* Codex: `ended` when no `codex*` process runs; `live` with an open turn (`task_started` without
  `task_complete`/`turn_aborted`) and activity in the last 15 min, or activity in the last 2 min;
  `idle` within 30 min.

## Thaliris linkage

* Claude subagent ↔ handoff: `claude-lifecycle.json` dispatch `agent_id` (= `subagents/agent-<id>.jsonl`)
  and `tool_use_id` (= `agent-<id>.meta.json` `toolUseId` = parent `Agent` tool_use id).
* Claude controller session ↔ task: `~/.thaliris/claude/sessions/<sha256(sessionId)[:16]>.json`.
* Codex child ↔ handoff: `audit/lifecycle/<sha256(task_id)[:24]>.json` `children[].agent_id_hash` =
  sha256(thread id); `audit/agent-tasks/<sha256>.json`; controller via `owner_session_id_hash` or
  `audit/session-tasks`.
* **Workspaces** come from `config.thalirisWorkspaces` **plus** (default on, `thalirisAutoDiscover`)
  every ancestor of an indexed session `cwd` that contains a ledger (`.context/tasks`). Ledgers are
  spread over several workspaces in practice; a single configured workspace misses most Codex links.

## Contract changes and additions (relative to the design contract)

All original types and endpoints are kept. Additions are marked `(added)` in `shared/api.ts`.

Semantics that needed a decision:

1. **`SessionSummary.cost` is always the price-table estimate.** Claude's own `cost-state.totalCostUSD`
   is exposed separately as `nativeCost` (provenance `native`). Reason: `cost-state` is written only
   periodically (it lags the transcript), it is session-level (unknown whether it includes subagents),
   and per-request costs are needed to aggregate by hour/model/project consistently across harnesses.
2. **`Usage.input` is uncached input** for both harnesses (`total = input + cacheRead + cacheWrite + output`).
3. **Overview `live`** contains sessions with status `live` *or* `idle`.
4. **Claude permission mode `default`** means "no `--permission-mode` flag": Claude CLI 2.1.312 lists
   `acceptEdits, auto, bypassPermissions, manual, dontAsk, plan` as choices, so the CLI default is used.
   Allowed explicit modes: `default, acceptEdits, plan, manual, dontAsk, auto`; Codex: `read-only,
   workspace-write`.
5. Timeline tool outputs are capped at 64 KiB per event (`tool.outputTruncated`). Full text otherwise.

Additional query parameters: `/api/sessions` also accepts `status` (incl. `active` = live or idle), `parentId`, `topLevel=1`,
`thalirisTaskId`, `id` (exact), `fields=lean` (returns `SessionRow[]`: no `usage` split, `sourcePath`, `nativeCost`…;
`tokens` = `usage.total`; title capped at 160 chars); `/api/usage` accepts `harness`; `/api/quota` accepts `range` (history window);
`/api/runs/:id/events` honours `Last-Event-ID` / `?after=<seq>`; `GET /api/runs/:id` returns one `RunInfo`.

`GET /api/sessions/:h/:id` (session detail) also accepts, both added for the web UI timeline:

* `filter=chat|tools|reasoning|subagents|errors` — server-side timeline filter. `offset`/`limit` then page over
  the matching events, `timelineMatched` (added) is their count and `timelineTotal` stays the unfiltered count.
  A `tool_call` and its `tool_result` stay together (`errors` includes the call of an errored result,
  `subagents` the result of a spawning call); an unknown filter name matches nothing. Reason: filtering a
  10k-event session client-side meant downloading every page (~30 MB).
* `timelineOnly=1` — `children`, `requests` and `toolStats` come back as empty arrays. Used when paging the
  timeline after the first page; on the largest local session these extras were ~1.2 MB of every 600-event page.

Both are covered by `server/test/http.test.ts` and `server/test/timeline-filter.test.ts`.

### Bounded list endpoints (added)

No web view fetches the whole session list any more (it was `/api/sessions?limit=5000`, ~1.07 MB / ~825 sessions on the
development machine, refetched on live updates by the sessions, flow, tools, usage, runs and task-list pages).

* `GET /api/sessions/tree` → `SessionTreePage`. Same filters as the sessions view (`harness`, `status` incl. `active`,
  `project` = exact cwd, `thalirisTaskId`/`task`, `q`, `since` = `24h|7d|30d|<n>h|ISO`), `sort=recent|tokens|cost`
  (tokens/cost by subtree). Paging is over **root rows** (`offset`, `limit` default 100, max 500). A match's ancestors are
  included with `matched: false` (the UI dims them). Children are included only for open rows: `expand=<key,key…>` or
  `expand=*` (every row of the page), and `auto=1` opens every ancestor of a match while filtering. Each row is a lean
  `SessionRow` plus `key`, `treeDepth`, `children` (all), `visibleChildren` (under the filters), `open` and
  `subtree {sessions, tokens, cost}`. The page also returns `roots` (paging total), `total` (all sessions) and
  `matched {sessions, tokens, cost}`. Subtree/matched cost sums per-session estimates: unpriced parts are excluded and the
  note says `partial`; nothing priced at all stays `usd: null, provenance: unknown` (`sumCosts`).
* `GET /api/sessions/facets` → `SessionFacets` (`projects` of top-level sessions, `models` per harness, newest first).
* `GET /api/counts` → `NavCounts` (`liveSessions`, `activeTasks`, `runningRuns`, `indexing`): the navigation badges
  on every page, instead of the whole overview (~38 KB).
* `ThalirisTaskSummary.activity` (`ThalirisTaskActivity`): `linkedSessions`, `liveSessions`, `idleSessions`,
  `lastActivityAt`, `provenance: 'linked sessions'`, computed from all indexed sessions whose `thalirisTaskId` is the task
  (Controller + handoff children). Also on the task detail and on `Overview.thaliris`.
* Session names without the list: `FlowGraph.nodes[].session` (`SessionRef`; title omitted because it is the label),
  `UsagePoint.session` (`groupBy=session`), `ToolsResponse.sessions` (one `SessionRef` per session named in `recent`).
  Titles in lean rows / refs (and session flow-node labels) are capped at 160 characters: Codex titles are often the whole
  first prompt (one row carried 23 KB); `q` search still matches the full title.
* SSE `session_updated` also carries `parentId` and `thalirisTaskId` so the UI refetches only queries the event can affect.

Covered by `server/test/lists.test.ts`.

### Structured Thaliris facts (added)

`ThalirisTaskDetail.factsDetail` (`ThalirisFactsDetail`, built by `buildFactsDetail` in `collectors/thaliris.ts`) keeps the
four facts separate and numeric so the UI can word them; the English `facts` strings are unchanged for compatibility.
A count the ledger does not report is `null`, never `0`.

| Fact | `state` | Numbers | Source |
|---|---|---|---|
| `coreStatus` | `reported` / `unknown` | raw `status` | ledger `status` |
| `nativeCompleted` | `unreported` (no lifecycle record) / `all_terminal` / `some_open` | `total`, `terminal`, `open`, `statusUnknown`, `byStatus` | Claude dispatches + Codex children (terminal = same regex as the English string; e.g. `interrupted` is not terminal) |
| `tests` | `unreported` / `passed` / `failed` / `unknown` (by the **last** result) | `results`, `passed`, `failed`, `unknown`, `lastStatus` | ledger `verification_results` (status/outcome/result/verdict) |
| `productAcceptance` | `unreported` (no requirements) / `unjudged` / `accepted` / `partial` / `not_accepted` | `requirements`, `judged`, `unjudged`, `satisfied`, `noCurrentImpact`, `repair`, `unknownOutcome`, `other` | latest Controller judgment per requirement; `satisfied` and `no-current-impact` count as resolved |

`GET /api/runs/options` (added with the web UI) returns `RunOptions`: per harness the modes that
`POST /api/runs` accepts right now, the default (safe) mode and the dangerous modes, plus
`allowDangerousRunModes`. It mirrors `RunManager.validate()` so the launch form never offers a mode the
server would refuse; dangerous modes are listed only so the UI can show them as disabled/warned. Covered
by `server/test/http.test.ts` ("run options mirror validation").

SSE payloads:

* `/api/events`: `data: ServerEvent` (`session_updated` with current `status`, `quota`, `run`,
  `thaliris_task`, `index_progress`). Heartbeat comments every 20 s.
* `/api/runs/:id/events`: `data: RunStreamEvent` (`seq`, `kind`, optional `text`/`tool`/`usage`/`raw`);
  `kind: 'status'` carries the current `RunInfo`. Backlog is replayed on connect.

Config additions (`~/.thaliris-observatory/config.json`): `thalirisAutoDiscover` (default `true`),
`claudeBlockBudget` (`{tokens?, usd?}`, optional), `claudeCommand` / `codexCommand` (argv prefix,
default `claude` / `codex`), `allowDangerousRunModes` (default `false`). Environment:
`OBSERVATORY_HOME`, `OBSERVATORY_PORT`, `OBSERVATORY_TOKEN` (fixed token, for the dev server),
`OBSERVATORY_ALLOWED_ORIGINS` (comma-separated extra origins, for the Vite dev server).

## Frontend integration notes

* Read the token from `document.querySelector('meta[name="observatory-token"]').content` and send it
  as `X-Observatory-Token` on POSTs with `Content-Type: application/json`.
* In `npm run dev` the default Vite origin is `http://127.0.0.1:5173`. The API server also allows `http://localhost:5173` and gets a fixed token from
  `OBSERVATORY_TOKEN`; the same value is exported as `VITE_OBSERVATORY_TOKEN` for the dev server.
  Proxy `/api` to `http://127.0.0.1:7842` **with the Host header rewritten** (`changeOrigin: true`),
  otherwise the Host check refuses the request.
* Session ids are unique per harness; Claude subagents use their `agentId`, Codex sessions their thread id.

## Web UI (`web/`)

React 19 + Vite, TanStack Query (server state), TanStack Virtual (session tree, timelines, run
streams), wouter (routing), d3-sankey (flow). Charts are hand-rolled SVG (`web/src/components/charts.tsx`)
to keep the bundle small (~135 KB gzip) and the visual language consistent. Types are imported from
`shared/api.ts`; nothing is forked.

* **Live updates:** one `EventSource('/api/events')`; events invalidate the affected TanStack queries in batches. TanStack
  refetches only *mounted* queries, so a page refetches only its own (bounded) query. Detail/overview keys: at most every
  ~2.5 s. List keys (the visible session-tree page, palette search, `['sessions','where',…]` slices): at most every ~5 s,
  and a slice only when the event's session can be in it (same task / id / parent, from the event's `thalirisTaskId` /
  `parentId`). Task list and nav counts: ~5 s when the session's status changed, otherwise at most every 30 s; the task list
  only for sessions linked to a task. Usage, tools and flow are not refetched by session events (as before). The
  `index_progress` snapshot that every (re)connect sends no longer triggers a refetch; only the transition to `ready` does.
* **No full session list:** sessions page = `/api/sessions/tree` (50 roots per page, 再加载 for more; expanding/collapsing
  changes `expand=`), launch form and project filter = `/api/sessions/facets`, palette = `/api/sessions?q=…&fields=lean&limit=40`
  (empty query: `status=active`), task detail = `/api/sessions?thalirisTaskId=…&fields=lean`, parent / run session =
  `?id=…`, nav badges = `/api/counts`. Measured on the development machine (per page load): every list page dropped the
  1.07 MB session list and the 38 KB overview (nav now 251 B); /sessions loads a 42 KB tree page + 6 KB facets + 23 KB tasks.
* **Thaliris facts** are rendered in Chinese from `factsDetail` (核心状态 / 原生完成 / 测试 / 产品验收); an unreported fact
  shows 未知 with the reason, never 0 or 完成.
* **Large sessions:** the session timeline is fetched in pages of 600 events (`offset`/`limit`, `timelineOnly=1`
  after the first page) on demand as you scroll (oldest- or newest-first). Type filters run on the server
  (`filter=`), so a filtered view downloads only matching events; "加载全部" is an explicit choice. Tool results
  are folded into their call row when both are loaded. Per-request charts bin to ≤ 220 columns.
* **Provenance:** `Val`/`CostVal`/`Prov` in `web/src/components/ui.tsx` render 原生 / 估算 / 未知; an
  unknown value renders as 未知, never 0.
* **Theme:** CSS custom properties on `:root` (dark default) and `:root[data-theme='light']`; the categorical
  series order follows a CVD-validated reference palette; status colours (good/warn/critical) are reserved
  for state and always paired with an icon or label.
* **Demo mode** (演示模式) adds `.privacy` to `<html>` and masks every `.sensitive` element (titles,
  prompts, paths, transcript text) — use it before taking screenshots.
* **Thaliris "now" vs ledger status:** ledger `ACTIVE` only means the task is open. What runs *now* comes from the
  server (`ThalirisTaskSummary.activity`, from the task's linked sessions: `thalirisTaskId`, status `live`/`idle`); task lists sort by
  running → most recent activity (newer of `state.json` mtime and linked-session activity), and ACTIVE tasks with
  no activity for 24 h are shown as 闲置 (dimmed), not hidden.
* **Dispatch Gantt ends:** Codex handoff records carry no end time. A bar ends at the ledger end if present;
  else extends to now only while the linked child session is `live`; else ends at that session's last activity
  (lighter bar, dashed edge, duration prefixed ≈, tooltip says 估算); with neither, only a start marker (◆) is
  drawn. A `started`/`running` status without a live session renders as a neutral dashed chip.
  ([screenshot](screenshots/thaliris-dispatch-dark.jpg), demo mode)
* **Not yet indexed:** a session URL that answers 404 (fresh run, index still building) shows a pending state
  and re-polls every 4 s; a run's 对应会话 link waits until the session appears in `/api/sessions`. While the index
  builds, every view shows a progress banner (files, bytes, %, ETA) and the overview refetches as totals grow.
* **Command palette:** Ctrl/⌘+K or `/` — jump to views, sessions (live first), Thaliris tasks, runs; toggle
  theme and demo mode. Titles in results are `.sensitive` like everywhere else.
* **Flow labels:** per sankey column, larger nodes claim label slots first (≥ 13 px apart); the rest appear on
  hover. Labels carry a background-coloured halo so they stay readable over bands.
* No inline scripts (CSP `script-src 'self'`); the token is read from the injected meta tag at request time.
