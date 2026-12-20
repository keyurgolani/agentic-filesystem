// The sidebar's Organizers list: one truthful status per organizer (running, needs you, done, failed), from the
// worker's row and the state of its latest plan. A finished analysis whose plan was applied is done, not spinning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { organizerStatus } from '../src/organizers.js';

const row = (o = {}) => ({ kind: 'photos', state: 'finished', detail: '900 photos', finished_at: 1000, questions: 0, pending: 900, ...o });

test('running while it analyses or while its plan is applied', () => {
  assert.equal(organizerStatus(row({ state: 'running', detail: 'Analysing 10 of 900' })).status, 'running');
  assert.equal(organizerStatus(row(), { state: 'applying', created_at: 2000 }).status, 'running');
  assert.equal(organizerStatus(row(), { state: 'approved', created_at: 2000 }).detail, 'Applying the plan');
});

test('done once its plan is applied, failed when the applier refused it', () => {
  assert.deepEqual(organizerStatus(row(), { state: 'applied', created_at: 2000 }), { status: 'done', detail: 'Sorted' });
  assert.equal(organizerStatus(row({ kind: 'files', pending: 3 }), { state: 'partial', created_at: 2000 }).status, 'done');
  assert.equal(organizerStatus(row(), { state: 'refused', created_at: 2000 }).status, 'failed');
  assert.equal(organizerStatus(row({ state: 'failed', detail: 'OSError' })).status, 'failed');
});

test('needs you: questions, photos to sort, suggestions, a paused job or an undone plan', () => {
  assert.deepEqual(organizerStatus(row({ questions: 2 })), { status: 'needs_you', detail: '2 questions' });
  assert.deepEqual(organizerStatus(row()), { status: 'needs_you', detail: '900 photos to sort' });
  assert.equal(organizerStatus(row({ kind: 'files', pending: 4, detail: '4 suggestions' })).detail, '4 suggestions');
  assert.equal(organizerStatus(row({ state: 'paused' })).status, 'needs_you');
  assert.equal(organizerStatus(row(), { state: 'undone', created_at: 2000 }).status, 'needs_you');
  // A plan from before the latest analysis does not count.
  assert.equal(organizerStatus(row({ finished_at: 9000 }), { state: 'applied', created_at: 2000 }).status, 'needs_you');
});

test('done when there is nothing to do', () => {
  assert.deepEqual(organizerStatus(row({ kind: 'files', pending: 0, detail: 'Nothing to tidy' })), { status: 'done', detail: 'Nothing to tidy' });
});
