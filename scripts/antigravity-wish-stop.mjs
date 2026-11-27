import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const stopDirectory = 'wish-relay-stop';
export const marker = /^Wish relay ([a-f0-9]{32})\n/;
export const digestPrompt = (prompt) => createHash('sha256').update(prompt).digest('hex');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const maxTranscriptBytes = 64 * 1024 * 1024;
const maxReplyBytes = 16 * 1024 * 1024;

function readJson(filename) {
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}

function transcriptFile(dataDir, id, reported) {
  const absolute = path.resolve(dataDir, '..', '..', '..', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const equivalent = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  if (typeof reported !== 'string' || !path.isAbsolute(reported) || !equivalent(path.resolve(reported), absolute)) return;
  if (fs.lstatSync(absolute).isFile()) return absolute;
}

function publicReply(filename, prompt) {
  if (fs.statSync(filename).size > maxTranscriptBytes) return;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(filename));
  const replies = [];
  let matchingTurn = false;
  let bytes = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    // This is the observed App transcript format. Other formats provide no reply proof.
    if (entry?.type === 'USER_INPUT') {
      if (matchingTurn) return;
      matchingTurn = entry.source === 'USER_EXPLICIT' && entry.status === 'DONE' && entry.content === prompt;
      continue;
    }
    if (!matchingTurn || entry?.source !== 'MODEL' || entry.type !== 'PLANNER_RESPONSE') continue;
    if (entry.status !== 'DONE' || typeof entry.content !== 'string') return;
    bytes += Buffer.byteLength(entry.content) + 2;
    if (bytes > maxReplyBytes) return;
    replies.push(entry.content);
  }
  const result = replies.join('\n\n');
  if (result.trim()) return result;
}

function publish(dataDir, input) {
  const { lastUserInput, conversationId, fullyIdle, terminationReason, transcriptPath } = input;
  if (typeof lastUserInput !== 'string' || !uuid.test(conversationId) || fullyIdle !== true) return;
  const nonce = marker.exec(lastUserInput)?.[1];
  if (!nonce) return;
  const root = path.join(dataDir, stopDirectory);
  const promptHash = digestPrompt(lastUserInput);
  let pending;
  try { pending = readJson(path.join(root, `${nonce}.request.json`)); } catch { /* Accepted deliveries release their request file. */ }
  if (pending && (pending.promptHash !== promptHash || (pending.id && pending.id !== conversationId))) return;
  const database = path.join(dataDir, 'wish-relay.sqlite');
  const withAccepted = (operation) => {
    if (!fs.existsSync(database)) return;
    const db = new DatabaseSync(database, { timeout: 2000 });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accepted_stops'").get()) return operation(db);
    } finally { db.close(); }
  };
  const match = [nonce, conversationId, promptHash];
  if (!pending && !withAccepted(db => db.prepare('SELECT 1 FROM accepted_stops WHERE nonce=? AND id=? AND prompt_hash=?').get(...match))) return;

  let receipt;
  if (terminationReason === 'model_stop' && !input.error) {
    let result;
    try {
      const filename = transcriptFile(dataDir, conversationId, transcriptPath);
      if (filename) result = publicReply(filename, lastUserInput);
    } catch { /* Preserve uncertainty if a native transcript is unavailable or unreadable. */ }
    receipt = result === undefined
      ? { status: 'unknown', code: 'agentapi_terminal_result_unconfirmed' }
      : { status: 'completed', result };
  } else if (['error', 'max_steps_exceeded'].includes(terminationReason)) {
    receipt = { status: 'failed', code: `agentapi_${terminationReason}` };
  } else {
    return;
  }
  const proof = JSON.stringify({ ...receipt, id: conversationId });
  // Late evidence supplements the original event only. It cannot acquire a key or change a delivery receipt.
  const saveAccepted = () => withAccepted(db => db.prepare(
    'UPDATE accepted_stops SET receipt=COALESCE(receipt, ?) WHERE nonce=? AND id=? AND prompt_hash=?'
  ).run(proof, ...match).changes);
  if (saveAccepted() || !pending) return;
  const temporary = path.join(root, `${nonce}.${randomUUID()}.tmp`);
  const destination = path.join(root, `${nonce}.stop.json`);
  try {
    fs.writeFileSync(temporary, proof, { flag: 'wx', mode: 0o600 });
    // Exclusive publication avoids replacing evidence from another execution of this hook.
    fs.linkSync(temporary, destination);
    if (saveAccepted()) fs.rmSync(destination, { force: true });
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function run() {
  const dataDir = process.argv[2];
  if (!dataDir || !path.isAbsolute(dataDir)) return;
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) return;
    chunks.push(chunk);
  }
  publish(dataDir, JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); } catch { /* Hook data and diagnostics can contain private conversation data. */ }
  console.log(JSON.stringify({ decision: 'allow' }));
}
