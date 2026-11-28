import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MemoryUpdatedEvent } from '../../shared/api.ts';
import { createApp } from '../src/http/server.ts';
import { prepareDispatchContext } from '../src/wish/context-prep.ts';
import { maintainMemoryAfterPass } from '../src/wish/memory-maintainer.ts';
import { buildWorld, rmrf, tmpDir } from './helpers.ts';

const options = {
  getKey: () => 'fixture-api-key',
  contract: { goal: 'Preserve fixture behavior', acceptance: ['Verify both integrations'] },
};
const substantial = ' app.ts | 18 ++++++++++++++++--\n 1 file changed, 16 insertions(+), 2 deletions(-)\n';
const proposal = {
  should_write: true, action: 'create', relative_path: '.agent-memory/engineering/note.md',
  content: '# Lesson\n\n**Verified** guidance.\n', index_entry: '- [Fixture lesson](engineering/note.md)', title: 'Fixture lesson',
};

function completion(content: unknown) {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] });
}

function temporary(t: { after: (callback: () => void) => unknown }) {
  const workspace = tmpDir('wish-memory-');
  t.after(() => rmrf(workspace));
  return workspace;
}

function write(workspace: string, relative: string, content: string) {
  const file = path.join(workspace, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

test('context prep selects uncapped existing paths and anchored identities from only the target workspace', async t => {
  const workspace = temporary(t);
  const parent = temporary(t);
  const nested = path.join(parent, 'nested');
  fs.mkdirSync(nested);
  const memory = Array.from({ length: 25 }, (_, i) => '.agent-memory/lesson-' + i + '.md');
  for (const file of memory) write(workspace, file, 'BODY_MUST_NOT_BE_SENT');
  write(workspace, '.agent-memory/INDEX.md', '# INDEX\n' + '界'.repeat(57) + 'INDEX_PAST_LIMIT');
  const identityPath = path.join('.project-identity', 'IDENTITY.md');
  write(workspace, identityPath, [
    '# Project identity', '## ADR-12 — Supported flows', '### TEST-3. Coverage',
    '  ## INVALID-1 Indented', 'Text ### NO-7 not a heading', '####### NO-9 wrong levels', 'IDENTITY_BODY_MUST_NOT_BE_SENT',
  ].join('\r\n'));
  write(parent, '.agent-memory/INDEX.md', 'PARENT_INDEX_MUST_NOT_BE_READ');
  let calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(url, 'https://example.com/v1/chat/completions');
    const request = JSON.parse(String(init?.body));
    const input = JSON.parse(request.messages[1].content);
    assert.equal(request.model, 'fixture-model');
    assert.equal(input.goal, options.contract.goal);
    assert.deepEqual(input.acceptance, options.contract.acceptance);
    assert.ok(Buffer.byteLength(input.memory_index) <= 48);
    assert.deepEqual(input.identity_items, [{ id: 'ADR-12', title: 'Supported flows' }, { id: 'TEST-3', title: 'Coverage' }]);
    assert.doesNotMatch(String(init?.body), /MUST_NOT_BE_SENT|PAST_LIMIT/);
    return completion({
      memory_paths: [...memory, memory[0], '.agent-memory/missing.md', '.agent-memory/../AGENTS.md'],
      identity_items: ['ADR-12', 'TEST-3', 'ADR-12', 'INVALID-1', 'NO-7', 'NO-9'],
    });
  };
  const prepared = await prepareDispatchContext({
    ...options, workspace, fetcher, config: {
      ds_base_url: 'https://example.com/v1', ds_model: 'fixture-model', context_prep_max_index_bytes: 48,
    },
  });
  assert.deepEqual(prepared, [
    ...memory,
    path.posix.join('.project-identity', 'IDENTITY.md') + ' --item ADR-12 (Supported flows)',
    path.posix.join('.project-identity', 'IDENTITY.md') + ' --item TEST-3 (Coverage)',
  ]);
  assert.deepEqual(await prepareDispatchContext({ ...options, workspace: nested, fetcher }), []);
  assert.deepEqual(await prepareDispatchContext({ ...options, workspace, fetcher, config: { context_prep_enabled: false } }), []);
  assert.equal(calls, 1);
  assert.deepEqual(await prepareDispatchContext({
    ...options, workspace, fetcher: async () => completion({ memory_paths: [], identity_items: [] }),
  }), []);
});

test('context prep falls back on missing key, bounded timeout, HTTP rejection and invalid JSON', async t => {
  const workspace = temporary(t);
  write(workspace, '.agent-memory/INDEX.md', '# Candidate topics\n');
  const failures: string[] = [];
  const base = { ...options, workspace, onDiagnostic: (code: string) => failures.push(code) };
  let called = false;
  assert.deepEqual(await prepareDispatchContext({
    ...base, getKey: () => undefined, fetcher: async () => { called = true; return completion({}); },
  }), []);
  assert.equal(called, false);
  let signal: AbortSignal | null | undefined;
  assert.deepEqual(await prepareDispatchContext({
    ...base, config: { context_prep_timeout_ms: 10 }, fetcher: async (_, init) => {
      signal = init?.signal;
      return new Promise(() => {});
    },
  }), []);
  assert.equal(signal?.aborted, true);
  assert.deepEqual(await prepareDispatchContext({ ...base, fetcher: async () => new Response(null, { status: 503 }) }), []);
  assert.deepEqual(await prepareDispatchContext({
    ...base, fetcher: async () => Response.json({ choices: [{ message: { content: '{broken' } }] }),
  }), []);
  assert.deepEqual(failures, ['keyless', 'timeout', 'http_503', 'invalid_json']);
});

test('maintenance skips small, empty, disabled and non-reusable changes', async t => {
  const workspace = temporary(t);
  let calls = 0;
  const base = {
    ...options, workspace, goal: options.contract.goal, auditExcerpt: 'PASS',
    fetcher: async () => { calls++; return completion({ should_write: false }); },
    onNotice: () => assert.fail('Unexpected write'),
  };
  await maintainMemoryAfterPass({ ...base, gitDiffStat: async () => '', config: { memory_maintenance_min_changed_lines: 0 } });
  await maintainMemoryAfterPass({ ...base, gitDiffStat: async () => '1 file changed, 14 insertions(+)' });
  await maintainMemoryAfterPass({ ...base, gitDiffStat: async () => substantial, config: { memory_maintenance_enabled: false } });
  assert.equal(calls, 0);
  await maintainMemoryAfterPass({ ...base, gitDiffStat: async () => substantial });
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(path.join(workspace, '.agent-memory')), false);
});

test('maintenance creates and updates the topic while preserving other INDEX bytes', async t => {
  const workspace = temporary(t);
  const example = ['~~~markdown', '- [Example](engineering/note.md)', '~~~'].join('\r\n');
  const index = write(workspace, '.agent-memory/INDEX.md', '\uFEFF# Original\r\n\r\n- [Unrelated](old.md)\r\n' + example + '\r\nKeep final spaces  ');
  const before = fs.readFileSync(index, 'utf8');
  const notices: MemoryUpdatedEvent[] = [];
  let input: any;
  const base = {
    ...options, workspace, goal: options.contract.goal, auditExcerpt: 'PASS\nObserved evidence',
    baseline: 'recorded-baseline',
    gitDiffStat: async (cwd: string, baseline?: string | null) => {
      assert.equal(cwd, workspace);
      assert.equal(baseline, 'recorded-baseline');
      return substantial;
    },
    onNotice: (notice: MemoryUpdatedEvent) => notices.push(notice),
  };
  await maintainMemoryAfterPass({
    ...base, fetcher: async (_, init) => {
      input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
      return completion(proposal);
    },
  });
  const document = path.join(workspace, proposal.relative_path);
  assert.equal(fs.readFileSync(document, 'utf8'), proposal.content);
  assert.equal(fs.readFileSync(index, 'utf8'), before + '\r\n' + proposal.index_entry + '\r\n');
  assert.deepEqual(input, { goal: base.goal, audit_excerpt: base.auditExcerpt, diff_stat: substantial.trim(), memory_index: before.slice(1) });
  assert.deepEqual(notices[0], { type: 'memory_updated', id: notices[0].id, workspace, action: 'created',
    relativePath: proposal.relative_path, title: proposal.title, timestamp: notices[0].timestamp });
  assert.match(notices[0].id, /^[a-f0-9-]{36}$/);
  assert.ok(Number.isFinite(Date.parse(notices[0].timestamp)));
  const updated = { ...proposal, action: 'update', content: 'New free-format content\n', index_entry: '- [New title](engineering/note.md)' };
  await maintainMemoryAfterPass({ ...base, fetcher: async () => completion(updated) });
  assert.equal(fs.readFileSync(document, 'utf8'), updated.content);
  assert.equal(fs.readFileSync(index, 'utf8'), before + '\r\n' + updated.index_entry + '\r\n');
  assert.equal(notices[1]?.action, 'updated');
  assert.notEqual(notices[1]?.id, notices[0].id);
});

test('maintenance preserves a shared INDEX line linking to a non-Markdown sibling', async t => {
  const workspace = temporary(t);
  const indexBytes = Buffer.from('\uFEFF# Existing\r\n- [Fixture lesson](engineering/note.md) [Fixture data](config.json)\r\n');
  const index = write(workspace, '.agent-memory/INDEX.md', indexBytes.toString('utf8'));
  const note = write(workspace, proposal.relative_path, 'Existing lesson\r\n');
  const sibling = write(workspace, '.agent-memory/config.json', '{"fixture":true}\n');
  const notices: MemoryUpdatedEvent[] = [];
  const diagnostics: string[] = [];
  await maintainMemoryAfterPass({
    ...options, workspace, goal: options.contract.goal, auditExcerpt: 'PASS',
    gitDiffStat: async () => substantial,
    fetcher: async () => completion({ ...proposal, action: 'update' }),
    onNotice: event => notices.push(event), onDiagnostic: code => diagnostics.push(code),
  });
  assert.deepEqual(fs.readFileSync(index), indexBytes);
  assert.equal(fs.readFileSync(note, 'utf8'), 'Existing lesson\r\n');
  assert.equal(fs.readFileSync(sibling, 'utf8'), '{"fixture":true}\n');
  assert.deepEqual(notices, []);
  assert.deepEqual(diagnostics, ['maintenance_failed']);
});

test('maintenance uses a recorded Git baseline, the current worktree, or the last commit when clean', async t => {
  const workspace = temporary(t);
  const git = (...args: string[]) => execFileSync('git', [
    '-C', workspace, '-c', 'core.autocrlf=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args,
  ], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  write(workspace, 'prior.txt', 'baseline\n');
  git('add', '.');
  git('commit', '-qm', 'Baseline');
  const baseline = git('rev-parse', 'HEAD');
  write(workspace, 'prior.txt', 'baseline\n' + 'committed\n'.repeat(20));
  git('add', '.');
  git('commit', '-qm', 'Change');
  const observed: string[] = [];
  const base = {
    ...options, workspace, goal: options.contract.goal, auditExcerpt: 'PASS',
    fetcher: (async (_, init) => {
      observed.push(JSON.parse(JSON.parse(String(init?.body)).messages[1].content).diff_stat);
      return completion({ should_write: false });
    }) satisfies typeof fetch,
  };
  await maintainMemoryAfterPass({ ...base, baseline: git('rev-parse', 'HEAD') });
  assert.deepEqual(observed, []);
  await maintainMemoryAfterPass(base);
  assert.match(observed[0], /20 insertions/);
  write(workspace, 'prior.txt', 'baseline\n' + 'committed\n'.repeat(20) + 'worktree\n'.repeat(16));
  await maintainMemoryAfterPass(base);
  await maintainMemoryAfterPass({ ...base, baseline });
  assert.match(observed[1], /16 insertions/);
  assert.match(observed[2], /36 insertions/);
});

test('context prep accepts non-Markdown memory while GET and maintenance remain Markdown-only', async t => {
  const world = buildWorld();
  const workspace = world.workspace;
  const outside = path.join(world.root, 'outside');
  const secret = write(outside, 'private.md', 'Outside the workspace');
  const outsideRoot = temporary(t);
  write(outsideRoot, 'private.md', 'Outside the designated memory directory');
  const memory = path.join(workspace, '.agent-memory');
  const dataPath = '.agent-memory/fixtures/config.json';
  const runbookPath = '.agent-memory/RUNBOOK';
  const data = write(workspace, dataPath, '{"fixture":true}\n');
  const runbook = write(workspace, runbookPath, 'Fixture recovery steps\n');
  const safe = write(workspace, '.agent-memory/safe.md', 'Normal Markdown');
  const agents = write(workspace, 'AGENTS.md', 'Unknown bytes');
  const indexText = '# Index\n- [Fixture config](fixtures/config.json)\n- [Fixture recovery steps](RUNBOOK)\n';
  const index = write(workspace, '.agent-memory/INDEX.md', indexText);
  fs.symlinkSync(outside, path.join(memory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const aliasedWorkspace = path.join(world.root, 'aliased');
  fs.mkdirSync(aliasedWorkspace);
  fs.symlinkSync(outsideRoot, path.join(aliasedWorkspace, '.agent-memory'), process.platform === 'win32' ? 'junction' : 'dir');
  const hardlink = path.join(memory, 'hardlink.md');
  fs.linkSync(secret, hardlink);
  const app = createApp(world.rt, { passive: true, noProcesses: true });
  t.after(async () => { await app.close(); rmrf(world.root); });
  const origin = 'http://127.0.0.1:' + await app.listen(0);
  const read = async (relative: string, root = workspace) => fetch(origin + '/api/memory/file?' + new URLSearchParams({ workspace: root, path: relative }));
  const good = await read('.agent-memory/safe.md');
  assert.equal(good.status, 200);
  assert.deepEqual(await good.json(), { content: 'Normal Markdown' });
  const unsafePaths = [
    '.agent-memory/../AGENTS.md', '.agent-memory/..\\AGENTS.md', secret, '.agent-memory/escape/private.md', '.agent-memory/hardlink.md',
  ];
  assert.deepEqual(await prepareDispatchContext({
    ...options, workspace, fetcher: async (_, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
      assert.equal(input.memory_index, indexText);
      return completion({ memory_paths: [dataPath, runbookPath, ...unsafePaths], identity_items: [] });
    },
  }), [dataPath, runbookPath]);
  for (const invalid of [dataPath, runbookPath, ...unsafePaths]) {
    const result = await read(invalid);
    assert.equal(result.status, 404, invalid);
    assert.doesNotMatch(await result.text(), /Outside the workspace|Unknown bytes/);
  }
  assert.equal((await read('.agent-memory/private.md', aliasedWorkspace)).status, 404);
  const notices: MemoryUpdatedEvent[] = [];
  const base = { ...options, workspace, goal: options.contract.goal, auditExcerpt: 'PASS', gitDiffStat: async () => substantial,
    onNotice: (notice: MemoryUpdatedEvent) => notices.push(notice) };
  for (const [action, relative_path] of [
    ['create', '.agent-memory/escape/new.md'], ['update', '.agent-memory/escape/private.md'],
    ['update', '.agent-memory/../AGENTS.md'], ['update', '.agent-memory/INDEX.md'], ['update', '.agent-memory/hardlink.md'],
  ]) {
    await maintainMemoryAfterPass({ ...base, fetcher: async () => completion({ ...proposal, action, relative_path }) });
  }
  for (const relative_path of [dataPath, runbookPath]) {
    const diagnostics: string[] = [];
    await maintainMemoryAfterPass({
      ...base, onDiagnostic: code => diagnostics.push(code),
      fetcher: async () => completion({ ...proposal, action: 'update', relative_path,
        index_entry: '- [Modified](' + relative_path.slice('.agent-memory/'.length) + ')' }),
    });
    assert.deepEqual(diagnostics, ['unsafe_path']);
  }
  await maintainMemoryAfterPass({ ...base, workspace: aliasedWorkspace, fetcher: async () => completion(proposal) });
  assert.deepEqual(notices, []);
  assert.equal(fs.readFileSync(agents, 'utf8'), 'Unknown bytes');
  assert.equal(fs.readFileSync(index, 'utf8'), indexText);
  assert.equal(fs.readFileSync(data, 'utf8'), '{"fixture":true}\n');
  assert.equal(fs.readFileSync(runbook, 'utf8'), 'Fixture recovery steps\n');
  assert.equal(fs.readFileSync(safe, 'utf8'), 'Normal Markdown');
  assert.equal(fs.readFileSync(secret, 'utf8'), 'Outside the workspace');
  assert.equal(fs.existsSync(path.join(outside, 'new.md')), false);
});

test('memory update reaches the global SSE stream and its Markdown can be read', async t => {
  const world = buildWorld({ desktop_notifications_enabled: false });
  const app = createApp(world.rt, { passive: true, noProcesses: true });
  t.after(async () => { await app.close(); rmrf(world.root); });
  const origin = 'http://127.0.0.1:' + await app.listen(0);
  const connection = new AbortController();
  t.after(() => connection.abort());
  const response = await fetch(origin + '/api/events', { signal: AbortSignal.any([connection.signal, AbortSignal.timeout(8000)]) });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /index_progress/);

  await maintainMemoryAfterPass({
    ...options, workspace: world.workspace, goal: options.contract.goal, auditExcerpt: 'PASS',
    gitDiffStat: async () => substantial, fetcher: async () => completion(proposal), onNotice: event => app.runs.emit('memoryUpdated', event),
  });
  let packet = '';
  while (!packet.endsWith('\n\n')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    packet += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel();
  const event = JSON.parse(packet.replace(/^data: /, '')) as MemoryUpdatedEvent;
  assert.equal(event.type, 'memory_updated');
  assert.equal(event.title, proposal.title);
  const file = await fetch(origin + '/api/memory/file?' + new URLSearchParams({ workspace: event.workspace, path: event.relativePath }));
  assert.deepEqual(await file.json(), { content: proposal.content });
  assert.equal(fs.readFileSync(path.join(world.workspace, '.agent-memory/INDEX.md'), 'utf8'), '# Durable memory index\n' + proposal.index_entry + '\n');
});
