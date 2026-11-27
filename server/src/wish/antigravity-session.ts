import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
function rowWorkspace(row: any) {
  let value = workspaceKey(row.workspace ?? row.cwd ?? row.workspace_uri);
  for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
    if (call?.name !== 'call_mcp_tool' || scalar(call.args?.ServerName) !== 'codex' ||
        !['wish_send', 'wish_bind', 'wish_status'].includes(scalar(call.args?.ToolName))) continue;
    const args = scalar(call.args.Arguments);
    value = workspaceKey(args?.workspace) ?? value;
  }
  return value;
}

function inspectTranscript(file: string, workspace: string) {
  if (!fs.lstatSync(file).isFile()) return;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const limit = 1024 * 1024;
    const chunk = (offset: number, length: number) => {
      const bytes = Buffer.alloc(length);
      const count = fs.readSync(fd, bytes, 0, length, offset);
      return bytes.subarray(0, count).toString('utf8').split(/\r?\n/);
    };
    const start = chunk(0, Math.min(size, limit));
    const first = JSON.parse(start[0].replace(/^\uFEFF/, ''));
    if (first.type !== 'USER_INPUT' || first.source !== 'USER_EXPLICIT' || first.parent_id || first.parent_session_id) return;
    // For a truncated prefix only use workspace evidence in the contiguous latest window.
    const rows = size <= limit ? start : chunk(size - limit, limit).slice(1);
    let current: string | undefined;
    let activity = 0;
    for (const line of rows) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.parent_id || row.parent_session_id) return;
      current = rowWorkspace(row) ?? current;
      const stamp = Date.parse(row.created_at);
      if (Number.isFinite(stamp)) activity = Math.max(activity, stamp);
    }
    if (current === workspace && activity > 0) return activity;
  } finally { fs.closeSync(fd); }
}

export function latestAntigravitySession(workspace: string, excluded: ReadonlySet<string>,
    root = path.join(os.homedir(), '.gemini', 'antigravity')) {
  const key = workspaceKey(workspace);
  if (!key) return;
  let names;
  try { names = fs.readdirSync(path.join(root, 'presence'), { withFileTypes: true }); }
  catch { return; }
  let best = 0, selected: string | undefined;
  for (const entry of names) {
    const id = /^([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.lock$/i.exec(entry.name)?.[1];
    if (!entry.isFile() || !id || excluded.has(id)) continue;
    try {
      const brain = path.join(root, 'brain', id);
      if (!fs.lstatSync(brain).isDirectory()) continue;
      const activity = inspectTranscript(path.join(brain, '.system_generated', 'logs', 'transcript.jsonl'), key);
      if (!activity) continue;
      // An annotation can corroborate the UUID, but viewing a conversation does not rank it above later execution.
      const annotation = fs.lstatSync(path.join(root, 'annotations', id + '.pbtxt'), { throwIfNoEntry: false });
      if (annotation) {
        if (!annotation.isFile() || annotation.size > 64 * 1024) continue;
        const text = fs.readFileSync(path.join(root, 'annotations', id + '.pbtxt'), 'utf8');
        if (!/\b(?:title\s*:|last_user_view_time\s*:\s*\{)/.test(text)) continue;
      }
      if (activity > best) { best = activity; selected = id; }
      else if (activity === best) selected = undefined;
    } catch { /* A partial or unavailable native record is not a match. */ }
  }
  return selected ? { caller_session_id: selected, caller_cwd: workspace } : undefined;
}
