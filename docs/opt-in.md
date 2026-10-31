# Opt-in integrations

The Observatory never edits Claude Code or Codex settings, hooks or statuslines. Everything here is
something **you** install by hand, and can remove at any time.

## Claude quota capture via the statusline (native 5h / 7d percentages)

Claude Code exposes the subscription quota (`rate_limits.five_hour` / `seven_day`, each with
`used_percentage` and `resets_at`) only to a statusline command, and only for Pro/Max/Ultra plans after
the first API response of a session. Without this capture the Observatory shows a *5h block estimate*
(tokens and estimated cost of the current 5-hour block; percentage unknown unless you configure
`claudeBlockBudget`).

1. Note the absolute path of `scripts/claude-statusline-capture.mjs` in this repo.
2. Edit `~/.claude/settings.json` yourself and add (or replace) the `statusLine` entry:

   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "node \"C:/path/to/thaliris-observatory/scripts/claude-statusline-capture.mjs\""
     }
   }
   ```

3. If you already had a statusline command, keep it: set the environment variable
   `OBSERVATORY_STATUSLINE_CHAIN` to that command (for example in your shell profile). The capture
   script feeds it the same JSON and prints its output instead of the built-in compact line.
4. Start a Claude Code session and send one message. The script appends to
   `~/.thaliris-observatory/quota/claude-statusline.jsonl` (or `$OBSERVATORY_HOME/quota/…`) whenever the
   values change, at most once a minute, and rotates the file at ~5 MB. `/api/quota` then reports
   `source: "claude statusline capture"` windows with `provenance: "native"`.

What is stored per line: timestamp, session id, model id, the two rate-limit windows and the context
window percentage. No prompt text. The script swallows every error so it can never break your
statusline. To uninstall, remove the `statusLine` entry and delete the `quota/` folder.

Notes: the values only update while a session renders its statusline; a window is dropped by Claude
once it resets, and the Observatory marks a captured window `stale` after its `resets_at` passes.

## Optional: Claude 5h block budget

If you know roughly how many tokens or dollars your plan allows per 5-hour block, add to
`~/.thaliris-observatory/config.json`:

```json
{ "claudeBlockBudget": { "tokens": 50000000 } }
```

or `{ "usd": 40 }`. The 5h estimate window then reports a percentage with `provenance: "estimate"`.

## Future source: OpenTelemetry (not implemented yet)

Both harnesses can export OpenTelemetry, which would give per-request cost, `query_source`
(main vs. subagent) and tool durations without parsing transcripts. A future Observatory version may
host a local OTLP/HTTP receiver. If you want to experiment, these are the documented switches:

* **Claude Code** (environment): `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`,
  `OTEL_LOGS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`,
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:<port>`; content is excluded unless you also set
  `OTEL_LOG_USER_PROMPTS` / `OTEL_LOG_TOOL_DETAILS`. No quota metric is documented there.
  See https://code.claude.com/docs/en/monitoring-usage
* **Codex** (`~/.codex/config.toml`): an `[otel]` table with `exporter = "otlp-http"` (`endpoint`,
  `protocol`), `log_user_prompt = false`. See https://learn.chatgpt.com/docs/config-file/config-advanced

The Observatory does not listen for OTLP today; do not enable these expecting data to appear.
