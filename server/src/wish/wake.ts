import { DEFAULT_LOOPBACK_HOST, DEFAULT_WISH_LOOP } from '../../../shared/defaults.mjs';
import { redactDiagnosticQuery } from '../../../shared/diagnostic-query.ts';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import type { Assessment } from './evaluator.ts';
import { bounded } from './evaluator.ts';
import type { TrajectoryRollup } from './trajectory.ts';
import { pathIdentity } from './workspace.ts';
import { callerDirectory, clientKind, sessionId } from './dispatcher.ts';
import type { ClientKind, LastDispatcher } from './dispatcher.ts';

import { resolveWebhookSecret } from './webhook-secret.ts';

export const wakeTypes = ['WAKE_WISH', 'audit_pass', 'circuit_open', 'waiting_input', 'waiting_approval', 'desktop_trust', 'authentication', 'loop_error', 'stale_audit'] as const;
export type WakeType = typeof wakeTypes[number];
export type WakeTarget = {
  mode: 'command'; executable?: string; command?: string; resume_argv?: string[]; new_argv?: string[]; timeout_ms?: number;
} | { mode: 'webhook'; url: string; timeout_ms?: number } | { mode: 'gui' };
export type WakeConfig = {
  mode?: 'notify_only' | 'webhook' | 'command' | 'last_dispatcher' | 'relay';
  events?: ('WAKE_WISH' | 'audit_pass' | 'circuit_open')[];
  timeout_ms?: number;
  url?: string;
  argv?: string[];
  targets?: Partial<Record<ClientKind, WakeTarget>>;
  fallback_order?: (ClientKind | 'notify_only')[];
};
export interface WakePacket {
  event_id: string;
  ts?: string;
  type: WakeType;
  workspace: string;
  session: string;
  wish_session_key: string;
  thread_id: string;
  turn_id: string | null;
  git_head: string | null;
  ds_assessment: Assessment | null;
  audit_verdict: 'PASS' | 'FAIL' | null;
  last_3_messages: string[];
  context_pointers: string[];
  rework_count: number;
  wake_count: number;
  trajectory_rollup?: TrajectoryRollup;
  memento_draft?: { tried_strategies: string[]; failed_paths: string[]; current_baseline: string[]; common_cause: string };
  detail?: string;
  report?: string;
  last_dispatcher?: LastDispatcher;
  wake_target?: { client_kind: ClientKind; session_mode: 'resume' | 'new' };
  caller_session_id?: string;
  caller_cwd?: string;
  fallback_from?: { client_kind: ClientKind; reason: string };
}

export function wishSessionKey(workspace: string, session: string) {
  return createHash('sha256').update(JSON.stringify([pathIdentity(path.resolve(workspace)), session])).digest('hex');
}

type TransportResult = { result: 'delivered' | 'failed' | 'timeout'; reason?: string; detail?: string; exit_code?: number | null; http_status?: number };
type Attempt = Omit<TransportResult, 'result'> & {
  client_kind?: ClientKind;
  mode: 'command' | 'webhook' | 'gui' | 'notify_only' | 'unconfigured';
  session_mode?: 'resume' | 'new';
  terminal_code?: string;
  result: TransportResult['result'] | 'sending' | 'skipped' | 'notified';
  started_at: string;
  finished_at?: string;
};
export type Delivery = { mode: 'notify_only' | 'webhook' | 'command' | 'last_dispatcher' | 'relay'; result: TransportResult['result'] | 'notified' | 'sending'; exit_code?: number | null; attempts?: Attempt[]; relay_status?: 'accepted' | 'completed' | 'failed' | 'blocked' | 'unknown' };
export interface WakeRecord { packet: WakePacket; ts?: string; delivery?: Delivery; desktop_ack_at?: string }
export function isDispatcherWake(type: WakeType) {
  return type === 'WAKE_WISH' || type === 'audit_pass';
}
function hasRelayNotification(delivery: Delivery) {
  return delivery.mode === 'relay' && delivery.attempts?.some(attempt => attempt.mode === 'notify_only' && attempt.result === 'notified') === true;
}
export function requiresDesktopAck(record: WakeRecord) {
  const delivery = record.delivery;
  return record.packet.type === 'WAKE_WISH' && !!delivery && (delivery.mode === 'notify_only' && !!delivery.attempts?.length ||
    hasRelayNotification(delivery));
}
type RoutingHooks = { progress(delivery: Delivery): void; canRoute(): boolean; relay?(): Promise<Delivery> };

const unsafeDiagnosticCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;
const unsafePointerCharacters = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const diagnosticPointerLimit = 4096;

export function redactDiagnosticText(text: string, clean = (value: string) => value): string {
  const sanitized = clean(text)
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, '[redacted]')
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)[^/\s@?#]+@/gi, '$1[redacted]@');
  return redactDiagnosticQuery(sanitized)
    .replace(/\b((?:Bearer|Basic)\s+)(?:\[redacted\]|[^\s,;"'()}\]]+)/gi, '$1[redacted]')
    .replace(/(?<![\w./\\-])(["']?(?:[\w.-]*(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|password|passwd|authorization|credential|secret|token|signature)|(?:set[-_])?cookie)["']?\s*[:=]\s*)(?:\[redacted\]|(?:Bearer|Basic)\s+\[redacted\]|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;}&\]]+)/gi, '$1[redacted]')
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|xox[bpars]-[\w-]{8,}|AKIA[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)(?![\w-])/g, '[redacted]')
    .replace(unsafeDiagnosticCharacters, ' ')
    .toWellFormed();
}

export function diagnosticText(value: unknown, clean?: (text: string) => string) {
  if (typeof value !== 'string') return null;
  const text = redactDiagnosticText(value, clean).trim();
  return text ? text.slice(0, DEFAULT_WISH_LOOP.diagnosticBodyLimit).toWellFormed() : null;
}

export function diagnosticPointer(value: unknown, clean?: (text: string) => string) {
  if (typeof value !== 'string' || value.length > diagnosticPointerLimit || unsafePointerCharacters.test(value)) return null;
  const pointer = redactDiagnosticText(value, clean).trim();
  if (!pointer || pointer.length > diagnosticPointerLimit || /^(?:javascript|vbscript|data):/i.test(pointer)) return null;
  return pointer;
}

export function relayErrorDetail(error: unknown, clean?: (text: string) => string) {
  if (!(error instanceof Error)) return diagnosticText(error, clean) ?? undefined;
  const cause = error.cause instanceof Error ? error.cause as NodeJS.ErrnoException : undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return diagnosticText([...new Set([error.message, code, cause?.message, cause?.code].filter(Boolean))].join(' · '), clean) ?? undefined;
}

const guiClients = new Set<ClientKind>(['claude-desktop', 'codex-desktop', 'antigravity']);
const validArgument = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value);

function wishSessionUuid(packet: WakePacket) {
  if (!/^[a-f0-9]{64}$/.test(packet.wish_session_key)) return;
  const hash = createHash('sha256').update(JSON.stringify([packet.wish_session_key, packet.event_id, packet.wake_target?.client_kind])).digest('hex');
  const variant = (8 | Number.parseInt(hash[16], 16) % 4).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function commandArgv(target: Extract<WakeTarget, { mode: 'command' }>, packet: WakePacket) {
  const command = target.executable ?? target.command;
  const cwd = callerDirectory(packet.workspace);
  if (!callerDirectory(command) || !cwd || (target.executable != null && target.command != null && target.executable !== target.command)) return;
  const resume = packet.wake_target?.session_mode === 'resume';
  const template = resume ? target.resume_argv : target.new_argv;
  if (!Array.isArray(template) || !template.every(validArgument) || (resume ? !template.includes('{{session_id}}') :
    !template.includes('{{wish_session_key}}') && !template.includes('{{wish_session_uuid}}'))) return;
  const values = new Map([
    ['{{session_id}}', resume ? sessionId(packet.caller_session_id) : undefined],
    ['{{workspace}}', cwd],
    ['{{wish_session_key}}', /^[a-f0-9]{64}$/.test(packet.wish_session_key) ? packet.wish_session_key : undefined],
    ['{{wish_session_uuid}}', wishSessionUuid(packet)],
  ]);
  const argv = [command!];
  for (const arg of template) {
    if (!arg.includes('{{') && !arg.includes('}}')) { argv.push(arg); continue; }
    const value = values.get(arg);
    if (!value) return;
    argv.push(value);
  }
  return { argv, cwd };
}

export function trustedLoopback(value: string) {
  const url = new URL(value);
  const host = /^https?:\/\/([^:/?#]+|\[::1\])(?::[0-9]+)?(?:[/?#]|$)/i.exec(value)?.[1];
  if (host !== url.hostname || ![DEFAULT_LOOPBACK_HOST, '[::1]'].includes(url.hostname) ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('Wake webhook requires a numeric loopback endpoint');
  return url;
}

export class WishWake {
  private config: WakeConfig | undefined;
  private notify: (packet: WakePacket) => void;
  private fetcher: typeof fetch;
  private secret: () => string | undefined;
  constructor(config: WakeConfig | undefined, notify: (packet: WakePacket) => void,
    fetcher: typeof fetch = fetch, secret = () => resolveWebhookSecret()) {
    this.config = config;
    this.notify = notify;
    this.fetcher = fetcher;
    this.secret = secret;
  }

  updateConfig(config: WakeConfig | undefined) { this.config = config; }

  async deliver(packet: WakePacket, forceNotify = false, routing?: RoutingHooks): Promise<Delivery> {
    const mode = this.config?.mode ?? 'last_dispatcher';
    const allowed = ['WAKE_WISH', ...(this.config?.events ?? []).filter((type) => type === 'circuit_open')];
    if (!wakeTypes.includes(packet.type)) return { mode: 'notify_only', result: 'failed' };
    const dispatch = !forceNotify && isDispatcherWake(packet.type);
    if (dispatch && (mode === 'relay' || mode === 'last_dispatcher') && routing?.relay) {
      routing.progress({ mode: 'relay', result: 'sending' });
      let delivery: Delivery;
      try { delivery = await routing.relay(); }
      catch (error) {
        const now = new Date().toISOString();
        const secret = this.secret();
        const detail = relayErrorDetail(error, secret ? text => text.replaceAll(secret, '[redacted]') : undefined);
        delivery = { mode: 'relay', result: 'failed', relay_status: 'unknown', attempts: [{
          mode: 'notify_only', result: 'notified', reason: 'relay_outcome_unknown', ...(detail && { detail }), started_at: now, finished_at: now,
        }] };
      }
      routing.progress(delivery);
      if (delivery.result === 'notified' || hasRelayNotification(delivery)) this.notify(packet);
      return delivery;
    }
    if (dispatch && this.config?.mode === 'last_dispatcher') return this.route(packet, routing);
    if (forceNotify || !allowed.includes(packet.type) || (mode !== 'webhook' && mode !== 'command')) {
      this.notify(packet);
      return { mode: 'notify_only', result: 'notified' };
    }
    let result: Delivery;
    try {
      const body = JSON.stringify(packet);
      const ms = bounded(this.config?.timeout_ms, DEFAULT_WISH_LOOP.wakeTimeoutMs, 1, 30000);
      if (mode === 'command') {
        const argv = this.config?.argv;
        if (!Array.isArray(argv) || !argv.length || !argv.every((arg) => typeof arg === 'string' && !arg.includes('\0')) || !path.isAbsolute(argv[0])) throw new Error('Invalid wake command');
        const { result: state, exit_code } = await this.command(argv, body, ms);
        result = { mode, result: state, ...(exit_code !== undefined && { exit_code }) };
      } else result = { mode, result: (await this.webhook(this.config?.url ?? '', packet.event_id, body, ms)).result };
    } catch {
      result = { mode, result: 'failed' };
    }
    if (result.result !== 'delivered') this.notify(packet);
    return result;
  }

  private async route(packet: WakePacket, hooks?: RoutingHooks): Promise<Delivery> {
    const attempts: Attempt[] = [];
    const primary = clientKind(packet.last_dispatcher?.client_kind);
    const fallback = Array.isArray(this.config?.fallback_order) ? this.config.fallback_order : [];
    const order = new Set((primary ? [primary, ...fallback] : fallback).map(clientKind));
    const targets = this.config?.targets;
    let fallback_from: WakePacket['fallback_from'];
    let stopped = false;
    const progress = (attempt: Attempt) => hooks?.progress({ mode: 'last_dispatcher', result: 'sending', attempts: [...attempts, attempt] });
    for (const kind of order) {
      if (!kind || kind === 'unknown') continue;
      if (hooks && !hooks.canRoute()) { stopped = true; break; }
      const target = targets && Object.hasOwn(targets, kind) ? targets[kind] : undefined;
      if (!target && kind !== primary) continue;
      const started_at = new Date().toISOString();
      let outcome: Omit<Attempt, 'started_at' | 'finished_at'>;
      if (guiClients.has(kind) || target?.mode === 'gui' || kind === 'dsh' && target?.mode !== 'webhook') {
        outcome = { client_kind: kind, mode: 'gui', result: 'skipped', reason: 'gui_client_no_headless_resume' };
      } else if (target?.mode !== 'command' && target?.mode !== 'webhook') {
        outcome = { client_kind: kind, mode: 'unconfigured', result: 'skipped', reason: 'target_not_configured' };
      } else {
        // Keep the selected source in the local record. Other hosts receive only their own route.
        const { last_dispatcher, caller_session_id: _sessionId, caller_cwd: _cwd, fallback_from: _fallback, ...payload } = packet;
        const caller_session_id = kind === primary ? sessionId(last_dispatcher?.caller_session_id) : undefined;
        const caller_cwd = kind === primary ? callerDirectory(last_dispatcher?.caller_cwd) : undefined;
        const session_mode = caller_session_id ? 'resume' : 'new';
        const routed: WakePacket = { ...payload, wake_target: { client_kind: kind, session_mode },
          ...(caller_session_id && { caller_session_id }), ...(caller_cwd && { caller_cwd }), ...(fallback_from && { fallback_from }) };
        const route = { client_kind: kind, mode: target.mode, session_mode } as const;
        progress({ ...route, started_at, result: 'sending' });
        outcome = { ...route, ...await this.attempt(target, routed) };
      }
      const attempt = { ...outcome, started_at, finished_at: new Date().toISOString() };
      attempts.push(attempt);
      if (attempt.result === 'delivered') return { mode: attempt.mode as 'command' | 'webhook', result: 'delivered', attempts };
      fallback_from = { client_kind: kind, reason: attempt.reason ?? 'delivery_failed' };
    }
    const reason = stopped ? 'routing_stopped' : attempts.length ? 'no_target_delivered' : 'no_routable_target';
    const now = new Date().toISOString();
    attempts.push({ mode: 'notify_only', result: 'notified', reason, started_at: now, finished_at: now });
    const delivery: Delivery = { mode: 'notify_only', result: 'notified', attempts };
    hooks?.progress(delivery);
    this.notify(packet);
    return delivery;
  }

  private async attempt(target: Extract<WakeTarget, { mode: 'command' | 'webhook' }>, packet: WakePacket): Promise<TransportResult> {
    const ms = bounded(target.timeout_ms ?? this.config?.timeout_ms, DEFAULT_WISH_LOOP.wakeTimeoutMs, 1, 30000);
    const body = JSON.stringify(packet);
    try {
      if (target.mode === 'webhook') return await this.webhook(target.url, packet.event_id, body, ms);
      const command = commandArgv(target, packet);
      if (!command) return { result: 'failed', reason: 'invalid_command_template' };
      return await this.command(command.argv, body, ms, command.cwd);
    } catch {
      return { result: 'failed', reason: 'invalid_target' };
    }
  }

  private async webhook(endpoint: string, eventId: string, body: string, timeout: number): Promise<TransportResult> {
    const url = trustedLoopback(endpoint);
    const secret = this.secret();
    if (!secret) return { result: 'failed', reason: 'webhook_secret_missing' };
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await this.fetcher(url, {
        method: 'POST', redirect: 'error', signal, body,
        headers: { 'Content-Type': 'application/json', 'X-Wish-Event-Id': eventId, 'X-Wish-Signature': `sha256=${signature}` },
      });
      void response.body?.cancel().catch(() => undefined);
      if (response.ok) return { result: 'delivered', http_status: response.status };
      return { result: 'failed', reason: `http_${response.status}`, http_status: response.status };
    } catch {
      return signal.aborted ? { result: 'timeout', reason: 'timeout' } : { result: 'failed', reason: 'webhook_connection_failed' };
    }
  }

  private command(argv: string[], body: string, timeout: number, cwd?: string): Promise<TransportResult> {
    const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].map((name) => [name, process.env[name]]));
    return new Promise((resolve) => {
      const child = spawn(argv[0], argv.slice(1), { shell: false, windowsHide: true, stdio: ['pipe', 'ignore', cwd ? 'pipe' : 'ignore'], cwd, env });
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4096); });
      const done = (outcome: TransportResult) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => { child.kill('SIGKILL'); done({ result: 'timeout', reason: 'timeout' }); }, timeout);
      child.once('error', () => done({ result: 'failed', reason: 'command_spawn_failed' }));
      child.once('close', (code) => {
        if (code === 0) { done({ result: 'delivered', exit_code: code }); return; }
        const reason = /\b(?:401|403|429)\b/.exec(stderr)?.[0];
        done({ result: 'failed', exit_code: code, reason: reason ? `http_${reason}` :
          /authenticat|unauthorized|sign.?in|log.?in|api.?key/i.test(stderr) ? 'authentication_failed' : 'command_nonzero_exit' });
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(body + '\n');
    });
  }
}
