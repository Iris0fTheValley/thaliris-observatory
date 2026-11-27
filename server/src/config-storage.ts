import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, findNodeAtLocation, modify, parseTree } from 'jsonc-parser';
import type { Node } from 'jsonc-parser';

export class InvalidConfig extends Error {}
export type Fields = Record<string, unknown>;
export const object = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export type FileEdit = { file: string; before: Buffer | null; after: Buffer; validate(bytes: Buffer): void };
export type Setting = { path: string[]; value: unknown };

function contents(file: string): Buffer | null {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Error('Expected a regular configuration file');
  return fs.readFileSync(file);
}

export function editFile(file: string, make: (source: string) => { source: string; validate(source: string): void }, initial = ''): FileEdit {
  const before = contents(file);
  const text = before?.toString('utf8') ?? initial;
  if (before && !Buffer.from(text).equals(before)) throw new Error('Unsupported configuration encoding');
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const next = make(text.slice(bom.length));
  const after = Buffer.from(bom + next.source);
  const validate = (bytes: Buffer) => {
    if (!bytes.equals(after)) throw new Error('Configuration bytes differ from saved candidate');
    next.validate(bytes.toString('utf8').slice(bom.length));
  };
  validate(after);
  return { file, before, after, validate };
}

function parseObject(source: string) {
  const data = JSON.parse(source) as unknown;
  if (!object(data)) throw new Error('Expected configuration object');
  const visit = (node: Node) => {
    if (node.type === 'object') {
      const keys = node.children?.map((child) => child.children![0].value) ?? [];
      if (new Set(keys).size !== keys.length) throw new Error('Duplicate configuration fields');
    }
    node.children?.forEach(visit);
  };
  visit(parseTree(source)!);
  return data;
}

export function editSettings(file: string, settings: Setting[]): FileEdit {
  return editFile(file, (source) => {
    const expected = parseObject(source);
    for (const { path, value } of settings) {
      if (value === undefined && !findNodeAtLocation(parseTree(source)!, path)) continue;
      let parent = expected;
      for (const key of path.slice(0, -1)) {
        if (!Object.hasOwn(parent, key)) parent[key] = {};
        if (!object(parent[key])) throw new Error('Invalid nested configuration');
        parent = parent[key] as Fields;
      }
      const key = path.at(-1)!;
      if (isDeepStrictEqual(parent[key], value)) continue;
      if (value === undefined) delete parent[key];
      else parent[key] = value;
      source = applyEdits(source, modify(source, path, value, {}));
    }
    const validate = (text: string) => {
      if (!isDeepStrictEqual(parseObject(text), expected)) throw new Error('Configuration values failed verification');
    };
    return { source, validate };
  }, '{}\n');
}

function same(a: Buffer | null, b: Buffer | null) { return a === null ? b === null : b !== null && a.equals(b); }

/** All transforms and semantic validation finish before creating even the first backup. */
export function commitEdits(edits: FileEdit[]) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();
  const changed = edits.filter((e) => !same(e.before, e.after));
  const backups: string[] = [];
  const staged = new Map<FileEdit, string>();
  const committed: FileEdit[] = [];
  try {
    for (const e of changed) {
      if (!same(contents(e.file), e.before)) throw new Error('Configuration changed before save');
      if (e.before !== null) {
        const backup = e.file + '.wish-backup-' + stamp;
        fs.writeFileSync(backup, e.before, { flag: 'wx', mode: 0o600 });
        backups.push(backup);
      }
      const tmp = e.file + '.tmp-' + process.pid;
      const fd = fs.openSync(tmp, 'wx', 0o600);
      staged.set(e, tmp);
      try { fs.writeFileSync(fd, e.after); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      e.validate(fs.readFileSync(tmp));
    }
    for (const e of changed) {
      if (!same(contents(e.file), e.before)) throw new Error('Configuration changed during save');
      fs.renameSync(staged.get(e)!, e.file);
      staged.delete(e);
      committed.push(e);
      e.validate(fs.readFileSync(e.file));
    }
    return backups;
  } catch (error) {
    for (const e of committed.reverse()) {
      // A concurrent editor may own the current bytes. Keep that editor's data and the exact backup.
      if (!same(contents(e.file), e.after)) continue;
      if (e.before === null) fs.unlinkSync(e.file);
      else {
        const tmp = e.file + '.rollback-' + stamp;
        fs.writeFileSync(tmp, e.before, { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, e.file);
      }
    }
    throw error;
  } finally {
    for (const tmp of staged.values()) fs.rmSync(tmp, { force: true });
  }
}
