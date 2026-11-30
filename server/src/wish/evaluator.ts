import { DEFAULT_DEEPSEEK_BASE_URL, DEFAULT_DEEPSEEK_MODEL, DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import fs from 'node:fs';
import { readPrompt } from './prompts.ts';
import { isIP } from 'node:net';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { wishLoopTunable } from '../config.ts';
import type { Config } from '../config.ts';
import type { WishContract } from './bridge.ts';
import { credentialFilter } from './handoff.ts';
import { clip, trajectoryPacket } from './trajectory.ts';
import type { TrajectoryRollup } from './trajectory.ts';
import { diagnosticText, redactDiagnosticText } from './wake.ts';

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

function responseObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

class ResponseFormatError extends Error {}

// JSON.parse diagnostics may quote provider output. Keep the actual parser
// failure and its location without returning any of the input.
function jsonFailure(error: unknown) {
  const message = error instanceof SyntaxError ? error.message : '';
  const detail = /^(?:Unexpected end of JSON input|Unexpected non-whitespace character|Unexpected token|Expected property name or '}'|Expected double-quoted property name|Expected ',' or '}'|Expected ':'|Expected ',' or ']'|Unterminated string|Bad control character|Bad escaped character|Bad Unicode escape|No number after minus sign|Unterminated fractional number|Exponent part is missing a number)/.exec(message)?.[0];
  const position = / at position \d+(?: \(line \d+ column \d+\))?$/.exec(message)?.[0] ?? '';
  return new ResponseFormatError(detail ? detail + position : 'Malformed JSON response');
}

export function parseResponseObject(content: string): Record<string, unknown> {
  let failure: ResponseFormatError;
  try {
    const value: unknown = JSON.parse(content);
    if (!responseObject(value)) throw new ResponseFormatError('Expected a JSON object');
    return value;
  } catch (error) {
    if (error instanceof ResponseFormatError) throw error;
    failure = jsonFailure(error);
  }
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  const nextNonWhitespace = /\S/g;
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '{') {
      if (depth === 0) {
        // Ignore braces in prose that cannot start a JSON object.
        nextNonWhitespace.lastIndex = index + 1;
        if (!/^[}"']$/.test(nextNonWhitespace.exec(content)?.[0] ?? '')) continue;
        start = index;
      }
      depth++;
    } else if (depth && char === '"') {
      quoted = true;
    } else if (depth && char === '}' && --depth === 0) {
      try { return JSON.parse(content.slice(start, index + 1)); }
      catch (error) { failure = jsonFailure(error); }
    }
  }
  throw failure;
}

function clipUtf8(value: string, budget: number) {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > budget) break;
    end += char.length;
  }
  return value.slice(0, end).toWellFormed() || '.';
}

export function parseAssessment(json: string, config?: Config['wish_loop']): Assessment {
  return assessmentOf(parseResponseObject(json), config);
}

function assessmentOf(value: Record<string, unknown>, config: Config['wish_loop'], clean?: (text: string) => string): Assessment {
  const { action, reason, category } = value;
  if (typeof reason !== 'string' || !reason.trim()) throw new ResponseFormatError('DS reason must be a nonempty string');
  const clippedReason = clipUtf8(redactDiagnosticText(reason, clean).trim(), wishLoopTunable(config, 'ds_reason_max_bytes'));
  if (action === 'CONTINUE_SILENT' || action === 'AUDIT') return { action, reason: clippedReason };
  if (action !== 'WAKE_WISH') throw new ResponseFormatError('Unsupported DS action');
  const wakeReason = wakeReasons.find(kind => kind === category);
  if (!wakeReason) throw new ResponseFormatError('Unsupported DS wake category');
  if (wakeReason !== 'new_session') return { action, reason: clippedReason, category: wakeReason };

  const { memento } = value;
  if (!responseObject(memento)) throw new ResponseFormatError('DS new_session requires a Memento object');
  const maxItems = wishLoopTunable(config, 'ds_memento_max_items');
  const itemBytes = wishLoopTunable(config, 'ds_memento_item_max_bytes');
  const items = (key: keyof Memento) => {
    const values = memento[key];
    if (!Array.isArray(values) || values.some(item => typeof item !== 'string' || !item.trim())) {
      throw new ResponseFormatError(`DS Memento ${key} must contain only nonempty strings`);
    }
    return values.slice(0, maxItems).map(item => clipUtf8(item.trim(), itemBytes));
  };
  return { action, reason: clippedReason, category: wakeReason, session_mode: 'new',
    memento: { attempted: items('attempted'), pitfalls: items('pitfalls'), baseline_pointers: items('baseline_pointers') } };
}

export type SentinelErrorCode = 'timeout' | 'http_401' | 'http_403' | 'http_429' | 'http_4xx' | 'http_5xx' | 'invalid_json' | 'incomplete_stop' |
  'connection_failed' | 'invalid_config' | 'credential_leak' | 'keyless' | 'packet_too_large' | 'unknown';
export type SentinelFailure = { sentinel_error: true; code: SentinelErrorCode; message?: string } & (
  { unavailable: 'keyless' | 'timeout' | 'failed'; reason?: string } | { unavailable: 'packet_too_large'; error: string }
);
export type Evaluation = { assessment: Assessment; diagnostic_reason?: string } | SentinelFailure;

function unavailable(code: SentinelErrorCode, reason: string = code, message?: string): SentinelFailure {
  if (code === 'keyless') return { unavailable: 'keyless', sentinel_error: true, code };
  return { unavailable: code === 'timeout' ? 'timeout' : 'failed', reason, sentinel_error: true, code, ...(message && { message }) };
}

function diagnosticMessage(message: unknown, key: string, redact: (text: string) => string, budget = 500) {
  if (typeof message !== 'string') return undefined;
  const clean = redactDiagnosticText(message, redact)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return clean && !clean.includes(key) ? clipUtf8(clean, budget) : undefined;
}

function httpFailure(response: Response, key: string, redact: (text: string) => string) {
  const { status, statusText } = response;
  const family = Math.floor(status / 100);
  const code = status === 401 ? 'http_401' : status === 403 ? 'http_403' : status === 429 ? 'http_429' :
    family === 4 ? 'http_4xx' : family === 5 ? 'http_5xx' : 'unknown';
  // Error bodies can echo private request content. Retain only the HTTP status line.
  void response.body?.cancel().catch(() => {});
  return unavailable(code, code === 'unknown' ? `http_${family}xx` : code,
    diagnosticMessage(`HTTP ${status} ${statusText}`, key, redact));
}

function transportFailure(error: unknown, key: string, redact: (text: string) => string, reason = 'connection_failed') {
  const failure = responseObject(error) ? error : { message: error };
  const cause = responseObject(failure.cause) ? failure.cause : undefined;
  const details = [diagnosticMessage(failure.message, key, redact, 180), diagnosticMessage(failure.code, key, redact, 64),
    diagnosticMessage(cause?.code, key, redact, 64), diagnosticMessage(cause?.message ?? failure.cause, key, redact, 180)]
    .filter(Boolean);
  const message = [...new Set(details)].join(': ');
  // Node fetch rejects HTTP redirects before exposing a Response in redirect-error mode.
  if (reason === 'connection_failed' && cause?.message === 'unexpected redirect') {
    return unavailable('unknown', 'http_3xx', message);
  }
  return unavailable('connection_failed', reason, message);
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
    const config = this.config;
    const timeout = AbortSignal.timeout(bounded(config?.ds_timeout_ms, DEFAULT_WISH_LOOP.dsTimeoutMs, 1, 60000));
    let phase: SentinelErrorCode = 'invalid_config';
    try {
      const endpoint = completionEndpoint(config?.ds_base_url);
      const effort = config?.ds_reasoning_effort === undefined ? 'disabled' : config.ds_reasoning_effort;
      if (!endpoint || (effort !== 'disabled' && effort !== 'low' && effort !== 'medium' && effort !== 'high')) {
        return unavailable('invalid_config');
      }
      const disabled = { thinking: { type: 'disabled' } };
      const maxTokens = bounded(config?.ds_max_tokens, effort === 'disabled' ? DEFAULT_WISH_LOOP.dsMaxTokensDisabled : DEFAULT_WISH_LOOP.dsMaxTokensReasoning, 1, 8192);
      const original = { ...(effort === 'disabled' ? disabled : { reasoning_effort: effort }), max_tokens: maxTokens };
      const fallbackTokens = effort !== 'disabled' ? Math.max(maxTokens, DEFAULT_WISH_LOOP.dsMaxTokensDisabled) :
        Math.min(Math.max(maxTokens * 2, 1024), 2048);
      const fallback = effort !== 'disabled' || maxTokens < 2048 ? { ...disabled, max_tokens: fallbackTokens } : undefined;
      const instruction = readPrompt(this.home, 'dsSentinel') + (input.terminal ?
        '\nThis Controller turn is complete. Choose AUDIT or WAKE_WISH from the goal, acceptance, final reply and observed work.' : '');
      const body = (packet: string, options: typeof original) => JSON.stringify({
        model: config?.ds_model ?? DEFAULT_DEEPSEEK_MODEL,
        ...options, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: instruction }, { role: 'user', content: packet }],
      });
      const maxBytes = bounded(config?.max_packet_bytes, evaluationPacketBytes, 4096, 65536);
      const pack = (options: typeof original) => inlineAndSpill(input, (value) => body(value, options), maxBytes);
      const packet = pack(original);
      const rawKey = this.key();
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!/^[A-Za-z0-9._~+/-]+=*$/.test(key)) return unavailable('keyless');
      const homeFilter = this.home ? credentialFilter(this.home) : undefined;
      const encodedKey = encodeURIComponent(key);
      const redact = (text: string) => {
        const safe = text.replaceAll(encodedKey, '[redacted]').replaceAll(key, '[redacted]');
        return homeFilter ? homeFilter(safe) : safe;
      };
      const request = async (requestBody: string): Promise<Evaluation | { incomplete: true; length: boolean }> => {
        timeout.throwIfAborted();
        phase = 'connection_failed';
        let response: Response;
        try {
          response = await this.fetcher(endpoint, {
            method: 'POST', redirect: 'error', signal: timeout,
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: requestBody,
          });
        } catch (error) {
          timeout.throwIfAborted();
          return transportFailure(error, key, redact);
        }
        timeout.throwIfAborted();
        if (!response.ok) return httpFailure(response, key, redact);
        phase = 'invalid_json';
        let responseBody: string;
        try {
          responseBody = await response.text();
        } catch (error) {
          timeout.throwIfAborted();
          return transportFailure(error, key, redact, 'invalid_json');
        }
        timeout.throwIfAborted();
        try {
          let payload: unknown;
          try { payload = JSON.parse(responseBody); } catch (error) { throw jsonFailure(error); }
          if (!responseObject(payload)) throw new ResponseFormatError('Expected a JSON response envelope');
          const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
          const content = choice?.message?.content;
          if (choice?.finish_reason !== 'stop' || typeof content !== 'string' || !content.trim()) {
            return { incomplete: true, length: choice?.finish_reason === 'length' };
          }
          const value = parseResponseObject(content);
          const assessment = assessmentOf(value, config, redact);
          if (JSON.stringify(value).includes(key) || JSON.stringify(assessment).includes(key)) return unavailable('credential_leak', 'invalid_json');
          // Circuit diagnostics have their own cap. Ordinary wake reasons still use the assessment budget.
          const diagnostic_reason = assessment.action === 'WAKE_WISH' ? diagnosticText(value.reason, redact) : null;
          return { assessment, ...(diagnostic_reason && diagnostic_reason.length > assessment.reason.length && { diagnostic_reason }) };
        } catch (error) {
          if (!(error instanceof ResponseFormatError)) throw error;
          const message = error.message.includes(key) ? undefined : error.message;
          return unavailable('invalid_json', 'invalid_json', message);
        }
      };
      const withRetries = async () => {
        let formatRetries = wishLoopTunable(config, 'ds_format_retries');
        let retriedTransport = false;
        let retriedServerError = false;
        let retriedIncomplete = false;
        let requestBody = body(packet, original);
        for (;;) {
          const result = await request(requestBody);
          if ('incomplete' in result) {
            if (!fallback || retriedIncomplete || (effort === 'disabled' && !result.length)) return unavailable('incomplete_stop');
            retriedIncomplete = true;
            const fallbackBody = body(packet, fallback);
            requestBody = Buffer.byteLength(fallbackBody) <= maxBytes ? fallbackBody : body(pack(fallback), fallback);
          } else if ('assessment' in result) {
            return result;
          } else if ((result.code === 'connection_failed' || result.code === 'http_429') && !retriedTransport) {
            retriedTransport = true;
            await pause(200, undefined, { signal: timeout });
          } else if (result.code === 'http_5xx' && !retriedServerError) {
            retriedServerError = true;
            await pause(200, undefined, { signal: timeout });
          } else if (result.code === 'invalid_json' && formatRetries > 0) {
            formatRetries--;
          } else {
            return result;
          }
        }
      };
      let onAbort: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(timeout.reason);
        timeout.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([withRetries(), aborted]);
      } finally {
        timeout.removeEventListener('abort', onAbort!);
      }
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
