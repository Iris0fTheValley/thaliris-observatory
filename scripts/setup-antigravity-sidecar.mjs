import {
  DEFAULT_ANTIGRAVITY_EXE_SEGMENTS, DEFAULT_LOOPBACK_HOST, DEFAULT_WISH_LOOP, DEFAULT_SIDECAR_PORT,
  defaultAntigravityExecutable, resolveObservatoryHome,
} from '../shared/defaults.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEdits, modify, parse, parseTree } from 'jsonc-parser';

const name = 'thaliris-wish-relay';
const executableName = DEFAULT_ANTIGRAVITY_EXE_SEGMENTS.at(-1);
const nodeEntrypoint = fileURLToPath(new URL('./antigravity-wish-sidecar.mjs', import.meta.url));
const stopEntrypoint = fileURLToPath(new URL('./antigravity-wish-stop.mjs', import.meta.url));
const regularObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function fileStat(filename) {
  try {
    return fs.lstatSync(filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function prepareManifest(original, manifest) {
  if (!original) return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const text = original.toString('utf8');
  if (!Buffer.from(text).equals(original)) throw new Error('Unsupported manifest encoding');
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  let source = text.slice(bom.length);
  const errors = [];
  const current = parse(source, errors);
  if (errors.length || !regularObject(current)) throw new Error('Invalid existing Sidecar manifest');
  if (Object.hasOwn(current, 'builtin')) throw new Error('Existing Sidecar uses a mutually exclusive builtin');
  const properties = parseTree(source)?.children ?? [];
  assertUniqueKeys(properties);
  if (current.env !== undefined) {
    if (!regularObject(current.env)) throw new Error('Existing Sidecar environment must be an object');
    assertUniqueKeys(properties.find(({ children }) => children[0].value === 'env').children[1].children ?? []);
  }
  const edit = (keys, value, previous) => {
    if (JSON.stringify(previous) !== JSON.stringify(value)) source = applyEdits(source, modify(source, keys, value, {}));
  };
  const { env, ...settings } = manifest;
  // Older generated manifests always pinned the checkout. The new Observatory
  // home field distinguishes current manifests, including explicit pins.
  const previousEnv = current.env ?? {};
  if (!Object.hasOwn(env, 'WISH_SIDECAR_WORKSPACE') && !Object.hasOwn(previousEnv, 'OBSERVATORY_HOME') &&
      current.command === settings.command && current.restart_policy === settings.restart_policy &&
      JSON.stringify(current.args) === JSON.stringify(settings.args) &&
      previousEnv.WISH_SIDECAR_MANIFEST === env.WISH_SIDECAR_MANIFEST &&
      typeof previousEnv.WISH_SIDECAR_SECRETS_HOME === 'string') {
    const oldDefault = fs.realpathSync.native(path.dirname(path.dirname(nodeEntrypoint)));
    if (previousEnv.WISH_SIDECAR_WORKSPACE === oldDefault) edit(['env', 'WISH_SIDECAR_WORKSPACE'], undefined, oldDefault);
  }
  for (const [key, value] of Object.entries(settings)) edit([key], value, current[key]);
  for (const [key, value] of Object.entries(env)) edit(['env', key], value, current.env?.[key]);
  return Buffer.from(bom + source);
}

function assertUniqueKeys(properties) {
  const keys = properties.map(({ children }) => children[0].value);
  if (keys.length !== new Set(keys).size) throw new Error('Duplicate Sidecar manifest properties');
}

function installManifest(home, filename, manifest) {
  let directory = home;
  for (const segment of ['.gemini', 'config', 'sidecars', name]) {
    directory = path.join(directory, segment);
    const stat = fileStat(directory);
    if (stat && !stat.isDirectory()) throw new Error('Expected regular Sidecar configuration directories');
    if (!stat) fs.mkdirSync(directory);
  }
  const stat = fileStat(filename);
  if (stat && !stat.isFile()) throw new Error('Expected a regular Sidecar manifest');
  const before = stat ? fs.readFileSync(filename) : undefined;
  const after = prepareManifest(before, manifest);
  if (before?.equals(after)) return { status: 'unchanged' };
  const suffix = randomUUID();
  const temporary = `${filename}.${suffix}.tmp`;
  const backup = before && `${filename}.wish-backup-${suffix}`;
  try {
    fs.writeFileSync(temporary, after, { flag: 'wx', mode: stat ? stat.mode & 0o777 : 0o600 });
    if (backup) fs.writeFileSync(backup, before, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { status: 'written', ...(backup && { backup }) };
}

function run() {
  const args = process.argv.slice(2);
  let workspace;
  const workspaceFlag = args.indexOf('--workspace');
  if (workspaceFlag >= 0) {
    workspace = args[workspaceFlag + 1];
    if (!workspace || workspace.startsWith('--')) throw new Error('--workspace requires a directory');
    args.splice(workspaceFlag, 2);
    workspace = fs.realpathSync.native(path.resolve(workspace));
    if (!fs.statSync(workspace).isDirectory()) throw new Error('--workspace requires a directory');
  }
  const [mode = '--dry-run', ...extra] = args;
  if (extra.length || !['--dry-run', '--apply'].includes(mode)) {
    throw new Error('Usage: node scripts/setup-antigravity-sidecar.mjs [--dry-run|--apply] [--workspace <directory>]');
  }
  const rawPort = process.env.WISH_SIDECAR_PORT ?? String(DEFAULT_SIDECAR_PORT);
  const port = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65535) throw new Error('WISH_SIDECAR_PORT must be a TCP port');

  const home = os.homedir();
  const antigravityDirectory = path.join(home, '.gemini', 'config');
  const dataDir = path.join(home, '.gemini', 'antigravity', 'sidecar_data', name, 'data');
  const file = path.join(antigravityDirectory, 'sidecars', name, 'sidecar.json');
  const observatoryHome = resolveObservatoryHome();
  const env = { WISH_SIDECAR_PORT: String(port), ...(workspace && { WISH_SIDECAR_WORKSPACE: workspace }),
    WISH_SIDECAR_SECRETS_HOME: observatoryHome, OBSERVATORY_HOME: observatoryHome,
    WISH_SIDECAR_MANIFEST: file };
  if (process.platform === 'win32') {
    const executable = process.env.WISH_SIDECAR_AGENTAPI_EXE ?? defaultAntigravityExecutable();
    if (!path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== executableName) {
      throw new Error('WISH_SIDECAR_AGENTAPI_EXE must be an absolute ' + executableName + ' path');
    }
    env.WISH_SIDECAR_AGENTAPI_EXE = executable;
  }
  const manifest = {
    command: process.execPath,
    args: [nodeEntrypoint],
    restart_policy: 'always',
    env,
  };
  // Antigravity runs Hook handler command strings in its shell. Both paths are static local files.
  const hookArgument = (value) => {
    if (process.platform !== 'win32') return `'${value.replaceAll("'", "'\"'\"'")}'`;
    if (/["%!$`\r\n]/.test(value)) throw new Error('The Antigravity Hook needs paths safe for the Windows shell');
    return `"${value.replaceAll('\\', '/')}"`;
  };
  const hookCommand = `node ${hookArgument(stopEntrypoint)} ${hookArgument(dataDir)}`;
  const receipt = mode === '--apply' ? installManifest(home, file, manifest) : { status: 'dry-run' };
  console.log(JSON.stringify({
    file, ...receipt, manifest,
    antigravity_config: { sidecars: { [name]: { enabled: true, projectId: '<Antigravity project ID>' } } },
    antigravity_hooks_file: path.join(antigravityDirectory, 'hooks.json'),
    antigravity_hooks: { [name]: { Stop: [{ type: 'command', command: hookCommand }] } },
    observatory_config: { wish_relay: { antigravity_url: `http://${DEFAULT_LOOPBACK_HOST}:${port}/wish`, timeout_ms: DEFAULT_WISH_LOOP.relayTimeoutMs } },
    shared_environment: ['WISH_WAKE_WEBHOOK_SECRET'],
  }, null, 2));
}

try {
  run();
} catch (error) {
  console.error('Wish Sidecar setup failed', error.message);
  process.exitCode = 1;
}
