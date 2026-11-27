import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { readonlyGitEnvironment, readonlyGitFlags } from './readonly-git.ts';

const exec = promisify(execFile);
export interface AuditSnapshot { git_head: string | null; worktree_fingerprint: string | null }
const git = async (cwd: string, args: string[]) => (await exec('git', [...readonlyGitFlags, '-C', cwd, ...args], {
  encoding: 'buffer', timeout: 8000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  env: readonlyGitEnvironment(),
})).stdout;

export async function gitHead(workspace: string) {
  try {
    const head = (await git(workspace, ['rev-parse', '--verify', 'HEAD'])).toString().trim();
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head) ? head : null;
  } catch { return null; }
}

export async function auditSnapshot(workspace: string): Promise<AuditSnapshot> {
  let git_head: string | null = null;
  try {
    const root = (await git(workspace, ['rev-parse', '--show-toplevel'])).toString().trim();
    git_head = await gitHead(root);
    if (!git_head) throw new Error('Invalid Git HEAD');
    const observe = async () => {
      // Index entries and bytes suffice. Git status can invoke worktree clean filters.
      const [index, untracked] = await Promise.all([
        git(root, ['ls-files', '--stage', '-z']),
        git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
      ]);
      return { index, untracked };
    };
    const initial = await observe();
    const hash = createHash('sha256').update(initial.index).update(initial.untracked);
    const tracked = initial.index.toString().split('\0').filter(Boolean).map((line) => line.slice(line.indexOf('\t') + 1));
    const files = [...new Set([...tracked, ...initial.untracked.toString().split('\0').filter(Boolean)])].sort();
    for (const rel of files) {
      const file = path.resolve(root, rel);
      if (!file.startsWith(path.resolve(root) + path.sep) || rel.includes('\uFFFD')) throw new Error('Invalid Git path');
      hash.update(JSON.stringify(rel));
      const stat = await fs.promises.lstat(file).catch((error) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
      });
      if (!stat) { hash.update('missing'); continue; }
      if (stat.isSymbolicLink()) { hash.update('link').update(await fs.promises.readlink(file)); continue; }
      if (!stat.isFile()) throw new Error('Unverifiable worktree object');
      // A tracked path can reach outside the workspace through a replaced parent symlink.
      const real = await fs.promises.realpath(file);
      if (!real.startsWith(path.resolve(root) + path.sep)) throw new Error('Worktree path escaped');
      const contents = createHash('sha256');
      for await (const chunk of fs.createReadStream(file)) contents.update(chunk);
      const after = await fs.promises.lstat(file);
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || after.ino !== stat.ino) throw new Error('Worktree changed during capture');
      hash.update(`file:${stat.mode}:`).update(contents.digest());
    }
    const final = await observe();
    if (!initial.index.equals(final.index) || !initial.untracked.equals(final.untracked) ||
        git_head !== (await git(root, ['rev-parse', '--verify', 'HEAD'])).toString().trim()) throw new Error('Git changed during capture');
    return { git_head, worktree_fingerprint: hash.digest('hex') };
  } catch {
    return { git_head, worktree_fingerprint: null };
  }
}

export function auditFreshness(before: AuditSnapshot, after: AuditSnapshot): 'fresh' | 'stale' | 'unknown' {
  if (before.git_head && after.git_head && before.git_head !== after.git_head) return 'stale';
  if (!before.worktree_fingerprint || !after.worktree_fingerprint) return 'unknown';
  return before.worktree_fingerprint === after.worktree_fingerprint ? 'fresh' : 'stale';
}
