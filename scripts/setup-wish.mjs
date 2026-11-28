import { resolveObservatoryHome } from '../shared/defaults.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { defaultWishRules } from '../server/src/wish/rules.ts';
import { readPrompt } from '../server/src/wish/prompts.ts';

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), '..');
const entrypoint = path.join(root, 'server', 'src', 'wish', 'mcp.ts');
const legacyEntrypoint = path.resolve(root, '..', 'dsh', 'agent-bridge', 'bin', 'codex-mcp.mjs');
const samePath = (a, b) => process.platform === 'win32' ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() : path.normalize(a) === path.normalize(b);
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const pointsTo = (entry, file) => typeof entry?.command === 'string' &&
  (samePath(entry.command, process.execPath) || /^node(?:js)?(?:\.exe)?$/i.test(path.basename(entry.command))) &&
  (entry.type == null || entry.type === 'stdio') && !Object.hasOwn(entry, 'url') && !Object.hasOwn(entry, 'serverUrl') &&
  Array.isArray(entry.args) && entry.args.length === 1 && typeof entry.args[0] === 'string' &&
  path.isAbsolute(entry.args[0]) && samePath(entry.args[0], file);
// Avoid reformatting adjacent properties that can contain user-owned bytes.
const editJson = (source, keys, value) => applyEdits(source, modify(source, keys, value, {}));

function configuredServers(source) {
  const errors = [];
  const data = parse(source, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error('Invalid MCP JSONC configuration; original bytes preserved');
  if (!isObject(data) || (data.mcpServers != null && !isObject(data.mcpServers))) throw new Error('MCP configuration must contain an object of servers');
  return data.mcpServers ?? {};
}

function installedEntry(servers) {
  return Object.entries(servers).find(([, entry]) => pointsTo(entry, entrypoint));
}

export function readWishServer(file) {
  const entry = installedEntry(configuredServers(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  if (!entry) throw new Error(`Wish MCP server is missing from ${file}; run scripts/setup-wish.mjs`);
  return { name: entry[0], config: entry[1] };
}

export function configureWishServer(text, server) {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  let source = text.slice(bom.length);
  if (!source.trim()) return { text: bom + JSON.stringify({ mcpServers: { codex: server } }, null, 2) + '\n', name: 'codex' };
  const servers = configuredServers(source);
  const installed = installedEntry(servers);
  let name = installed?.[0] ?? 'codex';
  if (!installed && Object.hasOwn(servers, 'codex') && !pointsTo(servers.codex, legacyEntrypoint)) {
    name = 'thaliris-wish';
    for (let suffix = 2; Object.hasOwn(servers, name); suffix++) name = `thaliris-wish-${suffix}`;
  }
  const edit = (keys, value) => { source = editJson(source, keys, value); };
  const entryKeys = ['mcpServers', name];
  if (Object.hasOwn(servers, name)) {
    const current = servers[name];
    if (current.command !== server.command) edit([...entryKeys, 'command'], server.command);
    if (JSON.stringify(current.args) !== JSON.stringify(server.args)) edit([...entryKeys, 'args'], server.args);
    if (current.env == null) edit([...entryKeys, 'env'], server.env);
    else for (const [key, value] of Object.entries(server.env)) if (current.env[key] !== value) edit([...entryKeys, 'env', key], value);
  } else if (parse(source, [], { allowTrailingComma: true }).mcpServers === null) {
    edit(['mcpServers'], { [name]: server });
  } else edit(entryKeys, server);
  // Refuse ambiguous duplicate JSON keys that make the text edit ineffective.
  const result = configuredServers(source)[name];
  if (result?.command !== server.command || JSON.stringify(result.args) !== JSON.stringify(server.args) ||
      !Object.entries(server.env).every(([key, value]) => result.env?.[key] === value)) throw new Error('Ambiguous MCP configuration; original bytes preserved');
  return { text: bom + source, name };
}

const begin = '<!-- thaliris-wish:begin -->', end = '<!-- thaliris-wish:end -->';

export function configureWishRules(text, file, rules = defaultWishRules) {
  if (rules.includes(begin) || rules.includes(end)) throw new Error('Custom wishRules cannot contain managed rule markers');
  const i = text.indexOf(begin), j = text.indexOf(end);
  if ((i >= 0) !== (j >= 0) || (i >= 0 && (i >= j || text.indexOf(begin, i + begin.length) >= 0 || text.indexOf(end, j + end.length) >= 0))) {
    throw new Error(`Ambiguous managed rule block: ${file}; original bytes preserved`);
  }
  const newline = text.match(/\r?\n/)?.[0] ?? '\n';
  const body = rules.replace(/\r\n?/g, '\n');
  const block = `${begin}\n${body}${body.endsWith('\n') ? '' : '\n'}${end}`.replaceAll('\n', newline);
  if (i >= 0) return text.slice(0, i) + block + text.slice(j + end.length);
  return text + (text && text !== '\uFEFF' && !text.endsWith('\n') ? newline : '') + block + newline;
}

function setup(rulesOnly) {
  const home = os.homedir();
  const observatoryHome = resolveObservatoryHome();
  const rules = readPrompt(observatoryHome, 'wishRules');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backups = [];
  let changed = false;
  let codexExecutable = path.join(home, 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  if (!rulesOnly && process.platform === 'win32') {
    try {
      const installed = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop).InstallLocation'],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const directory of installed.trim().split(/\r?\n/)) {
        if (!path.isAbsolute(directory)) continue;
        const candidate = path.join(directory, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(candidate)) {
          codexExecutable = candidate;
          break;
        }
      }
    } catch { /* Installed-package discovery is optional for setup. */ }
  }
  function merge(file, transform) {
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (before && !fs.lstatSync(file).isFile()) throw new Error(`Expected a regular settings file: ${file}`);
    const text = before?.toString('utf8') ?? '';
    if (before && !Buffer.from(text).equals(before)) throw new Error(`Unsupported text encoding: ${file}; original bytes preserved`);
    const after = Buffer.from(transform(text));
    if (before?.equals(after)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (before) { const backup = `${file}.wish-backup-${stamp}`; fs.writeFileSync(backup, before, { flag: 'wx', mode: 0o600 }); backups.push({ file, backup }); }
    const tmp = `${file}.wish-tmp-${process.pid}`;
    fs.writeFileSync(tmp, after, { flag: 'wx', mode: 0o600 });
    try {
      const current = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if ((before === null) !== (current === null) || (before && (!fs.lstatSync(file).isFile() || !before.equals(current)))) throw new Error(`Concurrent change: ${file}; preserved, retry after inspection`);
      fs.renameSync(tmp, file);
      changed = true;
    } finally { fs.rmSync(tmp, { force: true }); }
    console.log(`Merged ${file}`);
  }
  const legacyGeminiRules = path.join(home, '.gemini', 'config', 'GEMINI.md');
  const rulesFiles = [path.join(home, '.claude', 'CLAUDE.md'), path.join(home, '.gemini', 'GEMINI.md')];
  if (fs.existsSync(legacyGeminiRules)) rulesFiles.push(legacyGeminiRules);
  for (const file of rulesFiles) {
    merge(file, (text) => configureWishRules(text, file, rules));
  }
  if (!rulesOnly) {
    const clients = [
      [path.join(home, '.claude.json'), 'claude-code'],
      [path.join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'), 'claude-desktop'],
      [path.join(home, '.gemini', 'config', 'mcp_config.json'), 'antigravity'],
    ];
    for (const [file, clientKind] of clients) {
      const server = {
        command: process.execPath,
        args: [entrypoint],
        env: { OBSERVATORY_HOME: observatoryHome, WISH_CLIENT_KIND: clientKind },
      };
      merge(file, (text) => {
        const selected = configureWishServer(text, server);
        console.log(`Wish MCP entry ${selected.name} in ${file}`);
        return selected.text;
      });
    }
    merge(path.join(observatoryHome, 'config.json'), (text) => {
      const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
      let source = text.slice(bom.length);
      if (!source.trim()) source = '{}\n';
      const data = JSON.parse(source);
      const workspaces = data.thalirisWorkspaces;
      if (workspaces != null && !Array.isArray(workspaces)) throw new Error('Expected an Observatory workspace array; original bytes preserved');
      if (JSON.stringify(data.codexCommand) !== JSON.stringify([codexExecutable])) source = editJson(source, ['codexCommand'], [codexExecutable]);
      if (workspaces == null) source = editJson(source, ['thalirisWorkspaces'], [root]);
      else if (!workspaces.includes(root)) source = editJson(source, ['thalirisWorkspaces', -1], root);
      return bom + source;
    });
    const oldRule = path.join(home, '.gemini', 'config', 'rules', 'wish-layer.md');
    if (fs.existsSync(oldRule) && fs.lstatSync(oldRule).isFile()) {
      const bytes = fs.readFileSync(oldRule);
      // Previous shipped, standalone managed block. A user's edited file stays in place.
      const oldDigests = [
        '231e01750242ef31f787bf45521ed5fe92377f7b26af4419019b011c6a19994a',
        'bf0a2797676532b409fcfa4fe1bfa19223904440b8d9e1b5b0c4d8b4bc281691',
        '278923758e36a3dd306277b160584cf4d99c15b259d8b5898427a315f478d9e1',
      ];
      if (bytes.equals(Buffer.from(configureWishRules('', oldRule))) || oldDigests.includes(createHash('sha256').update(bytes).digest('hex'))) {
        const backup = `${oldRule}.wish-backup-${stamp}`;
        if (fs.existsSync(backup) || !fs.readFileSync(oldRule).equals(bytes)) throw new Error(`Concurrent change: ${oldRule}; original bytes preserved`);
        fs.renameSync(oldRule, backup); backups.push({ file: oldRule, backup }); changed = true;
      }
    }
  }
  if (changed && !rulesOnly) {
    fs.mkdirSync(path.join(observatoryHome, 'setup'), { recursive: true });
    fs.writeFileSync(path.join(observatoryHome, 'setup', `wish-${stamp}.json`), JSON.stringify({ root, backups }, null, 2));
  }
  if (rulesOnly) for (const { backup } of backups) console.log(`Backup ${backup}`);
  console.log(rulesOnly
    ? 'Rules synchronized. Existing rule files changed in this run have exact byte backups beside them.'
    : 'Setup complete. Existing settings preserved; exact byte backups recorded under Observatory setup. MCP initialize also supplies symmetric rules to Desktop clients.');
}

if (process.argv[1] && samePath(path.resolve(process.argv[1]), script)) {
  const options = process.argv.slice(2);
  if (options.length > 1 || (options.length === 1 && options[0] !== '--rules-only')) throw new Error('Usage: node scripts/setup-wish.mjs [--rules-only]');
  setup(options.length === 1);
}
