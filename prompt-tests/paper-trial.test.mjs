// The building-system gaps a ten-paper trial found (docs/PAPER-TRIAL-FINDINGS.md), each
// pinned so it stays fixed. The display fixes (text wrapping, line drawings, sound timing,
// stable layout, reading direction) need a browser and are in tests/run-paper-trial.spec.ts.
//
//   node --test prompt-tests/paper-trial.test.mjs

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
    }
    return next(specifier, context);
  },
});

const { autofix } = await import('../lib/experiment-runtime/autofix.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { dryRun } = await import('../lib/experiment-runtime/dryrun.ts');
const { planStages, buildTrials, typedCredit } = await import('../lib/experiment-runtime/trials.ts');
const { generateMockRows, aggregate, measureLabel, readableField } = await import('../lib/experiment-runtime/aggregate.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const warnings = def => validate(def).filter(i => i.severity === 'warning').map(i => i.message);

function base(extra = {}) {
  return {
    slug: 'trialFix', version: 1, title: 'T', titleHe: 'ט', category: 'ATTENTION',
    instructions: { en: 'Go.', he: 'קדימה.' },
    factors: [{ name: 'side', levels: ['left', 'right'] }],
    repetitions: 4,
    trial: {
      phases: [
        { name: 'fix', display: { kind: 'fixation' }, durationMs: 500 },
        { name: 'target', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true },
      ],
      response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
    dashboard: { charts: [{ title: 'Accuracy', groupBy: 'side', measure: 'accuracy' }] },
    ...extra,
  };
}

// ── Line drawings ────────────────────────────────────────────────────────────

test('an open path is drawn as lines; a closed one and one bound to an item are left alone', () => {
  const def = base();
  def.trial.phases[1].display = { kind: 'stack', items: [
    { kind: 'svgPath', d: 'M 20 60 L 380 60 M 20 60 L 50 30 M 20 60 L 50 90', viewBox: '0 0 400 120' },
    { kind: 'svgPath', d: 'M 0 0 L 10 0 L 10 10 Z' },
    { kind: 'svgPath', d: '{side}' },
    { kind: 'svgPath', d: 'M 0 0 L 10 10', stroke: false },
  ] };
  const { definition, fixes } = autofix(def);
  const items = definition.trial.phases[1].display.items;
  assert.equal(items[0].stroke, true);
  assert.equal(items[1].stroke, undefined);
  assert.equal(items[2].stroke, undefined);
  assert.equal(items[3].stroke, false, 'an explicit choice is never overridden');
  assert.equal(fixes.length, 1);
  assert.deepEqual(errors(definition), []);
  // Idempotent.
  assert.deepEqual(autofix(definition).fixes, []);
});

// ── A group of blocks ────────────────────────────────────────────────────────

function grouped(group) {
  return base({
    pools: { maps: [{ even: 'LEFT', odd: 'RIGHT' }, { even: 'RIGHT', odd: 'LEFT' }] },
    stages: [group],
  });
}
const block = {
  name: 'parity', title: { en: 'EVEN: {map.even}', he: 'זוגי: {map.even}' },
  instructions: { en: 'EVEN numbers: press {map.even}', he: 'זוגי: {map.even}' },
  factors: [{ name: 'side', levels: ['left', 'right'] }], repetitions: 4,
  trial: base().trial, store: ['side'],
};

test('"pool" for "forEach" on a group of blocks is read as "forEach", and "item" as "as"', () => {
  const { definition, fixes } = autofix(grouped({ pool: 'maps', item: 'map', stages: [block] }));
  const group = definition.stages[0];
  assert.equal(group.forEach, 'maps');
  assert.equal(group.as, 'map');
  assert.equal(group.pool, undefined);
  assert.equal(fixes.length, 2);
  assert.deepEqual(errors(definition), []);
  assert.equal(planStages(definition).length, 3);
});

test('a group with no "forEach" gets ONE error that names the key, and planning does not throw', () => {
  const def = grouped({ as: 'map', stages: [block] });
  const errs = errors(def);
  const about = errs.filter(e => e.includes('Stage #1'));
  assert.equal(about.length, 1, about.join('\n'));
  assert.match(about[0], /"forEach"/);
  assert.doesNotThrow(() => planStages(def));
  assert.equal(planStages(def).length, 1);
});

test('a block in a group carries the group item, so its intro can be filled in', () => {
  const def = autofix(grouped({ forEach: 'maps', as: 'map', shuffle: false, stages: [block] })).definition;
  const plan = planStages(def);
  assert.equal(plan[1].context.map.even, 'LEFT');
  assert.equal(plan[2].context.map.even, 'RIGHT');
});

// ── One button ───────────────────────────────────────────────────────────────

test('a single Continue button is accepted where nothing is scored, refused where something is', () => {
  const info = base({ factors: [{ name: 'note', levels: ['ready'] }], repetitions: 1, store: [] });
  info.trial = {
    phases: [{ name: 'read', display: { kind: 'text', text: 'Two blocks follow.' }, awaitsResponse: true }],
    response: { kind: 'choice', options: [{ value: 'ok', label: 'Continue', labelHe: 'המשך' }] },
    correct: { kind: 'none' },
  };
  info.dashboard = { charts: [{ title: 'n', groupBy: 'note', measure: 'count' }] };
  assert.deepEqual(errors(info).filter(e => /option/.test(e)), []);

  const scored = structuredClone(info);
  scored.trial.correct = { kind: 'matchesFactor', factor: 'note' };
  assert.equal(errors(scored).filter(e => /fewer than two options/.test(e)).length, 1);

  const none = structuredClone(info);
  none.trial.response.options = [];
  assert.equal(errors(none).filter(e => /has no options/.test(e)).length, 1);
});

// ── Trial count through an assigned list ─────────────────────────────────────

test('trials drawn from the assigned list are counted, so eight sentences are not "1 trial"', () => {
  const items = n => Array.from({ length: n }, (_, i) => ({ text: `s${i}` }));
  const def = base({
    assign: { pool: 'lists', as: 'group' },
    pools: { lists: [{ list: 1, items: items(8) }, { list: 2, items: items(8) }] },
    factors: [{ name: 'item', from: '{group.items}' }],
    repetitions: 1,
    store: ['group.list'],
  });
  def.trial.phases[1].display = { kind: 'text', text: '{item.text}' };
  def.trial.correct = { kind: 'none' };
  assert.equal(warnings(def).filter(w => /Only \d+ trials/.test(w)).length, 0, warnings(def).join('\n'));
  // A genuinely short list is still warned about.
  def.pools.lists[1].items = items(3);
  assert.equal(warnings(def).filter(w => /Only 3 trials/.test(w)).length, 1);
});

// ── Dry-run messages ─────────────────────────────────────────────────────────

test('a dry-run message about a trial made of items names the item, never "e.g. ."', () => {
  const def = base({
    pools: { words: [{ word: 'cat', n: 1 }, { n: 2 }] },
    factors: [{ name: 'item', from: 'words' }],
    repetitions: 2,
    store: [],
  });
  def.trial.phases[1].display = { kind: 'text', text: '{item.word}' };
  def.trial.correct = { kind: 'none' };
  const messages = dryRun(def).map(i => i.message);
  const empty = messages.find(m => /EMPTY/.test(m));
  assert.ok(empty, messages.join('\n'));
  assert.doesNotMatch(empty, /e\.g\. \./);
  assert.match(empty, /item=\{n: 2\}/);
});

// ── Partial credit ───────────────────────────────────────────────────────────

test('a typed report can be scored by how many letters are right in their place', () => {
  const design = base({
    factors: [{ name: 'row', levels: ['KLBT'] }],
    trial: { ...base().trial, correct: { kind: 'textMatch', factor: 'row', count: 'characters' } },
  });
  design.trial.phases[1].display = { kind: 'text', text: '{row}' };
  design.store = ['row'];
  const trial = { index: 0, values: { row: 'KLBT' } };
  assert.deepEqual(typedCredit(design, trial, 'klbx'), { text_matched: 3, text_total: 4 });
  assert.deepEqual(typedCredit(design, trial, ' K L B T '), { text_matched: 4, text_total: 4 });
  assert.deepEqual(typedCredit(design, trial, ''), { text_matched: 0, text_total: 4 });
  assert.deepEqual(typedCredit(design, trial, 'LBT'), { text_matched: 0, text_total: 4 }, 'in its place, not anywhere');

  const words = structuredClone(design);
  words.trial.correct.count = 'words';
  assert.deepEqual(typedCredit(words, { index: 0, values: { row: 'red blue green' } }, 'red green green'),
    { text_matched: 2, text_total: 3 });

  // Without "count", nothing extra is stored — every existing experiment is unchanged.
  const plain = structuredClone(design);
  delete plain.trial.correct.count;
  assert.equal(typedCredit(plain, trial, 'KLBT'), null);
  assert.deepEqual(errors(design), []);
});

// ── Mock data for "mean" charts ──────────────────────────────────────────────

test('mock data fills the numbers a "mean" chart averages, with the effect where one is given', () => {
  const def = base({
    factors: [{ name: 'grammar', levels: ['ok', 'bad'] }],
    store: ['grammar'],
    mock: {
      participants: 6, baseRtMs: 400, baseAccuracy: 0.9,
      effects: [{ factor: 'grammar', level: 'bad', deltas: { reading_critical_ms: 80 } }],
    },
    dashboard: { charts: [
      { title: 'Verb', groupBy: 'grammar', measure: 'mean', of: 'reading_critical_ms' },
      { title: 'Pull', groupBy: 'grammar', measure: 'mean', of: 'track_max_deviation' },
      { title: 'Excess', groupBy: 'grammar', measure: 'mean', of: 'towers_excess' },
      { title: 'Unknown', groupBy: 'grammar', measure: 'mean', of: 'mystery' },
    ] },
  });
  def.trial.correct = { kind: 'none' };
  const rows = generateMockRows(def);
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.equal(typeof r.reading_critical_ms, 'number');
    assert.ok(r.track_max_deviation >= 0);
    assert.ok(Number.isInteger(r.towers_excess) && r.towers_excess >= 0);
    assert.equal(r.mystery, undefined, 'nothing is invented for a field nothing is known about');
  }
  const mean = level => {
    const xs = rows.filter(r => r.grammar === level).map(r => r.reading_critical_ms);
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  };
  assert.ok(mean('bad') - mean('ok') > 40, `${mean('bad')} vs ${mean('ok')}`);
  const bars = aggregate(def.dashboard.charts[0], rows, def);
  assert.ok(bars.length >= 2);
});

test('mock slider answers are numbers in range, moved by the effect', () => {
  const def = base({
    factors: [{ name: 'fins', levels: ['in', 'out'] }],
    store: ['fins'],
    mock: { participants: 8, baseRtMs: 2000, baseAccuracy: 0.5,
      effects: [{ factor: 'fins', level: 'out', deltas: { response: 30 } }] },
    dashboard: { charts: [{ title: 'Set length', groupBy: 'fins', measure: 'mean', of: 'response' }] },
  });
  def.trial.response = { kind: 'slider', min: 100, max: 300, submitLabel: { en: 'Done', he: 'סיום' } };
  def.trial.correct = { kind: 'none' };
  const rows = generateMockRows(def);
  const values = rows.map(r => Number(r.response));
  assert.ok(values.every(v => Number.isFinite(v) && v >= 100 && v <= 300), values.slice(0, 5).join(','));
  const mean = level => {
    const xs = rows.filter(r => r.fins === level).map(r => Number(r.response));
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  };
  assert.ok(mean('out') - mean('in') > 15, `${mean('out')} vs ${mean('in')}`);
});

test('mock data for a partial-credit report has letters right, all of them on a correct trial', () => {
  const def = base({
    factors: [{ name: 'row', levels: ['KLBT', 'RMXS'] }],
    store: ['row'],
    mock: { participants: 5, baseRtMs: 3000, baseAccuracy: 0.5 },
    dashboard: { charts: [{ title: 'Letters', groupBy: 'row', measure: 'mean', of: 'text_matched' }] },
  });
  def.trial.phases[1].display = { kind: 'text', text: '{row}' };
  def.trial.response = { kind: 'text', placeholder: 'e.g. KLBT', placeholderHe: 'למשל KLBT' };
  def.trial.correct = { kind: 'textMatch', factor: 'row', count: 'characters' };
  assert.deepEqual(errors(def), []);
  const rows = generateMockRows(def);
  for (const r of rows) {
    assert.equal(r.text_total, 4);
    assert.ok(r.text_matched >= 0 && r.text_matched <= 4);
    if (r.is_correct) assert.equal(r.text_matched, 4);
    else assert.ok(r.text_matched < 4);
  }
});

// ── Labels ───────────────────────────────────────────────────────────────────

test('a "mean" chart is labelled in words, not with the raw field name', () => {
  assert.equal(readableField('track_max_deviation'), 'Pull toward the other answer (max deviation)');
  assert.equal(readableField('reading_critical_ms'), 'Reading time at the critical part (ms)');
  assert.equal(readableField('item.setLength'), 'Mean set length');
  assert.equal(readableField('time_on_task_ms'), 'Mean time on task (ms)');
  assert.equal(measureLabel({ title: 't', groupBy: 'g', measure: 'mean', of: 'text_matched' }, {}), 'Parts reported correctly');
  assert.equal(measureLabel({ title: 't', groupBy: 'g', measure: 'mean', of: 'x', yLabel: 'Mine' }, {}), 'Mine');
});

// ── New schema fields validate ───────────────────────────────────────────────

test('stroke, a grid and a Hebrew hint are accepted as written', () => {
  const def = base();
  def.trial.phases[1].display = { kind: 'positioned', at: 'top-left', grid: true,
    content: { kind: 'svgPath', d: 'M0 0 L10 10', stroke: true, strokeWidth: 4, viewBox: '0 0 10 10' } };
  assert.deepEqual(errors(def), []);
  void buildTrials;
});

// ── What the re-run of the ten papers found in the fixes themselves ──────────

test('a partial-credit report can be charted: text_matched counts as stored', () => {
  const def = base({ factors: [{ name: 'row', levels: ['KLBT'] }], store: ['row'],
    dashboard: { charts: [{ title: 'Letters', groupBy: 'row', measure: 'mean', of: 'text_matched' }] } });
  def.trial.phases[1].display = { kind: 'text', text: '{row}' };
  def.trial.response = { kind: 'text' };
  def.trial.correct = { by: 'row', sets: { KLBT: { kind: 'textMatch', factor: 'row', count: 'characters' } } };
  assert.equal(warnings(def).filter(w => /text_matched/.test(w)).length, 0, warnings(def).join('\n'));
  // Without "count" the field is never written, and the warning is right.
  def.trial.correct = { kind: 'textMatch', factor: 'row' };
  assert.equal(warnings(def).filter(w => /text_matched.*not in the stored fields/.test(w)).length, 1);
});

test('an information screen is not warned about its reaction time; a real question still is', () => {
  const info = base({ factors: [{ name: 'note', levels: ['ready'] }], repetitions: 1, store: [] });
  info.trial = {
    phases: [{ name: 'read', display: { kind: 'text', text: 'Next block.' }, awaitsResponse: true }],
    response: { kind: 'choice', options: [{ value: 'ok', label: 'Continue' }] },
    correct: { kind: 'none' },
  };
  info.dashboard = { charts: [{ title: 'n', groupBy: 'note', measure: 'count' }] };
  const clock = d => warnings(d).filter(w => /reaction-time clock/.test(w)).length;
  assert.equal(clock(info), 0);
  const question = structuredClone(info);
  question.trial.response.options.push({ value: 'no', label: 'No' });
  assert.equal(clock(question), 1);
});

test('a between-subjects question asked once is not "too few trials"', () => {
  const def = base({ factors: [{ name: 'q', levels: ['one'] }], repetitions: 1, store: ['group.frame'],
    assign: { pool: 'frames', as: 'group' }, pools: { frames: [{ frame: 'gain' }, { frame: 'loss' }] } });
  def.trial.phases[1].display = { kind: 'text', text: '{group.frame}' };
  def.trial.correct = { kind: 'none' };
  assert.equal(warnings(def).filter(w => /Only 1 trials/.test(w)).length, 0);
  delete def.assign; delete def.pools;
  def.trial.phases[1].display = { kind: 'text', text: 'Q' };
  def.store = [];
  assert.equal(warnings(def).filter(w => /Only 1 trials/.test(w)).length, 1);
});

test('chart values keep small measures: three significant figures below 100, one decimal above', async () => {
  const { tidy } = await import('../lib/experiment-runtime/aggregate.ts');
  assert.equal(tidy(0.12345), 0.123);
  assert.equal(tidy(0.0456), 0.0456);
  assert.equal(tidy(2.876), 2.88);
  assert.equal(tidy(33.3333), 33.3);
  assert.equal(tidy(512.34), 512.3);
  assert.equal(tidy(-0.5), -0.5);
  assert.equal(tidy(0), 0);
});
