#!/usr/bin/env node
// OPT-IN Claude Code statusline command that records the official quota fields
// (rate_limits.five_hour / seven_day) for Thaliris Observatory. The Observatory NEVER installs this;
// see docs/opt-in.md for the manual settings.json snippet.
//
// Behaviour
// - Reads the statusline JSON that Claude Code writes to stdin.
// - Appends {ts, session_id, model, rate_limits, context_window_used_pct} to
//   $OBSERVATORY_HOME/quota/claude-statusline.jsonl (default ~/.thaliris-observatory) when the values change
//   or at most once per minute. Rotates the file at ~5 MB.
// - Prints a statusline: either the output of $OBSERVATORY_STATUSLINE_CHAIN (your previous statusline
//   command, fed the same stdin) or a compact default.
// - Never fails the statusline: every error is swallowed.
import { resolveObservatoryHome } from '../shared/defaults.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const raw = Buffer.concat(chunks).toString('utf8');
  let input = {};
  try {
    input = JSON.parse(raw);
  } catch {
    /* ignore */
  }
  try {
    capture(input);
  } catch {
    /* never break the statusline */
  }
  process.stdout.write(render(input, raw));
});

function capture(input) {
  const rl = input?.rate_limits;
  if (!rl || typeof rl !== 'object') return;
  const pick = (w) => (w && typeof w === 'object' ? { used_percentage: w.used_percentage, resets_at: w.resets_at } : null);
  const rate_limits = { five_hour: pick(rl.five_hour), seven_day: pick(rl.seven_day) };
  const home = resolveObservatoryHome(process.env.OBSERVATORY_HOME || undefined);
  const dir = path.join(home, 'quota');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'claude-statusline.jsonl');
  const lastFile = path.join(dir, 'claude-statusline.last.json');
  const sig = JSON.stringify(rate_limits);
  let last = {};
  try {
    last = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
  } catch {
    /* first run */
  }
  const now = Date.now();
  if (last.sig === sig && now - (last.at ?? 0) < 60_000) return;
  try {
    if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + '.1');
  } catch {
    /* no file yet */
  }
  const rec = {
    ts: new Date(now).toISOString(),
    session_id: input.session_id,
    model: input.model?.id ?? input.model?.display_name,
    rate_limits,
    context_window_used_pct: input.context_window?.used_percentage,
  };
  fs.appendFileSync(file, JSON.stringify(rec) + '\n');
  fs.writeFileSync(lastFile, JSON.stringify({ sig, at: now }));
}

function render(input, raw) {
  const chain = process.env.OBSERVATORY_STATUSLINE_CHAIN;
  if (chain) {
    try {
      const r = spawnSync(chain, { input: raw, shell: true, encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (r.stdout) return r.stdout;
    } catch {
      /* fall through */
    }
  }
  const parts = [];
  const model = input?.model?.display_name ?? input?.model?.id;
  if (model) parts.push(model);
  const f = input?.rate_limits?.five_hour?.used_percentage;
  const s = input?.rate_limits?.seven_day?.used_percentage;
  if (typeof f === 'number') parts.push(`5h ${Math.round(f)}%`);
  if (typeof s === 'number') parts.push(`7d ${Math.round(s)}%`);
  const c = input?.context_window?.used_percentage;
  if (typeof c === 'number') parts.push(`ctx ${Math.round(c)}%`);
  return parts.join(' · ') + '\n';
}
