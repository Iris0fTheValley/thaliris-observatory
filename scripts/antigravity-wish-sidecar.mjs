import {
  DEFAULT_ANTIGRAVITY_EXE_SEGMENTS, DEFAULT_LOOPBACK_HOST, DEFAULT_WISH_LOOP, DEFAULT_SIDECAR_PORT,
  resolveObservatoryHome,
} from '../shared/defaults.mjs';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { resolveWebhookSecret } from '../server/src/wish/webhook-secret.ts';
import { digestPrompt, stopDirectory } from './antigravity-wish-stop.mjs';

const executableName = DEFAULT_ANTIGRAVITY_EXE_SEGMENTS.at(-1);
const nativeTimeoutMs = 120_000;
const maxBodyBytes = 1024 * 1024;
const maxNativeOutputBytes = 16 * 1024 * 1024;
const safeId = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id);

function workspaceIdentity(workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) ||
      (process.platform === 'win32' && path.parse(workspace).root.length === 1)) return;
  try {
    const actual = realpathSync.native(workspace);
    if (statSync(actual).isDirectory()) return process.platform === 'win32' ? actual.toLowerCase() : actual;
  } catch { /* An unresolvable workspace cannot use this Sidecar. */ }
}

function readWorkspaceRegistry(file) {
  try {
    if (!lstatSync(file).isFile()) return;
    const registry = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (registry && typeof registry === 'object' && !Array.isArray(registry)) return registry;
  } catch { /* An unreadable registry grants no workspace access. */ }
}

class NativeFailure extends Error {
  constructor(code, httpStatus = 502, relayStatus = 'failed', conversationId) {
    super(code);
    this.httpStatus = httpStatus;
    this.relayStatus = relayStatus;
    this.conversationId = conversationId;
  }
}

function openState(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filename = path.join(dataDir, 'wish-relay.sqlite');
  closeSync(openSync(filename, 'a', 0o600));
  const db = new DatabaseSync(filename, { timeout: 5000 });
  db.exec(`
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, http_status INTEGER, response TEXT
    );
    CREATE TABLE IF NOT EXISTS conversations (
      wish_key TEXT PRIMARY KEY, id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accepted_stops (
      nonce TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, id TEXT NOT NULL, prompt_hash TEXT NOT NULL, receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS native_attempts (
      wish_key TEXT PRIMARY KEY, event_id TEXT NOT NULL, nonce TEXT NOT NULL, id TEXT, invalid_id TEXT
    );
  `);
  // An old in-flight attempt has no reliable creation time. It is eligible for expiry on the next dispatch.
  transact(() => {
    const columns = new Set(db.prepare('PRAGMA table_info(native_attempts)').all().map(row => row.name));
    if (!columns.has('created_at')) db.exec('ALTER TABLE native_attempts ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('turn_id')) db.exec('ALTER TABLE native_attempts ADD COLUMN turn_id TEXT');
  });
  const getEvent = db.prepare('SELECT payload_hash, http_status, response FROM events WHERE id = ?');
  const reserveEvent = db.prepare('INSERT INTO events (id, payload_hash, http_status, response) VALUES (?, ?, ?, ?)');
  const finishEvent = db.prepare('UPDATE events SET http_status = ?, response = ? WHERE id = ?');
  const getAttempt = db.prepare('SELECT event_id, nonce, id, invalid_id, created_at, turn_id FROM native_attempts WHERE wish_key = ?');
  const findAttempt = db.prepare('SELECT wish_key FROM native_attempts WHERE event_id = ?');
  const insertAttempt = db.prepare('INSERT INTO native_attempts (wish_key, event_id, nonce, id, created_at, turn_id) VALUES (?, ?, ?, ?, ?, ?)');
  const updateAttempt = db.prepare('UPDATE native_attempts SET nonce = ?, id = NULL, invalid_id = ? WHERE wish_key = ? AND event_id = ?');
  const deleteAttempt = db.prepare('DELETE FROM native_attempts WHERE wish_key = ? AND event_id = ?');
  const forgetRefusal = db.prepare('DELETE FROM events WHERE id = ? AND payload_hash = ?');
  const rememberStop = db.prepare('INSERT INTO accepted_stops(nonce,event_id,id,prompt_hash,receipt) VALUES(?,?,?,?,?)');
  const getSupplement = db.prepare('SELECT receipt FROM accepted_stops WHERE event_id = ?');
  const getConversation = db.prepare('SELECT id FROM conversations WHERE wish_key = ?');
  const setConversation = db.prepare(`INSERT INTO conversations (wish_key, id) VALUES (?, ?)
    ON CONFLICT (wish_key) DO UPDATE SET id = excluded.id`);
  const deleteConversation = db.prepare('DELETE FROM conversations WHERE wish_key = ? AND id = ?');

  function transact(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    supplement: (id) => JSON.parse(getSupplement.get(id)?.receipt ?? 'null'),
    getEvent: (id) => getEvent.get(id),
    attemptKey: (eventId) => findAttempt.get(eventId)?.wish_key,
    getAttempt: (key) => getAttempt.get(key),
    getConversation: (key) => getConversation.get(key)?.id,
    unsent(eventId, hash, outcome) { reserveEvent.run(eventId, hash, outcome.status, JSON.stringify(outcome.body)); },
    unlock(key, expected) {
      return transact(() => {
        const attempt = getAttempt.get(key);
        if (!attempt || (expected && expected !== attempt.event_id)) return;
        deleteAttempt.run(key, attempt.event_id);
        return attempt;
      });
    },
    reserve(key, eventId, hash, attempt, turnId, refused) {
      return transact(() => {
        const prior = getEvent.get(eventId);
        if (prior && (prior.payload_hash !== hash || !refusedBeforeDispatch(prior))) return { prior };
        const locked = getAttempt.get(key);
        if (locked) {
          const outcome = refused(locked, eventId);
          const body = JSON.stringify(outcome.body);
          if (prior) finishEvent.run(outcome.status, body, eventId);
          else reserveEvent.run(eventId, hash, outcome.status, body);
          return { outcome };
        }
        if (prior) forgetRefusal.run(eventId, hash);
        reserveEvent.run(eventId, hash, null, null);
        insertAttempt.run(key, eventId, attempt.nonce, attempt.id ?? null, Date.now(), turnId ?? null);
        return {};
      });
    },
    replace(key, eventId, attempt) { return updateAttempt.run(attempt.nonce, attempt.invalid_id, key, eventId).changes === 1; },
    finish(key, eventId, outcome, { invalid_id: invalidId, nonce }, knownId, release, stopHash, proof) {
      return transact(() => {
        if (getAttempt.get(key)?.event_id !== eventId) return false;
        if (invalidId) deleteConversation.run(key, invalidId);
        if (knownId) setConversation.run(key, knownId);
        if (stopHash) rememberStop.run(nonce, eventId, knownId, stopHash, proof ? JSON.stringify(proof) : null);
        if (release) deleteAttempt.run(key, eventId);
        finishEvent.run(outcome.status, JSON.stringify(outcome.body), eventId);
        return true;
      });
    },
    close: () => db.close(),
  };
}

function refusedBeforeDispatch(prior) {
  return prior.http_status === 503 && JSON.parse(prior.response)?.code === 'key_delivery_unknown';
}

function failure(status, code, eventId, relayStatus = 'failed') {
  return { status, body: { ...(eventId && { event_id: eventId }), status: relayStatus, code } };
}

function respond(response, { status, body }) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function singleHeader(request, name) {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

async function readPacket(request, secret, isWorkspaceAllowed, unlock, implicitUnlockWorkspace) {
  const signature = singleHeader(request, 'x-wish-signature');
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) {
    request.resume();
    return failure(401, 'invalid_signature');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      return failure(413, 'body_too_large');
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, size);
  const expected = createHmac('sha256', secret).update(body).digest();
  if (!timingSafeEqual(Buffer.from(signature.slice(7), 'hex'), expected)) return failure(401, 'invalid_signature');

  let packet;
  try {
    packet = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return failure(400, 'invalid_json');
  }
  if (unlock) {
    if (!packet || Object.keys(packet).some(field => !['action', 'event_id', 'workspace', 'wish_session_key', 'blocking_event_id'].includes(field)) ||
        (packet.action !== undefined && packet.action !== 'unlock') || typeof packet.wish_session_key !== 'string' ||
        !/^[a-f0-9]{64}$/.test(packet.wish_session_key) || (packet.blocking_event_id !== undefined && !safeId(packet.blocking_event_id))) {
      return failure(400, 'invalid_unlock');
    }
    const workspace = packet.workspace === undefined ? implicitUnlockWorkspace : packet.workspace;
    if (!isWorkspaceAllowed(workspace)) return failure(403, 'workspace_mismatch', safeId(packet.event_id) ? packet.event_id : undefined);
    if (packet.event_id === undefined && singleHeader(request, 'x-wish-event-id') === undefined) return { packet };
  }
  if (!safeId(packet?.event_id) || singleHeader(request, 'x-wish-event-id') !== packet.event_id) {
    return failure(400, 'event_id_mismatch');
  }
  if (unlock) return { packet };
  if (packet.action !== undefined || (packet.turn_id != null && !safeId(packet.turn_id)) || typeof packet.wish_session_key !== 'string' || !/^[a-f0-9]{64}$/.test(packet.wish_session_key) ||
      (packet.wake_target !== undefined && packet.wake_target?.client_kind !== 'antigravity') ||
      (packet.caller_session_id !== undefined && !safeId(packet.caller_session_id)) ||
      (packet.target_session_id !== undefined && !safeId(packet.target_session_id)) ||
      !['user', 'system'].includes(packet.relay?.sender) ||
      typeof packet.relay?.text !== 'string' || !packet.relay.text.trim()) {
    return failure(400, 'invalid_packet', packet.event_id);
  }
  if (!isWorkspaceAllowed(packet.workspace)) return failure(403, 'workspace_mismatch', packet.event_id);
  return { packet, hash: createHash('sha256').update(body).digest('hex') };
}

function relayPrompt(packet) {
  const caution = packet.fallback_from?.may_have_executed
    ? 'A prior relay attempt may have executed. Inspect wish_status and existing actions before repeating work.\n'
    : '';
  return caution + JSON.stringify({
    event_id: packet.event_id,
    type: packet.type,
    workspace: packet.workspace,
    session: packet.session,
    wish_session_key: packet.wish_session_key,
    git_head: packet.git_head,
    audit_verdict: packet.audit_verdict,
    ds_assessment: packet.ds_assessment,
    last_3_messages: packet.last_3_messages,
    context_pointers: packet.context_pointers,
    trajectory_rollup: packet.trajectory_rollup,
    memento_draft: packet.memento_draft,
    fallback_from: packet.fallback_from,
    detail: packet.detail,
    relay: packet.relay,
  });
}

function runAgentApi(executable, args, env, signal) {
  if (signal.aborted) throw new NativeFailure('agentapi_deadline_before_dispatch', 504);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, { env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      reject(new NativeFailure('agentapi_spawn_failed'));
      return;
    }
    const stdout = [];
    let outputSize = 0;
    let stderr = Buffer.alloc(0);
    let spawnError;
    const onAbort = () => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    };
    child.stdout.on('data', (chunk) => {
      outputSize += chunk.length;
      if (outputSize <= maxNativeOutputBytes) stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-64 * 1024);
    });
    child.once('error', (error) => { spawnError = error; });
    child.once('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) reject(new NativeFailure('agentapi_timeout', 504, 'unknown'));
      else if (spawnError && child.pid === undefined) {
        reject(new NativeFailure(spawnError.code === 'ENOENT' ? 'agentapi_unavailable' : 'agentapi_spawn_failed'));
      } else if (outputSize > maxNativeOutputBytes) reject(new NativeFailure('agentapi_output_limit', 502, 'unknown'));
      else resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: stderr.toString('utf8') });
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function explicitDiagnostic(diagnostic, id) {
  for (const line of diagnostic.split(/\r?\n/)) {
    const reason = diagnosticLine(line.trim(), id);
    if (reason) return reason;
  }
}

function diagnosticLine(text, id) {
  if (id && /^(?:error:\s*)?(?:conversation (?:was )?not found|invalid conversation(?: id)?)[.!]?$/i.test(text)) return 'invalid_session';
  const wait = /^(?:error:\s*)?waiting for (?:human )?(approval|input)[.!]?$/i.exec(text)?.[1];
  if (wait) return 'waiting_' + wait.toLowerCase();
  if (/^(?:error:\s*)?(?:quota exhausted|insufficient_quota|rate limit(?: exceeded)?|(?:http\s+)?429(?: too many requests)?)[.!]?$/i.test(text)) return 'agentapi_quota';
  if (/^(?:error:\s*)?(?:unauthorized|unauthenticated|authentication failed|(?:http\s+)?(?:401|403))[.!]?$/i.test(text)) return 'agentapi_authentication';
  if (/^(?:error|fatal|failed)\s*[:!]\s*\S/im.test(text)) return 'agentapi_error';
}

function diagnosticFailure(reason, exitZero) {
  if (reason === 'waiting_approval' || reason === 'waiting_input') return new NativeFailure(reason, 423, 'blocked');
  // A contradictory success exit does not authorize replacing the conversation or redispatching a possibly accepted message.
  if (exitZero) return new NativeFailure(reason === 'invalid_session' ? 'agentapi_invalid_session_unconfirmed' : reason, 502, 'unknown');
  return new NativeFailure(reason, 502, ['agentapi_quota', 'invalid_session'].includes(reason) ? 'failed' : 'unknown');
}

function classifyFailure({ code, stderr }, id) {
  if (code === null) return new NativeFailure('agentapi_interrupted', 502, 'unknown');
  const reason = explicitDiagnostic(stderr, id);
  if (reason && reason !== 'agentapi_error') return diagnosticFailure(reason, false);
  if (/\b(?:unauthorized|unauthenticated|authentication failed|401|403)\b/i.test(stderr)) return diagnosticFailure('agentapi_authentication', false);
  return new NativeFailure('agentapi_nonzero_exit', 502, 'unknown');
}

function stopFiles(dataDir, nonce) {
  const root = path.join(dataDir, stopDirectory);
  return { root, reservation: path.join(root, `${nonce}.request.json`), receipt: path.join(root, `${nonce}.stop.json`) };
}

function stopReceipt(dataDir, attempt) {
  try {
    const { receipt } = stopFiles(dataDir, attempt.nonce);
    const proof = JSON.parse(readFileSync(receipt, 'utf8'));
    if (!safeId(proof.id) || (attempt.id && attempt.id !== proof.id)) return;
    if (proof.status === 'completed' && typeof proof.result === 'string' && proof.result.trim()) return proof;
    if (proof.status === 'unknown' && proof.code === 'agentapi_terminal_result_unconfirmed') return proof;
    if (proof.status === 'failed' && ['agentapi_error', 'agentapi_max_steps_exceeded'].includes(proof.code)) return proof;
  } catch { /* An absent or unrecognized receipt cannot release the attempt. */ }
}

function clearStop(dataDir, { nonce }) {
  if (!/^[a-f0-9]{32}$/.test(nonce)) return;
  const { reservation, receipt } = stopFiles(dataDir, nonce);
  try { rmSync(reservation, { force: true }); } catch { /* The committed state is authoritative. */ }
  try { rmSync(receipt, { force: true }); } catch { /* The committed state is authoritative. */ }
}

function prepareStop(dataDir, attempt, prompt) {
  const { root, reservation } = stopFiles(dataDir, attempt.nonce);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(reservation, JSON.stringify({ promptHash: digestPrompt(prompt), id: attempt.id }), { flag: 'wx', mode: 0o600 });
  } catch { /* Stop evidence is optional. AgentAPI can independently acknowledge delivery. */ }
}

function acceptedId(stdout, knownId) {
  const text = stdout.trim();
  let id;
  try {
    const reply = JSON.parse(text);
    if (reply?.error || reply?.success === false || reply?.ok === false || ['failed', 'error', 'blocked', 'unknown'].includes(reply?.status)) {
      const message = typeof reply.error === 'string' ? reply.error : reply.error?.message ?? reply.message;
      throw diagnosticFailure(typeof message === 'string' && explicitDiagnostic(message, knownId) || 'agentapi_error', true);
    }
    id = typeof reply === 'string' ? reply : reply?.conversationId ?? reply?.conversation_id ?? reply?.id;
  } catch (error) {
    if (error instanceof NativeFailure) throw error;
    // Only recognize the client ID field or a bare UUID, never identifiers embedded in arbitrary prose.
    const match = /^(?:conversation[ _-]?id\s*[:=]\s*([\w.:-]+)|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))$/im.exec(text);
    id = match?.[1] ?? match?.[2];
    const reason = explicitDiagnostic(text, knownId);
    if (reason) throw diagnosticFailure(reason, true);
  }
  if (id !== undefined && (!safeId(id) || (knownId && knownId !== id))) throw new NativeFailure('agentapi_conversation_mismatch', 502, 'unknown');
  return id ?? knownId;
}

export function createAgentApiDriver({ executable = 'agentapi', argvPrefix = [], timeoutMs = nativeTimeoutMs,
  interpretResult = () => undefined, dataDir } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'WISH_WAKE_WEBHOOK_SECRET'));
  async function invoke(prompt, attempt, signal) {
    const { id, nonce } = attempt;
    const envelope = `Wish relay ${nonce}\n${prompt}`;
    const args = id ? ['send-message', id, envelope] : ['new-conversation', envelope];
    if (dataDir) prepareStop(dataDir, attempt, envelope);
    const outcome = await runAgentApi(executable, [...argvPrefix, ...args], env, signal);
    if (outcome.code === 0) {
      const diagnostic = explicitDiagnostic(outcome.stderr, id);
      if (diagnostic) throw diagnosticFailure(diagnostic, true);
      const conversation = acceptedId(outcome.stdout, id);
      const terminal = await interpretResult(outcome.stdout, { id, signal });
      if (terminal) return terminal;
      if (conversation) return { id: conversation, status: 'accepted', result: '已送达', desktopVisibility: 'unknown' };
    }
    const proof = dataDir && stopReceipt(dataDir, attempt);
    if (proof?.status === 'completed') return { id: proof.id, result: proof.result, desktopVisibility: 'unknown' };
    if (proof) throw new NativeFailure(proof.code, 502, proof.status, proof.id);
    if (outcome.code !== 0) throw classifyFailure(outcome, id);
    throw new NativeFailure('agentapi_terminal_result_unconfirmed', 502, 'unknown');
  }
  return {
    timeoutMs,
    invoke,
  };
}

function completed(eventId, id, result, desktopVisibility, invalidId) {
  return { status: 200, body: { event_id: eventId, status: 'completed', conversation_id: id,
    result, desktop_visibility: desktopVisibility, ...(invalidId && { replaced_conversation_id: invalidId }) } };
}

function isNewTurnWake(packet, previousTurn) {
  return (packet.type === 'WAKE_WISH' || packet.type === 'audit_pass') &&
    Boolean(packet.turn_id && packet.turn_id !== previousTurn);
}

export function createWishSidecar({ secret, dataDir, workspace, allowedWorkspaces = [], observatoryHome, driver }) {
  const signingKey = typeof secret === 'function' ? secret : () => secret;
  if (!signingKey()?.trim()) throw new Error('WISH_WAKE_WEBHOOK_SECRET is required');
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new Error('ANTIGRAVITY_EXECUTABLE_DATA_DIR must be an absolute path');
  }
  const boundWorkspace = workspaceIdentity(workspace);
  if (workspace !== undefined && !boundWorkspace) throw new Error('WISH_SIDECAR_WORKSPACE must be an absolute directory');
  const allowed = new Set(allowedWorkspaces.map(workspaceIdentity).filter(Boolean));
  if (!boundWorkspace && !allowed.size && !observatoryHome) throw new Error('A Sidecar workspace or Observatory home is required');
  const implicitUnlockWorkspace = !observatoryHome && !allowed.size ? workspace : undefined;

  function isWorkspaceAllowed(input) {
    const identity = workspaceIdentity(input);
    if (!identity) return false;
    if (identity === boundWorkspace || allowed.has(identity)) return true;
    if (!observatoryHome) return false;
    const bindings = readWorkspaceRegistry(path.join(observatoryHome, 'wish-bindings.json'))?.bindings;
    if (bindings && typeof bindings === 'object' && !Array.isArray(bindings) &&
        Object.values(bindings).some(binding => workspaceIdentity(binding?.workspace) === identity)) return true;
    const configured = readWorkspaceRegistry(path.join(observatoryHome, 'config.json'))?.thalirisWorkspaces;
    return Array.isArray(configured) && configured.some(entry => workspaceIdentity(entry) === identity);
  }

  const ttl = Number(process.env.WISH_SIDECAR_LOCK_TTL_MS ?? DEFAULT_WISH_LOOP.sidecarLockTtlMs);
  if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('WISH_SIDECAR_LOCK_TTL_MS must be a positive integer');
  const state = openState(dataDir);
  const activeEvents = new Map();
  const keyTails = new Map();

  function reconcile(key) {
    const attempt = state.getAttempt(key);
    if (!attempt || activeEvents.has(attempt.event_id)) return attempt;
    const proof = stopReceipt(dataDir, attempt);
    if (!proof) return attempt;
    const outcome = proof.status === 'completed'
      ? completed(attempt.event_id, proof.id, proof.result, 'unknown', attempt.invalid_id)
      : failure(502, proof.code, attempt.event_id, proof.status);
    state.finish(key, attempt.event_id, outcome, attempt, proof.id, true);
    clearStop(dataDir, attempt);
  }

  function unlock(key, expected) {
    const prior = state.unlock(key, expected);
    if (prior) {
      clearStop(dataDir, prior);
      const tail = keyTails.get(key);
      if (tail) { tail.generation.retired = true; keyTails.delete(key); }
    }
    return Boolean(prior);
  }

  function priorOutcome(prior, hash, eventId) {
    if (prior.payload_hash !== hash) return failure(409, 'event_payload_conflict', eventId);
    if (prior.http_status !== null) return { status: prior.http_status, body: JSON.parse(prior.response) };
    return failure(503, 'delivery_unknown', eventId, 'unknown');
  }

  function blockedKey(attempt, eventId) {
    const prior = state.getEvent(attempt.event_id);
    if (prior?.http_status === 423) {
      const { code } = JSON.parse(prior.response);
      return failure(423, code, eventId, 'blocked');
    }
    const outcome = failure(503, 'key_delivery_unknown', eventId, 'unknown');
    outcome.body.blocking_event_id = attempt.event_id;
    return outcome;
  }

  async function deliver(packet, hash, signal) {
    const { event_id: eventId, wish_session_key: key } = packet;
    const blocked = reconcile(key);
    if (blocked && !activeEvents.has(blocked.event_id) &&
        (Date.now() - blocked.created_at >= ttl ||
         isNewTurnWake(packet, blocked.turn_id))) {
      const stale = state.unlock(key, blocked.event_id);
      if (stale) clearStop(dataDir, stale);
    }
    if (signal.aborted) {
      const outcome = failure(504, 'agentapi_deadline_before_dispatch', eventId);
      if (!state.getEvent(eventId)) state.unsent(eventId, hash, outcome);
      return outcome;
    }
    const id = packet.caller_session_id ?? packet.target_session_id ?? state.getConversation(key);
    const prompt = relayPrompt(packet);
    let attempt = { nonce: randomBytes(16).toString('hex'), id };
    const reservation = state.reserve(key, eventId, hash, attempt, packet.turn_id, blockedKey);
    if (reservation.prior) return priorOutcome(reservation.prior, hash, eventId);
    if (reservation.outcome) return reservation.outcome;
    let knownId;
    let outcome;
    try {
      let terminal;
      try {
        terminal = await driver.invoke(prompt, attempt, signal);
      } catch (error) {
        if (error instanceof NativeFailure && ['agentapi_spawn_failed', 'agentapi_unavailable'].includes(error.message) && !signal.aborted) {
          if (state.getAttempt(key)?.event_id !== eventId) throw error;
          // These failures are confirmed before acceptance. Re-run the official client with its current credentials.
          clearStop(dataDir, attempt);
          terminal = await driver.invoke(prompt, attempt, signal);
        } else {
          if (!id || !(error instanceof NativeFailure) || error.message !== 'invalid_session') throw error;
          const replacement = { nonce: randomBytes(16).toString('hex'), invalid_id: id };
          if (!state.replace(key, eventId, replacement)) throw new NativeFailure('delivery_unknown', 503, 'unknown');
          clearStop(dataDir, attempt);
          attempt = replacement;
          terminal = await driver.invoke(prompt, attempt, signal);
        }
      }
      const { id: conversationId, result, desktopVisibility } = terminal;
      if (!safeId(conversationId) || typeof result !== 'string' || !result.trim() ||
          !['visible', 'openable', 'unknown', 'unavailable'].includes(desktopVisibility)) {
        throw new NativeFailure('agentapi_invalid_terminal_result', 502, 'unknown');
      }
      if (attempt.id && conversationId !== attempt.id) throw new NativeFailure('agentapi_conversation_mismatch', 502, 'unknown');
      knownId = conversationId;
      outcome = completed(eventId, conversationId, result, desktopVisibility, attempt.invalid_id);
      if (terminal.status === 'accepted') {
        outcome.status = 202;
        outcome.body.status = outcome.body.delivery_state = 'accepted';
      }
    } catch (error) {
      if (error instanceof NativeFailure) knownId = error.conversationId;
      outcome = error instanceof NativeFailure
        ? failure(error.httpStatus, error.message, eventId, error.relayStatus)
        : failure(502, 'agentapi_failed', eventId, 'unknown');
    }
    const release = Boolean(knownId) || ['failed', 'completed'].includes(outcome.body.status);
    const stopHash = outcome.body.status === 'accepted' ? digestPrompt(`Wish relay ${attempt.nonce}\n${prompt}`) : undefined;
    const proof = stopHash && stopReceipt(dataDir, { ...attempt, id: knownId });
    if (!state.finish(key, eventId, outcome, attempt, knownId, release, stopHash, proof)) return failure(503, 'delivery_unknown', eventId, 'unknown');
    if (release) clearStop(dataDir, attempt);
    return outcome;
  }

  function enqueue(packet, hash) {
    const { event_id: eventId, wish_session_key: key } = packet;
    const active = activeEvents.get(eventId);
    if (active) return active.hash === hash ? active.done : failure(409, 'event_payload_conflict', eventId);
    let prior = state.getEvent(eventId);
    if (prior) {
      if (prior.payload_hash !== hash) return failure(409, 'event_payload_conflict', eventId);
      if (state.getAttempt(key)?.event_id === eventId) {
        reconcile(key);
        prior = state.getEvent(eventId);
      }
      if (!refusedBeforeDispatch(prior)) return priorOutcome(prior, hash, eventId);
    }
    const signal = AbortSignal.timeout(driver.timeoutMs ?? nativeTimeoutMs);
    const locked = state.getAttempt(key);
    if (locked && activeEvents.has(locked.event_id) && (Date.now() - locked.created_at >= ttl ||
        isNewTurnWake(packet, locked.turn_id))) unlock(key, locked.event_id);
    const previous = keyTails.get(key);
    const generation = previous?.generation ?? { retired: false };
    const pending = (previous?.done ?? Promise.resolve()).then(() => {
      if (!generation.retired) return deliver(packet, hash, signal);
      const stale = failure(409, 'source_no_longer_current', eventId, 'blocked');
      if (!state.getEvent(eventId)) state.unsent(eventId, hash, stale);
      return stale;
    })
      .catch(() => failure(503, 'delivery_unknown', eventId, 'unknown'));
    const done = pending.finally(() => {
      activeEvents.delete(eventId);
      if (keyTails.get(key)?.done === done) keyTails.delete(key);
    });
    activeEvents.set(eventId, { hash, done });
    keyTails.set(key, { done, generation });
    return done;
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    try {
      if (request.url === '/health' && request.method === 'GET') {
        respond(response, { status: 200, body: { status: 'ok' } });
      } else if (request.url === '/wish/receipt' && request.method === 'GET') {
        const event = singleHeader(request, 'x-wish-event-id');
        const hash = singleHeader(request, 'x-wish-payload-sha256');
        const signature = singleHeader(request, 'x-wish-signature');
        const key = signingKey();
        if (!safeId(event) || !/^[a-f0-9]{64}$/.test(hash ?? '') || typeof key !== 'string' || !key.trim() ||
            !/^sha256=[a-f0-9]{64}$/.test(signature ?? '') ||
            !timingSafeEqual(createHmac('sha256', key).update('GET /wish/receipt\\n' + event + '\\n' + hash).digest(), Buffer.from(signature.slice(7), 'hex'))) {
          respond(response, failure(401, 'invalid_signature'));
          return;
        }
        let prior = state.getEvent(event);
        if (prior?.payload_hash === hash) {
          const wishKey = state.attemptKey(event);
          if (wishKey) { reconcile(wishKey); prior = state.getEvent(event); }
        }
        const outcome = prior ? priorOutcome(prior, hash, event) : failure(404, 'unknown_event', event);
        if (outcome.body.status === 'accepted') {
          const supplement = state.supplement(event);
          if (supplement) outcome.body.turn_receipt = supplement;
        }
        respond(response, outcome);
      } else if (['/wish', '/wish/unlock'].includes(request.url) && request.method === 'POST') {
        const key = signingKey();
        if (typeof key !== 'string' || !key.trim()) {
          request.resume();
          respond(response, failure(503, 'webhook_secret_missing'));
          return;
        }
        const isUnlock = request.url === '/wish/unlock';
        const input = await readPacket(request, key, isWorkspaceAllowed, isUnlock, implicitUnlockWorkspace);
        if (isUnlock && input.packet) {
          const { wish_session_key, event_id, blocking_event_id } = input.packet;
          const cleared = unlock(wish_session_key, blocking_event_id);
          respond(response, { status: 200, body: { event_id, status: 'unlocked', cleared } });
          return;
        }
        respond(response, input.packet ? await enqueue(input.packet, input.hash) : input);
      } else {
        request.resume();
        respond(response, failure(404, 'not_found'));
      }
    } catch {
      if (!response.headersSent && !response.destroyed) respond(response, failure(503, 'sidecar_unavailable', undefined, 'unknown'));
    }
  });
  server.once('close', () => {
    void Promise.all([...activeEvents.values()].map(({ done }) => done)).then(() => state.close());
  });
  return server;
}

function run() {
  const port = process.env.WISH_SIDECAR_PORT ?? String(DEFAULT_SIDECAR_PORT);
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('WISH_SIDECAR_PORT must be a TCP port');
  }
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const nativeExecutable = process.env.WISH_SIDECAR_AGENTAPI_EXE;
  if (nativeExecutable && (!path.isAbsolute(nativeExecutable) || path.basename(nativeExecutable).toLowerCase() !== executableName)) {
    throw new Error('WISH_SIDECAR_AGENTAPI_EXE must be an absolute ' + executableName + ' path');
  }
  const observatoryHome = resolveObservatoryHome(process.env.WISH_SIDECAR_SECRETS_HOME);
  const server = createWishSidecar({
    secret: () => resolveWebhookSecret(observatoryHome, process.env.WISH_SIDECAR_MANIFEST),
    dataDir,
    workspace: process.env.WISH_SIDECAR_WORKSPACE,
    allowedWorkspaces: process.env.WISH_SIDECAR_WORKSPACES?.split(path.delimiter).filter(Boolean),
    observatoryHome,
    driver: createAgentApiDriver(nativeExecutable ? { dataDir, executable: nativeExecutable, argvPrefix: ['agentapi'] } : { dataDir }),
  });
  server.on('error', (error) => {
    console.error('Wish Sidecar listen failed', error.code ?? 'unknown_error');
    process.exitCode = 1;
    server.close();
  });
  server.listen(Number(port), DEFAULT_LOOPBACK_HOST);
  process.once('SIGINT', () => server.close());
  process.once('SIGTERM', () => server.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run();
  } catch (error) {
    console.error('Wish Sidecar startup failed', error.code ?? error.message);
    process.exitCode = 1;
  }
}
