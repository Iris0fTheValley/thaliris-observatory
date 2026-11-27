import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyEdits, modify, parseTree } from 'jsonc-parser';
import type { Runtime } from '../config.ts';
import { expandHome } from '../util/misc.ts';
import type { DesktopProject } from './desktop.ts';
import { NativeError, type NativeClient } from './native.ts';

export interface WorkspaceIdentity { cwd: string; gitRoot?: string }

export const pathIdentity = (cwd: string) => process.platform === 'win32' ? path.normalize(cwd).toLowerCase() : path.normalize(cwd);

function realDirectory(input: string): string {
  if (!path.isAbsolute(input) || (process.platform === 'win32' && path.parse(input).root === '\\') || !fs.statSync(input, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('workspace must be an existing absolute directory');
  }
  return fs.realpathSync.native(input);
}

export function identifyWorkspace(input: string): WorkspaceIdentity {
  const cwd = realDirectory(input);
  // Worktree and submodule gitfiles count. Without a checkout marker the exact
  // directory is the workspace, even when it has no Git metadata.
  let ancestor = cwd;
  while (!fs.existsSync(path.join(ancestor, '.git'))) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return { cwd };
    ancestor = parent;
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|COMMON_DIR|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/i.test(name)));
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return { cwd, gitRoot: realDirectory(root.replace(/\r?\n$/, '')) };
  } catch {
    throw new Error('Git worktree root could not be corroborated for this workspace');
  }
}

export function matchingWorkspace(identity: WorkspaceIdentity, entries: string[]): string | undefined {
  const root = identity.gitRoot && pathIdentity(identity.gitRoot);
  let equivalent: string | undefined;
  for (const entry of entries) {
    let cwd: string;
    try { cwd = realDirectory(expandHome(entry)); } catch { continue; }
    if (pathIdentity(cwd) === pathIdentity(identity.cwd)) return cwd;
    if (!root || equivalent) continue;
    const relative = path.relative(root, pathIdentity(cwd));
    if (relative === '') equivalent = cwd;
    else if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      const candidateRoot = identifyWorkspace(cwd).gitRoot;
      if (candidateRoot && pathIdentity(candidateRoot) === root) equivalent = cwd;
    }
  }
  return equivalent;
}

interface JsonState { bytes: Buffer; source: string; bom: string; data: Record<string, unknown> }
const workspaceKey = 'thalirisWorkspaces';

function readJsonState(file: string): JsonState {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw new Error(`Unsupported UTF-8 in ${file}; original bytes preserved`);
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const source = text.slice(bom.length);
  const data: unknown = JSON.parse(source);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Expected a JSON object in ${file}; original bytes preserved`);
  return { bytes, source, bom, data: data as Record<string, unknown> };
}

function configuredWorkspaces(state: JsonState): string[] | undefined {
  const properties = parseTree(state.source)?.children?.filter((node) => node.children?.[0]?.value === workspaceKey);
  const value = state.data[workspaceKey];
  if ((properties?.length ?? 0) > 1 || (value != null && (!Array.isArray(value) || value.some((item) => typeof item !== 'string')))) {
    throw new Error(`Unsupported ${workspaceKey} layout; original bytes preserved`);
  }
  return (value ?? undefined) as string[] | undefined;
}

export async function registerWorkspace(rt: Runtime, native: NativeClient, identity: WorkspaceIdentity) {
  if (native.audit) throw new NativeError('Audit transport cannot register a workspace');
  const config = readJsonState(rt.configPath);
  const observatoryMatch = matchingWorkspace(identity, configuredWorkspaces(config) ?? rt.config.thalirisWorkspaces);
  const match = (projects: DesktopProject[]) => {
    const roots = projects.flatMap((project) => project.roots.map((root) => ({ ...root, project })));
    const workspace = matchingWorkspace(identity, roots.map((root) => root.path));
    if (!workspace) return;
    const root = roots.find((root) => matchingWorkspace({ cwd: workspace }, [root.path]));
    if (root) return { workspace, project: root.project };
  };
  const existing = match(await native.listDesktopProjects());
  const registered = existing ?? await native.openDesktopProject(observatoryMatch ?? identity.cwd, (projects) => {
    const candidate = match(projects);
    return candidate?.project.nativeId ? candidate : undefined;
  });
  if (!registered) {
    throw new NativeError('Codex Desktop has not confirmed the project. Complete any folder confirmation in Codex Desktop and retry wish_bind.', true);
  }
  const { project, workspace } = registered;
  const nativeProject = project.nativeId && (await native.listProjects()).find((row) => row.id === project.nativeId);
  if (!nativeProject || !matchingWorkspace({ cwd: workspace }, nativeProject.roots.map((root) => root.path))) {
    throw new NativeError('Codex Desktop project and native workspace identity could not be reconciled. Check Codex Desktop before retrying wish_bind.', true);
  }
  const desktop = {
    project_id: nativeProject.id,
    desktop_project_id: project.id,
    workspace,
    registration: existing ? 'existing' as const : 'registered' as const,
  };
  const observatory = mergeObservatoryWorkspace(rt, identity, observatoryMatch ?? workspace);
  return { desktop, observatory };
}

export function mergeObservatoryWorkspace(rt: Runtime, identity: WorkspaceIdentity, cwd: string) {
  const file = rt.configPath;
  const state = readJsonState(file);
  const entries = configuredWorkspaces(state);
  const registered = matchingWorkspace(identity, entries ?? rt.config.thalirisWorkspaces);
  if (registered) {
    if (!matchingWorkspace(identity, rt.config.thalirisWorkspaces)) rt.config.thalirisWorkspaces.push(registered);
    return { workspace: registered, registration: 'existing' } as const;
  }
  // Store the config's existing workspace list even if it had been supplied by defaults.
  const expected = [...(entries ?? rt.config.thalirisWorkspaces), cwd];
  const source = applyEdits(state.source, modify(state.source, entries ? [workspaceKey, -1] : [workspaceKey], entries ? cwd : expected, {}));
  if (JSON.stringify(JSON.parse(source)[workspaceKey]) !== JSON.stringify(expected)) throw new Error(`Cannot merge ${workspaceKey} losslessly`);
  const backup = replaceWorkspaceFile(file, state, source);
  if (!matchingWorkspace(identity, rt.config.thalirisWorkspaces)) rt.config.thalirisWorkspaces.push(cwd);
  return { workspace: cwd, registration: 'registered', backup } as const;
}

function replaceWorkspaceFile(file: string, state: JsonState, source: string) {
  if (!fs.lstatSync(file).isFile()) throw new Error(`Expected a regular registry file: ${file}`);
  const stamp = `${Date.now()}-${crypto.randomUUID()}`;
  const backup = `${file}.wish-backup-${stamp}`;
  const temp = `${file}.wish-tmp-${stamp}`;
  fs.writeFileSync(backup, state.bytes, { flag: 'wx', mode: 0o600 });
  try {
    fs.writeFileSync(temp, state.bom + source, { flag: 'wx', mode: 0o600 });
    if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(state.bytes)) throw new Error(`Concurrent registry change: ${file}; original bytes preserved`);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return backup;
}
