# Research: multi-harness visual controller + observability (checked 2026-10-31)

Metadata (license/stars/last push/language) from `gh api repos/<r>` on 2026-10-31. Stars are rounded. "Reads" is from READMEs unless noted.

## 1. Candidate table

| Project | License | Stars | Last push | Stack | Reads / how | Fit |
|---|---|---|---|---|---|---|
| ccusage/ccusage (moved from ryoppippi/ccusage) | MIT (README; GitHub shows NOASSERTION) | ~19k | 2026-10-31 | Rust core + TS/pnpm workspace | Claude JSONL, Codex (`ccusage codex daily`), OpenCode, Amp, pi, ~15 more; `blocks` = 5h windows; `statusline` hook | **IDEA/LIB**. Best source for block logic, dedupe, pricing. Codex variant is now a subcommand, not a separate repo. Report-only (no live UI). |
| Maciek-roboblog/Claude-Code-Usage-Monitor | MIT | ~8.8k | 2026-07-05 | Python (Rich TUI) | JSONL plus `--statusline` capture of official `rate_limits`; labels each number official / local_estimate / experimental / unknown | **IDEA**: the provenance-label pattern and P90 limit estimation. Claude only, TUI only. |
| disler/claude-code-hooks-multi-agent-observability | none (no license, so no reuse rights) | ~1.6k | 2026-02-08 | Hooks -> HTTP POST -> Bun server -> SQLite -> WebSocket -> Vue 3 | Claude hook events, keyed by session/agent | **IDEA only**. Same shape as our target, but unlicensed and Claude only. |
| badlogic/lemmy (claude-trace) | MIT (package.json) | ~1.6k | 2025-08-13 | TS | Proxy/interceptor that logs raw API requests (shows real system prompt, tool defs, per-request context) | **IDEA** for context composition. Stale for a year. Might break against newer Claude Code. |
| daaain/claude-code-log | MIT | ~1.3k | 2026-10-09 | Python | JSONL -> HTML/Markdown, TUI; has experimental Codex and Antigravity providers | IDEA: JSONL parsing and rendering. |
| chiphuyen/sniffly | MIT | ~1.3k | 2025-08-08 | Python (Flask-like local web) | JSONL analytics: error patterns, command stats | IDEA only. Stale. |
| d-kimuson/claude-code-viewer | MIT | ~1.3k | 2026-08-18 | TS (Node web server, SSE, terminal WebSocket) | `~/.claude/projects`; can start and resume sessions, cron message scheduler, `--api-only` | **IDEA/possible embed**. Launch/resume/schedule via SSE is close to our needs. Claude only. |
| kenn-io/agentsview | MIT | ~6.3k | 2026-10-31 | Go single binary, SQLite (optional DuckDB), SSE live updates, Svelte web UI, Windows installer | Local sessions of 50+ agents including Claude and Codex; cost via LiteLLM/OpenRouter prices; MCP tools; SSH sync | **Strongest BASE/embed candidate for history, cost and search.** Weak on quota, dispatch/handoff and launching headless runs. No Thaliris ledger awareness. |
| hoangsonww/Claude-Code-Agent-Monitor (CCAM) | MIT | ~1.1k | 2026-10-31 | Node, Express, React/Vite, Tailwind, SQLite, WebSocket | Native hooks plus transcript discovery for Claude, Codex, Cursor; agent hierarchy, Kanban, subagent costs; **launch / resume / reattach Claude or Codex runs** | **Best functional match and a possible fork base.** Node stack fits. Cost: a large codebase to learn. Quota support UNKNOWN (not seen). |
| Javis603/token-monitor | MIT | ~3.5k | 2026-10-31 | JS desktop widget | Claude and Codex logs plus provider limit APIs/credentials; multi-account | IDEA: limits UX, Codex reset forecast. Desktop-widget form, not a web controller. |
| jazzenchen/agent-hud-open | Apache-2.0 | ~100 | 2026-10-30 | Rust core + Tauri 2 + React | Quotas (Claude, Codex), tokens, sessions, permission requests answered from the HUD; reads vendor sign-in | IDEA: quota ring/burn-rate UX, answering permission prompts. Tauri, macOS-first. |
| tombelieber/claude-view | MIT | ~120 | 2026-10-26 | Rust backend + React, SQLite, ripgrep-core | `~/.claude/projects`; live agents, subagents, hooks, tool calls | IDEA. Claude only. |
| chengzuopeng/ccgauge | MIT | ~25 | 2026-10-19 | TS | Claude and Codex token dashboard | Small. IDEA only. |
| Stargx/claude-code-dashboard, donvito/agent-monitor | MIT / none | <100 | 2026-03 / 2026-09 | HTML / TS | Claude sessions / Codex+Claude traces | Low value. |
| BloopAI/vibe-kanban | Apache-2.0 | ~28.5k | 2026-10-29 | Rust + TS | Spawns agents in git worktrees with a Kanban board | **Not suitable as base: README says "Vibe Kanban is sunsetting."** IDEA only (task board, worktree dispatch). |
| winfunc/opcode (Claudia) | **AGPL-3.0** | ~22k | 2026-09-18 | Tauri 2 + React | Claude sessions, checkpoints/timeline, usage dashboard, background agents | IDEA only; AGPL is a poor fit for embedding. Desktop. |
| stravu/crystal | MIT | ~3.1k | 2026-02-26 | Electron | Parallel Claude/Codex sessions in worktrees | Now "Nimbalyst" (product moved). IDEA only. |
| smtg-ai/claude-squad | AGPL-3.0 | ~8.7k | 2026-08-20 | Go, tmux + git worktrees | Manages Claude, Codex, OpenCode, Amp terminals | IDEA only. tmux means poor Windows fit; AGPL. |
| Conductor (conductor.build) | proprietary (page does not say open source) | n/a | n/a | Mac app | Parallel Claude/Codex/Cursor agents in isolated workspaces | IDEA (UX) only. |
| Langfuse | Mixed: MIT core plus ee dirs (GitHub shows NOASSERTION) | ~36.8k | 2026-10-30 | TS; v3 self-host needs ClickHouse, Postgres, Redis, blob store (my knowledge; README confirms ClickHouse) | OTel/SDK traces | **Not suitable** (heavy stack). |
| Arize Phoenix | **Elastic License 2.0** | ~12k | 2026-10-31 | Python; `pip install arize-phoenix`, SQLite by default | OpenTelemetry/OpenInference | Not a base (ELv2; LLM-app oriented). Could run as an optional side viewer, since it is light. |
| OpenLIT | Apache-2.0 | ~2.9k | 2026-10-30 | TS/Python; ClickHouse backend (my knowledge, UNVERIFIED for current release) | OTel; `openlit coding install --vendor=claude-code` | Not suitable (ClickHouse). IDEA: coding-agent OTel mapping. |
| Helicone | Apache-2.0 | ~6.2k | 2026-10-28 | TS; self-host via docker-compose | LLM proxy | Not suitable (Docker, proxy). |
| AgentOps | MIT | ~5.9k | 2026-06-25 | Python SDK, SaaS-first | SDK | Not suitable. |
| Opik (Comet) | Apache-2.0 | ~23k | 2026-10-31 | Python/Java; Docker Compose with ClickHouse | SDK/OTel | Not suitable. |
| Laminar (lmnr) | Apache-2.0 | ~3.5k | 2026-10-30 | TS/Rust; ClickHouse + Postgres (my knowledge, UNVERIFIED) | OTel | Not suitable. |
| BerriAI/litellm | MIT core + enterprise dir (GitHub: NOASSERTION) | ~62k | 2026-10-31 | Python | `model_prices_and_context_window.json` (~3.2 MB) | **Use as a data source only**, for pricing and context windows. |

## 2. Recommendation

Build a thin custom core. Reuse data and ideas from others rather than adopting any of them as a base.

1. **Do not adopt LLM-observability servers** (Langfuse, Opik, OpenLIT, Laminar, Helicone). All need ClickHouse/Postgres/Docker, which rules them out. Phoenix is light but licensed ELv2 and fits LLM apps, not harness-level views.
2. **Closest existing bases (evaluate in order):**
   - **CCAM (hoangsonww)**: MIT, Node + SQLite + WebSocket, already does hooks, Claude + Codex, subagent hierarchy, and launch/resume of runs. If we want a fork, this is the one. Risk: size, and its data model will not know Thaliris ledgers; we would add a ledger ingester.
   - **agentsview**: MIT Go binary with SQLite, Windows support, a LiteLLM-priced cost engine and live SSE. Best as a "history, cost and search" backend that we run alongside, or read its SQLite from. It would not give us dispatch, quota or run control.
   - Both are fast-moving (pushed within the day), so pin a commit.
3. **Recommended path: build** a small Node 24 (or Python) service on 127.0.0.1 with SQLite and SSE. Incrementally tail three sources: `~/.claude/projects/**/*.jsonl`, `~/.codex/sessions/**/rollout-*.jsonl`, and the Thaliris JSON ledgers. Use a Claude statusline hook to capture quota. Reuse:
   - **LiteLLM `model_prices_and_context_window.json`** for pricing (fetch and cache, with an offline fallback, as agentsview does).
   - **ccusage logic** (MIT) for 5h block derivation, message-id/request-id dedupe, and cache-token pricing. Port or read it, or shell out to `ccusage ... --json` as an optional cross-check.
   - **Claude-Code-Usage-Monitor's** official/estimate/unknown provenance labelling.
4. Treat claude-trace (lemmy) as optional, opt-in proxy for raw request inspection (see ideas).

## 3. Ideas worth stealing, per user need

- **Who is doing what now**: CCAM/claude-view/disler: hook events (PreToolUse, PostToolUse, SubagentStart/Stop, Stop, Notification) POSTed to the local server, plus JSONL file mtime/tail as the fallback for sessions without hooks. Add a "waiting for permission/input" state (agent-hud, CCAM).
- **Scheduling/dispatch of subagents**: CCAM agent hierarchy and Kanban; vibe-kanban and claude-squad worktree-per-task model; the Thaliris ledger is already richer than these, so render handoff -> child -> result as a DAG.
- **Token consumption/data flow**: ccusage per-model, per-session aggregation with cache read/creation split; OTel `query_source` (main vs subagent) for attribution; a Sankey/flow from input categories to tokens.
- **Quota**: ccusage `blocks` for projected burn; Usage-Monitor's official-vs-estimate labels; agent-hud's colour thresholds (green under 70%, yellow from 70%, red from 90%) and burn rate; token-monitor's Codex reset forecast and multi-account view.
- **Per-task context composition**: claude-trace's raw request capture (system prompt, tools, messages sizes); Claude `context_window.*` statusline fields; Codex `last_token_usage` vs `model_context_window`; OTel `api_request_body` (opt-in) as an alternative to a proxy.
- **Tool-call timelines**: OTel `tool_result.duration_ms` / trace span `claude_code.tool`; JSONL tool_use/tool_result timestamps; Codex rollout function_call events; opcode's checkpoint/timeline UI.
- **Launch/stop headless runs**: claude-code-viewer and CCAM spawn/resume/reattach; use `claude -p --output-format stream-json` and `codex exec --json` (flags from my knowledge, not re-verified in this pass) with child-process tracking and `taskkill /T` on Windows (tmux-based tools such as claude-squad do not port).

## 4. Quota and telemetry facts

### Claude Code statusline JSON (verified, https://code.claude.com/docs/en/statusline)
- `rate_limits.five_hour.used_percentage` (0-100) and `rate_limits.five_hour.resets_at` (Unix epoch seconds).
- `rate_limits.seven_day.used_percentage` and `rate_limits.seven_day.resets_at`.
- `rate_limits.spend_limit.used_percentage`, `.resets_at` (needs v2.1.251+, only behind a Claude apps gateway); `.used_usd`, `.limit_usd`, `.period` (daily/weekly/monthly; v2.1.284+; may be absent).
- Present only for claude.ai Pro, Max and Ultra subscribers, and only after the first API response in a session. Each window may be independently absent; a window is dropped once `resets_at` passes. Handle absence.
- Also exposed: `context_window.used_percentage` (input tokens only: input + cache_creation + cache_read), `remaining_percentage`, `current_usage`, model, cost fields, and a cache-state block (`warm`, `hit_ratio`; exact field list not captured here, see doc).
- Implication: quota is available only through a statusline command (or ccusage / Usage-Monitor wrappers around it). It is not in the JSONL transcripts (UNVERIFIED by grep of transcripts; I did not inspect local Claude transcripts). A chained statusline script that writes the JSON to a per-session file gives live 5h/7d for all concurrent sessions, but it only updates while a session is rendering its statusline. OAuth usage endpoint as an alternative: UNKNOWN (not checked).

### Codex rollout `token_count` (verified in source and on this machine)
- Source: `codex-rs/protocol/src/protocol.rs` in openai/codex. `TokenCountEvent { info: Option<TokenUsageInfo>, rate_limits: Option<RateLimitSnapshot> }`.
- `info`: `total_token_usage` and `last_token_usage`, each `{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens, total_tokens}`, plus `model_context_window`.
- `rate_limits` (`RateLimitSnapshot`): `limit_id`, `limit_name`, `normal_model_slug?`, `primary`, `secondary`, `credits {has_credits, unlimited, balance}`, `individual_limit {limit, used, remaining_percent, resets_at}`, `spend_control_reached`, `plan_type`, plus `rate_limit_reached_type` seen in real files.
- Window = `{used_percent (0-100), window_minutes, resets_at (epoch s)}`.
- Local files in `~/.codex/sessions/2026/10/...` confirm the shape: a `plus` plan shows primary `window_minutes: 300` (5h) and secondary `10080` (weekly); a `pro` plan sample shows only primary `window_minutes: 10080` with `secondary: null`. So do not hard-code primary = 5h; key on `window_minutes`.
- `rate_limits` can be null on some events; the snapshot is as of that event, so take the latest across all sessions per account.

### Claude Code OpenTelemetry (verified, https://code.claude.com/docs/en/monitoring-usage)
- Enable: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER` (console/otlp/prometheus/none), `OTEL_LOGS_EXPORTER` (console/otlp/none), `OTEL_EXPORTER_OTLP_PROTOCOL` (grpc, http/json, http/protobuf; no default), `OTEL_EXPORTER_OTLP_ENDPOINT`. Traces (beta): `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1` plus `OTEL_TRACES_EXPORTER`. Content gates: `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT`, `OTEL_LOG_RAW_API_BODIES`.
- Metrics: `claude_code.session.count`, `.lines_of_code.count`, `.pull_request.count`, `.commit.count`, `.cost.usage` (attrs incl. model, query_source, agent.name, skill.name, mcp_server.name), `.token.usage` (type = input/output/cacheRead/cacheCreation; model; query_source), `.code_edit_tool.decision`, `.active_time.total`.
- Events (`claude_code.*`): `user_prompt`, `assistant_response`, `tool_result` (tool_name, duration_ms, success, sizes), `api_request` (model, cost_usd, duration_ms, input/output/cache_read/cache_creation tokens, request_id, query_source), `api_error`, `api_refusal`, `api_request_body`, `api_response_body`, `tool_decision`, `safety_event` (v2.1.307+), `subagent_completed` (agent_type, is_async, total_tokens = final request only, total_tool_uses, duration_ms, model), plus `mcp_server_connection`, `plugin_loaded`, `managed_settings_resolved`, `compaction`, `skill_activated`, `hook_execution_start/complete`, `permission_mode_changed`, `api_retries_exhausted`, `internal_error` and others (names seen in the page; attributes for most not read).
- Trace spans (beta): `claude_code.interaction`, `claude_code.llm_request`, `claude_code.tool`, `claude_code.system_prompt`.
- **No metric or event for subscription quota (5h/7d) was found in the page.** I read the first 100k characters in full and grepped the rest for rate-limit/quota; the only hits were `api_error.status_code`. Treat quota-via-OTel as absent.
- A local OTLP/HTTP receiver in our service would need no ClickHouse. Whether OTLP http/json is practical to receive from Claude Code: documented as a supported protocol.

### Codex OpenTelemetry (verified, https://learn.chatgpt.com/docs/config-file/config-advanced, redirected from developers.openai.com/codex/config-advanced)
- `[otel]` keys: `environment` (default "dev"), `exporter` = `none` (default) | `otlp-http` | `otlp-grpc` (with `endpoint`, `protocol`, `headers`), `log_user_prompt` (default false).
- Log events: `codex.conversation_starts`, `codex.api_request`, `codex.sse_event`, `codex.websocket_request`, `codex.websocket_event`, `codex.user_prompt`, `codex.tool_decision`, `codex.tool_result`.
- Metrics: `codex.api_request` (+`.duration_ms`), `codex.sse_event`, `codex.websocket.request`, `codex.websocket.event`, `codex.tool.call` (+`.duration_ms`); default tags auth_mode, originator, session_source, model, app.version. A broader catalog (`turn.*`, `approval.requested`, `mcp.call`, `hooks.run`) exists; names not captured. `[analytics] enabled = false` also disables custom OTLP metrics.
- Quota via Codex OTel: UNKNOWN (not listed; the rollout `rate_limits` is the verified route).

## Unknowns
- CCAM and agentsview behaviour on Windows with our Thaliris ledgers; neither was installed or run.
- Whether CCAM tracks quota.
- Claude OAuth usage endpoint as a quota source without the statusline.
- Whether Claude transcripts contain any rate-limit fields (not inspected).
- Self-host stack details for OpenLIT/Laminar/Opik/Langfuse beyond README mentions.

## Sources
- https://github.com/ccusage/ccusage (ryoppippi/ccusage redirects)
- https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor
- https://github.com/disler/claude-code-hooks-multi-agent-observability
- https://github.com/badlogic/lemmy
- https://github.com/daaain/claude-code-log
- https://github.com/chiphuyen/sniffly
- https://github.com/d-kimuson/claude-code-viewer
- https://github.com/kenn-io/agentsview
- https://github.com/hoangsonww/Claude-Code-Agent-Monitor
- https://github.com/Javis603/token-monitor
- https://github.com/jazzenchen/agent-hud-open
- https://github.com/tombelieber/claude-view
- https://github.com/BloopAI/vibe-kanban
- https://github.com/winfunc/opcode
- https://github.com/stravu/crystal
- https://github.com/smtg-ai/claude-squad
- https://conductor.build
- https://github.com/langfuse/langfuse, https://github.com/Arize-ai/phoenix, https://github.com/openlit/openlit, https://github.com/Helicone/helicone, https://github.com/AgentOps-AI/agentops, https://github.com/comet-ml/opik, https://github.com/lmnr-ai/lmnr, https://github.com/BerriAI/litellm
- https://code.claude.com/docs/en/statusline
- https://code.claude.com/docs/en/monitoring-usage
- https://learn.chatgpt.com/docs/config-file/config-advanced
- https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs
