// What the second ten-paper trial found (docs/PAPER-TRIAL-2-FINDINGS.md), each pinned so it
// stays fixed — and the dashboard check with demo data that now runs inside validate(), so
// that a chart which would come out empty is reported before a class sees it.
//
//   node --test prompt-tests/paper-trial-2.test.mjs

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
const { typedParts, typedCredit, isCorrect } = await import('../lib/experiment-runtime/trials.ts');
const { generateMockRows, aggregate, formatStat, statValue } = await import('../lib/experiment-runtime/aggregate.ts');
const ports = await import('../lib/experiment-runtime/ports.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const warnings = def => validate(def).filter(i => i.severity === 'warning').map(i => i.message);
const demo = def => demoCheck(def).map(i => i.message);
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

function base(extra = {}) {
  return {
    slug: 'trial2', version: 1, title: 'T', titleHe: 'ט', category: 'ATTENTION',
    instructions: { en: 'Go.', he: 'קדימה.' },
    factors: [{ name: 'side', levels: ['left', 'right'] }],
    repetitions: 6,
    trial: {
      phases: [
        { name: 'fix', display: { kind: 'fixation' }, durationMs: 500 },
        { name: 'target', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true },
      ],
      response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
    dashboard: { charts: [{ title: 'RT', groupBy: 'side', measure: 'meanRt' }] },
    ...extra,
  };
}

// ── Typed answers: punctuation is not part of the answer ─────────────────────

test('a list typed with commas is scored word by word, and right when every word is in place', () => {
  assert.deepEqual(typedParts('stoat, harm, worst; yield. twice', 'words'), ['stoat', 'harm', 'worst', 'yield', 'twice']);
  assert.deepEqual(typedParts('K-L-B-T', 'characters'), ['k', 'l', 'b', 't']);
  assert.deepEqual(typedParts('  ', 'words'), []);
  assert.deepEqual(typedParts('שלום, עולם', 'words'), ['שלום', 'עולם']);

  const design = base({ factors: [{ name: 'list', levels: ['stoat harm yield worst twice'] }], store: [] });
  design.trial.correct = { kind: 'textMatch', factor: 'list', count: 'words' };
  const trial = { index: 0, values: { list: 'stoat harm yield worst twice' } };
  assert.deepEqual(typedCredit(design, trial, 'stoat, harm, worst, yield, twice'), { text_matched: 3, text_total: 5 });
  assert.equal(isCorrect(design, trial, 'Stoat, harm, yield, worst, twice.'), true);
  assert.equal(isCorrect(design, trial, 'stoat harm yield worst'), false);
});

// ── Demo data ─────────────────────────────────────────────────────────────────

test('demo answers come from the item\'s own options, so a "chose X" chart fills', () => {
  const problems = ['linda', 'bill', 'borg'].map(id => ({ id, answer: 'single',
    options: [{ value: 'single', label: 'A' }, { value: 'conjunction', label: 'A and B' }] }));
  const def = base({
    pools: { problems }, factors: [{ name: 'p', from: 'problems' }], repetitions: 1, store: ['p.id'],
    mock: { participants: 15, baseRtMs: 9000, baseAccuracy: 0.2 },
    dashboard: { charts: [{ title: 'Fallacy', groupBy: 'p.id', measure: 'proportion', ofResponse: 'conjunction' }] },
  });
  def.trial.phases[1].display = { kind: 'text', text: '{p.id}' };
  def.trial.response = { kind: 'choice', layout: 'column', optionsFrom: '{p.options}', options: [] };
  def.trial.correct = { kind: 'matchesFactor', factor: 'p.answer' };
  const rows = generateMockRows(def);
  assert.ok(rows.every(r => r.response === 'single' || r.response === 'conjunction'), 'only real options');
  const bars = aggregate(def.dashboard.charts[0], rows);
  assert.ok(bars.every(b => b.value > 50), JSON.stringify(bars));
  assert.deepEqual(demo(def), []);
});

test('a demo effect can name the block, so a block-level effect (the IAT) shows', () => {
  const block = name => ({ name, factors: [{ name: 'side', levels: ['left', 'right'] }], repetitions: 6, trial: base().trial, store: ['side'] });
  const def = base({
    stageName: 'compat', stages: [block('incompat')],
    mock: { participants: 12, baseRtMs: 700, baseAccuracy: 0.95, effects: [{ factor: 'stage', level: 'incompat', rtDeltaMs: 200 }] },
    dashboard: { charts: [{ title: 'By block', groupBy: 'stage', measure: 'meanRt' }] },
  });
  const rows = generateMockRows(def);
  const rt = s => mean(rows.filter(r => r.stage === s && r.reaction_time_ms).map(r => r.reaction_time_ms));
  assert.ok(rt('incompat') - rt('compat') > 120, `${rt('incompat')} vs ${rt('compat')}`);
  assert.deepEqual(demo(def), []);
});

test('a demo number can take its scale from the item', () => {
  const def = base({
    pools: { qs: [{ id: 'everest', truth: 8849 }, { id: 'bones', truth: 206 }] },
    factors: [{ name: 'q', from: 'qs' }], repetitions: 1, store: ['q.id'],
    mock: { participants: 10, baseRtMs: 5000, baseAccuracy: 0.5, numbers: { response: { mean: '{q.truth}' } } },
    dashboard: { charts: [{ title: 'Estimates', groupBy: 'q.id', measure: 'mean', of: 'response' }] },
  });
  def.trial.phases[1].display = { kind: 'text', text: '{q.id}' };
  def.trial.response = { kind: 'number' };
  def.trial.correct = { kind: 'none' };
  const bars = Object.fromEntries(aggregate(def.dashboard.charts[0], generateMockRows(def)).map(b => [b.group, b.value]));
  assert.ok(bars.everest > 6000 && bars.everest < 12000, String(bars.everest));
  assert.ok(bars.bones > 120 && bars.bones < 300, String(bars.bones));
  assert.deepEqual(demo(def), []);
  // Without it, the check says the demo will be placeholders.
  delete def.mock.numbers;
  assert.equal(demo(def).filter(m => /does not know their scale/.test(m)).length, 1);
});

test('a block mixing a slider and yes/no answers each trial with its own kind of answer', () => {
  const summary = ports.PORTS.find(p => p.slug === 'summaryStats');
  const rows = generateMockRows(summary);
  const recognition = rows.filter(r => r.display_question === 'recognition');
  assert.ok(recognition.length > 0);
  assert.ok(recognition.every(r => r.response === 'yes' || r.response === 'no'), 'recognition answered yes/no, not a number');
  assert.ok(rows.filter(r => r.display_question === 'ensemble').every(r => Number.isFinite(Number(r.response))));
  assert.deepEqual(demoCheck(summary), []);
});

test('a later question is answered in the demo, so a chart grouped by it fills', () => {
  const def = base({ dashboard: { charts: [{ title: 'Noticed', groupBy: 'noticed', measure: 'count' }] } });
  def.trial.phases.push({ name: 'noticed', display: { kind: 'text', text: 'Did you notice?' }, awaitsResponse: true });
  def.trial.response = [
    { phase: 'target', kind: 'choice', options: [{ value: 'left', label: 'L' }, { value: 'right', label: 'R' }] },
    { phase: 'noticed', kind: 'choice', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
  ];
  const rows = generateMockRows(def);
  assert.ok(rows.every(r => r.noticed === 'yes' || r.noticed === 'no'));
  assert.deepEqual(demo(def), []);
});

test('a proportion can count a stored field, not only the answer (the share of trials rewarded)', () => {
  const two = ports.PORTS.find(p => p.slug === 'twoStepTask');
  const rows = generateMockRows(two);
  const chart = two.dashboard.charts.find(c => c.title === 'Rewards by world');
  const bars = aggregate(chart, rows);
  assert.equal(bars.length, 2);
  assert.ok(bars.every(b => b.value > 10 && b.value < 90), JSON.stringify(bars));
  const stat = two.dashboard.stats.find(s => s.label === 'Rewarded trials');
  const v = statValue(stat, rows);
  assert.ok(v > 10 && v < 90, String(v));
  assert.deepEqual(demoCheck(two), []);
});

// ── Stat cards ────────────────────────────────────────────────────────────────

test('a correlation card keeps two decimals; others keep one below 10', () => {
  assert.equal(formatStat({ label: 'r', measure: 'correlation', against: 'n' }, 0.934), '0.93');
  assert.equal(formatStat({ label: 'r', measure: 'correlation', against: 'n' }, -0.4), '-0.40');
  assert.equal(formatStat({ label: 'e', measure: 'meanRt', signed: true, unit: 'ms' }, 57.4), '+57ms');
  assert.equal(formatStat({ label: 'm', measure: 'mean', of: 'x' }, 3.44), '3.4');
  assert.equal(formatStat({ label: 'p', measure: 'proportion', ofResponse: 'a', unit: '%' }, 66.7), '67%');
});

// ── Validator advice ──────────────────────────────────────────────────────────

test('a column a custom script saves is not "not stored"; one it never names still is', () => {
  const def = base({ dashboard: { charts: [
    { title: 'RT2', groupBy: 'side', measure: 'mean', of: 'rt2' },
    { title: 'Ghost', groupBy: 'side', measure: 'mean', of: 'rt3' },
  ] } });
  def.trial.phases[1] = { name: 'dual', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true,
    custom: { responds: true, script: "exp.done('x', { rt1: 1, rt2: 2, correct: true });" } };
  def.trial.response = { kind: 'text' };
  def.trial.correct = { kind: 'reported' };
  const w = warnings(def);
  assert.equal(w.filter(m => /"rt2", which is not in the stored fields/.test(m)).length, 0, w.join('\n'));
  assert.equal(w.filter(m => /"rt3", which is not in the stored fields/.test(m)).length, 1, w.join('\n'));
});

test('"too few trials" is not said of a between-subjects design or a questionnaire — but is of a short within design', () => {
  const few = m => warnings(m).filter(w => /Only \d+ trials/.test(w)).length;
  // Anchoring: six questions, the anchor is the assigned condition.
  const anchoring = base({ assign: { pool: 'anchors', as: 'group' }, pools: { anchors: [{ level: 'low' }, { level: 'high' }] },
    factors: [{ name: 'q', levels: ['a', 'b', 'c', 'd', 'e', 'f'] }], repetitions: 1, store: ['q', 'group.level'],
    dashboard: { charts: [{ title: 'E', groupBy: 'q', measure: 'count' }] } });
  anchoring.trial.phases[1].display = { kind: 'text', text: '{q}' };
  anchoring.trial.correct = { kind: 'none' };
  assert.equal(few(anchoring), 0);
  // A questionnaire: three problems with their own options.
  const quiz = base({ pools: { ps: [1, 2, 3].map(i => ({ id: `p${i}`, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] })) },
    factors: [{ name: 'p', from: 'ps' }], repetitions: 1, store: ['p.id'], dashboard: { charts: [{ title: 'A', groupBy: 'p.id', measure: 'proportion', ofResponse: 'a' }] } });
  quiz.trial.phases[1].display = { kind: 'text', text: '{p.id}' };
  quiz.trial.response = { kind: 'choice', optionsFrom: '{p.options}', options: [] };
  quiz.trial.correct = { kind: 'none' };
  assert.equal(few(quiz), 0);
  // Two trials of an RT task: still too few.
  assert.equal(few(base({ repetitions: 1 })), 1);
});

test('the dry run catches a right answer that none of the item\'s own buttons gives', () => {
  const trials = [150, 160].map(len => ({ len, answer: len === 150 ? 'either' : 'comp',
    options: [{ value: 'comp', label: 'Top' }, { value: 'std', label: 'Bottom' }] }));
  const def = base({ pools: { trials }, factors: [{ name: 't', from: 'trials' }], repetitions: 3, store: ['t.len'],
    dashboard: { charts: [{ title: 'P', groupBy: 't.len', measure: 'proportion', ofResponse: 'comp' }] } });
  def.trial.phases[1].display = { kind: 'text', text: '{t.len}' };
  def.trial.response = { kind: 'choice', optionsFrom: '{t.options}', options: [] };
  def.trial.correct = { kind: 'matchesFactor', factor: 't.answer' };
  const e = errors(def);
  assert.equal(e.filter(m => /"either"/.test(m) && /no button has that value/.test(m)).length, 1, e.join('\n'));
  assert.ok(e.some(m => /kind": "none"/.test(m)), 'it says how to give those trials no right answer');
});

// ── The dashboard check itself ───────────────────────────────────────────────

test('the dashboard check names the charts and cards that would be empty, and why', () => {
  const def = base({
    mock: { participants: 6, baseRtMs: 600, baseAccuracy: 0.9, effects: [{ factor: 'side', level: 'middle', rtDeltaMs: 50 }] },
    dashboard: {
      charts: [
        { title: 'Fine', groupBy: 'side', measure: 'meanRt' },
        { title: 'Filtered away', groupBy: 'side', measure: 'meanRt', filter: { side: 'up' } },
        { title: 'Nobody says it', groupBy: 'side', measure: 'proportion', ofResponse: 'maybe' },
        { title: 'Misspelt group', groupBy: 'side', measure: 'meanRt', groups: [{ value: 'left' }, { value: 'Right' }] },
      ],
      stats: [{ label: 'Effect', measure: 'meanRt', difference: { factor: 'side', level: 'up', minus: 'down' } }],
    },
  });
  const m = demo(def);
  assert.ok(!m.some(x => /"Fine"/.test(x)), m.join('\n'));
  assert.ok(m.some(x => /"Filtered away" shows nothing/.test(x)));
  assert.ok(m.some(x => /"Nobody says it" is empty.*"maybe"/.test(x)));
  assert.ok(m.some(x => /"Misspelt group" lists the group "Right"/.test(x)));
  assert.ok(m.some(x => /Stat "Effect" has no value/.test(x)));
  assert.ok(m.some(x => /demo effect on "side" = "middle" never applies/.test(x)));
  // And it reaches the lecturer through validate().
  assert.ok(warnings(def).some(x => /"Filtered away" shows nothing/.test(x)));
});

test('every built-in experiment passes the dashboard check, quickly', () => {
  const all = [];
  const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (typeof v.slug === 'string' && v.trial && v.dashboard) all.push(v); else Object.values(v).forEach(walk); } };
  walk(Object.values(ports));
  assert.ok(all.length >= 15);
  for (const def of all) {
    const t0 = Date.now();
    assert.deepEqual(demoCheck(def), [], def.slug);
    assert.ok(Date.now() - t0 < 1500, `${def.slug} took ${Date.now() - t0}ms`);
  }
});
