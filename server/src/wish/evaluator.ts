import { DEFAULT_DEEPSEEK_BASE_URL, DEFAULT_DEEPSEEK_MODEL, DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import fs from 'node:fs';
import { readPrompt } from './prompts.ts';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Config } from '../config.ts';
import type { WishContract } from './bridge.ts';
import { parseTree } from 'jsonc-parser';
import { clip, trajectoryPacket } from './trajectory.ts';
import type { TrajectoryRollup } from './trajectory.ts';

export { clip } from './trajectory.ts';

export const wakeReasons = ['ambiguity', 'tradeoff', 'next_milestone', 'new_session', 'ineffective_correction'] as const;
export type WakeReason = typeof wakeReasons[number];
type Memento = { attempted: string[]; pitfalls: string[]; baseline_pointers: string[] };
export type Assessment =
  | { action: 'CONTINUE_SILENT' | 'AUDIT'; reason: string }
  | { action: 'WAKE_WISH'; reason: string; category: Exclude<WakeReason, 'new_session'> }
  | { action: 'WAKE_WISH'; reason: string; category: 'new_session'; session_mode: 'new'; memento: Memento };

export interface EvaluationInput {
  contract: WishContract;
  checkpoint: string;
  messages: string[];
  terminal?: boolean;
  diff: string;
  tests: string;
  pointers: string[];
  trajectory_rollup?: TrajectoryRollup;
}

export const evaluationPacketBytes = DEFAULT_WISH_LOOP.maxPacketBytes;
class EvaluationPacketOverflow extends Error {}

export function inlineAndSpill(input: EvaluationInput, body: (packet: string) => string = (packet) => packet, maxBytes = evaluationPacketBytes) {
  const packet = {
    goal: input.contract.goal,
    acceptance: input.contract.acceptance,
    checkpoint: clip(input.checkpoint, 640),
    last_3_messages: input.messages.slice(-3),
    diff: input.diff,
    tests: clip(input.tests, 500),
    context_pointers: [...new Set([...input.pointers, ...input.contract.context_pointers])],
    trajectory_rollup: input.trajectory_rollup ?? trajectoryPacket({}, input.contract),
  };
  const encode = () => JSON.stringify(packet);
  const fits = (value: string) => Buffer.byteLength(body(value)) <= maxBytes;
  const packed = encode();
  if (fits(packed)) return packed;
  // Compress or omit optional evidence in priority order. Keep pointers whole so a
  // retained file, event or screenshot can still be opened.
  for (const budget of [512, 128, 0]) {
    packet.last_3_messages = budget ? packet.last_3_messages.map((message) => clip(message, budget)) :
      input.terminal ? input.messages.slice(-1).map((message) => clip(message, 128)) : [];
    const compact = encode();
    if (fits(compact)) return compact;
  }
  for (const budget of [512, 128, 0]) {
    packet.diff = budget ? clip(packet.diff, budget) : '';
    const compact = encode();
    if (fits(compact)) return compact;
  }
  while (packet.context_pointers.length) {
    packet.context_pointers.pop();
    const compact = encode();
    if (fits(compact)) return compact;
  }
  throw new EvaluationPacketOverflow(`DS packet exceeds ${maxBytes} UTF-8 bytes with full goal, acceptance and required checkpoint context`);
}

export function parseAssessment(json: string): Assessment {
  if (Buffer.byteLength(json) > 4096) throw new Error('DS response exceeds action limit');
  const value = JSON.parse(json);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DS response must be an action object');
  const { action, reason, category } = value;
  const fields = Object.keys(value).sort().join(',');
  if (parseTree(json)?.children?.length !== Object.keys(value).length) throw new Error('Duplicate DS action fields');
  if (typeof reason !== 'string' || !reason.trim() || Buffer.byteLength(reason) > 500) throw new Error('Invalid DS reason');
  if ((action === 'CONTINUE_SILENT' || action === 'AUDIT') && fields === 'action,reason') return { action, reason };
  if (action === 'WAKE_WISH' && wakeReasons.includes(category)) {
    if (category !== 'new_session' && fields === 'action,category,reason') return { action, reason, category };
    if (category === 'new_session' && fields === 'action,category,memento,reason,session_mode' && value.session_mode === 'new') {
      const memento = value.memento;
      if (memento && typeof memento === 'object' && Object.keys(memento).sort().join(',') === 'attempted,baseline_pointers,pitfalls' &&
          Object.values(memento).every((items) => Array.isArray(items) && items.length <= 3 &&
            items.every((item) => typeof item === 'string' && item.trim() && Buffer.byteLength(item) <= 140))) {
        return { action, reason, category, session_mode: 'new', memento };
      }
    }
  }
  throw new Error('Invalid DS action envelope');
}

export type SentinelErrorCode = 'timeout' | 'http_4xx' | 'http_5xx' | 'invalid_json' | 'incomplete_stop' |
  'connection_failed' | 'invalid_config' | 'credential_leak' | 'keyless' | 'packet_too_large' | 'unknown';
export type SentinelFailure = { sentinel_error: true; code: SentinelErrorCode; message?: string } & (
  { unavailable: 'keyless' | 'timeout' | 'failed'; reason?: string } | { unavailable: 'packet_too_large'; error: string }
);
export type Evaluation = { assessment: Assessment } | SentinelFailure;

function unavailable(code: SentinelErrorCode, reason: string = code): SentinelFailure {
  if (code === 'keyless') return { unavailable: 'keyless', sentinel_error: true, code };
  return { unavailable: code === 'timeout' ? 'timeout' : 'failed', reason, sentinel_error: true, code };
}

export function completionEndpoint(base: unknown): string | undefined {
  if (base === undefined) base = DEFAULT_DEEPSEEK_BASE_URL;
  if (typeof base !== 'string' || /[\s\u0000-\u001f\u007f]/u.test(base)) return;
  // Check the raw authority before URL parsing can normalize ambiguous hosts or separators.
  const authority = /^https:\/\/([a-z0-9.-]+)(?::443)?(?:\/[^?#\\]*)?$/i.exec(base);
  if (!authority) return;
  const url = new URL(base);
  const hostname = authority[1].toLowerCase();
  const labels = hostname.split('.');
  if (url.hostname !== hostname || isIP(hostname) || hostname.length > 253 || labels.length < 2 ||
      !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^[a-z][a-z0-9-]*$/.test(labels.at(-1)!) ||
      /(?:^|\.)(?:localhost|local|localdomain|internal|home|home\.arpa|lan|test|invalid)$/.test(hostname) ||
      /%(?![\da-f]{2})|%(?:0[\da-f]|1[\da-f]|7f|5c)/i.test(url.pathname)) return;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
  return url.href;
}

export function localKey(home: string | undefined): unknown {
  const envKey = process.env.DEEPSEEK_API_KEY;
  if (envKey?.trim()) return envKey;
  if (!home) return;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, 'wish-secrets.json'), 'utf8').replace(/^\uFEFF/, ''));
    return data?.deepseek_api_key;
  } catch {
    return undefined;
  }
}

export class WishEvaluator {
  private config: Config['wish_loop'];
  private home?: string;
  private fetcher: typeof fetch;
  private key: () => unknown;
  constructor(config: Config['wish_loop'], fetcher: typeof fetch = fetch, key?: () => string | undefined, home?: string) {
    this.config = config;
    this.home = home;
    this.fetcher = fetcher;
    this.key = key ?? (() => localKey(home));
  }

  updateConfig(config: Config['wish_loop']) { this.config = config; }

  async evaluate(input: EvaluationInput): Promise<Evaluation> {
    const timeout = AbortSignal.timeout(bounded(this.config?.ds_timeout_ms, DEFAULT_WISH_LOOP.dsTimeoutMs, 1, 30000));
    let phase: SentinelErrorCode = 'invalid_config';
    try {
      const endpoint = completionEndpoint(this.config?.ds_base_url);
      const effort = this.config?.ds_reasoning_effort === undefined ? 'disabled' : this.config.ds_reasoning_effort;
      if (!endpoint || (effort !== 'disabled' && effort !== 'low' && effort !== 'medium' && effort !== 'high')) {
        return unavailable('invalid_config');
      }
      const reasoning = effort === 'disabled' ? { thinking: { type: 'disabled' } } : { reasoning_effort: effort };
      const maxTokens = bounded(this.config?.ds_max_tokens, effort === 'disabled' ? DEFAULT_WISH_LOOP.dsMaxTokensDisabled : DEFAULT_WISH_LOOP.dsMaxTokensReasoning, 1, 8192);
      const instruction = readPrompt(this.home, 'dsSentinel') + (input.terminal ?
        '\nThis Controller turn is complete. Choose AUDIT or WAKE_WISH from the goal, acceptance, final reply and observed work.' : '');
      const body = (packet: string) => JSON.stringify({
        model: this.config?.ds_model ?? DEFAULT_DEEPSEEK_MODEL,
        ...reasoning, max_tokens: maxTokens, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: instruction }, { role: 'user', content: packet }],
      });
      const packet = inlineAndSpill(input, body, bounded(this.config?.max_packet_bytes, evaluationPacketBytes, 4096, 65536));
      const rawKey = this.key();
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!/^[A-Za-z0-9._~+/-]+=*$/.test(key)) return unavailable('keyless');
      const request = async (): Promise<Evaluation> => {
        phase = 'connection_failed';
        const response = await this.fetcher(endpoint, {
          method: 'POST', redirect: 'error', signal: timeout,
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: body(packet),
        });
        if (!response.ok) {
          const family = Math.floor(response.status / 100);
          const code = family === 4 ? 'http_4xx' : family === 5 ? 'http_5xx' : 'unknown';
          return unavailable(code, 'http_' + family + 'xx');
        }
        phase = 'invalid_json';
        const responseBody = await response.text().catch(() => undefined);
        if (responseBody === undefined) return timeout.aborted ? unavailable('timeout') : unavailable('connection_failed', 'invalid_json');
        const payload = JSON.parse(responseBody) as { choices?: { finish_reason?: string; message?: { content?: string } }[] };
        const message = payload.choices?.[0];
        if (message?.finish_reason !== 'stop' || typeof message.message?.content !== 'string') return unavailable('incomplete_stop');
        const content = message.message.content.trim();
        const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(content);
        const assessment = parseAssessment(fenced?.[1] ?? content);
        if (JSON.stringify(assessment).includes(key)) return unavailable('credential_leak', 'invalid_json');
        return { assessment };
      };
      return await Promise.race([request(), new Promise<never>((_, reject) => {
        timeout.addEventListener('abort', () => reject(timeout.reason), { once: true });
      })]);
    } catch (error) {
      if (error instanceof EvaluationPacketOverflow) {
        return { unavailable: 'packet_too_large', error: error.message, sentinel_error: true, code: 'packet_too_large', message: error.message };
      }
      return unavailable(timeout.aborted ? 'timeout' : phase);
    }
  }
}

export function bounded(value: unknown, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}
