// Rules that change with performance (`switchAfter`, the Wisconsin Card Sorting Test): the
// trial list starts on the first rule, the factor is not crossed, and the validator keeps it
// well-formed. The switching itself happens in the runner — tests/run-card-sorting.spec.ts.
//
//   node --test prompt-tests/card-sorting.test.mjs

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

const { buildTrials, isCorrect } = await import('../lib/experiment-runtime/trials.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { CARD_SORTING } = await import('../lib/experiment-runtime/paradigms.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const clone = o => JSON.parse(JSON.stringify(o));

test('every trial starts on the first rule, and the rule does not multiply the trials', () => {
  const trials = buildTrials(CARD_SORTING);
  assert.equal(trials.length, CARD_SORTING.pools.cards.length * CARD_SORTING.repetitions);
  assert.ok(trials.every(t => t.values.rule === 'color'));
});

test('every card matches a different key card on colour, shape and number', () => {
  for (const c of CARD_SORTING.pools.cards) assert.equal(new Set([c.byColor, c.byShape, c.byNumber]).size, 3);
});

test('the right key card follows the rule in force', () => {
  const [trial] = buildTrials(CARD_SORTING);
  const card = trial.values.card;
  for (const [rule, key] of [['color', card.byColor], ['shape', card.byShape], ['number', card.byNumber]]) {
    assert.equal(isCorrect(CARD_SORTING, { ...trial, values: { ...trial.values, rule } }, key), true, rule);
  }
});

test('the example is valid, and its perseveration chart reads a stored field', () => {
  assert.deepEqual(validate(CARD_SORTING).filter(i => i.severity !== 'info'), []);
});

test('switchAfter needs a whole number and two levels, and is the factor’s only rule', () => {
  const bad = clone(CARD_SORTING);
  bad.factors[1].switchAfter = 0;
  assert.ok(errors(bad).some(m => /"switchAfter" must be a whole number/.test(m)));
  const one = clone(CARD_SORTING);
  one.factors[1].levels = ['color'];
  assert.ok(errors(one).some(m => /needs at least two "levels"/.test(m)));
  const both = clone(CARD_SORTING);
  both.factors[1].schedule = [{ value: 'color' }];
  assert.ok(errors(both).some(m => /set more than one way/.test(m)));
});
