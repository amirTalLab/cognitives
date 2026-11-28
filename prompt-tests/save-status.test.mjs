// Saving through a classroom's Wi‑Fi (lib/experiment-runtime/save-status.ts): a failed write
// is tried again, the page knows what is still in flight, and a trial written twice by a
// retry counts once. The thank-you notice itself is covered in a browser by
// tests/run-save-retry.spec.ts.
//
//   node --test prompt-tests/save-status.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  withRetries, trackedSave, getSaveStatus, resetSaveStatus, subscribeSaveStatus, dropDuplicateRows, RETRY_DELAYS_MS,
} = await import('../lib/experiment-runtime/save-status.ts');

const noWait = () => Promise.resolve();

test('a write that works is sent once', async () => {
  let calls = 0;
  assert.equal(await withRetries(async () => { calls++; return true; }, RETRY_DELAYS_MS, noWait), true);
  assert.equal(calls, 1);
});

test('a write that fails twice and then works is kept', async () => {
  let calls = 0;
  const waited = [];
  const ok = await withRetries(async () => ++calls >= 3, RETRY_DELAYS_MS, async ms => { waited.push(ms); });
  assert.equal(ok, true);
  assert.equal(calls, 3);
  assert.deepEqual(waited, [1000, 3000]);
});

test('a write that never works gives up after every delay, without throwing', async () => {
  let calls = 0;
  const ok = await withRetries(async () => { calls++; throw new TypeError('Failed to fetch'); }, RETRY_DELAYS_MS, noWait);
  assert.equal(ok, false);
  assert.equal(calls, RETRY_DELAYS_MS.length + 1);
});

test('the page counts what is in flight and what failed, and tells whoever listens', async () => {
  resetSaveStatus();
  let heard = 0;
  const stop = subscribeSaveStatus(() => { heard++; });
  let release;
  const gate = new Promise(r => { release = r; });
  const inFlight = trackedSave(async () => { await gate; return true; });
  assert.deepEqual(getSaveStatus(), { pending: 1, failed: 0 });
  release();
  assert.equal(await inFlight, true);
  assert.deepEqual(getSaveStatus(), { pending: 0, failed: 0 });
  assert.ok(heard >= 2);
  stop();
  resetSaveStatus();
});

test('a trial written twice counts once; different trials are all kept', () => {
  const a = { id: 1, created_at: 't1', session_id: 's', trial_index: 0, response: 'left', side: 'left', list: [1, 2] };
  const copy = { ...a, id: 2, created_at: 't2' };
  const next = { ...a, id: 3, created_at: 't3', trial_index: 1 };
  // Same top-level keys, different nested value: must not be taken for a copy.
  const nested = { ...a, id: 4, created_at: 't4', meta: { x: 1 } };
  const nested2 = { ...a, id: 5, created_at: 't5', meta: { x: 2 } };
  const out = dropDuplicateRows([a, copy, next, nested, nested2]);
  assert.deepEqual(out.map(r => r.id), [1, 3, 4, 5]);
});

test('key order does not hide a copy', () => {
  const a = { id: 1, session_id: 's', trial_index: 0, response: 'x' };
  const b = { response: 'x', trial_index: 0, session_id: 's', id: 2 };
  assert.equal(dropDuplicateRows([a, b]).length, 1);
});
