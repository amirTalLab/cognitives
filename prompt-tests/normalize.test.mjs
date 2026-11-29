// What the analyze and spec steps return, made whole (lib/create-project/normalize.ts). The
// /create page maps over these directly, so a missing list or a value that is not text used
// to crash the whole page; now it is an empty list or plain text, and nothing is invented.
//
//   node --test prompt-tests/normalize.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { normalizeAnalysis, normalizeSpec, usableSlug } = await import('../lib/create-project/normalize.ts');

test('a complete analysis comes through unchanged', () => {
  const raw = {
    paperTitle: 'Stroop 1935', noneRecreatable: false,
    candidates: [{ id: 'e1', name: 'Exp 1', paradigm: 'Stroop', manipulation: 'congruency', measure: 'RT', expectedEffect: '+100ms', feasibility: 'recreatable', feasibilityReason: 'simple' }],
  };
  assert.deepEqual(normalizeAnalysis(raw), raw);
});

test('an analysis with no list gives an empty one, and says why', () => {
  for (const raw of [{}, { candidates: null }, { candidates: 'none' }, null, 'text']) {
    const a = normalizeAnalysis(raw);
    assert.deepEqual(a.candidates, []);
    assert.equal(a.noneRecreatable, true);
    assert.match(a.noneReason, /no experiment came back/);
  }
});

test('candidates with gaps are filled with plain labels, never a guessed design', () => {
  const a = normalizeAnalysis({ candidates: [{ name: 'A', feasibility: 'maybe', measure: 42 }, { id: 'x' }, { id: 'x', name: 'C' }, null, 7] });
  assert.equal(a.candidates.length, 3);
  assert.equal(a.candidates[0].id, 'exp1');
  assert.equal(a.candidates[0].feasibility, 'caveats');
  assert.equal(a.candidates[0].measure, '42');
  assert.equal(a.candidates[0].paradigm, '');
  assert.equal(a.candidates[1].name, 'Experiment 2');
  assert.notEqual(a.candidates[2].id, a.candidates[1].id, 'ids stay unique: they key the list');
  assert.equal(a.noneRecreatable, false, 'the model’s own verdict stands when there are candidates');
});

test('a complete spec keeps every field and its values', () => {
  const raw = {
    slug: 'stroopTask', title: 'Stroop', titleHe: 'סטרופ', category: 'ATTENTION', buildTarget: 'definition',
    fields: [{ key: 'design', label: 'Design', value: '2x2', source: 'paper' }, { key: 'timing', label: 'Timing', value: '500ms', source: 'inferred' }],
    simplifications: [{ what: 'fewer trials', why: 'class time' }],
  };
  assert.deepEqual(normalizeSpec(raw), raw);
});

test('a spec with no fields still has a design field to type into', () => {
  const s = normalizeSpec({ title: 'Some Task' });
  assert.deepEqual(s.fields, [{ key: 'design', label: 'Design description', value: '', source: 'inferred' }]);
  assert.equal(s.slug, 'someTask');
  assert.equal(s.category, 'PERCEPTION');
});

test('field values that are not text become text', () => {
  const s = normalizeSpec({ slug: 'x', fields: [
    { key: 'design', value: ['study', 'test'] },
    { key: 'n', value: 24 },
    { key: 'n', value: 'duplicate key, dropped' },
    { key: 'none', value: null },
    { label: 'no key, dropped', value: 'x' },
  ] });
  assert.deepEqual(s.fields.map(f => [f.key, f.value, f.label, f.source]), [
    ['design', 'study\ntest', 'design', 'inferred'],
    ['n', '24', 'n', 'inferred'],
    ['none', '', 'none', 'inferred'],
  ]);
});

test('a slug the runtime cannot use is cleaned, or made from the title', () => {
  assert.equal(usableSlug('stroop task!', ''), 'strooptask');
  assert.equal(usableSlug('3dRotation', ''), 'dRotation');
  assert.equal(usableSlug('', 'The Attentional Blink (Exp 2)'), 'theAttentionalBlinkExp2');
  assert.equal(usableSlug(undefined, undefined), '');
  assert.equal(usableSlug('good-slug', 'ignored'), 'good-slug');
});

