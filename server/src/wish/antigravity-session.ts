import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SESSION_WINDOWS } from '../../../shared/defaults.mjs';

const conversationId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function workspaceKey(value: unknown) {
  if (typeof value !== 'string') return;
  try {
    const decoded = /^file:/i.test(value) ? fileURLToPath(value) : value;
    if (!path.isAbsolute(decoded)) return;
    const key = path.resolve(decoded);
    return process.platform === 'win32' ? key.toLowerCase() : key;
  } catch { return; }
}

function scalar(value: unknown) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

// Inspect structured native context and actual Wish tool calls. Prompt, planner text,
// rendered tool output and document paths cannot establish a workspace binding.
function matchingWishCalls(row: any, workspace: string) {
  let matched = false, dispatched = false;
  for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
    if (call?.name !== 'call_mcp_tool' || scalar(call.args?.ServerName) !== 'codex') continue;
    const tool = scalar(call.args?.ToolName);
    const dispatch = ['wish_send', 'wish_bind', 'wish_audit', 'wish_reply'].includes(tool);
    if (!dispatch && !['wish_status', 'wish_interrupt', 'wish_events', 'wish_release'].includes(tool)) continue;
    const args = scalar(call.args.Arguments);
    if (workspaceKey(args?.workspace) !== workspace) continue;
    matched = true;
    dispatched ||= dispatch;
  }
  return { matched, dispatched };
}

function parseRow(line: string) {
  try {
    const row = JSON.parse(line.replace(/^\uFEFF/, ''));
    if (row && typeof row === 'object' && !Array.isArray(row)) return row;
  } catch { /* A malformed or partially flushed line supplies no evidence. */ }
}

function readHeader(fd: number, size: number) {
  const limit = Math.min(size, DEFAULT_SESSION_WINDOWS.transcriptTailBytes);
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < limit) {
    const bytes = Buffer.alloc(Math.min(8192, limit - offset));
    const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
    if (!count) return;
    const data = bytes.subarray(0, count);
    const end = data.indexOf(10);
    chunks.push(end < 0 ? data : data.subarray(0, end));
    if (end >= 0) return parseRow(Buffer.concat(chunks).toString('utf8'));
    offset += count;
  }
  if (offset === size) return parseRow(Buffer.concat(chunks).toString('utf8'));
}

function inspectTranscript(file: string, workspace: string, tailBytes: number) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const first = readHeader(fd, size);
    if (first?.type !== 'USER_INPUT' || first.source !== 'USER_EXPLICIT' || first.parent_id || first.parent_session_id) return;
    const offset = Math.max(0, size - tailBytes);
    // Include the preceding byte so a line at the exact tail boundary is retained.
    const start = Math.max(0, offset - 1);
    const bytes = Buffer.alloc(size - start);
    const count = fs.readSync(fd, bytes, 0, bytes.length, start);
    const rows = bytes.subarray(0, count).toString('utf8').split(/\r?\n/);
    let lastWishActivity = 0, lastWorkspaceActivity = 0;
    for (const line of offset ? rows.slice(1) : rows) {
      if (!line) continue;
      const row = parseRow(line);
      if (!row) continue;
      if (row.parent_id || row.parent_session_id) return;
      if (typeof row.created_at !== 'string') continue;
      const stamp = Date.parse(row.created_at);
      if (!Number.isFinite(stamp)) continue;
      const { matched, dispatched } = matchingWishCalls(row, workspace);
      if (dispatched) lastWishActivity = Math.max(lastWishActivity, stamp);
      if (matched || workspaceKey(row.workspace ?? row.cwd ?? row.workspace_uri) === workspace) {
        lastWorkspaceActivity = Math.max(lastWorkspaceActivity, stamp);
      }
    }
    if (lastWorkspaceActivity > 0) return { lastWishActivity, lastWorkspaceActivity };
  } finally { fs.closeSync(fd); }
}

export function latestAntigravitySession(workspace: string, excluded: ReadonlySet<string>,
    root = path.join(os.homedir(), '.gemini', 'antigravity'), tailBytes = DEFAULT_SESSION_WINDOWS.transcriptTailBytes) {
  const key = workspaceKey(workspace);
  if (!key) return;
  const entries = (directory: string) => {
    try { return fs.readdirSync(path.join(root, directory), { withFileTypes: true }); }
    catch { return []; }
  };
  const seen = new Set<string>();
  let best = 0, bestDispatched = false, selected: string | undefined;
  const consider = (id: string, freshAfter?: number) => {
    if (!conversationId.test(id) || excluded.has(id) || seen.has(id)) return;
    seen.add(id);
    try {
      const brain = path.join(root, 'brain', id);
      if (!fs.lstatSync(brain).isDirectory()) return;
      const logs = path.join(brain, '.system_generated', 'logs');
      const full = path.join(logs, 'transcript_full.jsonl');
      const fullStat = fs.lstatSync(full, { throwIfNoEntry: false });
      const transcript = fullStat ? full : path.join(logs, 'transcript.jsonl');
      const stat = fullStat ?? fs.lstatSync(transcript);
      if (!stat.isFile() || freshAfter !== undefined && stat.mtimeMs < freshAfter) return;
      const evidence = inspectTranscript(transcript, key, tailBytes);
      if (!evidence || freshAfter !== undefined && evidence.lastWorkspaceActivity < freshAfter) return;
      // An annotation can corroborate the UUID, but viewing a conversation does not rank it above later execution.
      const annotation = fs.lstatSync(path.join(root, 'annotations', id + '.pbtxt'), { throwIfNoEntry: false });
      if (annotation) {
        if (!annotation.isFile() || annotation.size > 64 * 1024) return;
        const text = fs.readFileSync(path.join(root, 'annotations', id + '.pbtxt'), 'utf8');
        if (!/\b(?:title\s*:|last_user_view_time\s*:\s*\{)/.test(text)) return;
      }
      const dispatched = evidence.lastWishActivity > 0;
      const activity = evidence.lastWishActivity || evidence.lastWorkspaceActivity;
      if (dispatched && !bestDispatched || dispatched === bestDispatched && activity > best) {
        best = activity;
        bestDispatched = dispatched;
        selected = id;
      } else if (dispatched === bestDispatched && activity === best) selected = undefined;
    } catch { /* A partial or unavailable native record is not a match. */ }
  };
  for (const entry of entries('presence')) {
    if (entry.isFile() && /\.lock$/i.test(entry.name)) consider(entry.name.slice(0, -5));
  }
  const freshAfter = Date.now() - DEFAULT_SESSION_WINDOWS.idleMs;
  for (const entry of entries('brain')) {
    if (entry.isDirectory()) consider(entry.name, freshAfter);
  }
  return selected ? { caller_session_id: selected, caller_cwd: workspace } : undefined;
}
