import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Cost, Usage } from '../../../shared/api.ts';
import { promptTokens } from './usage.ts';

interface PriceEntry {
  input_cost_per_token: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  max_input_tokens?: number;
  [k: string]: unknown;
}

interface PriceDoc {
  source: string;
  fetchedAt: string;
  models: Record<string, PriceEntry>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
let doc: PriceDoc = { source: '', fetchedAt: '', models: {} };
try {
  doc = JSON.parse(fs.readFileSync(path.join(here, 'prices.json'), 'utf8'));
} catch {
  /* no table → every cost is unknown */
}

export const priceTableInfo = () => ({ source: doc.source, fetchedAt: doc.fetchedAt, models: Object.keys(doc.models).length });

const cache = new Map<string, PriceEntry | null>();

/** Resolve a harness model id to a price entry. Strips date suffixes / bracket tags such as "[1m]". */
export function priceFor(model: string | undefined): PriceEntry | null {
  if (!model) return null;
  if (cache.has(model)) return cache.get(model)!;
  const candidates: string[] = [];
  const base = model.replace(/\[.*?\]$/, '').trim();
  candidates.push(model, base, base.replace(/-\d{8}$/, ''), base.replace(/^(anthropic|openai)[./]/, ''));
  let hit: PriceEntry | null = null;
  for (const c of candidates) {
    if (doc.models[c]) {
      hit = doc.models[c];
      break;
    }
  }
  cache.set(model, hit);
  return hit;
}

export function contextWindowFor(model: string | undefined): number | undefined {
  const p = priceFor(model);
  return typeof p?.max_input_tokens === 'number' ? p.max_input_tokens : undefined;
}

interface Rates {
  in: number;
  out: number;
  read: number;
  write: number;
}
interface Compiled {
  base: Rates;
  tiers: { above: number; r: Rates }[]; // ascending thresholds (prompt tokens)
}
const compiled = new Map<PriceEntry, Compiled>();
const FIELDS = { in: 'input_cost_per_token', out: 'output_cost_per_token', read: 'cache_read_input_token_cost', write: 'cache_creation_input_token_cost' } as const;

function compile(p: PriceEntry): Compiled {
  let c = compiled.get(p);
  if (c) return c;
  const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : undefined);
  const inR = num(FIELDS.in) ?? 0;
  const base: Rates = { in: inR, out: num(FIELDS.out) ?? 0, read: num(FIELDS.read) ?? inR, write: num(FIELDS.write) ?? inR };
  const ths = new Set<number>();
  for (const k of Object.keys(p)) {
    const m = /_above_(\d+)k_tokens$/.exec(k);
    if (m) ths.add(Number(m[1]) * 1000);
  }
  const tiers = [...ths]
    .sort((a, b) => a - b)
    .map((above) => {
      const k = above / 1000;
      const t = (f: string, d: number) => num(`${f}_above_${k}k_tokens`) ?? d;
      return { above, r: { in: t(FIELDS.in, base.in), out: t(FIELDS.out, base.out), read: t(FIELDS.read, base.read), write: t(FIELDS.write, base.write) } };
    });
  c = { base, tiers };
  compiled.set(p, c);
  return c;
}

/** Cost of ONE model request. Unknown model → usd null (never 0). Tiered (long-context) rates apply when the
 *  request's prompt tokens exceed a tier threshold. Claude 1h cache-write pricing is not distinguished. */
export function requestCostUsd(model: string | undefined, u: Usage): number | null {
  const p = priceFor(model);
  if (!p) return null;
  const c = compile(p);
  const prompt = promptTokens(u);
  let r = c.base;
  for (const t of c.tiers) if (prompt > t.above) r = t.r;
  return u.input * r.in + u.output * r.out + u.cacheRead * r.read + u.cacheWrite * r.write;
}

/** Accumulates request costs; any unpriced request with tokens makes the total unknown-with-note. */
export class CostAcc {
  usd = 0;
  priced = 0;
  unpriced = 0;
  unpricedModels = new Set<string>();
  add(model: string | undefined, u: Usage): number | null {
    const c = requestCostUsd(model, u);
    if (c === null) {
      if (u.total > 0) {
        this.unpriced++;
        this.unpricedModels.add(model ?? '(unknown model)');
      }
    } else {
      this.usd += c;
      this.priced++;
    }
    return c;
  }
  addCost(c: Cost, model?: string) {
    if (c.usd === null) {
      this.unpriced++;
      if (model) this.unpricedModels.add(model);
    } else {
      this.usd += c.usd;
      this.priced++;
    }
  }
  result(): Cost {
    if (this.priced === 0 && this.unpriced === 0) return { usd: 0, provenance: 'estimate', note: 'no requests' };
    if (this.priced === 0) return { usd: null, provenance: 'unknown', note: `unpriced models: ${[...this.unpricedModels].join(', ')}` };
    if (this.unpriced > 0)
      return {
        usd: this.usd,
        provenance: 'estimate',
        note: `partial: ${this.unpriced} requests from unpriced models (${[...this.unpricedModels].join(', ')}) excluded`,
      };
    return { usd: this.usd, provenance: 'estimate' };
  }
}

export function costOf(model: string | undefined, u: Usage): Cost {
  const c = requestCostUsd(model, u);
  return c === null ? { usd: null, provenance: 'unknown', note: `no price for model ${model ?? '(unknown)'}` } : { usd: c, provenance: 'estimate' };
}
