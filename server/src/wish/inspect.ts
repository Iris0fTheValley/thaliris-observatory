import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readonlyGitEnvironment, readonlyGitFlags } from './readonly-git.ts';

const exec = promisify(execFile);
const maxFileBytes = 10 * 1024 * 1024;
const maxPage = 128000;
const privateNames = [
  '.git', '.env*', 'auth.json*', 'wish-secrets.json*', 'wish-connection.json*', '*credentials*',
  'sessions', 'archived_sessions', 'relay_transcript', 'events.jsonl*', 'history.jsonl*',
  '.ssh', '.gnupg', '.aws', '.azure', '.netrc', '_netrc', '.npmrc', '.pypirc',
  'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'id_dsa*', '*.pem', '*.key', '*.p8', '*.p12', '*.pfx', '*.ppk', '*.jks', '*.kdbx',
  '.claude.json*', 'mcp_config.json*', 'claude_desktop_config.json*', 'oauth_creds.json*',
];
const privatePaths = ['.claude/projects', '.claude/settings.json*', '.claude/settings.local.json*', '.codex/config.toml*', '.gemini/settings.json*'];
const globPattern = (glob: string) => glob.replaceAll('.', '\\.').replaceAll('*', '[^/]*');
const privatePattern = new RegExp('(?:^|/)(?:' + [...privateNames, ...privatePaths].map(globPattern).join('|') + ')(?:/|$)', 'i');
const gitScope = ['.', ...[...privateNames, ...privatePaths].flatMap((name) => [`:(exclude,glob,icase)**/${name}`, `:(exclude,glob,icase)**/${name}/**`])];
const denied = () => new Error('Credential, history, internal Git or unsafe path outside audit transport');

export const inspectionTool = {
  type: 'function', name: 'readonly_inspect',
  description: 'Inspect existing local evidence read-only. Read/list accept workspace-relative or absolute paths, including external reports, specifications, acceptance evidence and safe links. Read returns numbered text and SHA256 (10 MiB/file, 128000 source characters/page). Git operations are workspace-scoped: git_diff shows tracked changes and git_status includes untracked files. task_status/task_get use exact task IDs. native_facts reports launch policy; bootstrap_receipt returns verified native bootstrap results. Credential, private-key, chat-history and internal Git paths are restricted. No shell commands or writes.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['operation'], properties: { operation: { type: 'string', enum: ['read', 'list', 'git_diff', 'git_status', 'task_status', 'task_get', 'native_facts', 'bootstrap_receipt'] }, path: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: maxPage }, task_id: { type: 'string' }, id: { type: 'string' } } },
};

type PathRestriction = (normalized: string) => boolean;
const privateName: PathRestriction = name => privatePattern.test(name);

function checkPath(name: string, restricted: PathRestriction) {
  const normalized = name.replaceAll('\\', '/');
  if (restricted(normalized) || name.includes('\0') || /^\/(?:proc|sys|dev)(?:\/|$)/.test(normalized)) throw denied();
  if (process.platform === 'win32' && (/^\/\//.test(normalized) || /:/.test(normalized.replace(/^[a-z]:\//i, '')) ||
      normalized.split('/').some((part) => part !== '.' && part !== '..' && (/[ .]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) throw denied();
}

// Check every hop: a public alias may traverse a restricted directory and then point back out.
function safePath(workspace: string, input = '.', restricted: PathRestriction = privateName, missing = false, depth = 0): string {
  if (typeof input !== 'string' || depth > 40) throw denied();
  checkPath(input, restricted);
  const absolute = path.resolve(workspace, /^(?:~$|~[\\/])/.test(input) ? path.join(os.homedir(), input.slice(1)) : input);
  checkPath(absolute, restricted);
  let current = path.parse(absolute).root;
  const parts = absolute.slice(current.length).split(path.sep).filter(Boolean);
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (missing) return absolute;
      throw new Error('Evidence path does not exist');
    }
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(current);
      checkPath(target, restricted);
      const resolved = safePath(path.dirname(current), target, restricted, false, depth + 1);
      return safePath(resolved, parts.slice(i + 1).join(path.sep), restricted, missing, depth + 1);
    }
    // realpath.native expands platform aliases such as Windows short names.
    current = fs.realpathSync.native(current);
    checkPath(current, restricted);
    if (stat.isFile() && stat.nlink > 1) throw denied();
  }
  return current;
}

function profileRoots(claudeHome?: string) {
  if (!claudeHome) return [];
  const projects = path.resolve(claudeHome, 'projects');
  const roots = new Set([projects]);
  // Resolve only the configured root's metadata, including local junctions. Device and UNC guards still apply.
  try { roots.add(safePath(projects, '.', () => false)); } catch { /* The configured location may be absent. */ }
  return [...roots];
}

const inside = (relative: string) => relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);

function readEvidence(file: string, restricted: PathRestriction) {
  const before = fs.statSync(file, { bigint: true });
  if (!before.isFile() || before.size > BigInt(maxFileBytes)) throw new Error('Not a bounded text evidence file (10 MiB maximum)');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (before.ino !== stat.ino || before.dev !== stat.dev || before.size !== stat.size || stat.nlink !== 1n || !stat.isFile()) throw denied();
    const confirmed = safePath(file, '.', restricted);
    const current = fs.statSync(confirmed, { bigint: true });
    if (file !== confirmed || current.dev !== stat.dev || current.ino !== stat.ino) throw denied();
    const bytes = Buffer.alloc(Number(stat.size));
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, null);
      if (!count) break;
      read += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (read !== bytes.length || after.size !== stat.size || after.ctimeNs !== stat.ctimeNs) throw new Error('Evidence file changed during read');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function visiblePath(dir: string, name: string, restricted: PathRestriction, missing = false) {
  try { safePath(dir, name, restricted, missing); return true; } catch { return false; }
}

function page(source: string, offset: number, limit: number) {
  const end = Math.min(offset + limit, source.length);
  return { text: source.slice(offset, end), total_chars: source.length, offset, next_offset: end < source.length ? end : null };
}

async function inspectGit(workspace: string, operation: 'git_status' | 'git_diff', offset: number, limit: number, restricted: PathRestriction, roots: string[]) {
  const dir = safePath(workspace, '.', restricted);
  const env = { ...readonlyGitEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } as NodeJS.ProcessEnv;
  const git = async (args: string[]) => (await exec('git', [...readonlyGitFlags, '-c', 'core.hooksPath=' + os.devNull, '-c', 'core.untrackedCache=false', '-C', dir, ...args], {
    windowsHide: true, env, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
  })).stdout;
  try {
    // Reading a worktree diff or status can otherwise execute clean/process filter commands.
    const config = await git(['config', '--null', '--name-only', '--list']);
    const filters = new Set(config.split('\0').filter((key) => /^filter\..+\.(?:clean|process|required)$/i.test(key)));
    let index = 0;
    for (const key of filters) {
      env['GIT_CONFIG_KEY_' + index] = key;
      env['GIT_CONFIG_VALUE_' + index++] = key.endsWith('.required') ? 'false' : '';
    }
    env.GIT_CONFIG_COUNT = String(index);
    // Git itself may inspect tracked worktree bytes. Exclude restricted aliases before either command.
    // Apply saved profile paths even to staged deletions that have disappeared from the index.
    const profileExclusions = roots.map(root => path.relative(dir, root)).filter(inside)
      .map(name => ':(exclude,literal)' + name.split(path.sep).join('/'));
    const baseScope = [...gitScope, ...profileExclusions];
    const tracked = await git(['ls-files', '--cached', '-z', '--', ...baseScope]);
    const excluded = tracked.split('\0').filter((name) => name && !visiblePath(dir, name, restricted, true)).map((name) => ':(exclude,literal)' + name);
    const scope = [...baseScope, ...excluded];
    if (operation === 'git_status') {
      const prefix = (await git(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
      const raw = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all', '--', ...scope]);
      const lines = [];
      for (const record of raw.split('\0').filter(Boolean)) {
        const repoPath = record.slice(3);
        if (!repoPath.startsWith(prefix)) continue;
        const name = repoPath.slice(prefix.length);
        if (!name || !visiblePath(dir, name, restricted, true)) continue;
        lines.push(record.slice(0, 3) + JSON.stringify(name));
      }
      return { command: 'git status --porcelain=v1 -z --untracked-files=all --no-renames --ignore-submodules=all -- .', exit_code: 0, ...page(lines.join('\n'), offset, limit) };
    }
    const diff = await git(['diff', '--relative', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', 'HEAD', '--', ...scope]);
    return { command: 'git diff --relative --no-renames --no-ext-diff --no-textconv HEAD -- .', exit_code: 0, ...page(diff, offset, limit), note: 'Tracked workspace diff; restricted paths excluded.' };
  } catch {
    throw new Error('Cannot inspect bounded Git evidence in this workspace');
  }
}

/** Strict readonly adapter; no model-supplied executable, shell, flags or mutation. */
export async function inspectWorkspace(workspace: string, a: any, claudeHome?: string) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('Inspection arguments required');
  const { operation, offset = 0, limit = 16000 } = a;
  const allowed = ['operation', 'offset', 'limit'];
  if (operation === 'read' || operation === 'list') allowed.push('path');
  if (operation === 'task_status' || operation === 'task_get') allowed.push('task_id');
  if (operation === 'task_get') allowed.push('id');
  if (Object.keys(a).some((key) => !allowed.includes(key))) throw new Error('Unsupported inspection arguments');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > maxPage) throw new Error('Invalid inspection page');
  const roots = profileRoots(claudeHome);
  const restricted: PathRestriction = name => privateName(name) ||
    path.isAbsolute(name) && roots.some(root => inside(path.relative(root, name)));
  if (operation === 'read') {
    const file = safePath(workspace, a.path, restricted);
    const bytes = readEvidence(file, restricted);
    const source = bytes.toString('utf8');
    const result = page(source, offset, limit);
    let firstLine = 1;
    for (let i = 0; i < Math.min(source.length, offset); i++) if (source.charCodeAt(i) === 10) firstLine++;
    const text = result.text ? result.text.split('\n').map((line, i) => `${firstLine + i}: ${line}`).join('\n') : '';
    return { ...result, text, path: file, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  if (operation === 'list') {
    const dir = safePath(workspace, a.path, restricted);
    const entries = [];
    let seen = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!visiblePath(dir, entry.name, restricted) || seen++ < offset) continue;
      entries.push({ name: entry.name, directory: entry.isDirectory(), symlink: entry.isSymbolicLink() });
      if (entries.length === Math.min(limit, 300)) break;
    }
    return { path: dir, entries };
  }
  if (operation === 'git_status' || operation === 'git_diff') return { ...await inspectGit(workspace, operation, offset, limit, restricted, roots) };
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_BRIDGE_DEPTH: '1', GIT_OPTIONAL_LOCKS: '0' };
  delete env.CODEX_THREAD_ID; delete env.CODEX_SESSION_ID;
  if (a.operation !== 'task_status' && a.operation !== 'task_get') throw new Error('Unsupported read operation');
  if (typeof a.task_id !== 'string' || !/^[a-f0-9-]{36}$/i.test(a.task_id)) throw new Error('Exact task_id required');
  if (a.operation === 'task_get' && (typeof a.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(a.id))) throw new Error('Exact task record id required');
  const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
  const runner = path.join(os.homedir(), '.codex', 'thaliris-run.cmd');
  const command = `& ${quote(runner)} --root ${quote(workspace)} --task-id ${quote(a.task_id)} ${a.operation === 'task_status' ? 'task-status' : `task-get ${quote(a.id)}`}`;
  const out = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, env, timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
  return { command: a.operation === 'task_status' ? 'pinned runner task-status' : 'pinned runner task-get', exit_code: 0, foreign_depth: 1, text: out.stdout.slice(offset, offset + limit), total_chars: out.stdout.length, next_offset: offset + limit < out.stdout.length ? offset + limit : null };
}
