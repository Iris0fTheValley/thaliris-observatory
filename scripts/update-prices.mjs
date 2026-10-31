#!/usr/bin/env node
// Refresh the vendored, TRIMMED LiteLLM price table used for cost ESTIMATES.
// Usage: node scripts/update-prices.mjs [--from <local litellm json>]
// Only Anthropic Claude and OpenAI GPT / o-series / codex chat models are kept (no provider-prefixed aliases),
// and only the price/context fields the server uses. The full upstream file (~3 MB) is never committed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, '..', 'server', 'src', 'model', 'prices.json');

const KEEP_FIELDS = [
  'litellm_provider',
  'max_input_tokens',
  'max_output_tokens',
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost',
  'cache_creation_input_token_cost_above_1hr',
];

async function load() {
  const i = process.argv.indexOf('--from');
  if (i > 0) return JSON.parse(fs.readFileSync(process.argv[i + 1], 'utf8'));
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`fetch failed: ${res.status}`);
  return res.json();
}

const all = await load();
const models = {};
for (const [name, v] of Object.entries(all)) {
  if (!v || typeof v !== 'object' || name.includes('/')) continue;
  const provider = v.litellm_provider;
  const isClaude = provider === 'anthropic' && /^claude-/.test(name);
  const isOpenAI = provider === 'openai' && /^(gpt-|o\d|codex)/.test(name);
  if (!isClaude && !isOpenAI) continue;
  if (v.mode && v.mode !== 'chat' && v.mode !== 'responses') continue;
  if (typeof v.input_cost_per_token !== 'number') continue;
  const keep = {};
  for (const [k, val] of Object.entries(v)) {
    if (KEEP_FIELDS.includes(k) || (/_above_\d+k_tokens$/.test(k) && typeof val === 'number')) keep[k] = val;
  }
  models[name] = keep;
}
const doc = {
  source: SOURCE_URL,
  fetchedAt: new Date().toISOString(),
  note: 'Trimmed snapshot of LiteLLM model_prices_and_context_window.json (MIT). Used only for cost ESTIMATES.',
  models: Object.fromEntries(Object.entries(models).sort(([a], [b]) => a.localeCompare(b))),
};
fs.writeFileSync(out, JSON.stringify(doc, null, 1) + '\n');
console.log(`wrote ${Object.keys(models).length} models to ${out}`);
