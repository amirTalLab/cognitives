// A new experiment must not take the address of a live one (lib/create-project/slug-clash.ts).
// Publishing over a live slug is allowed only for the experiment opened to be edited.
//
//   node --test prompt-tests/slug-clash.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { slugClash, freeSlug } = await import('../lib/create-project/slug-clash.ts');

const live = [{ slug: 'stroop', title: 'Stroop' }, { slug: 'stroop2', title: 'Stroop again' }, { slug: 'drm', title: 'DRM' }];

test('a new experiment on a live slug clashes, naming what it would replace', () => {
  assert.deepEqual(slugClash('stroop', live, null), live[0]);
  assert.deepEqual(slugClash('Stroop', live, null), live[0], 'case does not hide a clash');
});

test('editing a live experiment and publishing it again is not a clash', () => {
  assert.equal(slugClash('stroop', live, 'stroop'), null);
});

test('editing one experiment does not license taking another', () => {
  assert.deepEqual(slugClash('drm', live, 'stroop'), live[2]);
});

test('a free slug is no clash, and an empty one is not judged', () => {
  assert.equal(slugClash('stroopColour', live, null), null);
  assert.equal(slugClash('', live, null), null);
});

test('the free alternative skips numbers already taken', () => {
  assert.equal(freeSlug('stroop', live), 'stroop3');
  assert.equal(freeSlug('drm', live), 'drm2');
  assert.equal(freeSlug('stroop2', live), 'stroop3');
});
