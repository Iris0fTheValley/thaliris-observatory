import { DEFAULT_SESSION_WINDOWS } from '../../../shared/defaults.mjs';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SessionStatus, TimelineEvent, Usage } from '../../../shared/api.ts';
import type { SessionState } from '../index/types.ts';
import { addUsage, emptyUsage } from '../model/usage.ts';
import { readAppendedLines, safeJson } from '../util/jsonl.ts';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const RATE_LIMIT = /\b429\b|RESOURCE_EXHAUSTED|\brate[ _-]?limit|\bquota\b/i;

export interface AntigravityFile { path: string; id: string }
export interface AntigravitySummary {
  title?: string;
  workspace?: string;
  status?: string;
  running?: boolean;
  killed?: boolean;
  parentId?: string;
  depth?: number;
  agentName?: string;
  modifiedAt?: number;
  viewedAt?: number;
}

const str = (v: unknown) => typeof v === 'string' && v.trim() ? v : undefined;
const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
const flag = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';

function timestamp(v: unknown): number | undefined {
  const text = str(v);
  const n = text && !/^\d+$/.test(text)
    ? Date.parse(text.replace(/ (\d{2}:\d{2}:\d{2})/, 'T').replace(/\s+([+-]\d{2}:?\d{2}|Z)$/, '$1'))
    : typeof v === 'number' || text ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return;
  const ms = n < 1e11 ? n * 1000 : n > 1e16 ? n / 1e6 : n > 1e14 ? n / 1000 : n;
  if (ms <= 8.64e15) return ms;
}

function workspace(v: unknown): string | undefined {
  if (Array.isArray(v)) {
    for (const value of v) {
      const first = workspace(value);
      if (first) return first;
    }
  }
  const text = str(v)?.trim();
  if (!text) return;
  const json = safeJson(text);
  if (typeof json === 'string' || Array.isArray(json)) return workspace(json);
  try {
    const local = /^file:/i.test(text) ? fileURLToPath(text) : text;
    if (path.isAbsolute(local)) return path.normalize(local);
  } catch { /* not a usable local URI */ }
}

function dirEntries(dir: string) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
}

export function discoverAntigravityFiles(home: string): AntigravityFile[] {
  const brain = path.join(home, 'brain');
  return dirEntries(brain).flatMap(entry => {
    if (!entry.isDirectory() || !UUID.test(entry.name)) return [];
    const transcript = path.join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (fs.lstatSync(transcript).isFile()) return [{ path: transcript, id: entry.name }];
    } catch { /* No transcript yet. */ }
    return [];
  });
}

export function readAntigravityPresence(home: string): Set<string> {
  return new Set(dirEntries(path.join(home, 'presence')).flatMap(entry => {
    const id = entry.name.endsWith('.lock') ? entry.name.slice(0, -5) : '';
    return entry.isFile() && UUID.test(id) ? [id.toLowerCase()] : [];
  }));
}

function openSummaryDb(file: string) {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header); } finally { fs.closeSync(fd); }
  if (header[18] !== 2 && header[19] !== 2) return { db: new DatabaseSync(file, { readOnly: true }), clean: () => {} };
  const wal = file + '-wal';
  if (!fs.existsSync(wal)) {
    // A checkpointed WAL database can be read without creating WAL/shm files beside it.
    const uri = pathToFileURL(file);
    uri.searchParams.set('immutable', '1');
    return { db: new DatabaseSync(uri.href, { readOnly: true }), clean: () => {} };
  }
  // SQLite can create or change its WAL index even from a read-only connection.
  // Recover only in a private temporary copy, then remove it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-ag-summary-'));
  const clean = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const signature = (name: string) => {
      const st = fs.statSync(name, { bigint: true });
      return `${st.ino}:${st.size}:${st.mtimeNs}`;
    };
    const stamp = [signature(file), signature(wal)].join(':');
    const copy = path.join(dir, 'summary.sqlite');
    fs.copyFileSync(file, copy);
    fs.copyFileSync(wal, copy + '-wal');
    if (stamp !== [signature(file), signature(wal)].join(':')) throw new Error('Antigravity DB changed during snapshot');
    return { db: new DatabaseSync(copy), clean };
  } catch (error) { clean(); throw error; }
}

export function readAntigravitySummaries(home: string): { rows: Map<string, AntigravitySummary>; error?: string } {
  const rows = new Map<string, AntigravitySummary>();
  let error: string | undefined;
  const file = path.join(home, 'conversation_summaries.db');
  if (fs.existsSync(file)) {
    let opened: ReturnType<typeof openSummaryDb> | undefined;
    try {
      opened = openSummaryDb(file);
      const { db } = opened;
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(col => col.name));
      if (!cols.has('conversation_id')) throw new Error('missing native conversation_summaries table');
      const fields = ['conversation_id', 'title', 'workspace_uris', 'status', 'not_fully_idle', 'killed',
        'parent_conversation_id', 'nesting_depth', 'agent_name', 'last_modified_time'];
      const projection = fields.map(name => cols.has(name) ? name : `NULL AS ${name}`).join(', ');
      for (const row of db.prepare(`SELECT ${projection} FROM conversation_summaries`).iterate()) {
        const id = str(row.conversation_id);
        if (!id || !UUID.test(id)) continue;
        const status = str(row.status)?.toUpperCase().replace(/^CASCADE_RUN_STATUS_/, '');
        rows.set(id.toLowerCase(), {
          title: str(row.title),
          workspace: workspace(row.workspace_uris),
          status,
          running: status === 'RUNNING' || flag(row.not_fully_idle),
          killed: flag(row.killed),
          parentId: str(row.parent_conversation_id),
          depth: number(row.nesting_depth),
          agentName: str(row.agent_name),
          modifiedAt: timestamp(row.last_modified_time),
        });
      }
    } catch {
      error = 'Antigravity summary database unreadable; using annotations and transcript metadata';
    } finally {
      try { opened?.db.close(); } finally { opened?.clean(); }
    }
  }
  const annotations = path.join(home, 'annotations');
  for (const entry of dirEntries(annotations)) {
    if (!entry.isFile() || !entry.name.endsWith('.pbtxt')) continue;
    const id = entry.name.slice(0, -6).toLowerCase();
    if (!UUID.test(id)) continue;
    const summary = rows.get(id) ?? {};
    if (summary.title && summary.modifiedAt) continue;
    try {
      const file = path.join(annotations, entry.name);
      if (fs.statSync(file).size > 64 * 1024) continue;
      const body = fs.readFileSync(file, 'utf8');
      const title = body.match(/^\s*title\s*:\s*("(?:[^"\\]|\\.)*")/m)?.[1];
      const view = body.match(/\blast_user_view_time\s*:?\s*\{([^}]+)\}/)?.[1];
      summary.title ??= str(title && safeJson(title));
      summary.viewedAt = timestamp(view?.match(/\bseconds\s*:\s*(\d+)/)?.[1]);
      if (summary.title || summary.viewedAt) rows.set(id, summary);
    } catch { /* Annotation was unavailable during this scan. */ }
  }
  return { rows, error };
}

export function antigravityStatus(summary: AntigravitySummary | undefined, present: boolean, activity: number, now: number):
{ status: SessionStatus; source: string } {
  const recent = (at: number, window: number) => at > 0 && at <= now && now - at < window;
  if (summary?.killed) return { status: 'ended', source: 'Antigravity summary (killed)' };
  if (summary?.running && recent(Math.max(activity, summary.modifiedAt ?? 0), DEFAULT_SESSION_WINDOWS.liveMs))
    return { status: 'live', source: 'Antigravity summary (running)' };
  if (present && recent(activity, DEFAULT_SESSION_WINDOWS.liveMs)) return { status: 'live', source: 'Antigravity presence and transcript activity' };
  if (present) return { status: 'idle', source: 'Antigravity presence' };
  if (recent(Math.max(activity, summary?.modifiedAt ?? 0), DEFAULT_SESSION_WINDOWS.idleMs))
    return { status: 'idle', source: summary?.status === 'IDLE' ? 'Antigravity summary (idle)' : 'Antigravity recent activity' };
  return { status: 'ended', source: 'Antigravity inactive' };
}

export function newAntigravityState(f: AntigravityFile): SessionState {
  return { harness: 'antigravity', id: f.id.toLowerCase(), kind: 'session', depth: 0, models: [],
    usage: emptyUsage(), requests: [], toolEvents: [], pending: {}, toolCalls: 0, errors: 0,
    userPrompts: 0, compactions: 0, recentTools: [] };
}

async function scan(state: SessionState, file: string | FileHandle, offset: number, timeline?: TimelineEvent[]) {
  return readAppendedLines(file, offset, (line, pos) => {
    const row = safeJson(pos === 0 ? line.replace(/^\uFEFF/, '') : line);
    const t = timestamp(row?.created_at);
    if (!t) return;
    const id = String(pos);
    const ts = new Date(t).toISOString();
    const emit = (suffix: string, event: Omit<TimelineEvent, 'id' | 'ts'>) => {
      timeline?.push({ id: id + suffix, ts, ...event });
    };
    state.startedAt = Math.min(state.startedAt ?? t, t);
    state.lastActivityAt = Math.max(state.lastActivityAt ?? t, t);
    state.cwd = workspace(row.workspace_uris ?? row.workspace_uri ?? row.workspace ?? row.cwd) ?? state.cwd;
    const parentId = str(row.parent_id ?? row.parent_session_id ?? row.parent_conversation_id);
    if (parentId && UUID.test(parentId) && parentId.toLowerCase() !== state.id) {
      state.parentId = parentId.toLowerCase();
      state.kind = 'subagent';
      state.depth = number(row.nesting_depth) || 1;
    }
    state.agentNickname = str(row.agent_name) ?? state.agentNickname;
    const model = str(row.model);
    if (model) {
      state.model = model;
      if (!state.models.includes(model)) state.models.push(model);
    }
    const failed = row.status === 'ERROR' || row.status === 'FAILED' || row.type === 'ERROR_MESSAGE' || !!row.error;
    if (failed) {
      state.errors++;
      const evidence = [row.error, row.error_code, row.status_code, row.message, row.content]
        .map(v => typeof v === 'string' ? v : JSON.stringify(v) ?? '').join(' ');
      if (RATE_LIMIT.test(evidence)) state.antigravityRateLimitAt = Math.max(state.antigravityRateLimitAt ?? 0, t);
    }
    let usage: Usage | undefined;
    if ([row.input_tokens, row.cache_read_tokens, row.output_tokens].some(v => typeof v === 'number')) {
      const input = number(row.input_tokens);
      const cacheRead = number(row.cache_read_tokens);
      const output = number(row.output_tokens);
      usage = { input, cacheRead, cacheWrite: 0, output, total: input + cacheRead + output };
      if (typeof row.reasoning_tokens === 'number') usage.reasoning = number(row.reasoning_tokens);
      state.requests.push({ id, t, m: model ?? state.model, u: usage });
      addUsage(state.usage, usage);
    }
    if (row.type === 'USER_INPUT') state.userPrompts++;
    if (row.type === 'CHECKPOINT') state.compactions++;
    const kind = failed ? 'error' : row.type === 'USER_INPUT' ? 'user' : row.type === 'PLANNER_RESPONSE'
      ? 'assistant' : row.type === 'CHECKPOINT' ? 'compaction' : 'system';
    const content = (str(row.error) ?? str(row.content))?.slice(0, 64 * 1024);
    if (content || usage || failed || kind === 'user') emit('', { kind, text: content, model, usage, requestId: usage ? id : undefined });
    const thinking = str(row.thinking);
    if (thinking) emit(':thinking', { kind: 'reasoning', text: thinking.slice(0, 64 * 1024), model });
    for (const [i, call] of (Array.isArray(row.tool_calls) ? row.tool_calls : []).entries()) {
      const name = str(call?.name)?.slice(0, 200);
      if (!name) continue;
      const isError = call.status === 'ERROR' || call.status === 'FAILED' || !!call.error;
      const toolId = id + ':tool:' + i;
      state.toolCalls++;
      state.toolEvents.push({ t, n: name, e: isError ? 1 : undefined });
      state.recentTools.push({ t, n: name, e: isError ? 1 : undefined });
      if (state.recentTools.length > 100) state.recentTools.shift();
      if (timeline) {
        const raw = JSON.stringify(call.args);
        emit(':tool:' + i, { kind: 'tool_call', tool: { id: toolId, name, isError, input: raw && raw.length > 64 * 1024 ? '[truncated]' : call.args } });
      }
    }
  });
}

export const ingestAntigravityFile = (state: SessionState, file: FileHandle, offset: number) => scan(state, file, offset);

export async function readAntigravityTimeline(file: string) {
  const state = newAntigravityState({ path: file, id: '' });
  const timeline: TimelineEvent[] = [];
  await scan(state, file, 0, timeline);
  return { timeline, requests: state.requests, contexts: [] };
}
