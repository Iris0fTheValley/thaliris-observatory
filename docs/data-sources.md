# Data sources (read-only schema guide)

What the Observatory reads, where, and which fields it relies on. Field shapes were observed on
Claude Code 2.1.30x and Codex CLI 0.15x–0.165; both evolve, so parsers ignore unknown fields and
tolerate missing ones. Nothing here is ever written to. Text fields that contain user prompts are
marked **(user text)**; the index does not store them (detail views read them on demand).

## Claude Code (`~/.claude`)

### Transcripts — `projects/<encoded-cwd>/<sessionId>.jsonl`
`<encoded-cwd>` = the session's starting cwd with every non-alphanumeric character replaced by `-`.
One JSON object per line, appended while the session is live (a partial last line is possible).

Conversation records share an envelope: `uuid`, `parentUuid`, `isSidechain`, `timestamp` (ISO),
`sessionId`, `cwd`, `version`, `gitBranch`, `entrypoint`, optional `agentId` (subagent files).

| `type` | Used fields |
|---|---|
| `user` | `message.content` (string or blocks: `text` **(user text)**, `tool_result{tool_use_id, content, is_error}`), `origin.kind` (`human` / `task-notification`), `isMeta`, `isCompactSummary`, `toolUseResult` (tool-specific; Agent launches carry `agentId`) |
| `assistant` | **one line per content block**; `message.id`, `message.model`, `message.content[0]` (`thinking` / `text` / `tool_use{id,name,input}`), `message.stop_reason`, `message.usage{input_tokens, cache_read_input_tokens, cache_creation_input_tokens, cache_creation{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}, output_tokens, output_tokens_details.thinking_tokens}`, `requestId`, `requestRef`, `wireToolInputs{<tool_use_id>: input}` (full tool inputs when `content[].input` is abbreviated) |
| `system` | `subtype`: `api_error`, `compact_boundary`, `stop_hook_summary`, `informational`; `content` |
| `attachment` | `attachment.type`, `rendered[]` (context injected into the model: instructions, file contents, tool listings…) |
| `cost-state` | `totalCostUSD` (Claude's own cumulative session cost, written periodically), `modelUsage{}` |
| `custom-title`, `agent-name` | `customTitle`, `agentName` |
| bookkeeping (no metrics) | `queue-operation` **(user text)**, `last-prompt` **(user text)**, `api-request`, `api-request-shape`, `api-request-blob` **(user text)**, `file-history-*`, `mode`, `relocated`, `pr-link`, … |

**Deduplication:** all lines of one API response share `message.id` and repeat the identical
`usage`; count usage once per `message.id`.

### Subagents — `projects/<cwd>/<sessionId>/subagents/agent-<agentId>.jsonl`
Same record format; every record has `agentId` and `isSidechain: true`; `sessionId` is the *parent*
session id. Sibling `agent-<agentId>.meta.json`: `{agentType, description, toolUseId, spawnDepth,
model, requestShape, finished?}` — `toolUseId` equals the parent's `Agent` (older: `Task`) `tool_use.id`
(authoritative link). Completion in the parent: a `user` record with `origin.kind = task-notification`.
Subagent token usage lives only in the child file.

Other per-session files: `<sessionId>/custom-title.json` (`{customTitle}`), `<sessionId>/tool-results/*`
(large persisted tool outputs).

### Live registry — `sessions/<pid>.json`
`{pid, sessionId, cwd, startedAt (ms), procStart (Windows FILETIME string), version, kind, entrypoint,
status ("busy"|"idle"), updatedAt, statusUpdatedAt, name}`. Stale files for dead PIDs exist; verify the
PID and its start time. Sibling `<pid>.<hash>.key` files are never read.

Never read: `.credentials.json`, `~/.claude.json` (account identifiers), `settings.json` is not needed.

## Codex (`~/.codex`)

### Rollouts — `sessions/YYYY/MM/DD/rollout-<local-ts>-<threadId>.jsonl` (+ `.jsonl.zst`), `archived_sessions/`
Older rollouts may be zstd-compressed. Some `.zst` files are corrupt or contain non-zstd bytes; they
are reported as undecodable (or partially salvaged) and excluded from totals. Forked children can be
named `…-<parentThread>_<childThread>.jsonl`.

Line envelope: `{timestamp, ordinal, type, payload, metadata?}`.

| `type` / `payload.type` | Used fields |
|---|---|
| `session_meta` (first line) | `id` (thread), `session_id` (root), `parent_thread_id`, `forked_from_id`, `cwd`, `originator`, `cli_version`, `source` (`"vscode"`/`"exec"`/`{subagent:{thread_spawn:{parent_thread_id, depth, agent_path, agent_nickname, agent_role}}}`), `agent_path`, `agent_role`, `agent_nickname`, `subagent_history_start_ordinal`, `base_instructions` (large) |
| `turn_context` | `turn_id`, `model`, `effort`, `sandbox_policy`, `approval_policy` |
| `token_usage_record` | `thread_id`, `turn_id`, `response_id`, `usage{input_tokens (incl. cached), cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens, total_tokens}` |
| `event_msg` `token_count` | `info{total_token_usage, last_token_usage, model_context_window}` (may be null), `rate_limits{limit_id, plan_type, primary, secondary: {used_percent, window_minutes, resets_at (epoch s)} \| null, credits}` |
| `event_msg` `task_started` / `task_complete` / `turn_aborted` | `turn_id`, `model_context_window`, `duration_ms`, `last_agent_message`, `error`, `reason` |
| `response_item` `message` | `role` (`developer`/`user`/`assistant`), `content[{type: input_text/output_text, text}]` **(user text)** |
| `response_item` `function_call` / `custom_tool_call` | `namespace`, `name`, `arguments` (JSON string) / `input`, `call_id` |
| `response_item` `function_call_output` / `custom_tool_call_output` | `call_id`, `output` (string or `[{type:"input_text", text}]`; shell results embed `exit_code`) |
| `response_item` `reasoning` | `summary[]`, `encrypted_content` (opaque) |
| `response_item` `agent_message` | `author`, `recipient` (agent paths), `content[]` |
| `compacted` | `window_number`, `replacement_history` (large) |
| skipped | `world_state` (large), `inter_agent_communication_metadata`, `event_msg item_completed` |

Rules: use **either** `token_usage_record` **or** `token_count` deltas for totals, never both;
`total_token_usage` is cumulative per rollout; quota windows are identified by `window_minutes`
(a plan may report only a weekly window as `primary`).

Multi-agent: the parent calls `collaboration.spawn_agent` (`{task_name, agent_type, message}`), whose
output is `{task_name: "/root/<name>"}`; the child rollout's `agent_path` equals that path and its
`session_id` equals the root's.

### Indexes
`state_5.sqlite` (WAL, in use by the app; opened read-only): `threads(id, title, name, agent_nickname,
agent_role, cwd, archived, …)`, `thread_spawn_edges(parent_thread_id, child_thread_id)`. `session_index.jsonl`:
`{id, thread_name, updated_at}` for user-named threads. Never read: `auth.json`.

## Thaliris ledgers

### Workspace ledger — `<workspace>/.context/`
* `tasks/<taskId>/state.json` (Core schema 7): `task_id`, `status`, `revision`, `goal`,
  `current_milestone` (string, object or null), `records[{id, kind, text}]`, `active_work[]`,
  `pending_results[]`, `verification_results[]`, `evidence_continuity{requirements[{id, workchain_ref}],
  handoffs[{id, parent_handoff_id, candidate, requirement_refs}], observations[{id, handoff_id, text,
  source_refs}], judgments[{id, requirement_ref, candidate, outcome, observation_refs, reasoning}]}`.
  No timestamps: the file mtime is the only time signal (labelled as such).
* `tasks/<taskId>/claude-lifecycle.json`: `dispatches[{tool_use_id, agent_id, role, subagent_type,
  parent, handoff_id, requested_model, requested_effort, observed_model, native_status, created_at,
  events[{at, event}]}]`.
* `audit/lifecycle/<sha256(task_id)[:24]>.json` (Codex adapter): `children[{agent_id_hash =
  sha256(thread_id), role, agent_type, depth, handoff_id, native_terminal_status, …}]`,
  `native_routing_observations[{agent_id_hash, routing{model{expected, observed}, reasoningEffort}}]`,
  `owner_session_id_hash`. (`protocol_deviations` is not read.)
* `audit/agent-tasks/<sha256(agent id)>.json`, `audit/session-tasks/<sha256(session id)>.json`:
  `{…_hash, task_id}`.

### Home — `~/.thaliris/`
Only `claude/sessions/<sha256(claudeSessionId)[:16]>.json` (`{task_id, root, associated_at}`) is read.
Authority state (`**/task-authority*`, `projects/`, `host-maintenance`) is never read.

## Observatory's own files (`~/.thaliris-observatory/`, override `OBSERVATORY_HOME`)
`config.json`, `cache/index-v<N>.json`, `cache/codex-state-copy.sqlite` (only if a read-only open
fails), `runs/<runId>/{run.json, events.jsonl, stderr.log}`, `quota/claude-statusline.jsonl` (opt-in).
