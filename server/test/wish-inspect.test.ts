import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspectionTool, inspectWorkspace } from '../src/wish/inspect.ts';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const linkDir = (target: string, alias: string) => fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const read = async (file: string, page = {}) => {
    const result = await inspectWorkspace(workspace, { operation: 'read', path: file, ...page });
    assert.ok('sha256' in result);
    return result;
  };
  const list = async (dir: string) => (await inspectWorkspace(workspace, { operation: 'list', path: dir })).entries!.map((e) => e.name);
  return { root, workspace, write, linkDir, read, list };
}

test('readonly_inspect reads external reports, brain specs, JSONL acceptance evidence and cross-directory links', async (t) => {
  const { root, workspace, write, linkDir, read, list } = fixture(t);
  t.mock.method(os, 'homedir', () => root);
  for (const [name, request] of [
    ['Temp/M2-verification.md', '../Temp/M2-verification.md'],
    ['.gemini/antigravity/brain/spec.md', path.join(root, '.gemini/antigravity/brain/spec.md')],
    ['.thaliris-observatory/acceptance/proof.jsonl', '~/.thaliris-observatory/acceptance/proof.jsonl'],
  ]) {
    const file = write(path.join(root, name), 'public evidence\n通过');
    const result = await read(request);
    assert.equal(result.text, '1: public evidence\n2: 通过');
    assert.equal(result.sha256, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    assert.deepEqual(await list(path.dirname(request)), [path.basename(name)]);
  }
  linkDir(path.join(root, 'Temp'), path.join(workspace, 'reports'));
  assert.deepEqual(await list('reports'), ['M2-verification.md']);
  assert.equal((await read('reports/M2-verification.md')).path, fs.realpathSync.native(path.join(root, 'Temp/M2-verification.md')));
});

test('readonly_inspect filters requested, resolved and intermediate restricted paths from reads and listings', async (t) => {
  const { root, workspace, write, linkDir, read, list } = fixture(t);
  const evidence = path.join(root, 'evidence');
  write(path.join(evidence, 'report.md'), 'public');
  for (const name of ['.env', '.ENVproduction', 'Auth.JSON', 'WISH-Secrets.JSON.wish-backup-2026', 'wish-connection.json', 'myCredentials.txt',
    'tls.pem', 'key.p12', 'test.pfx', 'my.key', 'id_ed25519', 'events.jsonl', 'events.jsonl.gz']) {
    write(path.join(workspace, name), 'synthetic private');
    await assert.rejects(read(name), /outside/);
  }
  for (const dir of ['sessions', 'archived_sessions', 'relay_transcript', '.git', '.ssh']) {
    write(path.join(root, dir, 'private.md'), 'synthetic history');
    linkDir(path.join(root, dir), path.join(workspace, 'alias-' + dir.replace('.', '_')));
    await assert.rejects(read(path.join(root, dir, 'private.md')), /outside/);
    await assert.rejects(list(path.join(workspace, 'alias-' + dir.replace('.', '_'))), /outside/);
  }
  linkDir(evidence, path.join(workspace, 'private-credentials'));
  await assert.rejects(read('private-credentials/report.md'), /outside/);
  linkDir(path.join(workspace, 'private-credentials'), path.join(workspace, 'chained'));
  await assert.rejects(read('chained/report.md'), /outside/);
  fs.linkSync(path.join(workspace, 'Auth.JSON'), path.join(workspace, 'hardlink.md'));
  await assert.rejects(read('hardlink.md'), /outside/);
  linkDir(evidence, path.join(workspace, 'reports'));
  assert.deepEqual(await list('.'), ['reports']);
  await assert.rejects(inspectWorkspace(workspace, { operation: 'write', path: 'x' }), /Unsupported/);
  await assert.rejects(inspectWorkspace(workspace, { operation: 'shell' }), /Unsupported/);
  assert.equal(fs.existsSync(path.join(workspace, 'x')), false);
});

test('configured Claude projects stay private through local aliases and Git while ordinary projects remain visible', async t => {
  const { root, workspace, write, linkDir } = fixture(t);
  const profile = path.join(root, 'alternate-profile');
  const transcripts = path.join(workspace, 'stored-history');
  const archived = write(path.join(transcripts, 'older.jsonl'), 'synthetic transcript');
  const current = write(path.join(transcripts, 'current.jsonl'), 'synthetic transcript');
  fs.mkdirSync(profile);
  linkDir(transcripts, path.join(profile, 'projects'));
  linkDir(transcripts, path.join(workspace, 'history-alias'));
  const normal = write(path.join(workspace, 'projects', 'report.jsonl'), 'project report');
  const inspect = (operation: string, args = {}) => inspectWorkspace(workspace, { operation, ...args }, profile);
  for (const dir of [transcripts, path.join(profile, 'projects'), path.join(workspace, 'history-alias')]) {
    await assert.rejects(inspect('list', { path: dir }), /outside/);
    await assert.rejects(inspect('read', { path: path.join(dir, 'current.jsonl') }), /outside/);
  }
  assert.equal((await inspect('read', { path: normal })).text, '1: project report');
  assert.deepEqual((await inspect('list', { path: '.' })).entries!.map(entry => entry.name), ['projects']);
  const env = { ...process.env, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-C', workspace, ...args], { env, windowsHide: true });
  git('init', '-q');
  git('add', '--', 'stored-history', 'projects');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline');
  git('rm', '--', path.relative(workspace, archived));
  write(current, 'new synthetic transcript');
  write(normal, 'updated public report');
  for (const operation of ['git_status', 'git_diff']) {
    const { text } = await inspect(operation);
    assert.match(text!, /projects\/report\.jsonl/);
    assert.doesNotMatch(text!, /stored-history|history-alias|synthetic transcript/);
  }
});

test('readonly_inspect accepts public file symlinks and filters file aliases at both ends', async (t) => {
  const { root, workspace, write, read, list } = fixture(t);
  const report = write(path.join(root, 'report.md'), 'public proof');
  const sensitive = write(path.join(root, 'wish-connection.json'), 'synthetic connection');
  try { fs.symlinkSync(report, path.join(workspace, 'proof.md'), 'file'); }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Windows user lacks file symlink privilege');
      return;
    }
    throw error;
  }
  fs.symlinkSync(sensitive, path.join(workspace, 'disguised.md'), 'file');
  fs.symlinkSync(report, path.join(workspace, 'auth.json'), 'file');
  assert.equal((await read('proof.md')).text, '1: public proof');
  await assert.rejects(read('disguised.md'), /outside/);
  await assert.rejects(read('auth.json'), /outside/);
  assert.deepEqual(await list('.'), ['proof.md']);
});

test('readonly_inspect paginates 128000 source characters and enforces the 10 MiB file boundary', async (t) => {
  const { root, write, read } = fixture(t);
  const limit = 128000;
  assert.equal(inspectionTool.inputSchema.properties.limit.maximum, limit);
  const text = 'x'.repeat(limit - 1) + '\n尾声';
  const file = write(path.join(root, 'large.txt'), text);
  const first = await read(file, { limit });
  assert.equal(first.next_offset, limit);
  assert.equal(first.total_chars, text.length);
  assert.equal(first.text, '1: ' + 'x'.repeat(limit - 1) + '\n2: ');
  const last = await read(file, { offset: first.next_offset, limit });
  assert.equal(last.text, '2: 尾声');
  assert.equal(last.next_offset, null);
  assert.equal(last.sha256, first.sha256);
  assert.equal((await read(file, { offset: text.length })).text, '');
  await assert.rejects(read(file, { limit: limit + 1 }), /Invalid inspection page/);
  await assert.rejects(read(file, { offset: -1 }), /Invalid inspection page/);
  fs.writeFileSync(file, Buffer.alloc(10 * 1024 * 1024, 'a'));
  assert.equal((await read(file, { limit: 1 })).total_chars, 10 * 1024 * 1024);
  fs.truncateSync(file, 10 * 1024 * 1024 + 1);
  await assert.rejects(read(file, { limit: 1 }), /10 MiB/);
});

test('git_status lists scoped porcelain names with privacy filtering and leaves the index and helper untouched', async (t) => {
  const { root, workspace, write, linkDir } = fixture(t);
  const env = { ...process.env, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { windowsHide: true, env });
  git('init', '-q');
  write(path.join(workspace, 'tracked.txt'), 'before\n');
  write(path.join(workspace, 'public-looking-file'), 'previous public contents\n');
  write(path.join(workspace, '.gitattributes'), '*.txt filter=fixture diff=fixture\n');
  write(path.join(workspace, 'wish-secrets.json'), 'old synthetic token');
  git('add', '--', 'workspace');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline');
  write(path.join(workspace, 'tracked.txt'), 'after\n');
  write(path.join(workspace, 'wish-secrets.json'), 'new synthetic token');
  write(path.join(workspace, '证据 2.md'), 'untracked');
  if (process.platform !== 'win32') write(path.join(workspace, 'line\nbreak.md'), 'untracked');
  write(path.join(root, 'sibling.md'), 'sibling');
  write(path.join(root, 'sessions/private.txt'), 'private');
  linkDir(path.join(root, 'sessions'), path.join(workspace, 'public-looking'));
  fs.unlinkSync(path.join(workspace, 'public-looking-file'));
  fs.linkSync(path.join(workspace, 'wish-secrets.json'), path.join(workspace, 'public-looking-file'));
  write(path.join(workspace, '.envLocal'), 'secret');
  // The synthetic signal is implemented entirely inside the fixture and never needs to run.
  const marker = path.join(root, 'helper-called');
  const helper = write(path.join(root, 'signal.cjs'), 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "called")');
  const command = '"' + process.execPath.replaceAll('\\', '/') + '" "' + helper.replaceAll('\\', '/') + '"';
  git('config', 'core.fsmonitor', command);
  git('config', 'filter.fixture.clean', command);
  git('config', 'filter.fixture.process', command);
  git('config', 'filter.fixture.required', 'true');
  git('config', 'diff.fixture.textconv', command);
  const index = path.join(root, '.git/index');
  const indexBytes = fs.readFileSync(index);
  const indexMtime = fs.statSync(index, { bigint: true }).mtimeNs;
  const result = await inspectWorkspace(workspace, { operation: 'git_status' });
  assert.match(result.text!, / M "tracked\.txt"/);
  assert.match(result.text!, /\?\? "证据 2\.md"/);
  if (process.platform !== 'win32') assert.ok(result.text!.includes('?? "line\\nbreak.md"'));
  assert.doesNotMatch(result.text!, /sibling|public-looking|secret|\.env|sessions/i);
  const diff = await inspectWorkspace(workspace, { operation: 'git_diff' });
  assert.match(diff.text!, /\+after/);
  assert.doesNotMatch(diff.text!, /synthetic token|public-looking|wish-secrets|\.env/i);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(fs.readFileSync(index), indexBytes);
  assert.equal(fs.statSync(index, { bigint: true }).mtimeNs, indexMtime);
  assert.equal(fs.existsSync(index + '.lock'), false);
  for (const args of [{ path: root }, { options: ['--ignored'] }, { command: 'status' }, { argv: [] }]) {
    await assert.rejects(inspectWorkspace(workspace, { operation: 'git_status', ...args }), /Unsupported/);
  }
});
