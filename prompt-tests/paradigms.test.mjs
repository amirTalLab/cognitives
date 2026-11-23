// The paradigms opened up by sequence factors (previous, nBack, schedule, weights,
// staircase), the running tally, sound, Gabor patches, spots, and the location and ordered
// answers — lib/experiment-runtime/paradigms.ts holds a worked example of each.
//
// What is checked is what makes each paradigm valid, not just that it builds: a "switch"
// trial really follows the other task, a 2-back target really repeats the letter two back,
// a reversal really happens at trial 31.
//
//   node --test prompt-tests/paradigms.test.mjs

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
const { buildTrials, isCorrect, payloadOf, seededRandom } = await import('../lib/experiment-runtime/trials.ts');
const { autofix } = await import('../lib/experiment-runtime/autofix.ts');
const P = await import('../lib/experiment-runtime/paradigms.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const clone = d => structuredClone(d);

// ── Every example ───────────────────────────────────────────────────────────

for (const def of P.PARADIGM_EXAMPLES) {
  test(`[${def.slug}] validates and dry-runs with no errors`, () => {
    assert.deepEqual(errors(def), []);
  });
  test(`[${def.slug}] builds trials, practice included, and stores every declared key`, () => {
    for (let seed = 1; seed <= 5; seed++) {
      const trials = buildTrials(def, { rng: seededRandom(seed) });
      assert.ok(trials.length > 0);
      for (const t of trials) {
        const payload = payloadOf(def, t);
        for (const key of def.store) {
          // Outcomes and tallies are filled in as the trial runs, not when it is built.
          const runtime = (def.trial.outcomes ?? []).some(o => key.startsWith(o.name)) || def.trial.tally?.name === key;
          if (!runtime) assert.notEqual(payload[key.replace(/\./g, '_')], undefined, `${def.slug}: "${key}" missing`);
        }
      }
      if (def.practice) assert.equal(buildTrials(def, { practice: true, rng: seededRandom(seed) }).length, def.practice.count);
    }
  });
}

// ── Trial history ───────────────────────────────────────────────────────────

test('task switching: "switch" means the task changed from the trial before, in practice too', () => {
  for (const practice of [false, true]) {
    for (let seed = 1; seed <= 10; seed++) {
      const trials = buildTrials(P.TASK_SWITCHING, { practice, rng: seededRandom(seed) });
      trials.forEach((t, i) => {
        const expected = i === 0 ? 'first' : trials[i - 1].values.task === t.values.task ? 'repeat' : 'switch';
        assert.equal(t.values.transition, expected, `seed ${seed}, trial ${i}${practice ? ' (practice)' : ''}`);
      });
    }
  }
  // Both kinds occur in a real list.
  const kinds = new Set(buildTrials(P.TASK_SWITCHING, { rng: seededRandom(3) }).map(t => t.values.transition));
  assert.ok(kinds.has('switch') && kinds.has('repeat'));
});

test('2-back: a target repeats the letter two back; a non-target never does', () => {
  let targets = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const trials = buildTrials(P.N_BACK, { rng: seededRandom(seed) });
    trials.forEach((t, i) => {
      const back = trials[i - 2]?.values.letter;
      if (t.values.isTarget === 'yes') {
        targets++;
        assert.ok(i >= 2, 'a target in the first two trials has nothing to repeat');
        assert.equal(t.values.letter, back);
      } else if (i >= 2) {
        assert.notEqual(t.values.letter, back, `seed ${seed}, trial ${i}: a non-target repeats the letter two back`);
      }
    });
  }
  // Weighted 1:2, so about a third of 36 × 20 trials.
  assert.ok(targets > 150 && targets < 330, `${targets} targets`);
});

test('weights draw each trial afresh, close to the stated odds, and do not multiply the trials', () => {
  assert.equal(buildTrials(P.N_BACK).length, 36, 'a weighted factor is not crossed');
  let lucky = 0, total = 0;
  for (let seed = 1; seed <= 30; seed++) {
    for (const t of buildTrials(P.REVERSAL_LEARNING, { rng: seededRandom(seed) })) { total++; if (t.values.lucky === true) lucky++; }
  }
  const share = lucky / total;
  assert.ok(share > 0.75 && share < 0.85, `lucky on ${(share * 100).toFixed(1)}% of trials, expected about 80%`);
});

test('reversal: the rewarded card is A for the first 30 trials and B after, whatever the shuffle', () => {
  const trials = buildTrials(P.REVERSAL_LEARNING, { rng: seededRandom(4) });
  assert.equal(trials.length, 60);
  trials.forEach((t, i) => assert.equal(t.values.rewarded, i < 30 ? 'A' : 'B', `trial ${i}`));
  // The derived payoffs follow the schedule and the luck of each trial.
  for (const t of trials) {
    const good = t.values.rewarded === 'A' ? t.values.winA : t.values.winB;
    assert.equal(good, t.values.lucky ? 'WIN' : 'LOSE');
  }
});

test('a staircase factor starts every trial at its start level (the runner moves it)', () => {
  const trials = buildTrials(P.MOTION_THRESHOLD, { rng: seededRandom(2) });
  assert.equal(trials.length, 40, 'a staircase is not crossed');
  assert.ok(trials.every(t => t.values.coherence === 60));
});

// ── Scoring ─────────────────────────────────────────────────────────────────

test('near: a tap within the distance is right, further is wrong, nonsense is wrong', () => {
  const def = P.SPATIAL_MEMORY;
  const trial = { index: 0, isPractice: false, seed: 1, values: { spot: { x: 0.2, y: 0.8 } } };
  assert.equal(isCorrect(def, trial, '0.25,0.75'), true);
  assert.equal(isCorrect(def, trial, '0.8,0.2'), false);
  assert.equal(isCorrect(def, trial, 'none'), false);
  assert.equal(isCorrect(def, { ...trial, values: { spot: '0.2,0.8' } }, '0.2,0.8'), true, 'a target written as text');
});

test('ordered: the taps must come in the stored order', () => {
  const trial = { index: 0, isPractice: false, seed: 1, values: { seq: { answer: 'top-left,center,bottom-right' } } };
  assert.equal(isCorrect(P.CORSI, trial, 'top-left,center,bottom-right'), true);
  assert.equal(isCorrect(P.CORSI, trial, 'center,top-left,bottom-right'), false);
});

test('a scoring rule that does not exist is refused, and never throws mid-trial', () => {
  const def = clone(P.N_BACK);
  def.trial.correct = { kind: 'exactly', factor: 'isTarget' };
  assert.match(errors(def).join('\n'), /"exactly" rule, which does not exist/);
  const trial = { index: 0, isPractice: false, seed: 1, values: { isTarget: 'yes' } };
  assert.doesNotThrow(() => isCorrect(def, trial, 'yes'));
  assert.equal(isCorrect(def, trial, 'yes'), null);
});

test('an answer kind that does not exist is refused', () => {
  const def = clone(P.N_BACK);
  def.trial.response = { kind: 'swipe', options: [] };
  assert.match(errors(def).join('\n'), /"swipe" response, which does not exist/);
});

test('an ordered answer needs buttons and a length', () => {
  const def = clone(P.CORSI);
  def.trial.response = { kind: 'ordered', options: [{ value: 'a', label: 'A' }] };
  const found = errors(def).join('\n');
  assert.match(found, /at least two buttons/);
  assert.match(found, /how many taps/);
});

// ── The validator on sequence factors ───────────────────────────────────────

test('sequence factors are checked for the shape the builder needs', () => {
  const cases = [
    [f => { f.factors[0].weights = [1]; }, P.N_BACK, /one non-negative weight per level/],
    [f => { f.factors[0].weights = [0, 0]; }, P.N_BACK, /weights are all zero/],
    [f => { f.factors[0].schedule = [{ value: 'A' }, { value: 'B' }]; }, P.REVERSAL_LEARNING, /segment #1 has no "count"/],
    [f => { f.factors[2].previous.factor = 'nope'; }, P.TASK_SWITCHING, /compares "nope".*no such factor/],
    [f => { f.factors[1].nBack.when = 'maybe'; }, P.N_BACK, /"maybe", but that is not one of its levels/],
    [f => { f.factors[1].nBack.levels = ['B']; }, P.N_BACK, /at least two values/],
    [f => { f.factors[1].staircase = { start: 50, step: 5, min: 80, max: 20 }; }, P.MOTION_THRESHOLD, /"min" is above its "max"/],
    [f => { f.factors[1].staircase = { start: 50, step: 0 }; }, P.MOTION_THRESHOLD, /positive "step"/],
    [f => { f.factors[1].staircase.levels = undefined; f.factors[1].weights = [1]; }, P.MOTION_THRESHOLD, /set more than one way/],
  ];
  for (const [change, base, expected] of cases) {
    const def = clone(base);
    change(def);
    assert.match(errors(def).join('\n'), expected, String(expected));
  }
});

test('a factor set by the sequence is not "missing its levels"', () => {
  for (const def of [P.TASK_SWITCHING, P.REVERSAL_LEARNING, P.MOTION_THRESHOLD]) {
    assert.ok(!errors(def).some(m => /neither levels nor a pool/.test(m)), def.slug);
  }
});

// ── Sound, Gabor patches and spots ──────────────────────────────────────────

test('tone, sound, gabor and spot displays are checked', () => {
  const withDisplay = display => {
    const def = clone(P.GABOR_ORIENTATION);
    def.trial.phases[1].display = display;
    return errors(def).join('\n');
  };
  assert.match(withDisplay({ kind: 'tone' }), /needs "frequency"/);
  assert.match(withDisplay({ kind: 'tone', frequency: 5 }), /audible pitch/);
  assert.match(withDisplay({ kind: 'tone', frequency: 440, volume: 3 }), /"volume" is from 0 to 1/);
  assert.match(withDisplay({ kind: 'tone', frequency: 440, ear: 'middle' }), /"ear" is "middle"/);
  assert.match(withDisplay({ kind: 'sound' }), /needs "src"/);
  assert.match(withDisplay({ kind: 'gabor' }), /needs "orientation"/);
  assert.match(withDisplay({ kind: 'gabor', orientation: 0, contrast: 150 }), /"contrast" is a percent/);
  assert.match(withDisplay({ kind: 'spot', x: 2, y: 0.5 }), /"x" is from 0 to 1/);
  assert.equal(withDisplay({ kind: 'tone', frequency: 440, ear: 'left', visual: { kind: 'fixation' } }), '');
  assert.equal(withDisplay({ kind: 'spot', x: 0.3, y: 0.7 }), '');
});

test('invented names for the new displays are read as the real ones', () => {
  const def = clone(P.GABOR_ORIENTATION);
  def.trial.phases[1].display = { kind: 'beep', frequency: 440 };
  def.trial.phases[0].display = { kind: 'grating', orientation: 10 };
  const fixed = autofix(def).definition;
  assert.equal(fixed.trial.phases[1].display.kind, 'tone');
  assert.equal(fixed.trial.phases[0].display.kind, 'gabor');
});

test('a running tally is a name displays and store can use', () => {
  // The Iowa task shows "Points: {points}" and stores it; neither is a factor.
  assert.ok(!errors(P.IOWA_GAMBLING).some(m => /points/.test(m)));
  const def = clone(P.IOWA_GAMBLING);
  def.trial.phases[0].display.text = 'Points: {pointz}';
  assert.match(errors(def).join('\n'), /"\{pointz\}" is referenced/);
});
