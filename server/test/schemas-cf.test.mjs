// WP-C0 (Claude-first wave 1): every contract added for the Claude-first engine has valid and invalid fixtures
// (server/test/fixtures/schemas/<schema>.json), and every rule.v1 rule loads unchanged as rule.v2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { load, names, validate } from '../src/schema.js';

const DIR = new URL('./fixtures/schemas/', import.meta.url).pathname;
// The contracts from before the Claude-first engine are covered by their own route tests.
const EARLIER = new Set(['action-plan.v1.json', 'action.v1.json', 'annotation.v1.json', 'answer.v1.json', 'api.v1.json', 'approval.v1.json', 'config.v1.json',
  'consent.v1.json', 'event.v1.json', 'integration.v1.json', 'job.v1.json', 'lease.v1.json', 'model.v1.json', 'op.v3.json', 'organization.v1.json',
  'plan-draft.v3.json', 'plan.v3.json', 'preflight.v1.json', 'provider-status.v1.json', 'question.v1.json', 'rule.v1.json', 'tool.v1.json']);

test('every new schema has valid and invalid fixtures', () => {
  const fresh = names().filter((n) => !EARLIER.has(n));
  assert.ok(fresh.length >= 15, `the Claude-first schemas are there (${fresh.length})`);
  for (const n of fresh) {
    const fp = path.join(DIR, n);
    assert.ok(fs.existsSync(fp), `${n} has no fixtures (server/test/fixtures/schemas/${n})`);
    const f = JSON.parse(fs.readFileSync(fp, 'utf8'));
    assert.ok(f.valid?.length >= 1 && f.invalid?.length >= 1, `${n}: at least one valid and one invalid fixture`);
  }
});

for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))) {
  test(`fixtures: ${file}`, () => {
    const f = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
    f.valid.forEach((doc, i) => assert.deepEqual(validate(file, doc), [], `${file} valid[${i}]`));
    f.invalid.forEach(([doc, why], i) => {
      const errs = validate(file, doc);
      assert.ok(errs.length > 0, `${file} invalid[${i}] passed (expected: ${why})`);
      assert.ok(errs.some((e) => e.includes(why)), `${file} invalid[${i}]: expected "${why}", got ${JSON.stringify(errs)}`);
    });
  });
}

test('rule.v1 rules load unchanged as rule.v2', () => {
  const v1 = load('rule.v1.json');
  const v2 = load('rule.v2.json');
  assert.deepEqual(v2.required, v1.required, 'no new required fields');
  for (const [k, s] of Object.entries(v1.properties)) assert.deepEqual(v2.properties[k], s, `rule.v2 keeps ${k} as rule.v1 has it`);
  const f = JSON.parse(fs.readFileSync(path.join(DIR, 'rule.v2.json'), 'utf8'));
  const v1docs = f.valid.filter((d) => d.version === undefined);
  assert.ok(v1docs.length >= 2);
  for (const d of v1docs) {
    assert.deepEqual(validate('rule.v1.json', d), [], 'a rule.v1 document');
    assert.deepEqual(validate('rule.v2.json', d), [], 'is a rule.v2 document');
  }
});

test('the validator handles if/then and minProperties (used by the new contracts)', () => {
  assert.ok(validate('verdicts.v1.json', { batch: 'b0123abcd', model: { provider: 'x1', model: 'm' }, verdicts: [{ item: 1, verdict: 'change' }] }).some((e) => /value: required/.test(e)));
  assert.deepEqual(validate('verdicts.v1.json', { batch: 'b0123abcd', model: { provider: 'x1', model: 'm' }, verdicts: [{ item: 1, verdict: 'ok' }] }), []);
});

test('the benchmark\'s recorded agent outputs are what their schemas say (worker/tests/bench/agent)', () => {
  const dir = new URL('../../worker/tests/bench/agent/', import.meta.url).pathname;
  const files = fs.readdirSync(dir).filter((f) => /\.v\d+\.json$/.test(f));
  assert.ok(files.length >= 4, files.join(', '));
  for (const f of files) assert.deepEqual(validate(f, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))), [], f);
});
