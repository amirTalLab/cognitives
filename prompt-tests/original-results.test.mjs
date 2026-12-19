// The original study's figures, drawn beside the class's own data.
//
// A class of thirty is noisy, so the question a lecturer wants on screen is "did we get what
// they got?". These tests pin the part that decides what is drawn: which reported number
// belongs to which bar, what happens when a definition names a group that does not exist,
// and that a chart without figures is untouched.
//
//   node --test --disable-warning=MODULE_TYPELESS_PACKAGE_JSON prompt-tests/original-results.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { aggregate, originalValue, withOriginal, unmatchedOriginals, ORIGINAL_KEY } =
  await import('../lib/experiment-runtime/aggregate.ts');

const rows = [
  { session_id: 'a', participant_name: 'A', trial_index: 0, is_practice: false, response: 'x', is_correct: true, reaction_time_ms: 700, congruency: 'congruent' },
  { session_id: 'a', participant_name: 'A', trial_index: 1, is_practice: false, response: 'x', is_correct: true, reaction_time_ms: 900, congruency: 'incongruent' },
];

const chart = (over = {}) => ({
  title: 'RT by congruency', kind: 'bar', groupBy: 'congruency', measure: 'meanRt', ...over,
});

const STROOP = { source: 'Stroop (1935), Exp. 2', values: { congruent: 650, incongruent: 850 } };

test('each bar gets the figure reported for that condition', () => {
  const points = withOriginal(chart({ original: STROOP }), aggregate(chart({ original: STROOP }), rows));
  assert.deepEqual(points.map(p => [p.group, p.value, p[ORIGINAL_KEY]]), [
    ['congruent', 700, 650],
    ['incongruent', 900, 850],
  ]);
});

test('a renamed group is still matched, by its label or by the value it was renamed from', () => {
  const renamed = chart({
    groups: [{ value: 'congruent', label: 'Congruent' }, { value: 'incongruent', label: 'Incongruent' }],
    original: STROOP,
  });
  const points = withOriginal(renamed, aggregate(renamed, rows));
  assert.deepEqual(points.map(p => [p.group, p[ORIGINAL_KEY]]), [['Congruent', 650], ['Incongruent', 850]]);

  // Written against the label instead — both spellings have to work, or a definition that
  // reads perfectly well would plot nothing.
  const byLabel = chart({
    groups: [{ value: 'congruent', label: 'Congruent' }],
    original: { source: 'x', values: { Congruent: 640 } },
  });
  assert.equal(originalValue(byLabel, 'Congruent'), 640);
});

test('a multi-series chart still gets the comparison, once per group', () => {
  // memoryScanning splits its RT line by probeType AND carries Sternberg's figures, a
  // combination nothing else covered. The paper reports one number per set size, not one
  // per series, so it attaches to the group and is drawn once beside both lines.
  const seriesRows = [
    { session_id: 'a', participant_name: 'A', trial_index: 0, is_practice: false, response: 'present', is_correct: true, reaction_time_ms: 500, setSize: '2', probeType: 'present' },
    { session_id: 'a', participant_name: 'A', trial_index: 1, is_practice: false, response: 'absent', is_correct: true, reaction_time_ms: 560, setSize: '2', probeType: 'absent' },
    { session_id: 'a', participant_name: 'A', trial_index: 2, is_practice: false, response: 'present', is_correct: true, reaction_time_ms: 640, setSize: '6', probeType: 'present' },
    { session_id: 'a', participant_name: 'A', trial_index: 3, is_practice: false, response: 'absent', is_correct: true, reaction_time_ms: 700, setSize: '6', probeType: 'absent' },
  ];
  const sternberg = {
    title: 'RT by set size', kind: 'line', groupBy: 'setSize', measure: 'meanRt', seriesBy: 'probeType',
    original: { source: 'Sternberg (1966)', values: { 2: 446, 6: 599 } },
  };
  const points = withOriginal(sternberg, aggregate(sternberg, seriesRows));
  assert.deepEqual(points.map(p => [p.group, p[ORIGINAL_KEY]]), [['2', 446], ['6', 599]]);
  // The per-series values are untouched by the comparison.
  assert.deepEqual(points.map(p => [p.present, p.absent]), [[500, 560], [640, 700]]);
  assert.deepEqual(unmatchedOriginals(sternberg, points), []);
});

test('a chart with no figures is left exactly as it was', () => {
  const plain = chart();
  const points = aggregate(plain, rows);
  assert.equal(withOriginal(plain, points), points);
  assert.deepEqual(unmatchedOriginals(plain, points), []);
  assert.equal(originalValue(plain, 'congruent'), undefined);
});

test('a figure for a condition the chart does not have is reported, never silently dropped', () => {
  const typo = chart({ original: { source: 'x', values: { congruent: 650, incongrunet: 850 } } });
  const points = withOriginal(typo, aggregate(typo, rows));
  assert.deepEqual(unmatchedOriginals(typo, points), ['incongrunet']);
  // The bar that does match is still drawn; only the unknown one is missing.
  assert.equal(points.find(p => p.group === 'congruent')[ORIGINAL_KEY], 650);
  assert.equal(points.find(p => p.group === 'incongruent')[ORIGINAL_KEY], undefined);
});

// ── Validation ────────────────────────────────────────────────────────────────

const def = (chartOver) => ({
  version: 1, slug: 's', title: 't', titleHe: 'ת', category: 'EXECUTIVE CONTROL',
  instructions: { en: 'e', he: 'ה' },
  factors: [{ name: 'congruency', levels: ['congruent', 'incongruent'] }],
  repetitions: 10,
  trial: {
    phases: [{ name: 'go', display: { kind: 'text', text: '{congruency}' }, awaitsResponse: true }],
    // Buttons that can give the right answer: the dry run refuses a task that never can.
    response: { kind: 'choice', options: [{ value: 'congruent', label: 'A' }, { value: 'incongruent', label: 'B' }] },
    correct: { kind: 'matchesFactor', factor: 'congruency' },
  },
  store: ['congruency'],
  dashboard: { charts: [chart(chartOver)] },
});

const messages = (d) => validate(d).map(i => i.message);

test('a well-formed original passes validation', () => {
  // Errors only: this fixture also earns the usual "no phase starts the clock" warning,
  // which has nothing to do with the comparison being tested here.
  const errors = validate(def({ original: STROOP })).filter(i => i.severity === 'error');
  assert.deepEqual(errors, []);
  // And nothing about the original itself is complained of, at any severity.
  assert.deepEqual(validate(def({ original: STROOP })).filter(i => /original|groups/i.test(i.message)), []);
});

test('a malformed original is an error, never thrown', () => {
  for (const original of [7, {}, { source: 'x' }, { values: { congruent: 1 } }, { source: 'x', values: { congruent: 'fast' } }]) {
    const d = def({ original });
    assert.doesNotThrow(() => validate(d));
    assert.ok(validate(d).some(i => i.severity === 'error'), `accepted ${JSON.stringify(original)}`);
  }
});

test('a figure for an unknown condition warns, naming the groups it could have used', () => {
  const warnings = messages(def({ original: { source: 'x', values: { incongrunet: 850 } } }));
  assert.ok(warnings.some(m => /incongrunet/.test(m) && /not one of its groups/.test(m)), warnings.join('\n'));
});

test('a chart shape that cannot draw the comparison warns', () => {
  const warnings = messages(def({ kind: 'scatter', groupBy: 'participant', original: STROOP }));
  assert.ok(warnings.some(m => /cannot draw them/.test(m)), warnings.join('\n'));
});

test('every built-in chart with the paper\'s figures draws each of them on a bar of its own', async () => {
  const { generateMockRows } = await import('../lib/experiment-runtime/aggregate.ts');
  const ports = await import('../lib/experiment-runtime/ports.ts');
  const probe = await import('../lib/experiment-runtime/generality-probe.ts');
  const defs = [...Object.values(ports), ...Object.values(probe)].filter(d => d?.slug && d.dashboard);
  let charts = 0;
  for (const def of defs) {
    const rows = generateMockRows(def);
    for (const chart of def.dashboard.charts.filter(c => c.original)) {
      charts++;
      const points = withOriginal(chart, aggregate(chart, rows));
      assert.deepEqual(unmatchedOriginals(chart, points), [], `${def.slug}: ${chart.title}`);
      const drawn = points.filter(p => p[ORIGINAL_KEY] !== undefined).length;
      assert.equal(drawn, Object.keys(chart.original.values).length, `${def.slug}: ${chart.title}`);
      assert.match(chart.original.source, /\(\d{4}\)/, `${def.slug}: the source names the paper and year`);
    }
  }
  // Bouba-kiki, DRM ×2, the disease problem, rotation, the testing effect, visual search,
  // the flanker task and semantic priming.
  assert.ok(charts >= 14, `${charts} charts`);
});

test('a stat card can carry the paper\'s one number; a malformed one is an error', async () => {
  const ports = await import('../lib/experiment-runtime/ports.ts');
  const { LOGICS_PORT } = ports;
  const card = LOGICS_PORT.dashboard.stats.find(s => s.original);
  assert.equal(card.original.value, 41);
  assert.deepEqual(validate(LOGICS_PORT).filter(i => i.severity === 'error'), []);
  const broken = { ...LOGICS_PORT, dashboard: { ...LOGICS_PORT.dashboard, stats: [{ label: 'x', measure: 'accuracy', original: { source: 'Paper (2000)', value: 'high' } }] } };
  assert.ok(validate(broken).some(i => i.severity === 'error' && /"original" must be/.test(i.message)));
  const { statValue } = await import('../lib/experiment-runtime/aggregate.ts');
  // The paper's number never leaks into the class's.
  assert.equal(statValue({ label: 'x', measure: 'accuracy', original: { source: 'P (2000)', value: 99 } }, []), null);
});

test('reloading a published experiment keeps the paper\'s numbers, the cards\' included', async () => {
  const { specFromDefinition } = await import('../lib/create-project/types.ts');
  const { LOGICS_PORT } = await import('../lib/experiment-runtime/ports.ts');
  const field = specFromDefinition(LOGICS_PORT).fields.find(f => f.key === 'originalResults').value;
  assert.match(field, /Griggs & Cox \(1982\)/);           // a chart's figures
  assert.match(field, /Reflection test correct — 41%/);   // a card's single number
  assert.match(field, /Frederick \(2005\)/);
});

// ─── The pipeline review (December 2026) ───────────────────────────────────────

test('the paper step may read a graph when nothing is stated, marked ≈, and the build labels it', async () => {
  const { specSystem, definitionSystem } = await import('../lib/create-project/prompts.ts');
  const spec = specSystem('(skill)');
  assert.match(spec, /A graph only when nothing is stated/);
  assert.match(spec, /≈<number><unit>.*\(read from Fig\. N\)/);
  assert.match(spec, /a stated number is never replaced by a reading/);
  assert.match(spec, /[Nn]ever estimate/);                   // the honesty rule stays
  assert.doesNotMatch(spec, /never read a value off a figure/);
  const build = definitionSystem('(skill)', '(schema)');
  assert.match(build, /approximate, read from Fig\. N/);
});

test('a paper name matches its bar whatever its capitals, spaces or underscores — never by guessing', () => {
  const pts = [{ group: 'congruent', value: 500 }, { group: 'critical_lure', value: 70 }, { group: 'Rp+', value: 70 }, { group: 'Rp-', value: 40 }];
  const c = { title: 'x', groupBy: 'g', measure: 'meanRt', original: { source: 'P (2000)', values: { Congruent: 480, 'critical lure': 84, 'Rp-': 38 } } };
  const drawn = withOriginal(c, pts);
  assert.equal(drawn[0][ORIGINAL_KEY], 480);
  assert.equal(drawn[1][ORIGINAL_KEY], 84);
  assert.equal(drawn[2][ORIGINAL_KEY], undefined);   // "Rp+" is not "Rp-"
  assert.equal(drawn[3][ORIGINAL_KEY], 38);
  assert.deepEqual(unmatchedOriginals(c, drawn), []);
  // Two keys that both fit loosely: neither is used, and both are reported.
  const twice = { ...c, original: { source: 'P (2000)', values: { Congruent: 1, CONGRUENT: 2 } } };
  const d2 = withOriginal(twice, pts);
  assert.equal(d2[0][ORIGINAL_KEY], undefined);
  assert.deepEqual(unmatchedOriginals(twice, d2).sort(), ['CONGRUENT', 'Congruent']);
});

test('the checker accepts a differently-capitalised name and still reports a wrong one', () => {
  const ok = def({ original: { source: 'P (2000)', values: { Congruent: 480 } } });
  assert.ok(!messages(ok).some(m => /original figure for "Congruent"/.test(m)), messages(ok).join('\n'));
  const wrong = def({ original: { source: 'P (2000)', values: { Neutralish: 480 } } });
  assert.ok(messages(wrong).some(m => /original figure for "Neutralish"/.test(m)));
});

test('a chart of several lines carries a figure per line ("group|line"), each on its own line', () => {
  const pts = [
    { group: 'English', value: 0, congruent: 600, incongruent: 700 },
    { group: 'Hebrew', value: 0, congruent: 620, incongruent: 690 },
  ];
  const c = { title: 'x', groupBy: 'lang', seriesBy: 'cong', measure: 'meanRt',
    original: { source: 'P (2000)', values: { 'English|congruent': 650, 'English|Incongruent': 850, 'Hebrew|banana': 1 } } };
  const drawn = withOriginal(c, pts);
  assert.equal(drawn[0][`${ORIGINAL_KEY}:congruent`], 650);
  assert.equal(drawn[0][`${ORIGINAL_KEY}:incongruent`], 850);       // matched loosely
  assert.equal(drawn[1][`${ORIGINAL_KEY}:congruent`], undefined);
  assert.equal(drawn[0][ORIGINAL_KEY], undefined);                   // no whole-group bar
  assert.deepEqual(unmatchedOriginals(c, drawn), ['Hebrew|banana']);
  // On a chart without lines, "group|line" is reported rather than silently dropped.
  const flat = def({ original: { source: 'P (2000)', values: { 'left|x': 5 } } });
  assert.ok(messages(flat).some(m => /only for a chart with "seriesBy"/.test(m)), messages(flat).join('\n'));
});

test('the dashboard check says when the demo shows the opposite of the paper, or nothing', async () => {
  const { demoCheck } = await import('../lib/experiment-runtime/demo-check.ts');
  const base = {
    slug: 'vsPaper', version: 1, title: 'T', titleHe: 'ט', category: 'ATTENTION',
    instructions: { en: 'Go.', he: 'קדימה.' },
    factors: [{ name: 'side', levels: ['easy', 'hard'] }],
    repetitions: 10,
    trial: {
      phases: [{ name: 'go', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'choice', options: [{ value: 'easy', label: 'E' }, { value: 'hard', label: 'H' }] },
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
    dashboard: { charts: [{ title: 'RT', groupBy: 'side', measure: 'meanRt', original: { source: 'P (2000)', values: { easy: 500, hard: 700 } } }] },
  };
  const said = d => demoCheck(d).map(i => i.message);
  const right = { ...base, mock: { participants: 6, baseRtMs: 500, baseAccuracy: 0.95, effects: [{ factor: 'side', level: 'hard', rtDeltaMs: 200 }] } };
  assert.deepEqual(said(right), []);
  const reversed = { ...base, mock: { participants: 6, baseRtMs: 700, baseAccuracy: 0.95, effects: [{ factor: 'side', level: 'easy', rtDeltaMs: 200 }] } };
  assert.ok(said(reversed).some(m => /opposite of the paper/.test(m)), said(reversed).join('\n'));
  // No effect at all: mental rotation's demo was flat before it was given one.
  const flat = { ...base, mock: { participants: 6, baseRtMs: 600, baseAccuracy: 0.95 } };
  assert.ok(said(flat).some(m => /no difference where the paper found one/.test(m)), said(flat).join('\n'));
  // A paper difference too small to hold the demo to is never compared.
  const tiny = { ...reversed, dashboard: { charts: [{ ...base.dashboard.charts[0], original: { source: 'P (2000)', values: { easy: 500, hard: 520 } } }] } };
  assert.ok(!said(tiny).some(m => /opposite|no difference/.test(m)));
  // A paper name that matches no drawn bar is reported, groups from the items included.
  const typo = { ...right, dashboard: { charts: [{ ...base.dashboard.charts[0], original: { source: 'P (2000)', values: { esay: 500, hard: 700 } } }] } };
  assert.ok(said(typo).some(m => /figures for "esay", which match no bar/.test(m)), said(typo).join('\n'));
});

test('the reasoning battery\'s old demo would have been caught: the frame reversed', async () => {
  const { demoCheck } = await import('../lib/experiment-runtime/demo-check.ts');
  const { LOGICS_PORT } = await import('../lib/experiment-runtime/ports.ts');
  const reversed = { ...LOGICS_PORT, mock: { ...LOGICS_PORT.mock, effects: [
    ...LOGICS_PORT.mock.effects.filter(e => !e.where),
    { factor: 'group.label', level: 'A', where: { 'q.code': 'Q-FRAME-2' }, chooses: { certain: 0.2 } },
    { factor: 'group.label', level: 'B', where: { 'q.code': 'Q-FRAME-2' }, chooses: { certain: 0.8 } },
  ] } };
  assert.ok(demoCheck(reversed).some(i => /disease problem.*opposite of the paper/.test(i.message)),
    demoCheck(reversed).map(i => i.message).join('\n'));
  assert.ok(!demoCheck(LOGICS_PORT).some(i => /opposite|no difference/.test(i.message)));
});

test('a proportion written where a percentage belongs is reported, on a chart and a card', () => {
  const asProportions = def({ measure: 'accuracy', original: { source: 'P (2000)', values: { congruent: 0.78, incongruent: 0.62 } } });
  assert.ok(messages(asProportions).some(m => /look like proportions/.test(m)));
  const asPercent = def({ measure: 'accuracy', original: { source: 'P (2000)', values: { congruent: 78, incongruent: 62 } } });
  assert.ok(!messages(asPercent).some(m => /look like proportions/.test(m)));
  const rt = def({ measure: 'meanRt', original: { source: 'P (2000)', values: { congruent: 0.5, incongruent: 0.7 } } });
  assert.ok(!messages(rt).some(m => /look like proportions/.test(m)));
  const card = { ...def({}), dashboard: { charts: def({}).dashboard.charts, stats: [{ label: 'Correct', measure: 'accuracy', original: { source: 'P (2000)', value: 0.41 } }] } };
  assert.ok(messages(card).some(m => /looks like a proportion/.test(m)), messages(card).join('\n'));
});

test('mental rotation\'s old demo would have been caught: a flat line where the paper rises', async () => {
  const { demoCheck } = await import('../lib/experiment-runtime/demo-check.ts');
  const { MENTAL_REP_PORT } = await import('../lib/experiment-runtime/ports.ts');
  const { mock: _drop, ...noDemo } = MENTAL_REP_PORT;
  void _drop;
  const said = demoCheck(noDemo).map(i => i.message);
  assert.ok(said.some(m => /Rotation time by angle.*no difference where the paper found one/.test(m)), said.join('\n'));
  assert.ok(!demoCheck(MENTAL_REP_PORT).some(i => /no difference|opposite/.test(i.message)));
});

// ─── Sternberg (1966), the first paid /create run ──────────────────────────────

test('the paper step computes a stated fitted line, and keeps a means-level r off the cards', async () => {
  const { specSystem, definitionSystem } = await import('../lib/create-project/prompts.ts');
  const spec = specSystem('(skill)');
  assert.match(spec, /A stated fitted line is stated numbers/);
  assert.match(spec, /compute each condition from that equation rather than reading/);
  assert.match(spec, /from the fitted line, <equation>/);
  assert.match(spec, /A correlation only beside the same correlation/);
  assert.match(spec, /Seven rules:/);
  const build = definitionSystem('(skill)', '(schema)');
  assert.match(build, /from the paper's fitted line/);
  assert.match(build, /"across condition means" goes on no card/);
});

test('a correlation card holding a paper\'s r across condition means is reported; a comparable one is not', async () => {
  const { demoCheck } = await import('../lib/experiment-runtime/demo-check.ts');
  const base = {
    slug: 'scan', version: 1, title: 'T', titleHe: 'ט', category: 'MEMORY',
    instructions: { en: 'Go.', he: 'קדימה.' },
    factors: [{ name: 'size', levels: [1, 2, 3, 4, 5, 6] }],
    repetitions: 6,
    trial: {
      phases: [{ name: 'go', display: { kind: 'text', text: '{size}' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'choice', options: [{ value: 'y', label: 'Y' }, { value: 'n', label: 'N' }] },
      correct: { kind: 'matchesFactor', factor: 'size' },
    },
    store: ['size'],
    mock: { participants: 6, baseRtMs: 450, baseAccuracy: 0.95, effects: [6, 5, 4, 3, 2].map(s => ({ factor: 'size', level: s, rtDeltaMs: (s - 1) * 38 })) },
  };
  const card = value => ({ ...base, dashboard: { stats: [{ label: 'r', measure: 'correlation', against: 'size', original: { source: 'S (1966)', value } }] } });
  const said = d => demoCheck(d).map(i => i.message);
  assert.ok(said(card(0.997)).some(m => /not comparable/.test(m)), said(card(0.997)).join('\n'));
  const demoR = said(card(0.997)).join('').match(/demo r of ([\d.]+)/);
  assert.ok(!said(card(Number(demoR[1]))).some(m => /not comparable/.test(m)));
  const noOriginal = { ...base, dashboard: { stats: [{ label: 'r', measure: 'correlation', against: 'size' }] } };
  assert.ok(!said(noOriginal).some(m => /not comparable/.test(m)));
});

test('the corrected Sternberg experiment: the fitted line on both charts, no means-level r on the card', async () => {
  const { readFileSync } = await import('node:fs');
  const { demoCheck } = await import('../lib/experiment-runtime/demo-check.ts');
  const d = JSON.parse(readFileSync(new URL('../experiments/sternbergMemoryScanning.json', import.meta.url), 'utf8'));
  assert.deepEqual(validate(d).filter(i => i.level === 'error'), []);
  const withLine = d.dashboard.charts.filter(c => c.original);
  assert.equal(withLine.length, 2);
  for (const c of withLine) {
    assert.deepEqual(c.original.values, { 1: 435, 2: 473, 3: 511, 4: 549, 5: 587, 6: 625 });
    assert.match(c.original.source, /fitted line/);
  }
  assert.equal(d.dashboard.stats.find(s => s.measure === 'correlation').original, undefined);
  assert.ok(!demoCheck(d).some(i => /not comparable|opposite|no difference/.test(i.message)));
});
