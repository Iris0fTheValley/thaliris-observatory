import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
  const workflow = fs.readFileSync(new URL('../../docs/wish-workflow.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.equal(workflow.slice(workflow.indexOf(begin) + begin.length + 1, workflow.indexOf(end)), defaultWishRules);
  assert.equal(defaultWishRules.trimEnd().split('\n').length, 12);
  assert.match(defaultWishRules, /已知确切路径且 ≤2 个文件才直接局部 read_file/);
  assert.match(defaultWishRules, /上游许愿层在里程碑闭环后再按需换代，二者不混用/);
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
    const afterDefault = snapshot(rulesFiles);
    assert.doesNotMatch(run(), /Merged|Backup /);
    assert.deepEqual(snapshot(rulesFiles), afterDefault);
    for (const { relative } of clients) assert.equal(fs.existsSync(path.join(home, relative)), false);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('stdio Wish status forwards the same private caller metadata as bind and send', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-status-mcp-'));
  const requests: any[] = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(home, 'wish-connection.json'), JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token: 'fixture' }));
  const client = new Client({ name: 'Claude Code', version: '1' });
  t.after(async () => {
    await client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [wishEntrypoint],
    env: { HOME: home, USERPROFILE: home, OBSERVATORY_HOME: home, WISH_CALLER_SESSION_ID: 'frontend-session', WISH_CALLER_CWD: home } }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 8);
  const args = [
    { workspace: home },
    { workspace: home, goal: 'Fixture', context_pointers: [], acceptance: ['Fixture accepted'], autonomy: 'Fixture only' },
    { workspace: home },
  ];
  for (const [index, name] of ['wish_bind', 'wish_send', 'wish_status'].entries()) {
    const result = await client.callTool({ name, arguments: args[index] });
    assert.equal(result.isError, false);
  }
  for (const [index, name] of ['wish_bind', 'wish_send', 'wish_status'].entries()) {
    assert.deepEqual(requests[index], { name, arguments: args[index],
      call_metadata: { client_kind: 'claude-code', client_name: 'Claude Code', caller_session_id: 'frontend-session', caller_cwd: home } });
  }
});

test('Windows setup picks a valid install location from multiline AppX output and falls back on probe errors',
  { skip: process.platform !== 'win32' }, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-appx-probe-'));
    try {
      const installed = path.join(root, 'installed');
      const executable = path.join(installed, 'app', 'resources', 'codex.exe');
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, '');
      for (const failed of [false, true]) {
        const home = path.join(root, String(failed));
        fs.mkdirSync(home);
        const code = failed ? 'throw new Error("AppX unavailable")' : 'return ' + JSON.stringify(path.join(root, 'missing') + '\r\n' + installed + '\r\n');
        const hook = `import child from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
          child.execFileSync = () => { ${code} }; syncBuiltinESMExports();`;
        const observatory = path.join(home, 'observatory');
        const result = execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), setupScript],
          { env: { ...process.env, HOME: home, USERPROFILE: home, OBSERVATORY_HOME: observatory }, encoding: 'utf8', windowsHide: true });
        assert.match(result, /Setup complete/);
        const config = JSON.parse(fs.readFileSync(path.join(observatory, 'config.json'), 'utf8'));
        assert.deepEqual(config.codexCommand, [failed ? path.join(home, 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe') : executable]);
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
