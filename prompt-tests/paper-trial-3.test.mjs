// What the third ten-paper trial found (docs/PAPER-TRIAL-3-FINDINGS.md), each pinned so it
// stays fixed: staircases run in the demo, a demo effect can say how often an answer is
// given (a preference, or a typical wrong typed answer), advice that fits typed answers, and
// a typed-answer questionnaire is not "too few trials". The light-on-its-button layout and
// the selection cards are checked in a browser (tests/run-paper-trial.spec.ts).
//
//   node --test prompt-tests/paper-trial-3.test.mjs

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
      return next(pathToFileURL(existsSync(target) ? target : `${target}.ts`).href, context);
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

const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { demoCheck } = await import('../lib/experiment-runtime/demo-check.ts');
const { generateMockRows, aggregate, statValue, chosenAnswer } = await import('../lib/experiment-runtime/aggregate.ts');
const { seededRandom } = await import('../lib/experiment-runtime/trials.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const warnings = def => validate(def).filter(i => i.severity === 'warning').map(i => i.message);
const demo = def => demoCheck(def).map(i => i.message);
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const share = (rows, pred) => rows.filter(pred).length / rows.length;

function pitch(extra = {}) {
  return {
    slug: 'pitch3', version: 1, title: 'Pitch', titleHe: 'גובה', category: 'PERCEPTION',
    instructions: { en: 'Which was higher?', he: 'איזה גבוה יותר?' },
    factors: [
      { name: 'order', levels: ['higherFirst', 'higherSecond'] },
      { name: 'comp', staircase: { start: 1060, step: 6, min: 1003, max: 1150, down: 2, up: 1, harder: 'lower' } },
      { name: 'answer', derivedFrom: ['order'], mapping: { higherFirst: 'first', higherSecond: 'second' } },
    ],
    repetitions: 20,
    trial: {
      phases: [{ name: 'ask', display: { kind: 'text', text: '{comp}' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'choice', options: [{ value: 'first', label: 'First' }, { value: 'second', label: 'Second' }] },
      correct: { kind: 'matchesFactor', factor: 'answer' },
    },
    store: ['comp', 'order'],
    mock: { participants: 12, baseRtMs: 900, baseAccuracy: 0.78 },
    dashboard: {
      charts: [{ kind: 'line', title: 'Staircase', groupBy: 'trial_index', bin: 5, measure: 'mean', of: 'comp' }],
      stats: [{ label: 'Threshold', measure: 'mean', of: 'comp', filter: { trial_index: [30, 31, 32, 33, 34, 35, 36, 37, 38, 39] } }],
    },
    ...extra,
  };
}

test('the demo runs a staircase: it starts at "start" and comes down to the threshold', () => {
  const rows = generateMockRows(pitch());
  const first = rows.filter(r => r.trial_index < 4).map(r => r.comp);
  const last = rows.filter(r => r.trial_index >= 30).map(r => r.comp);
  assert.ok(first.every(c => c >= 1048), `first trials ${first}`);
  // Halfway between start (1060) and min (1003) by default: about 1031.
  assert.ok(Math.abs(mean(last) - 1031.5) < 15, `last trials average ${mean(last)}`);
  // The chart is no longer flat, and the card is not the starting value.
  const points = aggregate(pitch().dashboard.charts[0], rows);
  const ys = points.map(p => p.value);
  assert.ok(Math.max(...ys) - Math.min(...ys) > 10, JSON.stringify(points));
  const card = statValue(pitch().dashboard.stats[0], rows);
  assert.ok(card < 1050 && card > 1010, `card ${card}`);
  // Every row's level is one the staircase can reach: whole steps from the start, or from the
  // floor once it has been clamped there (1003, 1009, …), within range.
  const whole = d => Math.abs(d / 6 - Math.round(d / 6)) < 1e-6;
  for (const r of rows) {
    assert.ok(r.comp >= 1003 && r.comp <= 1150);
    assert.ok(whole(1060 - r.comp) || whole(r.comp - 1003), `level ${r.comp}`);
  }
});

test('a staircase threshold can be given for the demo, and the staircase finds it', () => {
  const rows = generateMockRows(pitch({ mock: { participants: 12, baseRtMs: 900, baseAccuracy: 0.78, thresholds: { comp: 1015 } } }));
  const last = rows.filter(r => r.trial_index >= 30).map(r => r.comp);
  assert.ok(Math.abs(mean(last) - 1015) < 12, `last trials average ${mean(last)}`);
  // A threshold naming something that is not a staircase is reported.
  const m = demo(pitch({ mock: { participants: 6, baseRtMs: 900, baseAccuracy: 0.8, thresholds: { order: 3 } } }));
  assert.ok(m.some(x => /"mock.thresholds" names "order"/.test(x)), m.join('\n'));
});

test('a staircase that moves only on some trials (stop-signal) still moves in the demo', () => {
  const def = pitch({
    factors: [
      { name: 'type', levels: ['go', 'go', 'stop'] },
      { name: 'ssd', staircase: { start: 250, step: 50, min: 50, max: 900, down: 1, up: 1, harder: 'higher', when: { factor: 'type', is: 'stop' } } },
      { name: 'answer', derivedFrom: ['type'], mapping: { go: 'first', stop: 'second' } },
    ],
    repetitions: 12,
    store: ['ssd', 'type'],
    dashboard: { charts: [{ title: 'SSD', groupBy: 'type', measure: 'mean', of: 'ssd' }] },
  });
  const rows = generateMockRows(def);
  const levels = new Set(rows.map(r => r.ssd));
  assert.ok(levels.size > 3, `levels ${[...levels]}`);
});

function ultimatum(effects) {
  return {
    slug: 'ult3', version: 1, title: 'Ultimatum', titleHe: 'אולטימטום', category: 'DECISION',
    instructions: { en: 'Accept or reject.', he: 'לקבל או לדחות.' },
    factors: [{ name: 'offer', levels: [1, 3, 5] }],
    repetitions: 6,
    trial: {
      phases: [{ name: 'offer', display: { kind: 'text', text: 'Offer {offer}' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'choice', options: [{ value: 'accept', label: 'Accept' }, { value: 'reject', label: 'Reject' }] },
      correct: { kind: 'none' },
      outcomes: [{ name: 'earned', by: 'answer.offer', cases: { accept: '{offer}', reject: 0 } }],
    },
    store: ['offer', 'earned'],
    mock: { participants: 15, baseRtMs: 1500, baseAccuracy: 0.9, effects },
    dashboard: { charts: [{ kind: 'line', title: 'Accepted', groupBy: 'offer', measure: 'proportion', ofResponse: 'accept' }] },
  };
}

test('a demo effect can say how often an answer is chosen — low offers rejected', () => {
  const def = ultimatum([
    { factor: 'offer', level: 1, chooses: { accept: 0.2 } },
    { factor: 'offer', level: 5, chooses: { accept: 0.95 } },
  ]);
  assert.deepEqual(errors(def), []);
  const rows = generateMockRows(def);
  const at = o => rows.filter(r => r.offer === o);
  assert.ok(Math.abs(share(at(1), r => r.response === 'accept') - 0.2) < 0.1);
  assert.ok(share(at(5), r => r.response === 'accept') > 0.85);
  // No rate given: the usual coin toss.
  assert.ok(Math.abs(share(at(3), r => r.response === 'accept') - 0.5) < 0.15);
  // What follows the answer follows THIS answer: a rejected offer pays nothing.
  for (const r of rows) assert.equal(r.earned, r.response === 'accept' ? r.offer : 0, JSON.stringify(r));
  // And the chart shows the finding.
  const points = aggregate(def.dashboard.charts[0], rows);
  const v = Object.fromEntries(points.map(p => [String(p.group), p.value]));
  assert.ok(v['1'] < 35 && v['5'] > 85, JSON.stringify(points));
});

function crt(effects) {
  return {
    slug: 'crt3', version: 1, title: 'CRT', titleHe: 'מבחן', category: 'REASONING',
    instructions: { en: 'Type a number.', he: 'הקלידו מספר.' },
    pools: { questions: [
      { id: 'bat', text: 'Bat and ball', answer: '5', intuitive: '10' },
      { id: 'widgets', text: 'Widgets', answer: '5', intuitive: '100' },
      { id: 'lily', text: 'Lily pads', answer: '47', intuitive: '24' },
    ] },
    factors: [{ name: 'q', from: 'questions' }],
    repetitions: 1,
    trial: {
      phases: [{ name: 'ask', display: { kind: 'text', text: '{q.text}' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'number', min: 0 },
      correct: { kind: 'matchesFactor', factor: 'q.answer' },
    },
    store: ['q.id'],
    mock: { participants: 30, baseRtMs: 30000, baseAccuracy: 0.35, effects },
    dashboard: { charts: [
      { kind: 'bar', title: 'Correct', groupBy: 'q.id', measure: 'accuracy' },
      { kind: 'bar', title: 'Intuitive answer', groupBy: 'q.id', measure: 'proportion', ofResponse: ['10', '100', '24'] },
    ] },
  };
}

test('a typed wrong answer can be given in the demo — the CRT\'s intuitive answers', () => {
  const def = crt([
    { factor: 'q.id', level: 'bat', chooses: { 10: 0.6, 5: 0.3 } },
    { factor: 'q.id', level: 'widgets', chooses: { 100: 0.4 } },
    { factor: 'q.id', level: 'lily', chooses: { 24: 0.4 } },
  ]);
  assert.deepEqual(errors(def), []);
  assert.ok(!demo(def).some(x => /Intuitive answer/.test(x)), demo(def).join('\n'));
  const rows = generateMockRows(def);
  const bat = rows.filter(r => r.q_id === 'bat');
  assert.ok(Math.abs(share(bat, r => r.response === '10') - 0.6) < 0.2, `bat 10: ${share(bat, r => r.response === '10')}`);
  // Scored like a real answer: "5" is right, "10" is wrong — the accuracy chart agrees.
  for (const r of rows) {
    if (r.response === '10' || r.response === '100' || r.response === '24') assert.equal(r.is_correct, false);
    if (r.is_correct) assert.equal(r.response, r.q_id === 'lily' ? '47' : '5', JSON.stringify(r));
  }
});

test('the empty "chose X" warning gives advice that fits typed answers, and buttons', () => {
  const typed = demo(crt([]));
  const msg = typed.find(x => /Intuitive answer/.test(x));
  assert.ok(msg && /chooses/.test(msg) && !/button/.test(msg), msg);
  const buttons = demo(ultimatum([]).dashboard ? {
    ...ultimatum([]),
    dashboard: { charts: [{ title: 'Said maybe', groupBy: 'offer', measure: 'proportion', ofResponse: 'maybe' }] },
  } : null);
  assert.ok(buttons.some(x => /"Said maybe".*button's value/.test(x)), buttons.join('\n'));
});

test('"chooses" rates that are not proportions are reported', () => {
  const m = demo(ultimatum([{ factor: 'offer', level: 1, chooses: { accept: 20 } }]));
  assert.ok(m.some(x => /"chooses" rates that are not proportions/.test(x)), m.join('\n'));
  const fine = demo(ultimatum([{ factor: 'offer', level: 1, chooses: { accept: 0.2, reject: 0.8 } }]));
  assert.ok(!fine.some(x => /chooses/.test(x)), fine.join('\n'));
});

test('chosenAnswer: named rates, then the other buttons, then (typed) as usual', () => {
  const effects = [{ factor: 'o', level: 1, chooses: { accept: 0.25 } }];
  const rng = seededRandom(5);
  const n = 4000;
  let accept = 0, reject = 0, none = 0;
  for (let i = 0; i < n; i++) {
    const a = chosenAnswer(effects, { o: 1 }, ['accept', 'reject'], rng);
    if (a === 'accept') accept++; else if (a === 'reject') reject++; else none++;
  }
  assert.equal(none, 0);
  assert.ok(Math.abs(accept / n - 0.25) < 0.03);
  assert.equal(chosenAnswer(effects, { o: 2 }, ['accept', 'reject'], rng), undefined);
  // Typed: nothing else to pick, so the rest of the time it answers as usual.
  let typed = 0;
  for (let i = 0; i < n; i++) if (chosenAnswer(effects, { o: 1 }, [], rng) === undefined) typed++;
  assert.ok(Math.abs(typed / n - 0.75) < 0.03);
});

test('a typed-answer questionnaire is not "too few trials"; a short timed typed task still is', () => {
  assert.ok(!warnings(crt([])).some(x => /too few/.test(x)), warnings(crt([])).join('\n'));
  const timed = crt([]);
  timed.dashboard.charts.push({ title: 'RT', groupBy: 'q.id', measure: 'meanRt' });
  assert.ok(warnings(timed).some(x => /Only 3 trials/.test(x)));
});

test('a typed number scored exactly right is exactly the number in the demo; estimates still vary', () => {
  const rows = generateMockRows(crt([]));
  for (const r of rows) if (r.is_correct) assert.equal(r.response, r.q_id === 'lily' ? '47' : '5');
  const estimate = {
    ...crt([]),
    trial: { ...crt([]).trial, correct: { kind: 'within', factor: 'q.answer', tolerance: 3 } },
  };
  const values = new Set(generateMockRows(estimate).filter(r => r.q_id === 'lily').map(r => r.response));
  assert.ok(values.size > 3, `estimates ${[...values]}`);
});
