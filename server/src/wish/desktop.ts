import fs from 'node:fs';
import { watch } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const registryName = '.codex-global-state.sqlite';
const projectsKey = 'local-projects';
const mappingKey = 'app-server-project-id-by-legacy-project-id-by-host';

export interface DesktopProject {
  id: string;
  roots: { path: string }[];
  nativeId?: string;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// The desktop app owns changes and publication to its renderer. We only read
// its persisted project identities from the verified SQLite-backed App build.
export function readDesktopProjects(home: string): DesktopProject[] {
  const file = path.join(home, registryName);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('Codex Desktop project registry is unavailable');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 1500 });
  try {
    const rows = db.prepare('SELECT key, value FROM settings WHERE scope = ? AND key IN (?, ?, ?)')
      .all('global', projectsKey, mappingKey, 'project-order');
    const state = new Map(rows.map(({ key, value }) => {
      if (typeof key !== 'string' || typeof value !== 'string') throw new Error('Unsupported Codex Desktop project registry');
      return [key, JSON.parse(value) as unknown] as const;
    }));
    const projects = state.has(projectsKey) ? objectRecord(state.get(projectsKey)) : {};
    const mappings = state.has(mappingKey) ? objectRecord(state.get(mappingKey)) : {};
    const order = state.get('project-order') ?? [];
    if (!projects || !mappings || !Array.isArray(order) || order.some((id) => typeof id !== 'string')) {
      throw new Error('Unsupported Codex Desktop project registry');
    }
    const host = `local:${home}`;
    const hostMapping = Object.hasOwn(mappings, host) ? objectRecord(mappings[host]) : {};
    if (!hostMapping) throw new Error('Unsupported Codex Desktop project identity map');
    return [...new Set([...order, ...Object.keys(projects)])].filter((id) => Object.hasOwn(projects, id)).map((id) => {
      const project = objectRecord(projects[id]);
      const roots = project?.rootPaths;
      const nativeId = Object.hasOwn(hostMapping, id) ? hostMapping[id] : undefined;
      if (!id || project?.id !== id || !Array.isArray(roots) || roots.some((root) => typeof root !== 'string' || !root) ||
          (nativeId !== undefined && (typeof nativeId !== 'string' || !nativeId))) {
        throw new Error('Unsupported Codex Desktop project identity');
      }
      return { id, roots: roots.map((root: string) => ({ path: root })), nativeId };
    });
  } finally {
    db.close();
  }
}

export async function observeDesktopProjects<T>(home: string, match: (projects: DesktopProject[]) => T | undefined, launch: () => Promise<void>) {
  const deadline = AbortSignal.timeout(12_000);
  const changes = watch(home, { signal: deadline });
  try {
    await launch();
    const visible = match(readDesktopProjects(home));
    if (visible) return visible;
    for await (const { filename } of changes) {
      if (filename !== null && filename !== registryName && !filename.startsWith(`${registryName}-`)) continue;
      const registered = match(readDesktopProjects(home));
      if (registered) return registered;
    }
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError' && deadline.aborted)) throw error;
  } finally {
    await changes.return?.();
  }
  return match(readDesktopProjects(home));
}
