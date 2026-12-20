// The spring presets match MOTION.md §2 (damping ratio, settle time, overshoot), and Motion's transitions use them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS, Spring, dampingRatio, settleMs } from '../src/springs.ts';

const overshoot = (p: keyof typeof PRESETS) => {
  const s = new Spring(0, p).to(1);
  let max = 0;
  for (let i = 0; i < 960; i++) {
    s.step(1 / 240);
    max = Math.max(max, s.x);
  }
  return max - 1;
};

test('damping ratios', () => {
  assert.ok(Math.abs(dampingRatio(PRESETS.snappy) - 0.88) < 0.01);
  assert.ok(Math.abs(dampingRatio(PRESETS.gentle) - 1.0) < 0.01);
  assert.ok(Math.abs(dampingRatio(PRESETS.bouncy) - 0.46) < 0.01);
  assert.ok(Math.abs(dampingRatio(PRESETS.flight) - 0.76) < 0.01);
  assert.ok(Math.abs(dampingRatio(PRESETS.rubber) - 0.61) < 0.01);
});

test('settle times and overshoot (MOTION.md table)', () => {
  assert.ok(settleMs('snappy') < 320, `snappy ${settleMs('snappy')} ms`);
  assert.ok(settleMs('gentle') < 650, `gentle ${settleMs('gentle')} ms`);
  assert.ok(overshoot('snappy') < 0.01);
  assert.ok(overshoot('gentle') < 0.001);
  assert.ok(overshoot('bouncy') > 0.12 && overshoot('bouncy') < 0.25, `bouncy ${overshoot('bouncy')}`);
  assert.ok(overshoot('flight') < 0.06);
});

test('a new target keeps the current position and velocity (interruptible)', () => {
  const s = new Spring(0, 'flight').to(100);
  for (let i = 0; i < 24; i++) s.step(1 / 240);
  const x = s.x;
  const v = s.v;
  s.to(-50);
  assert.equal(s.x, x);
  assert.equal(s.v, v);
  for (let i = 0; i < 2400; i++) s.step(1 / 240);
  assert.equal(s.x, -50);
  assert.ok(s.rest);
});
