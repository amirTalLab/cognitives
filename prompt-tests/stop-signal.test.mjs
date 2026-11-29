// The stop-signal task, the last classic paradigm the runtime could not express. Two pieces
// close it: a held sequence (a display that changes partway through a response phase while
// the answer stays open) and a staircase that moves only on some trials (the stop-signal
// delay, after stop trials). The browser run is in tests/run-paradigms.spec.ts.
//
//   node --test prompt-tests/stop-signal.test.mjs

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

const { stepStaircase, buildTrials, isCorrect, NO_RESPONSE } = await import('../lib/experiment-runtime/trials.ts');
const { sequenceIndex } = await import('../lib/experiment-runtime/motion.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { STOP_SIGNAL } = await import('../lib/experiment-runtime/paradigms.ts');

const clone = o => JSON.parse(JSON.stringify(o));
const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);

// ── The held sequence ──────────────────────────────────────────────────────────

test('a held sequence keeps its last item until the phase ends', () => {
  // Two items, 250ms each: arrow, then red arrow — held.
  assert.equal(sequenceIndex(0, 2, 250, 0, false, true), 0);
  assert.equal(sequenceIndex(249, 2, 250, 0, false, true), 0);
  assert.equal(sequenceIndex(250, 2, 250, 0, false, true), 1);
  assert.equal(sequenceIndex(5_000, 2, 250, 0, false, true), 1, 'still there long after');
});

test('an ordinary sequence still clears after its last item', () => {
  assert.equal(sequenceIndex(250, 2, 250, 0, false), 1);
  assert.equal(sequenceIndex(500, 2, 250, 0, false), -1);
  assert.equal(sequenceIndex(500, 2, 250, 0, true), 0, 'and a repeating one starts over');
});

// ── The staircase that moves on some trials ────────────────────────────────────

const ssd = { start: 250, step: 50, min: 50, max: 900, down: 1, up: 1, harder: 'higher', when: { factor: 'type', is: 'stop' } };
const at = level => ({ level, right: 0, wrong: 0 });

test('a successful stop lengthens the delay; a failed one shortens it', () => {
  assert.equal(stepStaircase(ssd, at(250), true, { type: 'stop' }).level, 300);
  assert.equal(stepStaircase(ssd, at(250), false, { type: 'stop' }).level, 200);
});

test('go trials leave the delay alone, right or wrong', () => {
  assert.deepEqual(stepStaircase(ssd, at(250), true, { type: 'go' }), at(250));
  assert.deepEqual(stepStaircase(ssd, at(250), false, { type: 'go' }), at(250));
});

test('the delay stays inside its range', () => {
  assert.equal(stepStaircase(ssd, at(900), true, { type: 'stop' }).level, 900);
  assert.equal(stepStaircase(ssd, at(50), false, { type: 'stop' }).level, 50);
});

test('a staircase without "when" moves on every trial, as before', () => {
  const rule = { start: 60, step: 6 };
  let st = at(60);
  st = stepStaircase(rule, st, true, {});
  assert.equal(st.level, 60, 'one right answer is not yet two');
  st = stepStaircase(rule, st, true, {});
  assert.equal(st.level, 54, '2-down: two right make it harder (lower)');
  st = stepStaircase(rule, st, false, {});
  assert.equal(st.level, 60, '1-up: one wrong makes it easier');
  assert.deepEqual(stepStaircase(rule, at(60), null, {}), at(60), 'no right answer, no move');
});

test('stepping does not change the state it was given', () => {
  const st = at(250);
  stepStaircase(ssd, st, true, { type: 'stop' });
  assert.deepEqual(st, at(250));
});

// ── The worked example ────────────────────────────────────────────────────────

test('the stop-signal example validates and dry-runs clean', () => {
  assert.deepEqual(errors(STOP_SIGNAL), []);
});

test('a quarter of its trials are stop trials, and withholding is right only on those', () => {
  const trials = buildTrials(STOP_SIGNAL);
  const stops = trials.filter(t => t.values.type === 'stop');
  assert.equal(stops.length, trials.length / 4);
  const stop = stops[0];
  const go = trials.find(t => t.values.type === 'go');
  assert.equal(isCorrect(STOP_SIGNAL, stop, NO_RESPONSE), true, 'not pressing on a stop trial is right');
  assert.equal(isCorrect(STOP_SIGNAL, stop, stop.values.direction), false, 'pressing on a stop trial is a failed stop');
  assert.equal(isCorrect(STOP_SIGNAL, go, go.values.direction), true);
  assert.equal(isCorrect(STOP_SIGNAL, go, NO_RESPONSE), false, 'missing a go trial is wrong');
  assert.equal(stop.values.ssd, 250, 'every trial starts at the staircase start; the runner moves it');
});

// ── The validator ─────────────────────────────────────────────────────────────

test('a "when" naming no factor, or a value it never takes, is an error', () => {
  const noFactor = clone(STOP_SIGNAL);
  noFactor.factors.find(f => f.name === 'ssd').staircase.when = { factor: 'kind', is: 'stop' };
  assert.ok(errors(noFactor).some(m => /no factor "kind"/.test(m)));

  const neverMoves = clone(STOP_SIGNAL);
  neverMoves.factors.find(f => f.name === 'ssd').staircase.when = { factor: 'type', is: 'halt' };
  assert.ok(errors(neverMoves).some(m => /would never move/.test(m)));

  const malformed = clone(STOP_SIGNAL);
  malformed.factors.find(f => f.name === 'ssd').staircase.when = { factor: 'type' };
  assert.ok(errors(malformed).some(m => /needs a "factor" and the value "is"/.test(m)));
});

test('a mapping counts each distinct level once, however often it is listed', () => {
  const def = clone(STOP_SIGNAL);
  // 4 combinations of type x direction, though "go" is listed three times.
  assert.ok(!errors(def).some(m => /mapping entries/.test(m)));
  delete def.factors.find(f => f.name === 'answer').mapping['stop|right'];
  assert.ok(errors(def).some(m => /needs 4 mapping entries/.test(m)));
});
