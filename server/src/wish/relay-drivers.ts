import {
  DEFAULT_LOOPBACK_HOST, DEFAULT_WISH_LOOP, DEFAULT_SIDECAR_PORT, DEFAULT_SIDECAR_URL,
  defaultAntigravityExecutable, resolveObservatoryHome,
} from '../../../shared/defaults.mjs';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess, ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { managedManifestPath, readLocalObject, resolveWebhookSecret } from './webhook-secret.ts';
import { promisify } from 'node:util';
import type { Config } from '../config.ts';
import { sessionId } from './dispatcher.ts';
import { bounded } from './evaluator.ts';
import { credentialFilter } from './handoff.ts';
import { desktopVisibility } from './relay.ts';
import type { RelayDriver, RelayKind, RelayOutcome, RelayPacket } from './relay.ts';
import { diagnosticText, relayErrorDetail, trustedLoopback } from './wake.ts';

const exec = promisify(execFile);
const webhookCodes = new Set([
  'agentapi_authentication', 'agentapi_quota', 'authentication_failed', 'quota', 'authentication', 'unauthorized',
  'agentapi_spawn_failed', 'agentapi_unavailable', 'agentapi_nonzero_exit', 'agentapi_interrupted', 'sidecar_unreachable', 'invalid_signature', 'invalid_session', 'rate_limit', 'insufficient_quota', 'desktop_trust',
  'agentapi_timeout', 'key_delivery_unknown', 'delivery_unknown', 'waiting_input', 'waiting_approval', 'workspace_mismatch', 'event_payload_conflict',
]);
type ClaudeSpawn = (executable: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
type ClaudeCommand = (executable: string, args: string[], options: Parameters<typeof exec>[2]) => Promise<{ stdout: string | Buffer }>;

function claudeEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^CLAUDECODE$|^CLAUDE_CODE_(?:ENTRYPOINT|SESSION_ID)$/i.test(name)));
}

export function relayTimeout(config: Config) {
  const fromEnv = process.env.WISH_RELAY_TIMEOUT_MS;
  return bounded(fromEnv === undefined ? config.wish_relay?.timeout_ms : Number(fromEnv), DEFAULT_WISH_LOOP.relayTimeoutMs, 1, 600_000);
}

/** Include the local task context and the attempt uncertainty in the one-turn input. */
export function relayPrompt(packet: RelayPacket) {
  const { relay, ...context } = packet;
  if (relay.sender === 'user' && !packet.fallback_from) return relay.text;
  const caveat = packet.fallback_from?.may_have_executed ?
    '\nA prior relay attempt may have executed. Inspect the current wish_status and existing actions before issuing or repeating any work.' : '';
  return `${relay.text}${caveat}\n\nWish event context:\n${JSON.stringify(context)}`;
}

export function nativeRelayPrompt(packet: RelayPacket) {
  const caveat = packet.fallback_from?.may_have_executed ?
    ' The earlier attempt may have executed. Check existing actions before repeating work.' : '';
  if (packet.relay.sender === 'user') return caveat ? `${packet.relay.text}\n\n${caveat.trimStart()}` : packet.relay.text;

  const terminal = packet.detail === 'completed' || packet.detail === 'failed' || packet.detail === 'interrupted' ? packet.detail : undefined;
  const message = packet.audit_verdict === 'PASS' ? 'Independent review passed.' :
    packet.audit_verdict === 'FAIL' ? 'Independent review failed.' :
    terminal ? `The previous turn ${terminal}.` : 'The current task needs attention.';
  const evidence = { workspace: packet.workspace, git_head: packet.git_head, context_pointers: packet.context_pointers };
  return `${message}${caveat}\n\nReview the available evidence and determine the next action.\n${JSON.stringify(evidence)}`;
}

function failedClaude(stdout: string, stderr: string, detail?: string): RelayOutcome {
  const diagnostic = stderr + '\n' + stdout.slice(-64 * 1024);
  if (/session.{0,80}(?:is currently running|is already (?:running|active|in use)|busy|has an active turn)|(?:cannot|can't) resume.{0,80}(?:running|active)|background session/i.test(diagnostic)) {
    return { status: 'blocked', reason: 'claude_session_busy', ...(detail && { detail }) };
  }
  const code = /\b(?:401|403|429)\b/.exec(diagnostic)?.[0];
  return { status: 'failed', reason: code ? `http_${code}` :
    /authenticat|unauthorized|sign.?in|log.?in|api.?key|not logged in/i.test(diagnostic) ? 'authentication_failed' : 'claude_nonzero_exit',
    ...(code && { http_status: Number(code) }), ...(detail && { detail }) };
}

function claude(executable: string, timeout: number, launch: ClaudeSpawn, command: ClaudeCommand, home: string): RelayDriver {
  return {
    send: (packet, canSend) => new Promise((resolve) => {
      if (!canSend()) { resolve({ status: 'blocked', reason: 'source_no_longer_current' }); return; }
      if (!executable || /[\x00-\x1f\x7f]/.test(executable)) { resolve({ status: 'failed', reason: 'invalid_claude_executable' }); return; }
      const clean = credentialFilter(home);
      const args = ['-p', '--output-format', 'json'];
      if (packet.target_session_id) args.push('--resume', packet.target_session_id);
      const child = launch(executable, args, { shell: false, cwd: packet.workspace, env: claudeEnv(), windowsHide: true });
      const stdout: Buffer[] = [];
      let stderr = Buffer.alloc(0);
      let timedOut = false;
      let spawnError: Error | undefined;
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]).subarray(-64 * 1024); });
      child.stdin.on('error', () => undefined);
      child.once('error', error => { if (child.pid === undefined) spawnError = error; });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
      // On timeout the owned process must actually close before another attempt starts.
      child.once('close', (code) => {
        clearTimeout(timer);
        const stderrText = stderr.toString('utf8');
        const detail = diagnosticText(stderrText, clean) ?? undefined;
        if (timedOut) { resolve({ status: 'unknown', reason: 'timeout', ...(detail && { detail }) }); return; }
        if (spawnError) { resolve({ status: 'failed', reason: 'claude_spawn_failed', detail: relayErrorDetail(spawnError, clean) }); return; }
        const output = Buffer.concat(stdout).toString('utf8');
        let final;
        try { final = JSON.parse(output); } catch { /* An exit code alone is not a terminal result. */ }
        if (code !== 0 || final?.is_error || final?.subtype && final.subtype !== 'success') {
          resolve(failedClaude(output, stderrText, detail));
          return;
        }
        const id = sessionId(final?.session_id);
        if (final?.type !== 'result' || !id || typeof final.result !== 'string' || packet.target_session_id && id !== packet.target_session_id) {
          resolve({ status: 'unknown', reason: 'claude_terminal_result_unconfirmed', ...(detail && { detail }) });
          return;
        }
        resolve({ status: 'completed', session_id: id, result: final.result, desktop_visibility: 'unknown' });
      });
      child.stdin.end(relayPrompt(packet));
    }),
    async open(peer, canOpen) {
      const options = { cwd: peer.workspace, env: claudeEnv(), windowsHide: true, timeout: Math.min(timeout, 10_000), maxBuffer: 512 * 1024 };
      try {
        const help = String((await command(executable, ['--help'], options)).stdout);
        if (!/^\s+(?:-\w,\s+)?--desktop(?=\s|$)/m.test(help) || !/^\s+(?:-\w,\s+)?--resume(?=\s|\[|$)/m.test(help)) {
          return { status: 'unavailable', reason: 'claude_desktop_resume_unsupported', peer };
        }
      } catch { return { status: 'unavailable', reason: 'claude_cli_help_unavailable', peer }; }
      try {
        const listing = JSON.parse(String((await command(executable, ['agents', '--json'], options)).stdout));
        const rows: unknown = Array.isArray(listing) ? listing : listing?.sessions;
        if (Array.isArray(rows)) {
          const active = rows.find((row) => (row?.sessionId ?? row?.session_id ?? row?.id) === peer.session_id);
          if (active?.status === 'busy' || active?.status === 'waiting' || active?.state === 'working' || active?.state === 'blocked') {
            return { status: 'blocked', reason: active.status === 'waiting' || active.state === 'blocked' ? 'claude_session_waiting' : 'claude_session_busy', peer };
          }
        }
      } catch { /* The optional background inventory does not describe foreground sessions. */ }
      if (!canOpen()) return { status: 'blocked', reason: 'source_no_longer_current', peer };
      try {
        await command(executable, ['--desktop', '--resume', peer.session_id], options);
        return { status: 'opened', peer: { ...peer, desktop_visibility: 'openable' } };
      } catch (error) {
        const reason = failedClaude('', error instanceof Error ? error.message : '');
        return reason.status === 'blocked' ? { status: 'blocked', reason: reason.reason, peer } :
          { status: 'unknown', reason: 'claude_desktop_open_unconfirmed', peer };
      }
    },
  };
}

function existingAbsoluteDirectory(workspace: unknown): workspace is string {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) ||
      (process.platform === 'win32' && path.parse(workspace).root.length === 1)) return false;
  try { return fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory() === true; }
  catch { return false; }
}

async function recoverSidecar(endpoint: string, packet: RelayPacket, manifestPath: string, home: string | undefined, canSend: () => boolean, own?: (child: ChildProcess) => void) {
  const url = trustedLoopback(endpoint);
  const manifest = readLocalObject(manifestPath);
  const env = manifest?.env;
  const script = fileURLToPath(new URL('../../../scripts/antigravity-wish-sidecar.mjs', import.meta.url));
  const trustedNodes = [process.execPath];
  if (process.platform === 'win32' && process.env.ProgramFiles) trustedNodes.push(path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'));
  if (url.protocol !== 'http:' || url.search || url.hostname !== DEFAULT_LOOPBACK_HOST || url.pathname !== '/wish' || url.port !== String(env?.WISH_SIDECAR_PORT ?? DEFAULT_SIDECAR_PORT) ||
      !Array.isArray(manifest?.args) || manifest.args.length !== 1 || manifest.args[0] !== script ||
      typeof manifest.command !== 'string' || !path.isAbsolute(manifest.command) || !trustedNodes.some(node => path.relative(node, manifest.command) === '') || !/^node(?:\.exe)?$/i.test(path.basename(manifest.command)) ||
      !fs.statSync(manifest.command, { throwIfNoEntry: false })?.isFile()) return;
  const workspace = env?.WISH_SIDECAR_WORKSPACE;
  const workspaces = env?.WISH_SIDECAR_WORKSPACES;
  const configuredHome = [home, process.env.OBSERVATORY_HOME, process.env.WISH_SIDECAR_SECRETS_HOME,
    env?.OBSERVATORY_HOME, env?.WISH_SIDECAR_SECRETS_HOME].find(value => typeof value === 'string' && value.trim());
  if ((workspace !== undefined && !existingAbsoluteDirectory(workspace)) ||
      (workspaces !== undefined && (typeof workspaces !== 'string' || !workspaces.split(path.delimiter).every(existingAbsoluteDirectory))) ||
      (workspace === undefined && workspaces === undefined && !configuredHome) ||
      !existingAbsoluteDirectory(packet.workspace)) return;
  const observatoryHome = resolveObservatoryHome(configuredHome);
  const secret = resolveWebhookSecret(observatoryHome, manifestPath);
  const installed = defaultAntigravityExecutable();
  const native = env?.WISH_SIDECAR_AGENTAPI_EXE;
  if (!secret || native && (typeof native !== 'string' || !path.isAbsolute(native) ||
      path.relative(installed, native) !== '' || !fs.lstatSync(native, { throwIfNoEntry: false })?.isFile())) return;
  const allowed = new Set(['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'PROGRAMFILES', 'PATH', 'PATHEXT', 'LANG', 'AGENT_BRIDGE_DEPTH', 'THALIRIS_FOREIGN_CHILD']);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name.toUpperCase())));
  const health = new URL('/health', url);
  const probe = async () => {
    try { return (await fetch(health, { redirect: 'error', signal: AbortSignal.timeout(250) })).status === 200; }
    catch { return false; }
  };
  if (await probe() || !canSend()) return;
  const child = spawn(manifest.command, [script], { windowsHide: true, stdio: 'ignore', shell: false,
    env: { ...inherited, WISH_SIDECAR_PORT: url.port,
      ...(workspace !== undefined && { WISH_SIDECAR_WORKSPACE: workspace }),
      ...(workspaces !== undefined && { WISH_SIDECAR_WORKSPACES: workspaces }),
      WISH_SIDECAR_SECRETS_HOME: observatoryHome, OBSERVATORY_HOME: observatoryHome,
      WISH_SIDECAR_MANIFEST: manifestPath,
      ...(process.env.WISH_WAKE_WEBHOOK_SECRET?.trim() && { WISH_WAKE_WEBHOOK_SECRET: process.env.WISH_WAKE_WEBHOOK_SECRET }),
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(os.homedir(), '.gemini/antigravity/sidecar_data/thaliris-wish-relay/data'),
      ...(process.platform === 'win32' && { WISH_SIDECAR_AGENTAPI_EXE: installed }) } });
  child.on('error', () => {});
  own?.(child);
  child.unref();
  for (let i = 0; i < 20 && canSend() && child.exitCode === null; i++) {
    if (await probe()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function webhook(kind: 'antigravity' | 'dsh', endpoint: string, timeout: number, fetcher: typeof fetch, home?: string, manifest = managedManifestPath(), own?: (child: ChildProcess) => void): RelayDriver {
  return {
    ...(kind === 'antigravity' && { async unlock(request, canSend) {
      const secret = resolveWebhookSecret(home, manifest);
      if (!secret || !canSend()) throw new Error(secret ? 'source_no_longer_current' : 'webhook_secret_missing');
      const body = JSON.stringify({ ...request, action: 'unlock' });
      const signature = createHmac('sha256', secret).update(body).digest('hex');
      const url = new URL('/wish/unlock', trustedLoopback(endpoint));
      const res = await fetcher(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(Math.min(timeout, 3000)),
        headers: { 'Content-Type': 'application/json', 'X-Wish-Event-Id': request.event_id, 'X-Wish-Signature': 'sha256=' + signature } });
      const reply = await res.json() as Record<string, unknown>;
      if (res.status !== 200 || reply.event_id !== request.event_id || reply.status !== 'unlocked' || typeof reply.cleared !== 'boolean') throw new Error('sidecar_unlock_failed');
      return { cleared: reply.cleared };
    } }),
    async receipt(packet, canSend) {
      if (kind !== 'antigravity' || !canSend()) return;
      const secret = resolveWebhookSecret(home, manifest);
      if (!secret) return;
      const hash = createHash('sha256').update(JSON.stringify(packet)).digest('hex');
      const signature = createHmac('sha256', secret).update('GET /wish/receipt\\n' + packet.event_id + '\\n' + hash).digest('hex');
      const url = new URL('/wish/receipt', trustedLoopback(endpoint));
      const res = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(Math.min(timeout, 3000)),
        headers: { 'X-Wish-Event-Id': packet.event_id, 'X-Wish-Payload-SHA256': hash, 'X-Wish-Signature': 'sha256=' + signature } });
      if (![200, 202].includes(res.status)) { await res.body?.cancel(); return; }
      const final = await res.json() as Record<string, unknown>;
      const id = sessionId(final.conversation_id), visibility = desktopVisibility(final.desktop_visibility);
      if (final.event_id !== packet.event_id || (final.status !== 'completed' && final.status !== 'accepted') || !id || !visibility || typeof final.result !== 'string' ||
          (packet.target_session_id && id !== packet.target_session_id && final.replaced_conversation_id !== packet.target_session_id) ||
          id.includes(secret) || final.result.includes(secret)) return;
      return { status: final.status, session_id: id, result: final.result, desktop_visibility: visibility };
    },
    async recover(packet, failure, canSend) {
      if (kind === 'antigravity' && ['webhook_connection_failed', 'sidecar_unreachable'].includes(failure.reason)) await recoverSidecar(endpoint, packet, manifest, home, canSend, own);
    },
    async send(packet, canSend) {
      let url: URL;
      try { url = trustedLoopback(endpoint); }
      catch { return { status: 'failed', reason: 'invalid_loopback_endpoint' }; }
      const secret = resolveWebhookSecret(home, manifest);
      if (!secret) return { status: 'failed', reason: 'webhook_secret_missing' };
      if (!canSend()) return { status: 'blocked', reason: 'source_no_longer_current' };
      const body = JSON.stringify(packet);
      const signature = createHmac('sha256', secret).update(body).digest('hex');
      const signal = AbortSignal.timeout(timeout);
      const clean = (text: string) => text.replaceAll(secret, '[redacted]').replaceAll(signature, '[redacted]');
      try {
        const response = await fetcher(url, {
          method: 'POST', redirect: 'error', signal, body,
          headers: { 'Content-Type': 'application/json', 'X-Wish-Event-Id': packet.event_id, 'X-Wish-Signature': `sha256=${signature}` },
        });
        const final = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
        const correlated = final?.event_id === packet.event_id;
        const reportedCode = final?.code ?? final?.reason;
        const terminal_code = typeof reportedCode === 'string' && webhookCodes.has(reportedCode) ? reportedCode : undefined;
        const blocker = sessionId(final?.blocking_event_id);
        const detail = correlated ? diagnosticText(final?.detail, clean) : null;
        if (kind === 'antigravity' && correlated && response.status === 503 && final?.status === 'unknown' &&
            terminal_code === 'key_delivery_unknown' && blocker && blocker !== packet.event_id) {
          // The Sidecar reserves a native attempt before dispatch. This distinct refusal proves this event never reached AgentAPI.
          return { status: 'failed', reason: terminal_code, http_status: 503, terminal_code,
            blocking_event_id: blocker, ...(detail && { detail }) };
        }
        if (correlated && final?.status === 'blocked') {
          const reason = terminal_code && ['waiting_approval', 'waiting_input', 'desktop_trust'].includes(terminal_code) ? terminal_code : 'peer_requires_human';
          return { status: 'blocked', reason, http_status: response.status, ...(terminal_code && { terminal_code }), ...(detail && { detail }) };
        }
        if (correlated && (final?.status === 'failed' || final?.status === 'unknown')) {
          const reason = terminal_code ?? ([401, 403, 429].includes(response.status) ? `http_${response.status}` :
            final.status === 'failed' ? 'peer_terminal_failure' : 'peer_terminal_result_unconfirmed');
          return { status: final.status, reason, http_status: response.status, ...(terminal_code && { terminal_code }), ...(detail && { detail }) };
        }
        if ([400, 401, 403, 404, 405, 413, 415, 422, 429].includes(response.status)) {
          return { status: 'failed', reason: `http_${response.status}`, http_status: response.status };
        }
        const id = sessionId(final?.session_id ?? final?.conversation_id);
        const visibility = desktopVisibility(final?.desktop_visibility);
        const replaced = kind === 'antigravity' && packet.target_session_id !== undefined &&
          final?.replaced_conversation_id === packet.target_session_id && final.conversation_id === id;
        if (![200, 202].includes(response.status) || !correlated || (final?.status !== 'completed' && !(kind === 'antigravity' && final?.status === 'accepted' && sessionId(final.conversation_id))) || !id || !visibility || typeof final.result !== 'string' ||
            (kind === 'antigravity' && final.conversation_id !== undefined && final.conversation_id !== id) ||
            (packet.target_session_id && id !== packet.target_session_id && !replaced)) {
          return { status: 'unknown', reason: signal.aborted ? 'timeout' : 'webhook_terminal_result_unconfirmed', http_status: response.status };
        }
        if (id.includes(secret) || final.result.includes(secret)) return { status: 'unknown', reason: 'credential_in_peer_result' };
        return { status: final.status, session_id: id, result: final.result, desktop_visibility: visibility };
      } catch (error) {
        const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
        return { status: cause?.code === 'ECONNREFUSED' ? 'failed' : 'unknown', reason: signal.aborted ? 'timeout' : 'webhook_connection_failed',
          detail: relayErrorDetail(error, clean) };
      }
    },
    ...(kind === 'antigravity' && { async open(peer, canOpen) {
      if (!canOpen()) return { status: 'blocked', reason: 'source_no_longer_current', peer };
      return { status: 'handoff', conversation_id: peer.session_id, peer };
    } }),
  };
}

export function configuredRelayDriver(config: Config, kind: Exclude<RelayKind, 'codex-desktop'>,
  adapters?: { home?: string; sidecarManifestPath?: string; ownSidecar?: (child: ChildProcess) => void; fetch?: typeof fetch; spawnClaude?: ClaudeSpawn; commandClaude?: ClaudeCommand }): RelayDriver | undefined {
  const timeout = relayTimeout(config);
  if (kind === 'claude-code') return claude(process.env.WISH_RELAY_CLAUDE_EXECUTABLE ?? config.wish_relay?.claude_executable ?? config.claudeCommand[0], timeout,
    adapters?.spawnClaude ?? spawn, adapters?.commandClaude ?? exec, adapters?.home ?? resolveObservatoryHome());
  const legacy = config.wish_loop?.wake?.targets?.[kind];
  const url = (kind === 'antigravity' ? process.env.WISH_RELAY_ANTIGRAVITY_URL ?? config.wish_relay?.antigravity_url :
    process.env.WISH_RELAY_DSH_URL ?? config.wish_relay?.dsh_url) ?? (legacy?.mode === 'webhook' ? legacy.url : undefined) ??
    (kind === 'antigravity' ? DEFAULT_SIDECAR_URL : undefined);
  return url === undefined ? undefined : webhook(kind, url, timeout, adapters?.fetch ?? fetch, adapters?.home, adapters?.sidecarManifestPath, adapters?.ownSidecar);
}
