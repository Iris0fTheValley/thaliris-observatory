import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as toml } from 'smol-toml';
import type { Runtime } from './config.ts';
import { editFile, InvalidConfig, object } from './config-storage.ts';
import type { Fields, FileEdit } from './config-storage.ts';

const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'none'];
const read = (file: string) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const string = (v: unknown) => typeof v === 'string' ? v : '';
function writable(file: string) {
  try { fs.accessSync(file, fs.constants.W_OK); return fs.lstatSync(file).isFile(); } catch { return false; }
}
function files(dir: string, matches: RegExp) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && matches.test(e.name)).map(e => path.join(dir, e.name)).sort(); }
  catch { return []; }
}
type Role = { id: string; name: string; filePath: string; model: string; reasoningEffort: string; writable: boolean };

function codexFields(file: string) {
  try {
    const data = toml(read(file));
    return { name: string(data.name), model: string(data.model), reasoningEffort: string(data.model_reasoning_effort), writable: writable(file) };
  } catch { return { name: '', model: '', reasoningEffort: '', writable: false }; }
}

function otherRoles(configPath: string, entries: string[]) {
  const roles: Role[] = [];
  for (const filePath of entries) {
    const id = path.basename(filePath, path.extname(filePath));
    try {
      const text = read(filePath);
      let data: Fields;
      if (filePath.endsWith('.json')) data = JSON.parse(text);
      else if (filePath.endsWith('.toml')) data = toml(text);
      else {
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
        if (!header) continue;
        data = Object.fromEntries([...header.matchAll(/^(name|model|reasoning_effort):[ \t]*([^\r\n#]*?)[ \t]*(?:#.*)?\r?$/gm)].map(m => [m[1], m[2].replace(/^(['"])(.*)\1$/, '$2')]));
      }
      if (typeof data?.model !== 'string' || !data.model) continue;
      roles.push({ id, name: string(data.name) || id, filePath, model: data.model,
        reasoningEffort: string(data.reasoning_effort ?? data.model_reasoning_effort), writable: false });
    } catch { /* Unknown formats are left intact. */ }
  }
  return { detected: roles.length > 0, writable: false, configPath, defaultModel: '', defaultReasoningEffort: '', roles,
    note: roles.length ? '已检测到角色模型，请在对应客户端配置中修改。' : '未检测到 Thaliris 角色模型配置，此分组只读。' };
}

export function harnessRoles(rt: Runtime) {
  const cfg = path.join(rt.config.codexHome, 'config.toml');
  const defaults = codexFields(cfg);
  const roles = files(path.join(rt.config.codexHome, 'agents'), /^thaliris-.*\.toml$/i).map(filePath => {
    const id = path.basename(filePath, '.toml');
    const fields = codexFields(filePath);
    return { id, filePath, ...fields, name: fields.name || id };
  });
  const claude = path.join(rt.config.claudeHome, 'agents');
  const gemini = path.join(os.homedir(), '.gemini', 'config');
  return {
    codex: { detected: fs.existsSync(cfg) || roles.length > 0, writable: defaults.writable || roles.some(r => r.writable),
      configPath: cfg, defaultModel: defaults.model, defaultReasoningEffort: defaults.reasoningEffort, roles,
      note: '角色字段留空时继承 Codex 默认值。' },
    claude: otherRoles(claude, files(claude, /^thaliris-.*\.md$/i)),
    antigravity: otherRoles(gemini, [gemini, path.join(gemini, 'agents'), path.join(gemini, 'roles')].flatMap(dir => files(dir, /^thaliris-.*\.(md|toml|json)$/i))),
  };
}

export function keys(data: unknown, allowed: readonly string[]): asserts data is Fields {
  if (!object(data) || Object.keys(data).some(k => !allowed.includes(k))) throw new InvalidConfig('Unsupported configuration field');
}
function modelValue(value: unknown, isEffort: boolean) {
  if (typeof value !== 'string' || value.length > 256 || /[\x00-\x1f\x7f]/.test(value) ||
      (value !== '' && (value !== value.trim() || (isEffort && !effort.includes(value))))) throw new InvalidConfig('Invalid model or reasoning effort');
  return value;
}

// Validate the full semantic tree to disambiguate comments, nested tables and multiline strings.
// Only the targeted scalar's bytes change. Unrepresentable source layouts are left intact.
function editToml(file: string, fields: Fields, isDefault: boolean) {
  if (!writable(file)) throw new InvalidConfig('Codex configuration is read-only');
  return editFile(file, source => {
    const expected = toml(source);
    for (const [name, value] of Object.entries(fields)) {
      const key = name === 'model' || name === 'defaultModel' ? 'model' : 'model_reasoning_effort';
      const val = modelValue(value, key === 'model_reasoning_effort');
      if (val === expected[key] || (!val && !Object.hasOwn(expected, key))) continue;
      const exists = Object.hasOwn(expected, key);
      if (!val) delete expected[key]; else expected[key] = val;
      if (!exists) {
        source = key + ' = ' + JSON.stringify(val) + (source.includes('\r\n') ? '\r\n' : '\n') + source;
        continue;
      }
      const field = '(?:' + key + '|"' + key + '"|\'' + key + '\')';
      const pattern = new RegExp('^([ \\t]*' + field + '[ \\t]*=[ \\t]*)(["\'])', 'gm');
      let replacement: string | undefined;
      for (const match of source.matchAll(pattern)) {
        const start = match.index! + match[1].length;
        const quote = match[2];
        const multiline = source.startsWith(quote.repeat(3), start);
        let end = start + (multiline ? 3 : 1);
        while (end < source.length) {
          if (quote === '"' && source[end] === '\\') { end += 2; continue; }
          if (source[end] !== quote) { end++; continue; }
          if (!multiline) { end++; break; }
          const run = end;
          while (source[end] === quote) end++;
          if (end - run >= 3) break;
        }
        const candidate = source.slice(0, match.index) + (val ? match[1] + JSON.stringify(val) : '') + source.slice(end);
        try { if (isDeepStrictEqual(toml(candidate), expected)) { replacement = candidate; break; } } catch { /* Try the next matching line. */ }
      }
      if (replacement === undefined) throw new InvalidConfig(isDefault ? 'Unsupported Codex default field layout' : 'Unsupported Codex role field layout');
      source = replacement;
    }
    return { source, validate(text) { if (!isDeepStrictEqual(toml(text), expected)) throw new Error('TOML verification failed'); } };
  });
}

export function editHarness(rt: Runtime, input: unknown): FileEdit[] {
  keys(input, ['codex']);
  keys(input.codex, ['defaultModel', 'defaultReasoningEffort', 'roles']);
  const { roles, ...defaults } = input.codex;
  const inventory = harnessRoles(rt).codex;
  const edits = Object.keys(defaults).length ? [editToml(inventory.configPath, defaults, true)] : [];
  if (roles !== undefined) {
    if (!Array.isArray(roles)) throw new InvalidConfig('Invalid Codex roles');
    const seen = new Set<string>();
    for (const role of roles) {
      keys(role, ['id', 'model', 'reasoningEffort']);
      const { id, ...values } = role;
      const row = inventory.roles.find(r => r.id === id);
      if (!row || seen.has(row.id)) throw new InvalidConfig('Unknown or duplicate Codex role');
      seen.add(row.id);
      edits.push(editToml(row.filePath, values, false));
    }
  }
  return edits;
}
