import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectRows } from '../src/components/workbenchModel.ts';
import { readableTitle } from '../src/lib/format.ts';

test('readable title preserves plain titles and complete dispatch fields', () => {
  assert.equal(readableTitle('  Plain title\r\nSecond line'), 'Plain title');
  assert.equal(readableTitle('{"goal":"Top goal","contract":{"goal":"Nested goal"},"message":"Dispatch"}'), 'Top goal');
  assert.equal(readableTitle('{"contract":{"goal":"Nested goal\\nDetails"}}'), 'Nested goal');
  assert.equal(readableTitle('{"goal":"Complete goal","rest":'), 'Complete goal');
  assert.equal(readableTitle('{"other":"No goal"}', 'Fallback'), 'Fallback');
});

test('readable title decodes truncated goal and message prefixes', () => {
  assert.equal(readableTitle('{"goal":"Goal (Stage A'), 'Goal (Stage A');
  assert.equal(readableTitle(String.raw`{"message":"Path C:\\work says \"go\" \u4f60\u597d\nFurther details`), 'Path C:\\work says "go" 你好');
  assert.equal(readableTitle(String.raw`{"goal":"A\tB\rC\bD\fE\/F\\nG`), 'A\tB\rC\bD\fE/F\\nG');
  assert.equal(readableTitle('{"goal":"Trailing slash\\'), 'Trailing slash');
  assert.equal(readableTitle(String.raw`{"goal":"Partial unicode\u4f6`), 'Partial unicode');
  assert.equal(readableTitle(String.raw`{"goal":"\u4f`, 'Fallback'), 'Fallback');
});

test('bound controller uses its binding session for missing and unreadable native titles', () => {
  const threadId = '01a2269f-1111-4444-8888-000000000000';
  const native = { id: threadId, harness: 'codex', status: 'ended', project: 'C:/example' };
  const binding = { workspace: native.project, session: 'main', threadId, status: 'exited', recentMessages: [] };
  const workbench = { bindings: [binding] };

  assert.equal(collectRows([], workbench)[0].title, 'main');
  assert.equal(collectRows([native], workbench)[0].title, 'main');
  assert.equal(collectRows([{ ...native, title: '{"unknown":', agentNickname: 'Nickname' }], workbench)[0].title, 'main');
  assert.equal(collectRows([{ ...native, title: '{"goal":"Goal (Stage A' }], workbench)[0].title, 'Goal (Stage A');
  assert.equal(collectRows([native], { bindings: [{ ...binding, session: '' }] })[0].title, '01a2269f');
});
