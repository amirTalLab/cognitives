// Mechanical repairs applied before validation (lib/experiment-runtime/autofix.ts).
//
// Two promises are tested: each slip it knows about is repaired into something that runs,
// and it never touches a definition that is already right — every built-in, port, probe and
// experiment file passes through unchanged.
//
//   node --test prompt-tests/autofix.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
      const index = new URL(`${specifier}/index.ts`, context.parentURL);
      if (existsSync(fileURLToPath(index))) return next(`${specifier}/index.ts`, context);
    }
    return next(specifier, context);
  },
});

const { autofix } = await import('../lib/experiment-runtime/autofix.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const probes = await import('../lib/experiment-runtime/generality-probe.ts');
const templates = await import('../lib/experiment-runtime/templates.ts');
const roundTrips = await import('../lib/experiment-runtime/round-trips.ts');
const ports = await import('../lib/experiment-runtime/ports.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);

function base() {
  return {
    slug: 'fix', version: 1, title: 'Fix', titleHe: 'תיקון', category: 'ATTENTION',
    instructions: { en: 'Go.', he: 'קדימה.' },
    factors: [{ name: 'side', levels: ['left', 'right'] }],
    repetitions: 4,
    trial: {
      phases: [
        { name: 'fix', display: { kind: 'fixation' }, durationMs: 500 },
        { name: 'target', display: { kind: 'positioned', at: '{side}', content: { kind: 'shape', shape: 'circle' } }, awaitsResponse: true, startsClock: true },
      ],
      response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
    dashboard: { charts: [{ title: 'Accuracy', groupBy: 'side', measure: 'accuracy' }] },
  };
}

test('a positioned display with "position" and "item" is repaired, and then runs', () => {
  // experiments/simonTask.json shipped exactly like this, and drew nothing.
  const def = base();
  def.trial.phases[1].display = { kind: 'positioned', position: '{side}', item: { kind: 'shape', shape: 'circle' } };
  assert.ok(errors(def).length > 0, 'broken as written');
  const { definition, fixes } = autofix(def);
  assert.deepEqual(errors(definition), []);
  assert.equal(definition.trial.phases[1].display.at, '{side}');
  assert.equal(definition.trial.phases[1].display.content.kind, 'shape');
  assert.ok(fixes.some(f => /"position" read as "at"/.test(f)));
});

test('invented display kinds are read as the real one, only when the fields agree', () => {
  const def = base();
  def.trial.phases[1].display = { kind: 'randomDots', coherence: 10, direction: '{side}' };
  def.trial.phases[0].display = { kind: 'fixationCross' };
  const { definition } = autofix(def);
  assert.equal(definition.trial.phases[1].display.kind, 'dots');
  assert.equal(definition.trial.phases[0].display.kind, 'fixation');

  // Without the field that makes the meaning certain, it is left for the validator to name.
  const unsure = base();
  unsure.trial.phases[1].display = { kind: 'rdk' };
  assert.equal(autofix(unsure).definition.trial.phases[1].display.kind, 'rdk');
});

test('number button values become text, so they can match the answer', () => {
  const def = base();
  def.factors = [{ name: 'direction', levels: [0, 90] }];
  def.store = ['direction'];
  def.dashboard.charts[0].groupBy = 'direction';
  def.trial.phases[1].display = { kind: 'text', text: '{direction}' };
  def.trial.response.options = [{ value: 0 }, { value: 90, label: '↑' }];
  def.trial.correct = { kind: 'matchesFactor', factor: 'direction' };
  const { definition } = autofix(def);
  assert.deepEqual(definition.trial.response.options.map(o => o.value), ['0', '90']);
  assert.equal(definition.trial.response.options[0].label, '0', 'a missing label shows the value');
  assert.deepEqual(errors(definition), []);
});

test('durations written as text are read as numbers', () => {
  const def = base();
  def.trial.phases[0].durationMs = '500ms';
  def.trial.itiMs = '400';
  const { definition } = autofix(def);
  assert.equal(definition.trial.phases[0].durationMs, 500);
  assert.equal(definition.trial.itiMs, 400);
  // A reference is a binding, not a typo.
  const bound = base();
  bound.trial.phases[0].durationMs = '{soa}';
  assert.equal(autofix(bound).definition.trial.phases[0].durationMs, '{soa}');
});

test('"buttons" is read as a choice; a text display under another name keeps its words', () => {
  const def = base();
  def.trial.response.kind = 'buttons';
  def.trial.phases[0].display = { kind: 'text', content: 'Ready?' };
  const { definition } = autofix(def);
  assert.equal(definition.trial.response.kind, 'choice');
  assert.equal(definition.trial.phases[0].display.text, 'Ready?');
});

test('later blocks are repaired too', () => {
  const def = base();
  def.stages = [{
    name: 'second', factors: [{ name: 'side', levels: ['left', 'right'] }], repetitions: 2,
    trial: {
      phases: [{ name: 't', display: { kind: 'positioned', position: '{side}', item: { kind: 'fixation' } }, awaitsResponse: true }],
      response: { kind: 'choice', options: [{ value: 'left', label: 'L' }, { value: 'right', label: 'R' }] },
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
  }];
  const { definition, fixes } = autofix(def);
  assert.equal(definition.stages[0].trial.phases[0].display.at, '{side}');
  assert.ok(fixes.some(f => /Block "second"/.test(f)));
});

test('it never mutates its input, and running it twice changes nothing more', () => {
  const def = base();
  def.trial.phases[1].display = { kind: 'positioned', position: '{side}', item: { kind: 'fixation' } };
  const before = JSON.stringify(def);
  const once = autofix(def);
  assert.equal(JSON.stringify(def), before);
  const twice = autofix(once.definition);
  assert.deepEqual(twice.fixes, []);
  assert.deepEqual(twice.definition, once.definition);
});

test('it never throws, whatever it is given', () => {
  for (const bad of [null, undefined, 7, 'x', {}, { trial: null }, { trial: { phases: [null, 3] } }, { stages: [null] }]) {
    assert.doesNotThrow(() => autofix(bad));
  }
});

test('every built-in, port, probe and experiment file passes through unchanged', () => {
  const all = [];
  for (const mod of [probes, templates, roundTrips, ports]) {
    for (const value of Object.values(mod)) {
      if (value && typeof value === 'object' && typeof value.slug === 'string' && value.trial) all.push(value);
    }
  }
  const dir = join(process.cwd(), 'experiments');
  for (const name of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    all.push(JSON.parse(readFileSync(join(dir, name), 'utf8')));
  }
  assert.ok(all.length > 20, `found only ${all.length} definitions`);
  for (const def of all) {
    const { definition, fixes } = autofix(def);
    assert.deepEqual(fixes, [], `${def.slug} was changed: ${fixes.join('; ')}`);
    assert.deepEqual(definition, def, `${def.slug} came back different`);
  }
});
