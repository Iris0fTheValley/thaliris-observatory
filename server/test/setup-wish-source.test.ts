import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, type ParseError } from 'jsonc-parser';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defaultWishRules } from '../src/wish/rules.ts';

const setupScript = fileURLToPath(new URL('../../scripts/setup-wish.mjs', import.meta.url));
const wishEntrypoint = fileURLToPath(new URL('../src/wish/mcp.ts', import.meta.url));
const clients = [
  { relative: '.claude.json', kind: 'claude-code' },
  { relative: path.join('AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'), kind: 'claude-desktop' },
  { relative: path.join('.gemini', 'config', 'mcp_config.json'), kind: 'antigravity' },
];

function parseJsonc(text: string) {
  const errors: ParseError[] = [];
  const data = parse(text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true });
  assert.deepEqual(errors, []);
  return data as any;
}

function writeFixture(file: string) {
  const text = `\uFEFF// retained leading comment\r\n{\r\n  "mcpServers": {\r\n    "wish": {\r\n      "command": ${JSON.stringify(process.execPath)},\r\n      "args": [${JSON.stringify(wishEntrypoint)}],\r\n      "env": { "KEEP": "client value", "OBSERVATORY_HOME": "stale-home", "WISH_CLIENT_KIND": "stale-kind", "FUTURE_ENV": { "preserve": true } },\r\n      "futureServerField": { "preserve": true } // retained inline comment\r\n    }\r\n  },\r\n  "unknownRoot":  1e+15\r\n}\r\n// retained trailing comment\r\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(text, 'utf8'));
  return Buffer.from(text, 'utf8');
}

function matchingBackups(file: string) {
  const base = path.basename(file) + '.wish-backup-';
  return fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(base)).map((name) => path.join(path.dirname(file), name));
}

function snapshot(files: string[]) {
  return files.map((file) => ({
    file,
    contents: fs.readFileSync(file).toString('base64'),
    backups: matchingBackups(file).map((backup) => ({ backup, contents: fs.readFileSync(backup).toString('base64') })),
  }));
}

test('setup stamps each supported MCP client, preserves JSONC bytes and existing env, and is idempotent', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-wish-source-'));
  const home = path.join(temp, 'home');
  fs.mkdirSync(home);

  try {
    const files = clients.map(({ relative }) => path.join(home, relative));
    const originals = files.map((file) => writeFixture(file));
    const run = () => execFileSync(process.execPath, [setupScript], {
      env: { ...process.env, HOME: home, USERPROFILE: home, OBSERVATORY_HOME: path.join(home, '.thaliris-observatory') },
      encoding: 'utf8',
      windowsHide: true,
    });

    assert.match(run(), /Setup complete/);

    for (const [index, client] of clients.entries()) {
      const file = files[index];
      const text = fs.readFileSync(file, 'utf8');
      const data = parseJsonc(text);
      const server = data.mcpServers.wish;
      assert.equal(server.env.WISH_CLIENT_KIND, client.kind);
      assert.equal(server.env.OBSERVATORY_HOME, path.join(home, '.thaliris-observatory'));
      assert.equal(server.env.KEEP, 'client value');
      assert.deepEqual(server.env.FUTURE_ENV, { preserve: true });
      assert.deepEqual(server.futureServerField, { preserve: true });
      assert.equal(data.unknownRoot, 1e+15);
      assert.ok(text.startsWith('\uFEFF// retained leading comment\r\n'));
      assert.ok(text.includes('} // retained inline comment\r\n'));
      assert.ok(text.endsWith('}\r\n// retained trailing comment\r\n'));
      const backups = matchingBackups(file);
      assert.equal(backups.length, 1, `${client.kind} gets one exact backup`);
      assert.deepEqual(fs.readFileSync(backups[0]), originals[index]);
    }

    const afterFirstRun = snapshot(files);
    assert.doesNotMatch(run(), /Merged/);
    assert.deepEqual(snapshot(files), afterFirstRun);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('rules-only sync and MCP initialize read the same Observatory override and fall back after reset', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-rules-sync-'));
  const home = path.join(temp, 'clients');
  const observatory = path.join(temp, 'observatory');
  const env = { HOME: home, USERPROFILE: home, OBSERVATORY_HOME: observatory };
  const custom = '  第一行\r\n第二行  ';
  const begin = '<!-- thaliris-wish:begin -->';
  const end = '<!-- thaliris-wish:end -->';
  const before = `\uFEFF保留  \r\n${begin}\r\nold\r\n${end}\r\n保留尾部\r\n`;
  const rulesFiles = ['.claude/CLAUDE.md', '.gemini/GEMINI.md', '.gemini/config/GEMINI.md'].map((name) => path.join(home, name));
  const run = () => execFileSync(process.execPath, [setupScript, '--rules-only'], { env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true });
  const instructions = async () => {
    const client = new Client({ name: 'rules-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [wishEntrypoint], env }));
      return client.getInstructions();
    } finally { await client.close(); }
  };
  try {
    fs.mkdirSync(observatory);
    const promptFile = path.join(observatory, 'wish-prompts.json');
    fs.writeFileSync(promptFile, JSON.stringify({ wishRules: custom }));
    for (const file of rulesFiles) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, before);
    }
    assert.equal(await instructions(), custom);
    assert.match(run(), /Rules synchronized/);
    for (const file of rulesFiles) {
      assert.equal(fs.readFileSync(file, 'utf8'), before.replace('old', custom));
      const backups = matchingBackups(file);
      assert.equal(backups.length, 1);
      assert.deepEqual(fs.readFileSync(backups[0]), Buffer.from(before));
    }
    assert.doesNotMatch(run(), /Merged|Backup /);
    fs.writeFileSync(promptFile, JSON.stringify({ wakeReport: 'retained' }));
    assert.equal(await instructions(), defaultWishRules);
    run();
    for (const file of rulesFiles) {
      assert.equal(fs.readFileSync(file, 'utf8'), before.replace('old\r\n', defaultWishRules.replaceAll('\n', '\r\n')));
    }
    for (const { relative } of clients) assert.equal(fs.existsSync(path.join(home, relative)), false);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
