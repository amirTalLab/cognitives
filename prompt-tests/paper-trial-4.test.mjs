// What the fourth ten-paper trial found (docs/PAPER-TRIAL-4-FINDINGS.md), each pinned so it
// stays fixed: rating answers in the demo follow its numbers, a tapped place is stored as
// numbers a chart can average (and the demo taps with a bias), and the validator knows those
// columns. The progress bar, chart labels and thank-you screen are checked in a browser.
//
//   node --test prompt-tests/paper-trial-4.test.mjs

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
const { generateMockRows, aggregate } = await import('../lib/experiment-runtime/aggregate.ts');
const { locationParts, isCorrect } = await import('../lib/experiment-runtime/trials.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const warnings = def => validate(def).filter(i => i.severity === 'warning').map(i => i.message);
const demo = def => demoCheck(def).map(i => i.message);
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

function rating(extra = {}) {
  return {
    slug: 'liking4', version: 1, title: 'Liking', titleHe: 'חיבה', category: 'SOCIAL',
    instructions: { en: 'Rate it.', he: 'דרגו.' },
    factors: [{ name: 'freq', levels: [0, 1, 5, 10] }],
    repetitions: 3,
    trial: {
      phases: [{ name: 'rate', display: { kind: 'text', text: 'Shape {freq}' }, awaitsResponse: true }],
      response: { kind: 'rating', min: 1, max: 7 },
      correct: { kind: 'none' },
    },
    store: ['freq'],
    mock: { participants: 30, baseRtMs: 2000, baseAccuracy: 0.9, numbers: { response: { mean: 3.6, sd: 1 } }, effects: [
      { factor: 'freq', level: 5, deltas: { response: 0.8 } },
      { factor: 'freq', level: 10, deltas: { response: 1.4 } },
    ] },
    dashboard: { charts: [{ kind: 'line', title: 'Liking', groupBy: 'freq', measure: 'mean', of: 'response' }] },
    ...extra,
  };
}

test('a rating\'s demo answers follow mock.numbers and deltas — mere exposure shows', () => {
  const def = rating();
  assert.deepEqual(errors(def), []);
  const rows = generateMockRows(def);
  for (const r of rows) {
    const v = Number(r.response);
    assert.ok(Number.isInteger(v) && v >= 1 && v <= 7, `rating ${r.response}`);
  }
  const at = f => mean(rows.filter(r => r.freq === f).map(r => Number(r.response)));
  assert.ok(Math.abs(at(0) - 3.6) < 0.4, `freq 0: ${at(0)}`);
  assert.ok(at(10) - at(0) > 1, `freq 10 − 0: ${at(10) - at(0)}`);
  assert.ok(at(5) > at(0) && at(10) > at(5));
  // Without numbers: around the middle of the scale, never outside it.
  const plain = generateMockRows(rating({ mock: { participants: 10, baseRtMs: 2000, baseAccuracy: 0.9 } }));
  assert.ok(Math.abs(mean(plain.map(r => Number(r.response))) - 4) < 0.5);
});

function bisection(extra = {}) {
  return {
    slug: 'bisect4', version: 1, title: 'Bisect', titleHe: 'חצו', category: 'PERCEPTION',
    instructions: { en: 'Tap the middle.', he: 'הקישו באמצע.' },
    pools: { lines: [
      { len: 40, target: { x: 0.5, y: 0.5 } },
      { len: 80, target: { x: 0.6, y: 0.5 } },
    ] },
    factors: [{ name: 'line', from: 'lines' }],
    repetitions: 4,
    trial: {
      phases: [{ name: 'tap', display: { kind: 'blank' }, awaitsResponse: true }],
      response: { kind: 'location', frame: false, display: { kind: 'svgPath', d: 'M 30 50 L 70 50', viewBox: '0 0 100 100', stroke: true } },
      correct: { kind: 'near', factor: 'line.target', within: 0.03 },
    },
    store: ['line.len'],
    mock: { participants: 30, baseRtMs: 2000, baseAccuracy: 0.7, numbers: { location_dx: { mean: -0.012, sd: 0.015 } },
      effects: [{ factor: 'line.len', level: 80, deltas: { location_dx: -0.01 } }] },
    dashboard: {
      charts: [{ kind: 'bar', title: 'Miss to the right (+) or left (−)', groupBy: 'line.len', measure: 'mean', of: 'location_dx' }],
      stats: [{ label: 'Error', measure: 'mean', of: 'location_error' }],
    },
    ...extra,
  };
}

test('a tapped place is stored as numbers: where, and how far and which way from the target', () => {
  const def = bisection();
  const trial = { index: 0, values: { line: { len: 80, target: { x: 0.6, y: 0.5 } } } };
  const parts = locationParts(def, trial, '0.585,0.510');
  assert.deepEqual(parts, { location_x: 0.585, location_y: 0.51, location_dx: -0.015, location_dy: 0.01, location_error: 0.018 });
  // Without a target (not scored by `near`): only where.
  const free = { ...def, trial: { ...def.trial, correct: { kind: 'none' } } };
  assert.deepEqual(locationParts(free, trial, '0.2,0.3'), { location_x: 0.2, location_y: 0.3 });
  // Not a location answer, or nothing tapped: nothing.
  assert.equal(locationParts({ ...def, trial: { ...def.trial, response: { kind: 'text' } } }, trial, '0.2,0.3'), null);
  assert.equal(locationParts(def, trial, ''), null);
});

test('the validator knows the location columns, and the demo taps with its bias', () => {
  const def = bisection();
  assert.deepEqual(errors(def), []);
  const w = warnings(def);
  assert.ok(!w.some(x => /location_/.test(x)), w.join('\n'));
  assert.deepEqual(demo(def), []);
  const rows = generateMockRows(def);
  const dx = len => mean(rows.filter(r => r.line_len === len).map(r => r.location_dx));
  assert.ok(Math.abs(dx(40) - -0.012) < 0.008, `dx 40: ${dx(40)}`);
  assert.ok(dx(80) < dx(40) - 0.004, `dx 80: ${dx(80)}`);
  // Every row is a real place, its numbers agree with it, and it is scored like a real tap.
  for (const r of rows) {
    const [x, y] = r.response.split(',').map(Number);
    assert.ok(x >= 0 && x <= 1 && y >= 0 && y <= 1);
    assert.equal(r.location_x, Math.round(x * 10000) / 10000);
    const target = r.line_len === 80 ? 0.6 : 0.5;
    assert.equal(r.is_correct, Math.hypot(x - target, y - 0.5) <= 0.03, JSON.stringify(r));
  }
  const points = aggregate(def.dashboard.charts[0], rows);
  assert.ok(points.every(p => p.value < 0), JSON.stringify(points));
});

test('a tap area without its frame validates', () => {
  assert.deepEqual(errors(bisection()), []);
});

test('a small card value keeps two significant figures instead of rounding to 0', async () => {
  const { formatStat } = await import('../lib/experiment-runtime/aggregate.ts');
  assert.equal(formatStat({ label: 'miss', measure: 'mean', of: 'location_dx' }, -0.00712), '-0.0071');
  assert.equal(formatStat({ label: 'p', measure: 'mean', of: 'x' }, 0.456), '0.46');
  assert.equal(formatStat({ label: 'm', measure: 'mean', of: 'x' }, 3.44), '3.4');
  assert.equal(formatStat({ label: 'e', measure: 'meanRt', signed: true, unit: 'ms' }, 57.4), '+57ms');
  assert.equal(formatStat({ label: 'z', measure: 'mean', of: 'x' }, 0), '0');
});

test('a demo effect can require more than one condition ("where")', async () => {
  const { effectApplies } = await import('../lib/experiment-runtime/aggregate.ts');
  const e = { factor: 'group.label', level: 'A', where: { 'q.code': 'Q-FRAME-2' } };
  assert.equal(effectApplies(e, { group: { label: 'A' }, q: { code: 'Q-FRAME-2' } }), true);
  assert.equal(effectApplies(e, { group: { label: 'A' }, q: { code: 'Q-FRAME-1' } }), false);
  assert.equal(effectApplies(e, { group: { label: 'B' }, q: { code: 'Q-FRAME-2' } }), false);
  assert.equal(effectApplies({ factor: 'x', level: 1 }, { x: 1 }), true);
  // In the reasoning battery, the frame moves only the disease problem.
  const { LOGICS_PORT } = await import('../lib/experiment-runtime/ports.ts');
  const rows = generateMockRows({ ...LOGICS_PORT, mock: { ...LOGICS_PORT.mock, participants: 40 } });
  const share = g => { const r = rows.filter(x => x.q_code === 'Q-FRAME-2' && x.group_label === g); return r.filter(x => x.response === 'certain').length / r.length; };
  assert.ok(share('A') - share('B') > 0.3, `A ${share('A')} B ${share('B')}`);
});

test('a column a LATER block stores (letters right, in an exposure block) is not called missing', () => {
  const def = rating({
    stages: [{
      name: 'letters', factors: [{ name: 'w', levels: ['AB', 'CD'] }], repetitions: 2,
      trial: {
        phases: [{ name: 'type', display: { kind: 'text', text: '?' }, awaitsResponse: true }],
        response: { kind: 'text' },
        correct: { kind: 'textMatch', factor: 'w', count: 'characters' },
      },
      store: ['w'],
    }],
    dashboard: { charts: [
      { kind: 'line', title: 'Liking', groupBy: 'freq', measure: 'mean', of: 'response' },
      { kind: 'bar', title: 'Letters right', groupBy: 'stage', measure: 'mean', of: 'text_matched', filter: { stage: 'letters' } },
    ] },
  });
  assert.ok(!warnings(def).some(w => /text_matched/.test(w)), warnings(def).join('\n'));
  // And still said of a design where no block stores it.
  const none = rating({ dashboard: { charts: [{ kind: 'bar', title: 'Letters right', groupBy: 'freq', measure: 'mean', of: 'text_matched' }] } });
  assert.ok(warnings(none).some(w => /text_matched/.test(w)));
});
