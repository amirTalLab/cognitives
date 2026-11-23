// The dry run (lib/experiment-runtime/dryrun.ts): every trial of every block, built for
// several simulated participants, checked the way a participant would meet it.
//
// Each case here is a definition that passes every structural check and still breaks in
// front of a class — a blank on some trials, an answer no button can give.
//
//   node --test prompt-tests/dryrun.test.mjs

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

const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { dryRun } = await import('../lib/experiment-runtime/dryrun.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);

function base(extra = {}) {
  return {
    slug: 'dry', version: 1, title: 'Dry', titleHe: 'יבש', category: 'PERCEPTION',
    instructions: { en: 'Go.', he: 'קדימה.' },
    pools: {
      words: [
        { word: 'RED', ink: 'red' },
        { word: 'BLUE', ink: 'blue' },
        { word: 'GREEN', ink: 'green' },
      ],
    },
    factors: [{ name: 'item', from: 'words' }],
    repetitions: 2,
    trial: {
      phases: [
        { name: 'show', display: { kind: 'text', text: '{item.word}', color: '{item.ink}' }, awaitsResponse: true, startsClock: true },
      ],
      response: {
        kind: 'choice',
        options: [
          { value: 'red', label: 'Red' },
          { value: 'blue', label: 'Blue' },
          { value: 'green', label: 'Green' },
        ],
      },
      correct: { kind: 'matchesFactor', factor: 'item.ink' },
    },
    store: ['item.word'],
    dashboard: { charts: [{ title: 'Accuracy', groupBy: 'item.word', measure: 'accuracy' }] },
    ...extra,
  };
}

test('a sound definition passes the dry run', () => {
  assert.deepEqual(errors(base()), []);
});

test('a field missing from SOME pool items is an error naming the reference', () => {
  const def = base();
  delete def.pools.words[2].ink;
  // The validator alone cannot see this: the field exists on the other items.
  const found = errors(def).join('\n');
  assert.match(found, /"\{item\.ink\}".*comes out EMPTY on some trials/);
});

test('an answer that no button can give is an error', () => {
  const def = base();
  def.trial.response.options = def.trial.response.options.slice(0, 2); // no "green" button
  assert.match(errors(def).join('\n'), /right answer is "green".*no button has that value/);
});

test('numbers and strings that read the same are the same answer', () => {
  const def = base({
    factors: [{ name: 'direction', levels: [0, 90, 180, 270] }],
    store: ['direction'],
    dashboard: { charts: [{ title: 'A', groupBy: 'direction', measure: 'accuracy' }] },
  });
  def.trial.phases[0].display = { kind: 'text', text: '{direction}' };
  def.trial.response.options = [0, 90, 180, 270].map(v => ({ value: String(v), label: `${v}°` }));
  def.trial.correct = { kind: 'matchesFactor', factor: 'direction' };
  assert.deepEqual(errors(def), []);
});

test('a withheld response counts as a button when the phase times out', () => {
  const def = base({
    factors: [{ name: 'go', levels: ['press', 'none'] }],
    store: ['go'],
    dashboard: { charts: [{ title: 'A', groupBy: 'go', measure: 'accuracy' }] },
  });
  def.trial.phases[0] = { name: 'show', display: { kind: 'text', text: '{go}' }, awaitsResponse: true, startsClock: true, timeoutMs: 800 };
  def.trial.response = { kind: 'choice', options: [{ value: 'press', label: 'Go' }] };
  def.trial.correct = { kind: 'matchesFactor', factor: 'go' };
  assert.deepEqual(errors(def), []);
});

test('a mapping with no entry, or one no button gives, is an error', () => {
  const def = base({
    factors: [{ name: 'kind', levels: ['word', 'nonword', 'catch'] }],
    store: ['kind'],
    dashboard: { charts: [{ title: 'A', groupBy: 'kind', measure: 'accuracy' }] },
  });
  def.trial.phases[0].display = { kind: 'text', text: '{kind}' };
  def.trial.response = { kind: 'choice', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] };
  // An answer no button gives is the validator's own catch, before any dry run.
  def.trial.correct = { kind: 'mapping', factor: 'kind', expect: { word: 'yes', nonword: 'maybe' } };
  assert.match(errors(def).join('\n'), /"maybe", which is not one of the options/);
  // A level the mapping forgot is only visible once the trials are built.
  def.trial.correct = { kind: 'mapping', factor: 'kind', expect: { word: 'yes', nonword: 'no' } };
  assert.match(errors(def).join('\n'), /no entry for "kind" = "catch"/);
});

test('a whole item shown as text is an error, not "[object Object]"', () => {
  const def = base();
  def.trial.phases[0].display = { kind: 'text', text: 'Word: {item}' };
  assert.match(errors(def).join('\n'), /is a whole item, not a value/);
});

test('a duration that is not a number on some trials is an error', () => {
  const def = base();
  def.pools.words.forEach((w, i) => { w.soa = i === 1 ? 'long' : 200; });
  def.trial.phases.unshift({ name: 'wait', display: { kind: 'fixation' }, durationMs: '{item.soa}' });
  assert.match(errors(def).join('\n'), /phase "wait"'s "durationMs" comes out as "long"/);
});

test('a typed answer checked against an empty field is an error', () => {
  const def = base();
  def.pools.words[0].answer = 'red';
  def.trial.response = { kind: 'text' };
  def.trial.correct = { kind: 'textMatch', factor: 'item.answer' };
  assert.match(errors(def).join('\n'), /typed answer is checked against "item\.answer", which is empty/);
});

test('a switch only checks the branch each trial takes', () => {
  const def = base({
    factors: [{ name: 'task', levels: ['a', 'b'] }, { name: 'item', from: 'words' }],
  });
  // "{item.ink}" only exists for... every item here, but "{item.extra}" only on task b's branch
  // items — and branch a never reads it.
  def.pools.words.forEach(w => { w.extra = 'x'; });
  def.trial.phases[0].display = {
    kind: 'switch', by: 'task',
    cases: { a: { kind: 'text', text: '{item.word}' }, b: { kind: 'text', text: '{item.extra}' } },
  };
  assert.deepEqual(errors(def), []);
});

test('a stream over a list that is not a list is an error', () => {
  const def = base();
  def.pools.words.forEach((w, i) => { w.letters = i === 0 ? 'oops' : [{ ch: 'A' }]; });
  // A plain string IS allowed for a sequence (one letter each), so use an array display.
  def.trial.phases.unshift({
    name: 'grid', durationMs: 300,
    display: { kind: 'array', from: '{item.letters}', item: { kind: 'text', text: '{each.ch}' } },
  });
  assert.match(errors(def).join('\n'), /draws its items from "\{item\.letters\}", which is not a list/);
});

test('later blocks and between-subject items are dry-run too', () => {
  const def = base({
    pools: {
      words: base().pools.words,
      groups: [{ label: 'A', cue: 'left' }, { label: 'B' }],
    },
    assign: { pool: 'groups', as: 'group' },
    stages: [{
      name: 'second',
      factors: [{ name: 'side', levels: ['l', 'r'] }],
      repetitions: 2,
      trial: {
        phases: [{ name: 'cue', display: { kind: 'text', text: '{group.cue}' }, awaitsResponse: true, startsClock: true }],
        response: { kind: 'choice', options: [{ value: 'l', label: 'L' }, { value: 'r', label: 'R' }] },
        correct: { kind: 'matchesFactor', factor: 'side' },
      },
      store: ['side'],
    }],
  });
  assert.match(errors(def).join('\n'), /Block "second".*"\{group\.cue\}".*EMPTY/);
});

test('the dry run never throws, whatever it is given', () => {
  for (const bad of [null, {}, { factors: 3 }, { factors: [], trial: {} }, base({ factors: [{ name: 'x', from: 'nowhere' }] })]) {
    assert.doesNotThrow(() => dryRun(bad));
  }
});

test('each problem is reported once, not once per trial', () => {
  const def = base({ repetitions: 20 });
  delete def.pools.words[2].ink;
  const found = errors(def).filter(m => /item\.ink/.test(m));
  assert.equal(found.length, 1);
});
