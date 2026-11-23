// The playthrough check's own logic (lib/experiment-runtime/playthrough.ts): what the robot
// answers, what it counts as broken text, and how long /create waits for it. The run itself
// is covered in a browser by tests/create-playthrough.spec.ts.
//
//   node --test prompt-tests/playthrough.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@/')) {
      const target = join(process.cwd(), specifier.slice(2));
      const withExt = existsSync(target) ? target : `${target}.ts`;
      return next(pathToFileURL(withExt).href, context);
    }
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const { autopilotAnswer, brokenText } = await import('../lib/experiment-runtime/playthrough.ts');

const trial = values => ({ index: 0, isPractice: false, values, seed: 1 });

test('the robot gives the right answer when the definition says what it is', () => {
  const design = { trial: { correct: { kind: 'matchesFactor', factor: 'side' } } };
  const step = { kind: 'choice', phase: 'go', options: [{ value: 'left', label: 'L' }, { value: 'right', label: 'R' }] };
  assert.equal(autopilotAnswer(design, trial({ side: 'right' }), step), 'right');
  // A practice that waits for a correct answer would otherwise never end.
  const mapping = { trial: { correct: { kind: 'mapping', factor: 'kind', expect: { word: 'yes', nonword: 'no' } } } };
  const yesNo = { kind: 'choice', phase: 'go', options: [{ value: 'yes', label: 'Y' }, { value: 'no', label: 'N' }] };
  assert.equal(autopilotAnswer(mapping, trial({ kind: 'nonword' }), yesNo), 'no');
});

test('a typed answer matched against a field is typed correctly; others are plausible', () => {
  const design = { trial: { correct: { kind: 'textMatch', factor: 'stream.answer' } } };
  assert.equal(autopilotAnswer(design, trial({ stream: { answer: 'KR' } }), { kind: 'text', phase: 'p' }), 'KR');
  const none = { trial: { correct: { kind: 'none' } } };
  assert.equal(autopilotAnswer(none, trial({}), { kind: 'text', phase: 'p' }), 'test');
  assert.equal(autopilotAnswer(none, trial({}), { kind: 'rating', phase: 'p', min: 1, max: 7 }), '4');
  assert.equal(autopilotAnswer(none, trial({ hi: 200 }), { kind: 'slider', phase: 'p', min: 0, max: '{hi}' }), '100');
  assert.equal(autopilotAnswer(none, trial({}), { kind: 'number', phase: 'p' }), '1');
});

test('text that means a value never arrived is caught; ordinary text is not', () => {
  assert.equal(brokenText('Press undefined to continue'), 'undefined');
  assert.equal(brokenText('Score: NaN points'), 'NaN');
  assert.equal(brokenText('[object Object]'), '[object Object]');
  for (const fine of ['Which way did the dots move?', 'The set {A, B} has two members', 'Banana', 'לאן נעו הנקודות?']) {
    assert.equal(brokenText(fine), null, fine);
  }
});
