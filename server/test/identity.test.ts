import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { identityItems } from '../../shared/api.ts';
import type { IdentityAmendResult, IdentityDetail, IdentityDraft, IdentityModelOptions } from '../../shared/api.ts';
import { loadRuntime } from '../src/config.ts';
import { createApp } from '../src/http/server.ts';
import { IdentityService } from '../src/identity/service.ts';
import type { IdentityDraftExecutor, IdentityRunner } from '../src/identity/service.ts';
import { prepareDispatchContext } from '../src/wish/context-prep.ts';
import { rmrf, tmpDir } from './helpers.ts';

const sample = '# Identity\n\n## CUSTOM9-24. Target isolation\n\nEach repository owns its own state.\n';
const baseline = path.posix.join('.project-identity', 'IDENTITY.md');
const task = 'f00d0000-0000-4000-8000-000000000001';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function world(t: TestContext) {
  const root = tmpDir('identity-test-');
  t.after(() => rmrf(root));
  const a = newDirectory(root, 'Repo A');
  const b = newDirectory(root, 'Repo B');
  const rt = loadRuntime({
    codexHome: path.join(root, 'codex'),
    claudeHome: path.join(root, 'claude'),
    antigravityHome: path.join(root, 'antigravity'),
    thalirisHome: path.join(root, 'thaliris'),
    thalirisWorkspaces: [a],
    thaliris_runner: path.join(root, 'configured-runner'),
    codexCommand: ['fixture-codex', 'preset'],
    claudeCommand: ['fixture-claude'],
    identity_draft_max_bytes: 512,
    identity_draft_timeout_ms: 1234,
    identity_cli_timeout_ms: 5678,
  }, path.join(root, 'observatory'));
  return { a, b, rt, root };
}

function newDirectory(parent: string, name: string) {
  const directory = path.join(parent, name);
  fs.mkdirSync(directory);
  return fs.realpathSync.native(directory);
}

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function identityStatus(text: string | null, version = 1) {
  return { ok: true, state: text ? 'CURRENT' : 'ABSENT', version: text ? version : null,
    items: identityItems(text ?? ''), last_amendment: null, diagnostics: { example: true },
    on_disk_sha256: text ? digest(text) : null, recorded_sha256: text ? digest(text) : null };
}

const emptyFacets = () => ({ projects: [], models: { codex: [], claude: [], antigravity: [] } });
const answers = { coreGoal: 'Durable purpose', boundaries: 'Retain human confirmation', evolvingDirections: 'Vary implementation' };
const confirmation = (workspace: string) => ({
  workspace, text: sample, summary: 'Establish identity', rationale: 'Approved project baseline',
  humanInstruction: 'Record this exact identity for this project.', baseVersion: 0, baseSha256: null,
});

test('identity list and detail use the exact canonical workspace and reject implicit roots', async t => {
  const { a, b, rt, root } = world(t);
  const c = newDirectory(root, 'Repo C');
  const alias = path.join(root, 'alias');
  fs.symlinkSync(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
  write(path.join(a, baseline), sample);
  const other = '  ## Q-1. Unrelated repo\n';
  write(path.join(b, baseline), other);
  const calls: string[] = [];
  let cStatus: unknown = identityStatus(null);
  const service = new IdentityService(rt, () => ({ ...emptyFacets(), projects: [a, c, 'relative', path.join(root, 'missing')] }),
    () => [b, alias], () => {}, {
      runner: async (program, args, workspace, timeout) => {
        assert.equal(program, rt.config.thaliris_runner);
        assert.equal(timeout, 5678);
        assert.deepEqual(args, ['--root', workspace, 'identity-status']);
        calls.push(workspace);
        return workspace === c ? cStatus : identityStatus(workspace === a ? sample : other);
      },
    });
  assert.deepEqual((await service.list()).projects.map(row => [row.workspace, row.state]), [[a, 'CURRENT'], [b, 'CURRENT'], [c, 'ABSENT']]);
  assert.deepEqual(calls, [a, b, c]);
  assert.equal((await service.detail(alias)).workspace, a);
  assert.equal((await service.detail(a)).text, sample);
  const legacy = await service.detail(b);
  assert.equal(legacy.text, other);
  assert.deepEqual(legacy.items, [{ id: 'Q-1', title: 'Unrelated repo' }]);
  assert.equal((await service.detail(c)).text, null);
  cStatus = { ...identityStatus(other), state: 'UNRECORDED_CHANGE', on_disk_sha256: null };
  assert.equal((await service.detail(c)).state, 'DRIFTED');
  cStatus = { state: 'CURRENT', items: [] };
  assert.equal((await service.list()).unavailable[0]?.workspace, c);
  await assert.rejects(service.detail(c), /Invalid Core identity status/);
  cStatus = identityStatus(null);
  for (const workspace of ['', '.', 'relative', path.join(root, 'missing'), path.join(a, baseline)]) {
    const count = calls.length;
    await assert.rejects(service.detail(workspace), /workspace must be/);
    await assert.rejects(service.draft({ workspace, mode: 'questions', answers }), /workspace must be/);
    await assert.rejects(service.amend(confirmation(workspace)), /workspace must be/);
    assert.equal(calls.length, count);
  }
  fs.mkdirSync(path.join(c, '.project-identity'));
  fs.linkSync(path.join(a, baseline), path.join(c, baseline));
  await assert.rejects(service.detail(c), /cannot be safely read/);
  await assert.rejects(service.draft({ workspace: c, mode: 'questions', answers }), /cannot be safely read/);
});

test('models merge local role, default and session facts and gate the API on explicit configuration', t => {
  const { rt } = world(t);
  write(path.join(rt.config.codexHome, 'config.toml'), 'model = "local-default"\nmodel_reasoning_effort = "medium"\n');
  write(path.join(rt.config.codexHome, 'agents', 'thaliris-one.toml'), 'model = "role-selected"\nmodel_reasoning_effort = "xhigh"\n');
  write(path.join(rt.config.codexHome, 'agents', 'thaliris-two.toml'), 'model_reasoning_effort = "low"\n');
  write(path.join(rt.config.claudeHome, 'agents', 'thaliris-three.md'), '---\nmodel: local-claude\nreasoning_effort: high\n---\n');
  write(path.join(rt.home, 'wish-secrets.json'), '{"deepseek_api_key":"fixture-key"}');
  const facets = () => ({ projects: [], models: { codex: ['archived-codex', 'local-default'], claude: ['archived-claude'], antigravity: ['not-eligible'] } });
  const seen: string[][] = [];
  const service = new IdentityService(rt, facets, () => [], () => {}, { commandAvailable: argv => { seen.push(argv); return true; } });
  let options = service.models();
  assert.deepEqual(seen, [['fixture-codex', 'preset'], ['fixture-claude']]);
  assert.equal(options.defaultProvider, 'codex');
  assert.deepEqual(options.providers.map(p => [p.id, p.models]), [
    ['codex', [
      { id: 'local-default', efforts: ['medium', 'low'], defaultEffort: 'medium' },
      { id: 'role-selected', efforts: ['xhigh'], defaultEffort: 'xhigh' },
      { id: 'archived-codex', efforts: [], defaultEffort: null },
    ]],
    ['claude', [
      { id: 'local-claude', efforts: ['high'], defaultEffort: 'high' },
      { id: 'archived-claude', efforts: [], defaultEffort: null },
    ]],
  ]);
  rt.config.wish_loop = { ds_model: 'configured-api-model', ds_base_url: 'https://example.com/v1', ds_reasoning_effort: 'high' };
  options = service.models();
  assert.equal(options.defaultProvider, 'codex');
  assert.deepEqual(options.providers[2].models, [{ id: 'configured-api-model', efforts: ['high'], defaultEffort: 'high' }]);
  assert.doesNotMatch(JSON.stringify(options), /fixture-key|example\.com/);
  const apiOnly = new IdentityService(rt, facets, () => [], () => {}, { commandAvailable: () => false });
  assert.equal(apiOnly.models().defaultProvider, null);
  assert.deepEqual(apiOnly.models().providers.map(provider => provider.id), ['deepseek']);
});

test('drafts accept Markdown, text, JSON conversations and three questions without persisting', async t => {
  const { a, b, rt } = world(t);
  const current = '## GOAL-1. Existing invariant\n';
  write(path.join(a, baseline), current);
  write(path.join(rt.config.codexHome, 'config.toml'), 'model = "fixture-model"\nmodel_reasoning_effort = "high"\n');
  const execRequests: Parameters<IdentityDraftExecutor>[0][] = [];
  let providerOutput = sample;
  const service = new IdentityService(rt, emptyFacets, () => [], () => assert.fail('draft published an update'), {
    commandAvailable: () => true, draftExecutor: async input => { execRequests.push(input); return providerOutput; },
  });
  const sources = [
    ['session.md', '# Chat', '# Chat'],
    ['session.txt', 'Plain text', 'Plain text'],
    ['session.json', JSON.stringify({ messages: [
      { role: 'user', content: [{ type: 'text', text: 'Define the project' }, { type: 'tool_use', text: 'ignore tool data' }] },
      { role: 'assistant', content: 'Scope selected' },
    ] }), 'user:\nDefine the project\n\nassistant:\nScope selected'],
  ];
  for (const [filename, content, source] of sources) {
    const result = await service.draft({ workspace: a, mode: 'session_doc', filename, content });
    assert.equal(result.text, sample);
    assert.equal(result.source, 'model');
    const req = execRequests.at(-1)!;
    assert.equal(req.workspace, a);
    assert.equal(req.provider, 'codex');
    assert.equal(req.model, 'fixture-model');
    assert.equal(req.effort, 'high');
    assert.equal(req.timeoutMs, 1234);
    assert.match(req.prompt, /column one with no leading spaces/);
    assert.deepEqual(JSON.parse(req.prompt.split('\n\n').at(-1)!), { existingIdentity: current, source });
  }
  const local = await service.draft({ workspace: b, mode: 'questions', answers });
  assert.deepEqual(local.items, [{ id: 'CUSTOM9-24', title: 'Target isolation' }]);
  assert.deepEqual(JSON.parse(execRequests.at(-1)!.prompt.split('\n\n').at(-1)!), { existingIdentity: null, source: answers });
  for (const output of ['  ## INDENT-1. Leading draft heading\n', sample + '\n   ## INDENT-2. Later draft heading\n']) {
    providerOutput = output;
    await assert.rejects(service.draft({ workspace: a, mode: 'session_doc', filename: 'session.md', content: '# Chat' }),
      { status: 502, message: /headings at column one/ });
  }
  assert.equal((await service.draft({ workspace: b, mode: 'questions', answers })).source, 'questions');
  await assert.rejects(service.draft({ workspace: a, mode: 'session_doc', filename: 'test.json', content: '{bad' }), /Invalid JSON/);
  await assert.rejects(service.draft({ workspace: a, mode: 'session_doc', filename: 'test.pdf', content: 'payload' }), /must be .md/);
  await assert.rejects(service.draft({ workspace: a, mode: 'session_doc', content: '界'.repeat(180) }), { status: 413 });
  await assert.rejects(service.draft({ workspace: a, mode: 'questions', answers, model: 'not-listed' }), /Unknown model/);
  const fallback = new IdentityService(rt, emptyFacets, () => [], () => assert.fail('draft published an update'), {
    commandAvailable: () => true, draftExecutor: async () => { throw new Error('CLI unavailable'); },
  });
  const draft = await fallback.draft({ workspace: a, mode: 'questions', answers });
  assert.equal(draft.source, 'questions');
  assert.deepEqual(draft.items.map(item => item.id), ['GOAL-1', 'GOAL-2', 'BOUNDARY-1', 'DIRECTION-1']);
  assert.match(draft.text, /Durable purpose/);
  assert.match(draft.text, /Retain human confirmation/);
  assert.match(draft.text, /Vary implementation/);
  assert.equal(fs.readFileSync(path.join(a, baseline), 'utf8'), current);
  assert.equal(fs.existsSync(path.join(b, '.project-identity')), false);
});

test('local drafting uses configured CLI arguments, stdin and a bounded execution time', async t => {
  const { a, rt } = world(t);
  const fakeScript = String.raw`
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const [provider, ...args] = process.argv.slice(1);
    assert.ok(fs.readFileSync(0, 'utf8').includes('Draft stdin only'));
    assert.equal(process.env.THALIRIS_FOREIGN_CHILD, '1');
    const text = '## CLI-1. Safe draft';
    if (provider === 'codex') {
      assert.ok(args.includes('--ephemeral'));
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.ok(args.includes('--json'));
      assert.equal(args.at(-1), '-');
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
    } else {
      assert.equal(args[0], '-p');
      assert.equal(args[args.indexOf('--tools') + 1], '');
      assert.ok(args.includes('--no-session-persistence'));
      console.log(text);
    }
  `;
  rt.config.codexCommand = [process.execPath, '-e', fakeScript, '--', 'codex'];
  rt.config.claudeCommand = [process.execPath, '-e', fakeScript, '--', 'claude'];
  const service = new IdentityService(rt, emptyFacets, () => [], () => {});
  for (const provider of ['codex', 'claude']) {
    const result = await service.draft({ workspace: a, mode: 'session_doc', content: 'Draft stdin only', provider });
    assert.deepEqual(result.items, [{ id: 'CLI-1', title: 'Safe draft' }]);
  }
  rt.config.codexCommand = [process.execPath, '-e', 'setInterval(() => {}, 500)', '--'];
  rt.config.identity_draft_timeout_ms = 30;
  const result = await service.draft({ workspace: a, mode: 'questions', answers, provider: 'codex' });
  assert.equal(result.source, 'questions');
});

function coreFixture(workspace: string) {
  const commands: string[][] = [];
  const temporary: string[] = [];
  let text: string | null = null;
  let failAmend = false;
  let started = false;
  let closed = false;
  let revision = 1;
  const runner: IdentityRunner = async (_program, [rootFlag, root, ...args], cwd) => {
    assert.equal(rootFlag, '--root');
    assert.equal(root, cwd);
    commands.push(args);
    if (args[0] === 'identity-status') return identityStatus(root === workspace ? text : null);
    assert.equal(root, workspace);
    if (args[0] === 'task-start') {
      assert.equal(started, false);
      assert.deepEqual(args.slice(0, 3), ['task-start', 'Human-confirmed project identity amendment', '--authority-contract']);
      assert.equal(args.length, 4);
      const authority = readTemporary(args[3]);
      assert.equal(authority.human_instruction, confirmation(workspace).humanInstruction);
      assert.equal(authority.execution_mode, 'controller-direct');
      assert.ok(authority.boundary.includes(workspace));
      assert.ok(authority.invariants.includes('base version 0'));
      assert.ok(authority.invariants.includes('base SHA-256 null'));
      assert.ok(authority.invariants.includes(digest(sample)));
      started = true;
      return { ok: true, task_id: task, revision };
    }
    assert.deepEqual(args.slice(0, 2), ['--task-id', task]);
    assert.equal(started, true);
    if (args[2] === 'identity-amend') {
      assert.deepEqual(args.slice(2, 8), ['identity-amend', '--role', 'controller', '--base-revision', '1', '--input']);
      assert.equal(args.length, 9);
      assert.equal(path.dirname(args[8]), path.dirname(temporary[0]));
      assert.deepEqual(readTemporary(args[8]), {
        base_version: 0, base_sha256: null, text: sample, summary: 'Establish identity', rationale: 'Approved project baseline',
        decision: { decided_by: 'Observatory human operator', human_instruction: confirmation(workspace).humanInstruction },
      });
      if (failAmend) return { ok: false, error: 'base_version conflict' };
      text = sample;
      write(path.join(root, baseline), text);
      revision++;
      return { ok: true, task_id: task, state_revision: revision, version: 1 };
    }
    if (args[2] === 'task-status') return { ok: true, Task: { id: task, revision, status: closed ? 'CLOSED' : 'ACTIVE' } };
    assert.deepEqual(args.slice(2), ['task-close', '--base-revision', String(revision)]);
    assert.ok(temporary.every(file => !fs.existsSync(file)));
    assert.ok(temporary.every(file => !fs.existsSync(path.dirname(file))));
    closed = true;
    return { ok: true };
  };
  function readTemporary(file: string) {
    temporary.push(file);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return { runner, commands, isClosed: () => closed, rejectAmend: () => { failAmend = true; } };
}

test('amendment closes its dedicated task and cleans temporary files after a Core conflict', async t => {
  const { a, rt } = world(t);
  const fake = coreFixture(a);
  fake.rejectAmend();
  const service = new IdentityService(rt, emptyFacets, () => [], () => assert.fail('conflict published an update'), { runner: fake.runner });
  for (const input of [
    { ...confirmation(a), text: '# no anchor' },
    { ...confirmation(a), text: '~~~md\n## MOCK-1. Fence\n~~~' },
    { ...confirmation(a), text: '## DUP-1. First\n## DUP-1. Duplicate' },
    { ...confirmation(a), baseVersion: -1 },
    { ...confirmation(a), humanInstruction: '' },
  ]) await assert.rejects(service.amend(input), { status: 400 });
  assert.equal(fake.commands.length, 0);
  await assert.rejects(service.amend(confirmation(a)), { status: 409 });
  assert.deepEqual(fake.commands.map(args => args[0] === '--task-id' ? args[2] : args[0]),
    ['task-start', 'identity-amend', 'task-status', 'task-close']);
  assert.equal(fake.isClosed(), true);
  assert.equal(fs.existsSync(path.join(a, baseline)), false);
});

test('HTTP auth, Core amendment receipt, SSE, and immediate Phase 2A dispatch injection', async t => {
  const { a, b, rt } = world(t);
  const fake = coreFixture(a);
  const app = createApp(rt, { passive: true, noProcesses: true, token: 'identity-test-token', identity: {
    runner: fake.runner, commandAvailable: () => false,
  } });
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + await app.listen(0);
  const post = (route: string, data: unknown, token?: string) => fetch(url + '/api/identities/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Observatory-Token': token } : {}) },
    body: JSON.stringify(data),
  });
  const draftInput = { workspace: a, mode: 'questions', answers };
  assert.equal((await post('draft', draftInput)).status, 401);
  assert.equal((await post('amend', confirmation(a), 'invalid')).status, 401);
  assert.equal(fake.commands.length, 0);
  const detail = await fetch(url + '/api/identities/detail?workspace=' + encodeURIComponent(a));
  assert.equal(detail.status, 200);
  assert.equal((await detail.json() as IdentityDetail).state, 'ABSENT');
  assert.equal((await fetch(url + '/api/identities/detail')).status, 400);
  assert.deepEqual((await (await fetch(url + '/api/identities/models')).json() as IdentityModelOptions).providers, []);
  assert.equal((await (await post('draft', draftInput, app.token)).json() as IdentityDraft).source, 'questions');
  const coreCalls = fake.commands.length;
  for (const indent of [' ', '  ', '   ']) {
    const text = sample + '\n' + indent + '## INDENT-1. Invisible to dispatch\n';
    const response = await post('amend', { ...confirmation(a), text }, app.token);
    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: string }).error, /Move all anchored identity headings to column one/);
  }
  assert.equal(fake.commands.length, coreCalls);
  assert.equal(fs.existsSync(path.join(a, baseline)), false);

  const signal = AbortSignal.timeout(5000);
  const stream = await fetch(url + '/api/events', { signal });
  const reader = stream.body!.getReader();
  try {
    const response = await post('amend', confirmation(a), app.token);
    assert.equal(response.status, 200);
    const amended = await response.json() as IdentityAmendResult;
    assert.equal(amended.workspace, a);
    assert.equal(amended.state, 'CURRENT');
    assert.equal(amended.amendedVersion, 1);
    assert.equal(amended.text, sample);
    assert.equal(amended.on_disk_sha256, digest(sample));
    assert.equal(fake.isClosed(), true);
    assert.deepEqual(fake.commands.slice(-5).map(args => args[0] === '--task-id' ? args[2] : args[0]),
      ['task-start', 'identity-amend', 'task-status', 'task-close', 'identity-status']);
    const decoder = new TextDecoder();
    let events = '';
    while (!events.includes('"type":"identity_updated"')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      events += decoder.decode(chunk.value, { stream: true });
    }
    assert.ok(events.includes(JSON.stringify({ type: 'identity_updated', workspace: a })));
  } finally {
    await reader.cancel();
  }
  const other = await (await fetch(url + '/api/identities/detail?workspace=' + encodeURIComponent(b))).json() as IdentityDetail;
  assert.equal(other.text, null);
  assert.equal(other.state, 'ABSENT');
  const prep: Omit<Parameters<typeof prepareDispatchContext>[0], 'workspace'> = {
    contract: { goal: 'Verify target isolation', acceptance: ['Read the exact project requirement'] },
    config: { ds_base_url: 'https://example.com/v1' },
    getKey: () => 'fixture-api-key',
    fetcher: async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
      assert.deepEqual(input.identity_items, [{ id: 'CUSTOM9-24', title: 'Target isolation' }]);
      return Response.json({ choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ memory_paths: [], identity_items: ['CUSTOM9-24'] }),
      } }] });
    },
  };
  assert.deepEqual(await prepareDispatchContext({ ...prep, workspace: a }), [baseline + ' --item CUSTOM9-24 (Target isolation)']);
  assert.deepEqual(await prepareDispatchContext({ ...prep, workspace: b }), []);
});
