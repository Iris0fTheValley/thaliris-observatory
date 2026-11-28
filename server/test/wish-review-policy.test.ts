import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { classifyAuditFailure } from '../src/wish/review-policy.ts';
import { tmpDir, rmrf } from './helpers.ts';

test('local rework accepts supported documentation, configuration and scripts at verified workspace lines', async t => {
  const workspace = fs.realpathSync.native(tmpDir('wish-rework-'));
  t.after(() => rmrf(workspace));
  const finding = (file: string, line = 2) => ({ file, line, issue: 'Fix the incorrect value.' });
  const classify = (findings: ReturnType<typeof finding>[], policy = {}) =>
    classifyAuditFailure(workspace, 'REWORK_FINDINGS ' + JSON.stringify({ kind: 'code', in_scope: true, spec_conflict: false, findings, ...policy }));
  for (const ext of ['md', 'json', 'jsonc', 'toml', 'yaml', 'yml', 'cmd', 'bat', 'vbs', 'txt']) {
    const file = 'example.' + ext;
    fs.writeFileSync(path.join(workspace, file), 'Title\nIncorrect value');
    assert.deepEqual((await classify([finding(file)])).rework, { kind: 'code', findings: [finding(file)] });
  }
  fs.writeFileSync(path.join(workspace, 'example.bin'), 'Title\nIncorrect value');
  const valid = finding('example.md');
  const extraFindings = Array.from({ length: 6 }, (_, index) => ({
    ...valid, issue: String(index) + '长'.repeat(600), diagnostic: null,
  }));
  const relaxed = await classify(extraFindings, { annotation: null });
  assert.deepEqual(relaxed.rework, { kind: 'code', findings: extraFindings.map(({ file, line, issue }) => ({ file, line, issue: issue.slice(0, 500) })) });
  for (const invalid of [finding(path.join(workspace, valid.file)), finding('../example.md'), finding('example.bin'),
    finding('missing.yml'), finding(valid.file, 3)]) {
    assert.equal((await classify([valid, invalid])).rework, undefined);
  }
  assert.equal((await classify([valid], { in_scope: false })).rework, undefined);
  assert.equal((await classify([valid], { spec_conflict: true })).rework, undefined);
  const legacy = await classifyAuditFailure(workspace, 'FAIL example.md:2\nWISH_REWORK ' + JSON.stringify({
    kind: 'code', in_scope: true, spec_conflict: false, findings: [valid],
  }));
  assert.deepEqual(legacy, { locations: ['example.md:2'] });
});
