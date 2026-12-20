// WP9: every route is in openapi/afs.v1.yaml (route dump vs spec), the committed spec is up to date,
// every request body it names exists in schemas/api.v1.json, and every schema file is valid JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build, dumpRoutes, template } from '../../scripts/gen-openapi.mjs';
import { load, names, validate } from '../src/schema.js';

const SPEC = new URL('../../openapi/afs.v1.yaml', import.meta.url).pathname;

test('every route is documented and the committed spec is current', () => {
  const routes = dumpRoutes();
  assert.ok(routes.length > 80);
  const spec = fs.readFileSync(SPEC, 'utf8');
  for (const r of routes) assert.ok(spec.includes(`\n  ${template(r.pattern)}:`), `${r.method} ${r.pattern} is not in the spec`);
  assert.equal(build(routes), spec, 'openapi/afs.v1.yaml is out of date: node scripts/gen-openapi.mjs');
});

test('request bodies in the spec exist, and the schemas compile', () => {
  const spec = fs.readFileSync(SPEC, 'utf8');
  const defs = load('api.v1.json').$defs;
  for (const m of spec.matchAll(/api\.v1\.json#\/\$defs\/(\w+)/g)) assert.ok(defs[m[1]], m[1]);
  for (const n of names()) assert.doesNotThrow(() => load(n), n);
  // a few real shapes through the validator
  assert.deepEqual(validate('plan-draft.v3.json', { ops: [{ op: 'move', src: '/srv/a', dst: '/srv/b/a' }] }), []);
  assert.ok(validate('plan-draft.v3.json', { ops: [{ op: 'delete', src: '/srv/a' }] }).length > 0, 'no delete op');
  assert.ok(validate('plan-draft.v3.json', { ops: [] }).length > 0, 'at least one op');
  assert.deepEqual(validate('action.v1.json', { type: 'move', sources: ['/srv/a'], dest: '/srv/b' }), []);
  assert.ok(validate('action.v1.json', { type: 'move', sources: [] }).length > 0);
  assert.deepEqual(validate('api.v1.json#/$defs/lease_claim', { thread_id: 3, agent_id: 'interactive-x' }), []);
  assert.ok(validate('api.v1.json#/$defs/reply', { text: 'x', extra: 1 }).some((e) => /unknown field/.test(e)));
});
