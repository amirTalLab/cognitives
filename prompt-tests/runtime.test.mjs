// Robustness tests for the experiment runtime.
//
// The corpus is every definition already in the repo — the three round-trips, the eight
// generality probes, the templates, and anything in experiments/. They are real designs
// covering preference tasks, pooled stimuli, derived factors, exclusions and generated
// displays, so they make a far better test set than anything invented here.
//
//   node --test prompt-tests/runtime.test.mjs
//
// No API key, no network, no server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

registerHooks({
  resolve(specifier, context, next) {
    // Next's "@/" alias, which node knows nothing about. Without this, any module the app
    // imports by alias — the registry, and so the edit list — could not be tested at all.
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
const { buildTrials, correctRuleFor, isCorrect, payloadOf, resolve, excluded, seededRandom, shuffle, expandRecall, planStages } =
  await import('../lib/experiment-runtime/trials.ts');
const { aggregate, generateMockRows, seriesNames, measureLabel, sem, statValue, pearson } =
  await import('../lib/experiment-runtime/aggregate.ts');
const roundTrips = await import('../lib/experiment-runtime/round-trips.ts');
const probe = await import('../lib/experiment-runtime/generality-probe.ts');
const templates = await import('../lib/experiment-runtime/templates.ts');
const ports = await import('../lib/experiment-runtime/ports.ts');
const { editableFrom } = await import('../lib/experiment-runtime/registry.ts');

/** Every definition in the repo, named. */
const CORPUS = [];
for (const [mod, label] of [[roundTrips, 'round-trip'], [probe, 'probe'], [templates, 'template'], [ports, 'port']]) {
  for (const [name, value] of Object.entries(mod)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && value.version === 1 && value.slug) {
      CORPUS.push([`${label}:${name}`, value]);
    }
  }
}
const EXPERIMENTS_DIR = join(process.cwd(), 'experiments');
for (const file of readdirSync(EXPERIMENTS_DIR).filter(f => f.endsWith('.json'))) {
  CORPUS.push([`file:${file}`, JSON.parse(readFileSync(join(EXPERIMENTS_DIR, file), 'utf8'))]);
}

const errorsOf = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);

/**
 * The first block as the RUNTIME builds it.
 *
 * Not `buildTrials(def, {})`: an experiment using `assign` draws a between-subject item
 * before anything else, and its first block reads its trials out of that item. Building the
 * definition bare leaves every such factor with no levels — a failure of the test, not of
 * the design.
 */
const firstBlock = (def, rng) => {
  const block = planStages(def, rng)[0];
  return buildTrials(block.design, { rng, context: block.context });
};

// ── A. Corpus sweep ───────────────────────────────────────────────────────────

test('corpus is not empty', () => {
  assert.ok(CORPUS.length >= 10, `expected the built-in definitions, found ${CORPUS.length}`);
});

for (const [name, def] of CORPUS) {
  test(`[${name}] validates with no errors`, () => {
    assert.deepEqual(errorsOf(def), []);
  });

  test(`[${name}] builds trials`, () => {
    const trials = firstBlock(def);
    assert.ok(trials.length > 0, 'produced no trials');

    for (const trial of trials) {
      // Every factor must have a value, or a display bound to it renders blank.
      for (const factor of def.factors) {
        const v = factor.name.split('.').reduce((a, k) => a?.[k], trial.values);
        assert.notEqual(v, undefined, `factor "${factor.name}" is undefined in a trial`);
      }
    }
  });

  test(`[${name}] every interpolated reference resolves`, () => {
    // A "{name}" that names nothing renders as an empty string in front of a class.
    const refs = new Set();
    const walk = node => {
      if (!node || typeof node !== 'object') return;
      for (const v of Object.values(node)) {
        if (typeof v === 'string') for (const m of v.matchAll(/\{([^}]+)\}/g)) refs.add(m[1]);
        else walk(v);
      }
    };
    walk(def.trial.phases);
    walk(def.trial.response);

    // Scopes that exist only while something is being drawn, so they are not in a trial's
    // values and cannot be checked here: the element of a list-driven array or sequence (named by its
    // `as`), and the live position of a slider inside its preview. Collected from
    // the definition rather than hard-coded, so a definition that renames them stays checked
    // and one that references a scope it never opened still fails.
    const scopes = new Set();
    const findScopes = node => {
      if (!node || typeof node !== 'object') return;
      if ((node.kind === 'array' || node.kind === 'sequence') && node.from) scopes.add(node.as ?? 'each');
      if (node.kind === 'slider' && node.preview) scopes.add('value');
      for (const v of Object.values(node)) if (v && typeof v === 'object') findScopes(v);
    };
    findScopes(def.trial.phases);
    findScopes(def.trial.response);

    // Against EVERY trial, not the first: a block that interleaves two kinds of trial puts
    // each kind's references inside its own branch, so "{display.probeValue}" is absent on
    // an estimate trial by design and present on every trial that actually draws it. A
    // reference no trial can resolve is still the bug this is here to catch.
    const trials = firstBlock(def);
    for (const ref of refs) {
      if (scopes.has(ref.split('.')[0])) continue;
      const resolved = trials.some(t => resolve(`{${ref}}`, t.values) !== undefined);
      assert.ok(resolved, `"{${ref}}" does not resolve on any trial`);
    }
  });

  test(`[${name}] scoring returns a definite answer`, () => {
    const trials = firstBlock(def);
    const correct = def.trial.correct;
    for (const trial of trials.slice(0, 20)) {
      const got = isCorrect(def, trial, 'anything');
      assert.ok(got === true || got === false || got === null, `scoring returned ${got}`);
      // A block may carry one rule per kind of trial — a reasoning battery mixes questions
      // that have a right answer with questions that only ask what you think. Null is the
      // right answer for the second kind, so the rule for THIS trial is what to check.
      const rule = correctRuleFor(correct, trial);
      if (rule.kind !== 'none') assert.notEqual(got, null, 'a scored task returned null');
    }
  });

  test(`[${name}] stored payload has every declared key`, () => {
    const trial = firstBlock(def)[0];
    const payload = payloadOf(def, trial);
    // An OUTCOME does not exist until the trial has been answered — which world a choice led
    // to, whether it paid — so it is legitimately absent from a freshly built trial. The
    // runner merges them in before the row is written.
    const outcomes = new Set((def.trial.outcomes ?? []).map(o => o.name));
    for (const key of def.store) {
      if (outcomes.has(key.split('.')[0])) continue;
      const flat = key.replace(/\./g, '_');
      assert.ok(flat in payload, `"${key}" is declared in store but missing from the payload`);
      assert.notEqual(payload[flat], undefined, `"${key}" stored as undefined`);
    }
  });

  test(`[${name}] mock data drives every chart`, () => {
    const rows = generateMockRows(def);
    assert.ok(rows.length > 0, 'mock produced no rows');
    for (const chart of def.dashboard.charts) {
      const points = aggregate(chart, rows);
      assert.ok(points.length > 0, `chart "${chart.title}" aggregated to nothing`);
      for (const p of points) {
        const value = chart.seriesBy ? p[seriesNames(chart, rows)[0]] : p.value;
        assert.ok(Number.isFinite(Number(value)), `chart "${chart.title}" produced ${value}`);
      }
      assert.ok(typeof measureLabel(chart, def) === 'string');
    }
  });
}

// ── A2. Registration ──────────────────────────────────────────────────────────
//
// An experiment has to be registered in three places to work fully: the homepage lists it,
// middleware knows its slug, and middleware's matcher covers its URL. Miss the matcher and
// the lock toggle still appears to work while doing nothing — a locked experiment students
// can walk straight into. That happened to flankerLetterTask, which was registered as
// '/flankerLetterTask/:path*' when it lives at /run/flankerLetterTask, so middleware was
// matching a route that does not exist.
//
// Static, so it costs nothing and cannot be forgotten.

// The catalogue moved out of app/page.tsx so that /create's edit list can read the same
// answer the homepage does. Read from the module rather than scraped from the page: a
// regex over a file that no longer holds the list matches nothing, and a registration test
// that silently checks zero slugs is worse than none.
const catalogue = await import('../lib/experiments.ts');
const middleware = readFileSync(join(process.cwd(), 'middleware.ts'), 'utf8');

const runSlugs = catalogue.RUN_SLUGS;

test('the homepage links at least one definition experiment', () => {
  assert.ok(runSlugs.length > 0, 'expected at least one experiment with an href of "/run/..."');
});

for (const slug of runSlugs) {
  test(`[${slug}] is registered for locking`, () => {
    assert.ok(
      new RegExp(`'${slug}'`).test(middleware.split('export const config')[0]),
      `"${slug}" is on the homepage but missing from EXPERIMENT_SLUGS, so its lock does nothing`,
    );
  });

  test(`[${slug}] has a matcher entry for its real URL`, () => {
    const matcher = middleware.split('export const config')[1] ?? '';
    // Covered, not spelled: '/run/:path*' matches every experiment including the ones
    // published after this build, which a per-slug list cannot. A matcher is static config
    // compiled into the bundle, so enumerating slugs there meant anything published from
    // the deployed site shipped unlockable.
    assert.ok(
      matcher.includes(`'/run/:path*'`) || matcher.includes(`'/run/${slug}/:path*'`),
      `"${slug}" lives at /run/${slug} and no matcher entry covers it — ` +
      'middleware never runs for it and locking silently fails',
    );
    // A bare '/{slug}/:path*' entry is only wrong when nothing serves that URL — the
    // flankerLetterTask bug above. Mid-migration it is REQUIRED: the hand-built page is
    // still on disk and still reachable, so dropping its matcher would leave the old link
    // unlocked while the card points at the port. Both routes, one lock.
    const handBuilt = existsSync(join(process.cwd(), 'app', slug, 'page.tsx'));
    if (!handBuilt) {
      assert.ok(
        !new RegExp(`'/${slug}/:path\\*'`).test(matcher),
        `"${slug}" is matched as '/${slug}/:path*', a route that does not exist. ` +
        `It should be '/run/${slug}/:path*'`,
      );
    } else {
      assert.ok(
        new RegExp(`'/${slug}/:path\\*'`).test(matcher),
        `"${slug}" is ported to /run/${slug} but app/${slug}/ still serves the old URL, ` +
        `so '/${slug}/:path*' must stay in the matcher or that URL cannot be locked`,
      );
    }
  });
}

// ── B. Trials engine ──────────────────────────────────────────────────────────

/** A small design with a knob for each feature under test. */
function design(over = {}) {
  return {
    version: 1, slug: 's', title: 't', titleHe: 'ת', category: 'PERCEPTION',
    instructions: { en: 'e', he: 'ה' },
    factors: [{ name: 'a', levels: ['x', 'y'] }, { name: 'b', levels: [1, 2] }],
    repetitions: 2,
    trial: {
      phases: [{ name: 'go', display: { kind: 'text', text: '{a}' }, awaitsResponse: true }],
      response: { kind: 'choice', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }] },
      correct: { kind: 'matchesFactor', factor: 'a' },
    },
    store: ['a', 'b'],
    dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'a', measure: 'meanRt' }] },
    ...over,
  };
}

test('trial count is the cross times repetitions', () => {
  assert.equal(buildTrials(design(), {}).length, 2 * 2 * 2);
});

test('a counterbalanced factor is split evenly', () => {
  const def = design({
    factors: [{ name: 'a', levels: ['x', 'y'] }, { name: 'side', levels: ['l', 'r'], counterbalance: true }],
    repetitions: 4,
  });
  const trials = buildTrials(def, {});
  const left = trials.filter(t => t.values.side === 'l').length;
  assert.equal(left, trials.length / 2, `counterbalanced factor split ${left}/${trials.length}`);
});

test('exclude removes exactly the named cells', () => {
  const def = design({ exclude: [{ a: 'x', b: 1 }] });
  const trials = buildTrials(def, {});
  assert.equal(trials.length, 3 * 2, 'expected one cell of four removed');
  assert.equal(trials.filter(t => t.values.a === 'x' && t.values.b === 1).length, 0);
});

test('excluded() matches on a partial pattern', () => {
  assert.equal(excluded({ a: 'x', b: 1 }, [{ a: 'x' }]), true);
  assert.equal(excluded({ a: 'y', b: 1 }, [{ a: 'x' }]), false);
  assert.equal(excluded({ a: 'x', b: 1 }, []), false);
});

test('a derived factor is computed from its sources', () => {
  const def = design({
    factors: [
      { name: 'a', levels: ['x', 'y'] },
      { name: 'd', derivedFrom: ['a'], mapping: { x: 'one', y: 'two' } },
    ],
  });
  for (const t of buildTrials(def, {})) {
    assert.equal(t.values.d, t.values.a === 'x' ? 'one' : 'two');
  }
});

test('sampling never exceeds the pool', () => {
  const def = design({
    pools: { w: [{ t: 'a' }, { t: 'b' }, { t: 'c' }] },
    factors: [{ name: 'item', from: 'w', sample: 2 }],
    trial: { ...design().trial, correct: { kind: 'none' }, phases: [{ name: 'go', display: { kind: 'text', text: '{item.t}' }, awaitsResponse: true }] },
    store: ['item.t'],
    dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'item.t', measure: 'meanRt' }] },
  });
  const values = new Set(buildTrials(def, {}).map(t => t.values.item.t));
  assert.ok(values.size <= 3);
});

test('the same seed produces the same trials', () => {
  const def = design();
  const a = buildTrials(def, { rng: seededRandom(42) }).map(t => JSON.stringify(t.values));
  const b = buildTrials(def, { rng: seededRandom(42) }).map(t => JSON.stringify(t.values));
  assert.deepEqual(a, b);
});

test('shuffle keeps every element', () => {
  const input = Array.from({ length: 50 }, (_, i) => i);
  const out = shuffle(input, seededRandom(1));
  assert.equal(out.length, input.length);
  assert.deepEqual([...out].sort((x, y) => x - y), input);
});

test('a single-level factor still produces trials', () => {
  assert.ok(buildTrials(design({ factors: [{ name: 'a', levels: ['only'] }] }), {}).length > 0);
});

test('practice draws from the same design', () => {
  const def = design({ practice: { count: 3, feedback: true } });
  const practice = buildTrials(def, { practice: true });
  assert.equal(practice.length, 3);
  assert.ok(practice.every(t => t.isPractice));
});

test('building trials is fast even for a large cross', () => {
  const def = design({
    factors: [
      { name: 'a', levels: Array.from({ length: 20 }, (_, i) => `a${i}`) },
      { name: 'b', levels: Array.from({ length: 20 }, (_, i) => i) },
    ],
    repetitions: 5,
  });
  const t0 = performance.now();
  const trials = buildTrials(def, {});
  const ms = performance.now() - t0;
  assert.equal(trials.length, 2000);
  assert.ok(ms < 500, `building 2000 trials took ${ms.toFixed(0)}ms`);
});

// ── C. Validator robustness ───────────────────────────────────────────────────

test('validate never throws, whatever it is given', () => {
  const nasty = [
    undefined, null, 0, '', 'string', [], true, NaN,
    {}, { version: 1 }, { factors: null }, { factors: [{}] },
    { factors: [{ name: 'a' }], trial: null },
    { factors: [{ name: 'a', levels: [] }], trial: { phases: [] } },
    { factors: [{ name: 'a', derivedFrom: ['a'], mapping: {} }] },
    { store: 'not-an-array' }, { dashboard: { charts: 'nope' } },
    { factors: [{ name: 'a', levels: ['x'] }], repetitions: -5 },
    { factors: [{ name: 'a', levels: ['x'] }], repetitions: Infinity },
  ];
  for (const input of nasty) {
    let out;
    assert.doesNotThrow(() => { out = validate(input); }, `threw on ${JSON.stringify(input)}`);
    assert.ok(Array.isArray(out), 'did not return an array');
    for (const issue of out) {
      assert.ok(typeof issue.message === 'string' && issue.message.length > 0, 'issue without a message');
      assert.ok(issue.severity === 'error' || issue.severity === 'warning', 'bad severity');
    }
  }
});

test('validate survives every single-field deletion from a valid definition', () => {
  for (const [name, def] of CORPUS) {
    for (const key of Object.keys(def)) {
      const broken = structuredClone(def);
      delete broken[key];
      assert.doesNotThrow(() => validate(broken), `[${name}] threw when "${key}" was missing`);
    }
  }
});

test('validate survives every field being replaced with a wrong type', () => {
  const wrongTypes = [null, 0, 'x', [], {}, true];
  for (const [name, def] of CORPUS.slice(0, 6)) {
    for (const key of Object.keys(def)) {
      for (const wrong of wrongTypes) {
        const broken = structuredClone(def);
        broken[key] = wrong;
        assert.doesNotThrow(() => validate(broken),
          `[${name}] threw when "${key}" was ${JSON.stringify(wrong)}`);
      }
    }
  }
});

test('buildTrials does not hang or explode on a hostile design', () => {
  const hostile = [
    design({ repetitions: 0 }),
    design({ factors: [] }),
    design({ factors: [{ name: 'a', levels: [] }] }),
    design({ exclude: [{ a: 'x' }, { a: 'y' }] }),                    // excludes everything
    design({ pools: { w: [] }, factors: [{ name: 'i', from: 'w' }] }), // empty pool
    design({ pools: { w: [{ t: 1 }] }, factors: [{ name: 'i', from: 'w', sample: 99 }] }),
    design({ factors: [{ name: 'd', derivedFrom: ['missing'], mapping: {} }] }),
  ];
  for (const def of hostile) {
    assert.doesNotThrow(() => {
      const trials = buildTrials(def, {});
      assert.ok(Array.isArray(trials));
    }, `threw on ${JSON.stringify(def.factors)}`);
  }
});

// ── D. Aggregation ────────────────────────────────────────────────────────────

const chartOf = over => ({ title: 'c', kind: 'bar', groupBy: 'cond', measure: 'meanRt', ...over });
const rowOf = over => ({
  session_id: 's1', participant_name: 'P', trial_index: 0, is_practice: false,
  response: 'a', is_correct: true, reaction_time_ms: 500, cond: 'x', ...over,
});

test('aggregate handles an empty row set', () => {
  assert.deepEqual(aggregate(chartOf(), []), []);
});

test('aggregate handles a single row', () => {
  const points = aggregate(chartOf(), [rowOf()]);
  assert.equal(points.length, 1);
  assert.equal(points[0].sem, 0, 'SEM of one participant should be 0, not NaN');
});

test('aggregate ignores rows whose group is missing', () => {
  const points = aggregate(chartOf(), [rowOf(), rowOf({ cond: undefined })]);
  assert.equal(points.length, 1);
});

test('accuracy ignores unscored trials rather than counting them wrong', () => {
  const rows = [rowOf({ is_correct: true }), rowOf({ is_correct: null })];
  const [point] = aggregate(chartOf({ measure: 'accuracy' }), rows);
  assert.equal(point.value, 100, 'a null (unscored) trial should not count as incorrect');
});

test('accuracy of entirely unscored trials does not produce NaN', () => {
  const [point] = aggregate(chartOf({ measure: 'accuracy' }), [rowOf({ is_correct: null })]);
  assert.ok(Number.isFinite(point.value));
});

test('SEM is computed across participants, not trials', () => {
  // Two participants, four trials each. SEM must reflect n=2, not n=8 — the other way
  // makes error bars look far too small and a result far stronger than it is.
  const rows = [];
  for (const [sid, rt] of [['a', 400], ['b', 600]]) {
    for (let i = 0; i < 4; i++) rows.push(rowOf({ session_id: sid, reaction_time_ms: rt, trial_index: i }));
  }
  const [point] = aggregate(chartOf(), rows);
  assert.equal(point.value, 500);
  assert.equal(point.sem, Math.round(sem([400, 600]) * 10) / 10);
});

test('a series absent from one group still yields a number there', () => {
  const rows = [
    rowOf({ cond: 'x', ser: 's1' }),
    rowOf({ cond: 'y', ser: 's2' }),
  ];
  const points = aggregate(chartOf({ seriesBy: 'ser' }), rows);
  for (const p of points) {
    for (const s of seriesNames(chartOf({ seriesBy: 'ser' }), rows)) {
      assert.ok(Number.isFinite(Number(p[s])), `group ${p.group} has no number for series ${s}`);
    }
  }
});

test('proportion counts the named response', () => {
  const rows = [rowOf({ response: 'left' }), rowOf({ response: 'right' })];
  const [point] = aggregate(chartOf({ measure: 'proportion', ofResponse: 'left' }), rows);
  assert.equal(point.value, 50);
});

test('numeric groups sort numerically, not alphabetically', () => {
  const rows = [2, 10, 1].map(n => rowOf({ cond: n }));
  const points = aggregate(chartOf(), rows);
  assert.deepEqual(points.map(p => p.group), ['1', '2', '10']);
});

test('aggregation stays fast on a high-cardinality grouping', () => {
  const rows = [];
  for (let p = 0; p < 40; p++) {
    for (let t = 0; t < 1000; t++) {
      rows.push(rowOf({ session_id: `s${p}`, cond: `c${t % 1000}`, trial_index: t }));
    }
  }
  const t0 = performance.now();
  aggregate(chartOf(), rows);
  const ms = performance.now() - t0;
  assert.ok(ms < 1000, `aggregating 40k rows over 1000 groups took ${ms.toFixed(0)}ms`);
});

test('mock generation stays fast', () => {
  const def = design({
    factors: [{ name: 'a', levels: Array.from({ length: 10 }, (_, i) => `a${i}`) }],
    repetitions: 10,
    mock: { participants: 40, baseRtMs: 600, baseAccuracy: 0.9 },
  });
  const t0 = performance.now();
  const rows = generateMockRows(def);
  const ms = performance.now() - t0;
  assert.equal(rows.length, 100 * 40);
  assert.ok(ms < 1000, `generating ${rows.length} mock rows took ${ms.toFixed(0)}ms`);
});

test('mock data reproduces the stated effect', () => {
  // The Mock Data toggle is how a lecturer demonstrates a result with no participants, so
  // the generated numbers have to show the effect the definition claims.
  const def = design({
    factors: [{ name: 'cond', levels: ['fast', 'slow'] }],
    repetitions: 10,
    store: ['cond'],
    trial: { ...design().trial, correct: { kind: 'none' } },
    dashboard: { charts: [chartOf()] },
    mock: {
      participants: 30, baseRtMs: 700, baseAccuracy: 0.9,
      effects: [{ factor: 'cond', level: 'fast', rtDeltaMs: -150 }],
    },
  });
  const rows = generateMockRows(def);
  const points = aggregate(chartOf(), rows);
  const fast = points.find(p => p.group === 'fast').value;
  const slow = points.find(p => p.group === 'slow').value;
  assert.ok(fast < slow, `mock did not reproduce the effect: fast=${fast} slow=${slow}`);
});

// ── E. Persistence shape ──────────────────────────────────────────────────────

test('dotted store keys are flattened for the payload', () => {
  const def = design({
    pools: { w: [{ t: 'a', kind: 'k' }] },
    factors: [{ name: 'item', from: 'w' }],
    store: ['item.t', 'item.kind'],
    trial: { ...design().trial, correct: { kind: 'none' }, phases: [{ name: 'go', display: { kind: 'text', text: '{item.t}' }, awaitsResponse: true }] },
    dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'item.t', measure: 'meanRt' }] },
  });
  const payload = payloadOf(def, buildTrials(def, {})[0]);
  assert.equal(payload.item_t, 'a');
  assert.equal(payload.item_kind, 'k');
});

test('storing a field that does not exist does not crash', () => {
  const def = design({ store: ['a', 'nonexistent'] });
  assert.doesNotThrow(() => payloadOf(def, buildTrials(def, {})[0]));
});

// ── F. Practice that teaches the mapping ──────────────────────────────────────
//
// Stroop's practice does not sample the design — it drills which colour is which key, and
// will not move on until the answer is right. The runner implements that; these pin the
// rules that stop it being asked for where it cannot work.

test('retrying until correct is accepted on a task that has a correct answer', () => {
  const def = design({ practice: { count: 2, feedback: true, retryUntilCorrect: true } });
  assert.deepEqual(validate(def).filter(i => i.severity === 'error'), []);
  assert.deepEqual(validate(def).filter(i => /retr/i.test(i.message)), []);
});

test('retrying until correct is refused where nothing is correct, since practice could never end', () => {
  const def = design({
    practice: { count: 2, feedback: true, retryUntilCorrect: true },
    trial: { ...design().trial, correct: { kind: 'none' } },
  });
  const errors = validate(def).filter(i => i.severity === 'error');
  assert.ok(
    errors.some(i => /never finish/i.test(i.message)),
    `expected an error about practice never finishing, got: ${errors.map(e => e.message).join(' | ')}`,
  );
});

test('retrying with no feedback warns, since nothing tells the participant what was right', () => {
  const def = design({ practice: { count: 2, feedback: false, retryUntilCorrect: true } });
  const messages = validate(def).map(i => i.message);
  assert.ok(
    messages.some(m => /no clue what the right answer/i.test(m)),
    `expected a warning about missing feedback, got: ${messages.join(' | ')}`,
  );
});

// ── G. Experiments made of several blocks ─────────────────────────────────────
//
// DRM studies a list then asks for recall; serial order puts a distractor between them;
// SRT follows its main task with a generation test. The definition's own design is the
// first block and `stages` are the ones after it.

const stage = (over = {}) => ({
  name: 'recall',
  factors: [{ name: 'probe', levels: ['a', 'b'] }],
  repetitions: 1,
  trial: {
    phases: [{ name: 'ask', display: { kind: 'text', text: '{probe}' }, awaitsResponse: true }],
    response: { kind: 'choice', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
    correct: { kind: 'none' },
  },
  store: ['probe'],
  ...over,
});

test('a second block is accepted, and builds its own trials', () => {
  const def = design({ stageName: 'study', stages: [stage()] });
  assert.deepEqual(validate(def).filter(i => i.severity === 'error'), []);

  // The stage is a design in its own right: the trial builder needs nothing else.
  const trials = buildTrials(stage(), {});
  assert.equal(trials.length, 2);
  assert.deepEqual([...new Set(trials.map(t => t.values.probe))].sort(), ['a', 'b']);
});

test('two blocks with the same name are refused, since their rows could not be told apart', () => {
  const def = design({ stageName: 'study', stages: [stage({ name: 'study' })] });
  const errors = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(errors.some(m => /Two blocks are called "study"/.test(m)), errors.join(' | '));
});

test('a block missing its design is an error, never thrown', () => {
  for (const broken of [{ factors: undefined }, { trial: undefined }, { store: undefined }, { name: undefined }]) {
    const def = design({ stages: [stage(broken)] });
    assert.doesNotThrow(() => validate(def));
    assert.ok(
      validate(def).some(i => i.severity === 'error'),
      `accepted a block with ${Object.keys(broken)[0]} missing`,
    );
  }
});

test('naming the first block when there is only one says so', () => {
  const messages = validate(design({ stageName: 'study' })).map(i => i.message);
  assert.ok(messages.some(m => /only one, so nothing reads it/.test(m)), messages.join(' | '));
});

test('a malformed retryUntilCorrect is an error, never thrown', () => {
  for (const value of ['yes', 1, {}]) {
    const def = design({ practice: { count: 2, feedback: true, retryUntilCorrect: value } });
    assert.doesNotThrow(() => validate(def));
    assert.ok(
      validate(def).some(i => i.severity === 'error'),
      `accepted retryUntilCorrect: ${JSON.stringify(value)}`,
    );
  }
});

// ── H. Designs whose order is the manipulation ────────────────────────────────

/** A design whose trials are distinguishable, so an order can actually be asserted. */
function ordered(over = {}) {
  return design({
    factors: [{ name: 'step', levels: [1, 2, 3, 4] }],
    repetitions: 3,
    order: 'fixed',
    trial: { ...design().trial, correct: { kind: 'none' } },
    store: ['step'],
    ...over,
  });
}

test('a fixed order keeps the cross in the order it was written', () => {
  const trials = buildTrials(ordered(), { rng: seededRandom(7) });
  assert.deepEqual(trials.map(t => t.values.step), [1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]);
});

test('a fixed order is the same however the run is seeded', () => {
  const a = buildTrials(ordered(), { rng: seededRandom(1) }).map(t => t.values.step);
  const b = buildTrials(ordered(), { rng: seededRandom(99999) }).map(t => t.values.step);
  assert.deepEqual(a, b);
});

test('omitting order still shuffles, so every ported experiment is untouched', () => {
  // Seeded, so this asserts a fact rather than hoping: 12 trials in written order would be
  // a 1-in-369,600 coincidence, but the seed makes the check deterministic either way.
  const trials = buildTrials(ordered({ order: undefined }), { rng: seededRandom(3) });
  assert.notDeepEqual(trials.map(t => t.values.step), [1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]);
  assert.equal(trials.length, 12);
});

test('a fixed order still builds every trial exactly as often', () => {
  const counts = new Map();
  for (const t of buildTrials(ordered(), {})) {
    counts.set(t.values.step, (counts.get(t.values.step) ?? 0) + 1);
  }
  assert.deepEqual([...counts.entries()].sort(), [[1, 3], [2, 3], [3, 3], [4, 3]]);
});

test('fixed-order practice rehearses the opening of the sequence, not a random handful', () => {
  const def = ordered({ practice: { count: 3, feedback: true } });
  assert.deepEqual(buildTrials(def, { practice: true }).map(t => t.values.step), [1, 2, 3]);
});

test('a pool drawn in fixed order presents its items as the list is written', () => {
  const def = ordered({
    pools: { list: [{ word: 'bed' }, { word: 'rest' }, { word: 'awake' }] },
    factors: [{ name: 'item', from: 'list' }],
    repetitions: 1,
    store: ['item.word'],
  });
  assert.deepEqual(
    buildTrials(def, { rng: seededRandom(5) }).map(t => t.values.item.word),
    ['bed', 'rest', 'awake'],
  );
});

test('an order that is neither shuffled nor fixed is refused, never silently shuffled', () => {
  for (const value of ['random', 'Fixed', true, 1]) {
    const def = design({ order: value });
    assert.doesNotThrow(() => validate(def));
    assert.ok(
      validate(def).some(i => i.severity === 'error'),
      `accepted order: ${JSON.stringify(value)}`,
    );
  }
});

test('a block may set its own order independently of the first one', () => {
  const def = design({
    order: 'fixed',
    stages: [stage({ name: 'recall', order: 'sorted' })],
  });
  assert.doesNotThrow(() => validate(def));
  assert.ok(validate(def).some(i => i.severity === 'error' && /"order"/.test(i.message)));
});

// ── I. Blocks that ask nothing ────────────────────────────────────────────────

/** A study presentation: three phases, no response, nothing to score. */
function study(over = {}) {
  return design({
    factors: [{ name: 'word', levels: ['bed', 'rest', 'awake'] }],
    repetitions: 1,
    order: 'fixed',
    trial: {
      phases: [
        { name: 'fixation', display: { kind: 'fixation' }, durationMs: 500 },
        { name: 'word', display: { kind: 'text', text: '{word}' }, durationMs: 2000 },
        { name: 'blank', display: { kind: 'blank' }, durationMs: 250 },
      ],
      response: { kind: 'none' },
      correct: { kind: 'none' },
    },
    store: ['word'],
    dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'word', measure: 'count' }] },
    ...over,
  });
}

test('a block that asks nothing is valid, and needs no response phase', () => {
  const issues = validate(study());
  assert.deepEqual(issues.filter(i => i.severity === 'error'), [], JSON.stringify(issues));
});

test('a block that asks nothing still builds its trials in order', () => {
  assert.deepEqual(buildTrials(study(), {}).map(t => t.values.word), ['bed', 'rest', 'awake']);
});

test('asking nothing while a phase awaits a response is refused, since it could never end', () => {
  const def = study();
  def.trial.phases[1].awaitsResponse = true;
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /awaits one/.test(m)), messages.join(' | '));
});

test('a block that asks nothing cannot claim to score an answer', () => {
  const def = study({ trial: { ...study().trial, correct: { kind: 'matchesFactor', factor: 'word' } } });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /nothing to score/.test(m)), messages.join(' | '));
});

test('a block that asks nothing has no early window, since no press can be early', () => {
  const def = study({ trial: { ...study().trial, earlyFrom: 'fixation' } });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /too early/.test(m)), messages.join(' | '));
});

test('a block that does ask something still requires a phase to collect it', () => {
  const def = study({
    trial: {
      ...study().trial,
      response: { kind: 'choice', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      correct: { kind: 'none' },
    },
  });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /No phase collects a response/.test(m)), messages.join(' | '));
});

test('a block that asks nothing is not nagged about the reaction-time clock', () => {
  const messages = validate(study()).map(i => i.message);
  assert.ok(!messages.some(m => /reaction-time clock/.test(m)), messages.join(' | '));
});

// ── J. Blocks measured in time ────────────────────────────────────────────────

/** A filled delay: plenty of sums, bounded by a clock rather than by a count. */
function delay(over = {}) {
  return design({
    factors: [{ name: 'n', levels: Array.from({ length: 90 }, (_, i) => i + 10) }],
    repetitions: 1,
    endsAfterMs: 30_000,
    trial: {
      phases: [{ name: 'ask', display: { kind: 'text', text: '{n}' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'choice', options: [{ value: 'odd', label: 'Odd' }, { value: 'even', label: 'Even' }] },
      correct: { kind: 'none' },
    },
    store: ['n'],
    dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'n', measure: 'count' }] },
    ...over,
  });
}

test('a block bounded by a clock is valid', () => {
  const issues = validate(delay());
  assert.deepEqual(issues.filter(i => i.severity === 'error'), [], JSON.stringify(issues));
});

test('a timed block still builds a full trial list to draw on', () => {
  assert.equal(buildTrials(delay(), {}).length, 90);
});

test('a timed block too short to outlast its own clock is flagged', () => {
  const def = delay({ factors: [{ name: 'n', levels: [1, 2, 3] }], store: ['n'] });
  const messages = validate(def).map(i => i.message);
  assert.ok(messages.some(m => /shorter delay than a slow one/.test(m)), messages.join(' | '));
});

test('a timed block is not nagged for being a long session, since the clock ends it', () => {
  const def = delay({ repetitions: 6 });
  const messages = validate(def).map(i => i.message);
  assert.ok(!messages.some(m => /long session/.test(m)), messages.join(' | '));
});

test('an untimed block of the same size is still called a long session', () => {
  const def = delay({ repetitions: 6, endsAfterMs: undefined });
  const messages = validate(def).map(i => i.message);
  assert.ok(messages.some(m => /long session/.test(m)), messages.join(' | '));
});

test('a duration that is not a positive number of milliseconds is refused', () => {
  for (const value of [0, -1, 'thirty seconds', null]) {
    const def = delay({ endsAfterMs: value });
    assert.doesNotThrow(() => validate(def));
    assert.ok(
      validate(def).some(i => i.severity === 'error'),
      `accepted endsAfterMs: ${JSON.stringify(value)}`,
    );
  }
});

test('a later block may be the timed one', () => {
  const def = design({ stages: [stage({ name: 'distractor', endsAfterMs: 'soon' })] });
  assert.doesNotThrow(() => validate(def));
  assert.ok(validate(def).some(i => i.severity === 'error' && /endsAfterMs/.test(i.message)));
});

// ── K. Free recall, scored per studied item ───────────────────────────────────

const STUDIED = [
  { word: 'bed', serialPosition: 1, itemType: 'studied' },
  { word: 'rest', serialPosition: 2, itemType: 'studied' },
  { word: 'awake', serialPosition: 3, itemType: 'studied' },
  { word: 'sleep', serialPosition: 0, itemType: 'lure' },
];

/** A recall block: one typed list, scored against what was studied. */
function recallBlock(over = {}) {
  return design({
    pools: { studied: STUDIED },
    factors: [{ name: 'listTheme', levels: ['SLEEP'] }],
    repetitions: 1,
    trial: {
      phases: [{ name: 'recall', display: { kind: 'text', text: 'Type what you remember' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'wordList' },
      correct: { kind: 'none' },
      recall: { against: 'studied', match: 'word' },
    },
    store: ['listTheme'],
    dashboard: {
      charts: [{ title: 'c', kind: 'bar', groupBy: 'serialPosition', measure: 'proportion', ofResponse: 'recalled' }],
    },
    ...over,
  });
}

const oneTrial = def => buildTrials(def, {})[0];

test('a recall block is valid', () => {
  const issues = validate(recallBlock());
  assert.deepEqual(issues.filter(i => i.severity === 'error'), [], JSON.stringify(issues));
});

test('one typed list becomes one row per studied item', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), 'bed,awake');
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map(r => [r.payload.word, r.response]),
    [['bed', 'recalled'], ['rest', 'missed'], ['awake', 'recalled'], ['sleep', 'missed']],
  );
});

test('the critical lure is just another item, and is caught when recalled', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), 'bed, sleep');
  const lure = rows.find(r => r.payload.itemType === 'lure');
  assert.equal(lure.response, 'recalled');
});

test('each row carries the item fields a chart groups by', () => {
  const def = recallBlock();
  const row = expandRecall(def, oneTrial(def), 'rest').find(r => r.payload.word === 'rest');
  assert.equal(row.payload.serialPosition, 2);
  assert.equal(row.payload.itemType, 'studied');
  // ...and the trial's own stored fields, so one list can be told from another.
  assert.equal(row.payload.listTheme, 'SLEEP');
});

test('words are matched ignoring case and surrounding space', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), '  BED , Rest ');
  assert.deepEqual(rows.filter(r => r.response === 'recalled').map(r => r.payload.word), ['bed', 'rest']);
});

test('a typed list may be separated by commas, semicolons or spaces', () => {
  const def = recallBlock();
  for (const typed of ['bed,rest', 'bed; rest', 'bed rest', 'bed,  rest;']) {
    const got = expandRecall(def, oneTrial(def), typed).filter(r => r.response === 'recalled').length;
    assert.equal(got, 2, `failed to split ${JSON.stringify(typed)}`);
  }
});

test('a near miss is not counted as a recall, since guessing at intent would inflate the rate', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), 'beds');
  assert.equal(rows.filter(r => r.response === 'recalled').length, 0);
});

test('intrusions are kept only where the definition asks for them', () => {
  const plain = recallBlock();
  assert.equal(expandRecall(plain, oneTrial(plain), 'bed,banana').length, 4);

  const kept = recallBlock({
    trial: { ...recallBlock().trial, recall: { against: 'studied', match: 'word', intrusions: true } },
  });
  const rows = expandRecall(kept, oneTrial(kept), 'bed,banana');
  assert.equal(rows.length, 5);
  const intrusion = rows.find(r => r.payload.intrusion);
  assert.equal(intrusion.payload.word, 'banana');
  assert.equal(intrusion.response, 'recalled');
});

test('an empty answer still yields a row per studied item, all missed', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), '');
  assert.equal(rows.length, 4);
  assert.ok(rows.every(r => r.response === 'missed'));
});

test('a repeated word is not counted twice', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), 'bed, bed, bed');
  assert.equal(rows.filter(r => r.response === 'recalled').length, 1);
});

test('a block with no recall rule keeps its single row', () => {
  assert.equal(expandRecall(design(), buildTrials(design(), {})[0], 'anything'), null);
});

test('recall scored against a pool that does not exist is refused', () => {
  const def = recallBlock({ trial: { ...recallBlock().trial, recall: { against: 'nope', match: 'word' } } });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /does not have/.test(m)), messages.join(' | '));
});

test('recall matching a field no studied item has is refused', () => {
  const def = recallBlock({ trial: { ...recallBlock().trial, recall: { against: 'studied', match: 'spelling' } } });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /nothing could ever be recalled/.test(m)), messages.join(' | '));
});

test('scoring recall while collecting no word list says so', () => {
  const def = recallBlock({
    trial: {
      ...recallBlock().trial,
      response: { kind: 'choice', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    },
  });
  const messages = validate(def).map(i => i.message);
  assert.ok(messages.some(m => /no typed words to score/.test(m)), messages.join(' | '));
});

test('a recalled word records where it came in the answer, for lag analyses', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), 'awake, bed');
  const at = word => rows.find(r => r.payload.word === word).payload.outputPosition;
  assert.equal(at('awake'), 1);
  assert.equal(at('bed'), 2);
  // A word that never came has no output position — null, never zero, which a chart would
  // otherwise read as having been recalled first.
  assert.equal(at('rest'), null);
});

test('a word repeated in the answer keeps the position it first came in', () => {
  const def = recallBlock();
  const rows = expandRecall(def, oneTrial(def), 'bed, rest, bed');
  assert.equal(rows.find(r => r.payload.word === 'bed').payload.outputPosition, 1);
  assert.equal(rows.find(r => r.payload.word === 'rest').payload.outputPosition, 2);
});

test('an intrusion records its output position too, so it can be placed in the sequence', () => {
  const def = recallBlock({
    trial: { ...recallBlock().trial, recall: { against: 'studied', match: 'word', intrusions: true } },
  });
  const rows = expandRecall(def, oneTrial(def), 'bed, banana');
  assert.equal(rows.find(r => r.payload.intrusion).payload.outputPosition, 2);
});

// ── L. Blocks repeated once per drawn item ────────────────────────────────────

const LISTS = [
  { theme: 'SLEEP', lure: 'sleep', words: [{ word: 'bed', pos: 1 }, { word: 'rest', pos: 2 }] },
  { theme: 'CHAIR', lure: 'chair', words: [{ word: 'table', pos: 1 }, { word: 'sit', pos: 2 }] },
  { theme: 'NEEDLE', lure: 'needle', words: [{ word: 'thread', pos: 1 }, { word: 'pin', pos: 2 }] },
];

/** DRM's shape in miniature: study a themed list, then recall it, once per list. */
function grouped(over = {}) {
  return design({
    pools: { lists: LISTS },
    stageName: 'intro',
    stages: [{
      forEach: 'lists',
      as: 'list',
      stages: [
        {
          name: 'study',
          factors: [{ name: 'item', from: '{list.words}' }],
          repetitions: 1,
          order: 'fixed',
          trial: {
            phases: [{ name: 'word', display: { kind: 'text', text: '{item.word}' }, durationMs: 500 }],
            response: { kind: 'none' },
            correct: { kind: 'none' },
          },
          store: ['item.word', 'list.theme'],
        },
        {
          name: 'recall',
          factors: [{ name: 'probe', levels: ['now'] }],
          repetitions: 1,
          trial: {
            phases: [{ name: 'say', display: { kind: 'text', text: 'Recall {list.theme}' }, awaitsResponse: true, startsClock: true }],
            response: { kind: 'wordList' },
            correct: { kind: 'none' },
            recall: { against: '{list.words}', match: 'word' },
          },
          store: ['list.theme'],
        },
      ],
    }],
    ...over,
  });
}

test('a stage group is valid', () => {
  const issues = validate(grouped());
  assert.deepEqual(issues.filter(i => i.severity === 'error'), [], JSON.stringify(issues));
});

test('a group runs its blocks once per item of the pool', () => {
  const plan = planStages(grouped(), seededRandom(4));
  // The definition's own design, then study+recall for each of three lists.
  assert.equal(plan.length, 1 + 3 * 2);
  assert.deepEqual(plan.map(b => b.stage), ['intro', 'study', 'recall', 'study', 'recall', 'study', 'recall']);
});

test('each pass carries its own drawn item, and the passes are numbered', () => {
  const plan = planStages(grouped(), seededRandom(4)).slice(1);
  const themes = plan.map(b => b.context.list.theme);
  // Study and recall of one pass see the SAME list — the bug that would test someone on a
  // list they never studied.
  assert.equal(themes[0], themes[1]);
  assert.equal(themes[2], themes[3]);
  assert.deepEqual(plan.map(b => b.repetition), [1, 1, 2, 2, 3, 3]);
  assert.deepEqual([...new Set(themes)].sort(), ['CHAIR', 'NEEDLE', 'SLEEP']);
});

test('the order of the lists differs between participants', () => {
  const orderFor = seed =>
    planStages(grouped(), seededRandom(seed)).slice(1).map(b => b.context.list.theme).join(',');
  const orders = new Set([1, 2, 3, 4, 5, 6, 7, 8].map(orderFor));
  assert.ok(orders.size > 1, `every participant got the same order: ${[...orders][0]}`);
});

test('a group can be told to keep the pool order instead', () => {
  const def = grouped();
  def.stages[0].shuffle = false;
  const themes = planStages(def, seededRandom(9)).slice(1).map(b => b.context.list.theme);
  assert.deepEqual(themes, ['SLEEP', 'SLEEP', 'CHAIR', 'CHAIR', 'NEEDLE', 'NEEDLE']);
});

test('a group can use only some of its pool', () => {
  const def = grouped();
  def.stages[0].take = 2;
  assert.equal(planStages(def, seededRandom(2)).length, 1 + 2 * 2);
});

test('a block inside a group draws its trials from the list that pass received', () => {
  const plan = planStages(grouped(), seededRandom(4));
  const study = plan.find(b => b.stage === 'study');
  const trials = buildTrials(study.design, { context: study.context });
  const theme = study.context.list.theme;
  const expected = LISTS.find(l => l.theme === theme).words.map(w => w.word);
  assert.deepEqual(trials.map(t => t.values.item.word), expected);
});

test('the drawn item is in scope for what each row stores', () => {
  const plan = planStages(grouped(), seededRandom(4));
  const study = plan.find(b => b.stage === 'study');
  const trial = buildTrials(study.design, { context: study.context })[0];
  const payload = payloadOf(study.design, trial);
  assert.equal(payload.list_theme, study.context.list.theme);
  assert.ok(payload.item_word);
});

test('recall inside a group is scored against the list that pass studied', () => {
  const plan = planStages(grouped(), seededRandom(4));
  const recall = plan.find(b => b.stage === 'recall');
  const trial = buildTrials(recall.design, { context: recall.context })[0];
  const words = recall.context.list.words.map(w => w.word);
  const rows = expandRecall(recall.design, trial, words[0]);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.payload.word === words[0]).response, 'recalled');
  assert.equal(rows.find(r => r.payload.word === words[1]).response, 'missed');
});

test('an experiment with no stages still plans exactly one block', () => {
  const plan = planStages(design());
  assert.equal(plan.length, 1);
  assert.equal(plan[0].stage, 'main');
  assert.deepEqual(plan[0].context, {});
});

test('a group repeating over a pool that does not exist is refused', () => {
  const def = grouped();
  def.stages[0].forEach = 'nope';
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /does not have/.test(m)), messages.join(' | '));
});

test('a group taking more items than its pool holds is refused, not silently shortened', () => {
  const def = grouped();
  def.stages[0].take = 9;
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /holds only 3/.test(m)), messages.join(' | '));
});

test('a group with no blocks to repeat is refused', () => {
  const def = grouped();
  def.stages[0].stages = [];
  assert.doesNotThrow(() => validate(def));
  assert.ok(validate(def).some(i => i.severity === 'error'));
});

test('a block inside a group is checked like any other', () => {
  const def = grouped();
  delete def.stages[0].stages[0].store;
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /"store"/.test(m)), messages.join(' | '));
});

test('a group whose block shares a name with another block is refused', () => {
  const def = grouped();
  def.stages[0].stages[1].name = 'study';
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /could not be told apart/.test(m)), messages.join(' | '));
});

// ── M. Stratified sampling and self-advancing screens ─────────────────────────

test('sampling per a field takes that many at each level, not that many overall', () => {
  const words = [];
  for (let list = 1; list <= 5; list++) {
    for (let pos = 1; pos <= 10; pos++) words.push({ word: `l${list}p${pos}`, serialPosition: pos, list });
  }
  const def = design({
    pools: { studied: words },
    factors: [{ name: 'item', from: 'studied', sample: 2, per: 'serialPosition' }],
    repetitions: 1,
    trial: { ...design().trial, correct: { kind: 'none' } },
    store: ['item.word'],
    dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'item.serialPosition', measure: 'count' }] },
  });

  const trials = buildTrials(def, { rng: seededRandom(11) });
  assert.equal(trials.length, 20, 'expected two words at each of ten positions');

  const perPosition = new Map();
  for (const t of trials) {
    const pos = t.values.item.serialPosition;
    perPosition.set(pos, (perPosition.get(pos) ?? 0) + 1);
  }
  assert.deepEqual([...perPosition.keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok([...perPosition.values()].every(n => n === 2), `uneven: ${[...perPosition.entries()]}`);
});

test('a stratified draw still differs between participants', () => {
  const words = [];
  for (let list = 1; list <= 5; list++) {
    for (let pos = 1; pos <= 10; pos++) words.push({ word: `l${list}p${pos}`, serialPosition: pos, list });
  }
  const def = design({
    pools: { studied: words },
    factors: [{ name: 'item', from: 'studied', sample: 2, per: 'serialPosition' }],
    repetitions: 1,
    trial: { ...design().trial, correct: { kind: 'none' } },
    store: ['item.word'],
    dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'item.word', measure: 'count' }] },
  });
  const drawFor = seed =>
    buildTrials(def, { rng: seededRandom(seed) }).map(t => t.values.item.word).sort().join(',');
  assert.ok(new Set([1, 2, 3, 4, 5].map(drawFor)).size > 1, 'every participant drew the same words');
});

test('a block can ask its intro screen to pass by itself', () => {
  const def = design({
    stages: [stage({ name: 'second', autoAdvanceMs: 2000 })],
  });
  assert.deepEqual(validate(def).filter(i => i.severity === 'error'), []);
  assert.equal(planStages(def)[1].autoAdvanceMs, 2000);
});

test('a block inside a group carries its self-advancing screen too', () => {
  const def = grouped();
  def.stages[0].stages[0].autoAdvanceMs = 1500;
  const study = planStages(def, seededRandom(3)).filter(b => b.stage === 'study');
  assert.ok(study.length > 0);
  assert.ok(study.every(b => b.autoAdvanceMs === 1500));
});

// ── N. Several right answers, and several answers counted together ────────────

/** A recognition probe: four buttons carrying a decision and a confidence at once. */
function recognition(over = {}) {
  return design({
    factors: [{ name: 'itemType', levels: ['studied', 'lure', 'foil'] }],
    repetitions: 4,
    trial: {
      phases: [{ name: 'judge', display: { kind: 'text', text: 'word' }, awaitsResponse: true, startsClock: true }],
      response: {
        kind: 'choice',
        options: [
          { value: 'sure_no', label: 'Sure no' },
          { value: 'think_no', label: 'Think no' },
          { value: 'think_yes', label: 'Think yes' },
          { value: 'sure_yes', label: 'Sure yes' },
        ],
      },
      correct: {
        kind: 'mapping',
        factor: 'itemType',
        expect: {
          studied: ['think_yes', 'sure_yes'],
          lure: ['think_no', 'sure_no'],
          foil: ['think_no', 'sure_no'],
        },
      },
    },
    store: ['itemType'],
    dashboard: {
      charts: [{
        title: 'Said old', kind: 'bar', groupBy: 'itemType',
        measure: 'proportion', ofResponse: ['think_yes', 'sure_yes'],
      }],
    },
    ...over,
  });
}

test('a recognition design with several right answers per item type is valid', () => {
  assert.deepEqual(validate(recognition()).filter(i => i.severity === 'error'), []);
});

test('either of the two "yes" buttons is correct for a studied word', () => {
  const def = recognition();
  const trial = buildTrials(def, {}).find(t => t.values.itemType === 'studied');
  assert.equal(isCorrect(def, trial, 'sure_yes'), true);
  assert.equal(isCorrect(def, trial, 'think_yes'), true);
  assert.equal(isCorrect(def, trial, 'think_no'), false);
});

test('and either "no" button is correct for a lure', () => {
  const def = recognition();
  const trial = buildTrials(def, {}).find(t => t.values.itemType === 'lure');
  assert.equal(isCorrect(def, trial, 'sure_no'), true);
  assert.equal(isCorrect(def, trial, 'sure_yes'), false);
});

test('a proportion chart can count several responses as one answer', () => {
  const rows = [
    { session_id: 'a', itemType: 'studied', response: 'sure_yes', is_correct: true },
    { session_id: 'a', itemType: 'studied', response: 'think_yes', is_correct: true },
    { session_id: 'a', itemType: 'studied', response: 'think_no', is_correct: false },
    { session_id: 'a', itemType: 'studied', response: 'sure_no', is_correct: false },
  ];
  const chart = { title: 'c', kind: 'bar', groupBy: 'itemType', measure: 'proportion', ofResponse: ['think_yes', 'sure_yes'] };
  assert.equal(aggregate(chart, rows)[0].value, 50);
});

test('a single response value still works as it always did', () => {
  const rows = [
    { session_id: 'a', itemType: 'studied', response: 'sure_yes', is_correct: true },
    { session_id: 'a', itemType: 'studied', response: 'sure_no', is_correct: false },
  ];
  const chart = { title: 'c', kind: 'bar', groupBy: 'itemType', measure: 'proportion', ofResponse: 'sure_yes' };
  assert.equal(aggregate(chart, rows)[0].value, 50);
});

test('mock data answers with values the experiment could really produce', () => {
  const rows = generateMockRows(recognition());
  const offered = new Set(['sure_no', 'think_no', 'think_yes', 'sure_yes']);
  assert.ok(rows.every(r => offered.has(r.response)), 'mock invented a response the task never offers');
});

test('mock data drives a proportion chart rather than leaving it at zero', () => {
  const def = recognition();
  const points = aggregate(def.dashboard.charts[0], generateMockRows(def));
  assert.ok(points.length > 0);
  assert.ok(points.some(p => p.value > 0), 'every group aggregated to zero under mock data');
});

// ── O. DRM ────────────────────────────────────────────────────────────────────

const DRM = ports.DRM_PORT;
const drmPlan = () => planStages(DRM, seededRandom(21));

test('DRM runs practice, then five lists of study/distractor/recall, then recognition', () => {
  const stages = drmPlan().map(b => b.stage);
  assert.deepEqual(stages.slice(0, 3), ['practiceStudy', 'practiceDistractor', 'practiceRecall']);
  assert.equal(stages.at(-1), 'recognition');
  assert.equal(stages.filter(s => s === 'study').length, 5);
  assert.equal(stages.filter(s => s === 'distractor').length, 5);
  assert.equal(stages.filter(s => s === 'recall').length, 5);
});

test('each list is studied exactly once, and the five are in a different order per participant', () => {
  const themesFor = seed => planStages(DRM, seededRandom(seed))
    .filter(b => b.stage === 'study').map(b => b.context.list.theme);
  const themes = themesFor(21);
  assert.equal(new Set(themes).size, 5, 'a list was studied twice or not at all');
  assert.ok(new Set([1, 2, 3, 4, 5, 6].map(s => themesFor(s).join(','))).size > 1);
});

test('a study block presents its ten words in list order, and never the critical lure', () => {
  const study = drmPlan().find(b => b.stage === 'study');
  const trials = buildTrials(study.design, { context: study.context });
  assert.equal(trials.length, 10);
  const shown = trials.map(t => t.values.item.word);
  assert.deepEqual(shown, shown.slice().sort((a, b) =>
    trials.find(t => t.values.item.word === a).values.item.serialPosition
    - trials.find(t => t.values.item.word === b).values.item.serialPosition));
  // The lure is the whole point: it must never appear during study.
  const lure = ports.DRM_PORT.pools.lists.find(l => l.theme === study.context.list.theme);
  assert.ok(!shown.includes(lure.probes.find(p => p.itemType === 'critical_lure').word));
});

test('a study word is shown for 2000ms with 250ms between, as the original', () => {
  const study = drmPlan().find(b => b.stage === 'study');
  const [word, gap] = study.design.trial.phases;
  assert.equal(word.durationMs, 2000);
  assert.equal(gap.durationMs, 250);
  assert.equal(study.design.trial.response.kind, 'none');
});

test('the filled delay is thirty seconds, and offers far more sums than anyone finishes', () => {
  const distractor = drmPlan().find(b => b.stage === 'distractor');
  assert.equal(distractor.design.endsAfterMs, 30_000);
  assert.equal(buildTrials(distractor.design, { context: distractor.context }).length, 90);
});

test('recall is scored against the ten studied words plus the lure', () => {
  const recall = drmPlan().find(b => b.stage === 'recall');
  const trial = buildTrials(recall.design, { context: recall.context })[0];
  const rows = expandRecall(recall.design, trial, '');
  assert.equal(rows.length, 11);
  assert.equal(rows.filter(r => r.payload.itemType === 'critical_lure').length, 1);
  assert.equal(recall.design.trial.phases[0].timeoutMs, 90_000);
});

test('saying the lure in recall is recorded as the false memory, not as an intrusion', () => {
  const recall = drmPlan().find(b => b.stage === 'recall');
  const trial = buildTrials(recall.design, { context: recall.context })[0];
  const lure = recall.context.list.probes.find(p => p.itemType === 'critical_lure').word;
  const row = expandRecall(recall.design, trial, lure).find(r => r.payload.word === lure);
  assert.equal(row.response, 'recalled');
  assert.equal(row.payload.itemType, 'critical_lure');
  assert.ok(!row.payload.intrusion);
});

test('the recognition test is 50 items: 2 per serial position, 5 lures, 25 foils', () => {
  const recognition = drmPlan().at(-1);
  const trials = buildTrials(recognition.design, { rng: seededRandom(5) });
  assert.equal(trials.length, 50);

  const byType = {};
  for (const t of trials) byType[t.values.item.itemType] = (byType[t.values.item.itemType] ?? 0) + 1;
  assert.deepEqual(byType, { studied: 20, critical_lure: 5, unrelated_foil: 25 });

  const positions = {};
  for (const t of trials) {
    if (t.values.item.itemType !== 'studied') continue;
    const pos = t.values.item.serialPosition;
    positions[pos] = (positions[pos] ?? 0) + 1;
  }
  assert.deepEqual(Object.values(positions), Array(10).fill(2), 'serial positions are not probed evenly');
});

test('either "yes" button is right for a studied word, either "no" for the lure', () => {
  const recognition = drmPlan().at(-1);
  const trials = buildTrials(recognition.design, { rng: seededRandom(5) });
  const studied = trials.find(t => t.values.item.itemType === 'studied');
  const lure = trials.find(t => t.values.item.itemType === 'critical_lure');
  assert.equal(isCorrect(recognition.design, studied, 'think_yes'), true);
  assert.equal(isCorrect(recognition.design, studied, 'sure_yes'), true);
  assert.equal(isCorrect(recognition.design, studied, 'sure_no'), false);
  assert.equal(isCorrect(recognition.design, lure, 'sure_no'), true);
  assert.equal(isCorrect(recognition.design, lure, 'sure_yes'), false);
});

test('a later block can reach the pools the experiment declared at the top', () => {
  // The bug this catches ran the whole distractor block as one empty trial, in silence.
  for (const name of ['practiceDistractor', 'distractor', 'recognition']) {
    const block = drmPlan().find(b => b.stage === name);
    assert.ok(
      buildTrials(block.design, { context: block.context }).length > 1,
      `block "${name}" built no trials, so its pool was out of reach`,
    );
  }
});

test('mock data shows the false memory: the lure is recognised nearly as often as a studied word', () => {
  const rows = generateMockRows(DRM);
  const [studied, lure, foil] = aggregate(DRM.dashboard.charts[0], rows).map(p => p.value);
  assert.ok(lure > foil + 30, `lure ${lure}% is not clearly above foils ${foil}%`);
  assert.ok(lure > studied - 20, `lure ${lure}% is far below studied ${studied}%`);
});

test('mock data fills every block, so no figure is empty', () => {
  const rows = generateMockRows(DRM);
  const stages = new Set(rows.map(r => r.stage));
  for (const name of ['study', 'distractor', 'recall', 'recognition']) {
    assert.ok(stages.has(name), `mock produced no rows for "${name}"`);
  }
  for (const chart of DRM.dashboard.charts) {
    assert.ok(aggregate(chart, rows).length > 0, `chart "${chart.title}" aggregated to nothing`);
  }
});

test('a planned block names the definition entry it came from', () => {
  // `design` is a COPY for a block inside a group — the experiment's pools are merged into
  // it — so anything matching a running block back to the authored definition must use
  // `source`. The design editor compared `design` by identity and silently counted every
  // later block as zero trials the moment that stopped being the same object.
  const def = grouped();
  const plan = planStages(def, seededRandom(12));

  assert.equal(plan[0].source, def, 'the first block is the definition itself');

  const authored = def.stages[0].stages;
  for (const block of plan.slice(1)) {
    assert.ok(
      authored.includes(block.source),
      `block "${block.stage}" does not point back at a stage the definition declares`,
    );
  }
  // And the copy really is a copy, or this whole field would be pointless.
  const inGroup = plan.find(b => b.stage === 'study');
  assert.notEqual(inGroup.design, inGroup.source);
  assert.equal(inGroup.design.trial, inGroup.source.trial, 'the copy is shallow, not a rebuild');
});

test('a block inside a group can reach a pool the experiment declared, through the copy', () => {
  const def = grouped();
  def.stages[0].stages[1].factors = [{ name: 'probe', from: 'lists' }];
  const recall = planStages(def, seededRandom(12)).find(b => b.stage === 'recall');
  assert.equal(buildTrials(recall.design, { context: recall.context }).length, LISTS.length);
});

// ── P. Serial position ────────────────────────────────────────────────────────

const SO = ports.SERIAL_ORDER_PORT;
const soPlan = () => planStages(SO, seededRandom(31));

test('serial order runs study, arithmetic, recall, then a second list and immediate recall', () => {
  assert.deepEqual(
    soPlan().map(b => b.stage),
    ['study1', 'arithmetic', 'recall1', 'study2', 'recall2'],
  );
});

test('each list is twenty words, presented in list order', () => {
  for (const name of ['study1', 'study2']) {
    const block = soPlan().find(b => b.stage === name);
    const trials = buildTrials(block.design, { rng: seededRandom(2) });
    assert.equal(trials.length, 20, `${name} is not twenty words`);
    assert.deepEqual(
      trials.map(t => t.values.item.serialPosition),
      Array.from({ length: 20 }, (_, i) => i + 1),
      `${name} is not in serial order`,
    );
  }
});

test('the two sessions study different words, or a recall could belong to either', () => {
  const wordsOf = name => buildTrials(soPlan().find(b => b.stage === name).design, {})
    .map(t => t.values.item.word);
  const first = new Set(wordsOf('study1'));
  assert.ok(wordsOf('study2').every(w => !first.has(w)));
});

test('a word is shown for 2000ms, after a 500ms fixation and before a 500ms blank', () => {
  const [fixation, word, blank] = soPlan()[0].design.trial.phases;
  assert.equal(fixation.durationMs, 500);
  assert.equal(word.durationMs, 2000);
  assert.equal(blank.durationMs, 500);
  assert.equal(soPlan()[0].design.trial.response.kind, 'none');
});

test('only the first session has a filled delay, and it lasts two and a half minutes', () => {
  const timed = soPlan().filter(b => b.design.endsAfterMs);
  assert.equal(timed.length, 1);
  assert.equal(timed[0].stage, 'arithmetic');
  assert.equal(timed[0].design.endsAfterMs, 150_000);
});

test('the arithmetic offers far more problems than the delay allows', () => {
  const block = soPlan().find(b => b.stage === 'arithmetic');
  const built = buildTrials(block.design, { rng: seededRandom(3) });
  assert.ok(built.length > 150, `only ${built.length} problems for a 150s delay`);
  // Typed, and marked right against the problem's own answer.
  assert.equal(block.design.trial.response.kind, 'number');
  const trial = built[0];
  assert.equal(isCorrect(block.design, trial, String(trial.values.sum.answer)), true);
  assert.equal(isCorrect(block.design, trial, String(trial.values.sum.answer + 1)), false);
});

test('recall is two minutes and is scored against the list that session studied', () => {
  for (const [name, study] of [['recall1', 'study1'], ['recall2', 'study2']]) {
    const block = soPlan().find(b => b.stage === name);
    assert.equal(block.design.trial.phases[0].timeoutMs, 120_000);
    const trial = buildTrials(block.design, {})[0];
    const studied = buildTrials(soPlan().find(b => b.stage === study).design, {})
      .map(t => t.values.item.word);
    const rows = expandRecall(block.design, trial, studied[0]);
    assert.equal(rows.length, 20);
    assert.equal(rows.find(r => r.payload.word === studied[0]).response, 'recalled');
  }
});

test('every studied word knows which third of the list it is in', () => {
  const words = buildTrials(soPlan()[0].design, {}).map(t => t.values.item);
  const regionAt = pos => words.find(w => w.serialPosition === pos).region;
  assert.equal(regionAt(1), 'primacy');
  assert.equal(regionAt(7), 'primacy');
  assert.equal(regionAt(8), 'middle');
  assert.equal(regionAt(13), 'middle');
  assert.equal(regionAt(14), 'recency');
  assert.equal(regionAt(20), 'recency');
});

test('mock data shows the serial position curve: the ends beat the middle', () => {
  const rows = generateMockRows(SO);
  const byRegion = Object.fromEntries(
    aggregate(SO.dashboard.charts[2], rows).map(p => [p.group, p.recall1]),
  );
  const primacy = byRegion['Primacy (1–7)'];
  const middle = byRegion['Middle (8–13)'];
  const recency = byRegion['Recency (14–20)'];
  assert.ok(primacy > middle + 10, `primacy ${primacy} vs middle ${middle}`);
  assert.ok(recency > middle + 10, `recency ${recency} vs middle ${middle}`);
});

test('a chart split by block names only the blocks it draws', () => {
  // All five block names used to be offered as series on a chart filtered to two of them,
  // so the legend advertised three series that were empty everywhere.
  const rows = generateMockRows(SO);
  assert.deepEqual(seriesNames(SO.dashboard.charts[2], rows), ['recall1', 'recall2']);
});

test('every ported experiment is registered where the runtime looks for it', () => {
  // Twice now a port was added to PORTS, given tests, and switched on the homepage, while
  // never reaching the registry's BUILT_IN — so /run/<slug> answered "no experiment named
  // <slug>". Nothing offline reads the registry, so only a browser test caught it, and only
  // by accident. This is the cheap version of that check.
  const registry = readFileSync(join(process.cwd(), 'lib', 'experiment-runtime', 'registry.ts'), 'utf8');
  const builtIn = registry.split('const BUILT_IN')[1]?.split('];')[0] ?? '';

  for (const port of ports.PORTS) {
    const name = Object.entries(ports).find(([, v]) => v === port)?.[0];
    assert.ok(
      // Split into identifiers rather than matching a pattern: a word boundary written in a
      // template literal is one lost backslash away from being a backspace character, which
      // matches nothing and makes this test fail on a registry that is perfectly correct.
      builtIn.split(/[^A-Za-z0-9_]+/).includes(name),
      `${name} ("${port.slug}") is in PORTS but not in the registry's BUILT_IN, so /run/${port.slug} would answer "no experiment named ${port.slug}"`,
    );
  }
});

// ── Q. Serial reaction time ───────────────────────────────────────────────────

const SRT = ports.SRT_PORT;
const srtPlan = seed => planStages(SRT, seededRandom(seed));
const srtBlocks = plan => plan.filter(b => /^block\d$/.test(b.stage));

test('SRT runs six blocks, then awareness, priming and the generation test', () => {
  assert.deepEqual(
    srtPlan(5).map(b => b.stage),
    ['block1', 'block2', 'block3', 'block4', 'block5', 'block6',
      'awareness', 'generationPrime', 'generation'],
  );
});

test('each block is the twelve-item sequence nine times over — 648 trials in all', () => {
  const plan = srtPlan(5);
  let total = 0;
  for (const block of srtBlocks(plan)) {
    const trials = buildTrials(block.design, { context: block.context });
    assert.equal(trials.length, 108, `${block.stage} is not 108 trials`);
    total += trials.length;
  }
  assert.equal(total, 648);
});

test('a block presents its sequence in order, repeating every twelve trials', () => {
  const block = srtBlocks(srtPlan(5))[0];
  const locations = buildTrials(block.design, { context: block.context })
    .map(t => t.values.item.location);
  const firstPass = locations.slice(0, 12);
  for (let pass = 1; pass < 9; pass++) {
    assert.deepEqual(locations.slice(pass * 12, pass * 12 + 12), firstPass, `pass ${pass + 1} differs`);
  }
});

test('block five is a different sequence, and the others are the learned one', () => {
  const plan = srtPlan(5);
  for (const block of srtBlocks(plan)) {
    const trials = buildTrials(block.design, { context: block.context });
    const expected = block.stage === 'block5' ? 'interference' : 'main';
    assert.ok(
      trials.every(t => t.values.item.sequenceType === expected),
      `${block.stage} should be the ${expected} sequence`,
    );
  }
  const seqOf = name => {
    const b = plan.find(x => x.stage === name);
    return buildTrials(b.design, { context: b.context })
      .slice(0, 12).map(t => t.values.item.location).join();
  };
  assert.notEqual(seqOf('block5'), seqOf('block4'));
});

test('a participant is assigned one sequence and keeps it for the whole run', () => {
  const plan = srtPlan(5);
  const labels = new Set(plan.map(b => b.context.group && b.context.group.label));
  assert.equal(labels.size, 1, 'the assigned group changed partway through the run');
  assert.ok(['A', 'B'].includes([...labels][0]));
});

test('the class is split between the two sequences, not all given one', () => {
  const labels = new Set(
    Array.from({ length: 12 }, (_, i) => planStages(SRT, seededRandom(i + 1))[0].context.group.label),
  );
  assert.deepEqual([...labels].sort(), ['A', 'B']);
});

test('whoever learned A meets B in block five, and the other way round', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const plan = srtPlan(seed);
    const take = name => {
      const b = plan.find(x => x.stage === name);
      return buildTrials(b.design, { context: b.context })
        .slice(0, 12).map(t => t.values.item.location).join();
    };
    assert.notEqual(take('block5'), take('block1'), `seed ${seed} saw one sequence throughout`);
  }
});

test('the dot is drawn in the box that answers the trial, and nowhere else', () => {
  const block = srtBlocks(srtPlan(5))[0];
  const places = { 4: 'top', 2: 'left', 3: 'right', 1: 'bottom' };
  for (const trial of buildTrials(block.design, { context: block.context }).slice(0, 20)) {
    const lit = Object.values(places).filter(at => trial.values[`dot_${at}`] !== 'transparent');
    assert.deepEqual(lit, [places[trial.values.item.location]],
      `trial at location ${trial.values.item.location} lit ${lit.join(', ')}`);
  }
});

test('pressing the box the dot is in is correct; any other box is not', () => {
  const block = srtBlocks(srtPlan(5))[0];
  const trial = buildTrials(block.design, { context: block.context })[0];
  assert.equal(isCorrect(block.design, trial, String(trial.values.item.location)), true);
  const other = [1, 2, 3, 4].find(l => l !== trial.values.item.location);
  assert.equal(isCorrect(block.design, trial, String(other)), false);
});

test('a trial times out after three seconds, with no gap before the next', () => {
  const design = srtBlocks(srtPlan(5))[0].design;
  assert.equal(design.trial.phases[0].timeoutMs, 3000);
  assert.equal(design.trial.itiMs, 0);
});

test('the generation test asks for all twelve positions, primed with the last two', () => {
  const plan = srtPlan(5);
  const prime = plan.find(b => b.stage === 'generationPrime');
  const generation = plan.find(b => b.stage === 'generation');

  assert.equal(buildTrials(prime.design, { context: prime.context }).length, 2);
  assert.equal(prime.design.trial.response.kind, 'none');

  const probes = buildTrials(generation.design, { context: generation.context });
  assert.equal(probes.length, 12);
  assert.deepEqual(
    probes.map(t => t.values.item.sequencePosition),
    Array.from({ length: 12 }, (_, i) => i + 1),
  );
  assert.equal(new Set(probes.map(t => t.values.item.answer)).size, 4);
});

test('the awareness question is asked before the sequence is ever mentioned', () => {
  const stages = srtPlan(5).map(b => b.stage);
  assert.ok(stages.indexOf('awareness') < stages.indexOf('generationPrime'));
  assert.equal(srtPlan(5).find(b => b.stage === 'awareness').design.trial.correct.kind, 'none');
});

test('mock data shows learning across blocks and the jump when the sequence changes', () => {
  const rows = generateMockRows(SRT);
  const byBlock = Object.fromEntries(
    aggregate(SRT.dashboard.charts[0], rows).map(p => [String(p.group), p.value]),
  );
  assert.ok(byBlock['4'] < byBlock['1'], `block 4 (${byBlock['4']}) is not faster than block 1 (${byBlock['1']})`);
  assert.ok(byBlock['5'] > byBlock['4'] + 50, `no jump at block 5: ${byBlock['4']} to ${byBlock['5']}`);
  assert.ok(byBlock['6'] < byBlock['5'], 'block 6 did not recover');
});

test('the awareness pie counts answers rather than averaging them', () => {
  const pie = SRT.dashboard.charts.find(c => c.kind === 'pie');
  assert.equal(pie.measure, 'count');
  const points = aggregate(pie, generateMockRows(SRT));
  assert.ok(points.length > 0);
  assert.ok(points.every(p => Number.isFinite(p.value)));
});

test('a pie that averages instead of counting is refused', () => {
  const def = design({
    dashboard: { charts: [{ title: 'c', kind: 'pie', groupBy: 'a', measure: 'meanRt' }] },
  });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /no whole to divide/.test(m)), messages.join(' | '));
});

test('a chart kind the renderer does not know is refused, not drawn as a bar', () => {
  const def = design({
    dashboard: { charts: [{ title: 'c', kind: 'donut', groupBy: 'a', measure: 'count' }] },
  });
  assert.ok(validate(def).some(i => i.severity === 'error' && /"kind"/.test(i.message)));
});

test('assigning from a pool that does not exist is refused', () => {
  const def = design({ assign: { pool: 'nope', as: 'group' } });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /does not have/.test(m)), messages.join(' | '));
});

test('an assignment that collides with a factor name is refused', () => {
  const def = design({ pools: { g: [{ x: 1 }, { x: 2 }] }, assign: { pool: 'g', as: 'a' } });
  const messages = validate(def).filter(i => i.severity === 'error').map(i => i.message);
  assert.ok(messages.some(m => /silently overwrite/.test(m)), messages.join(' | '));
});

test('a one-item assignment pool says it is not a between-subject manipulation', () => {
  const def = design({ pools: { g: [{ x: 1 }] }, assign: { pool: 'g', as: 'group' } });
  const messages = validate(def).map(i => i.message);
  assert.ok(messages.some(m => /not a between-subject manipulation/.test(m)), messages.join(' | '));
});

// ── R. Composite face ─────────────────────────────────────────────────────────

const CF = ports.COMPOSITE_FACE_PORT;
const cfTrials = seed => buildTrials(CF, { rng: seededRandom(seed) });

test('forty trials: twenty aligned, ten of each misalignment', () => {
  const counts = {};
  for (const t of cfTrials(9)) {
    counts[t.values.item.condition] = (counts[t.values.item.condition] ?? 0) + 1;
  }
  assert.deepEqual(counts, { aligned: 20, 'small-misaligned': 10, 'large-misaligned': 10 });
});

test('each condition is split evenly between same and different', () => {
  const counts = {};
  for (const t of cfTrials(9)) {
    const key = `${t.values.item.condition}/${t.values.item.answer}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  assert.deepEqual(counts, {
    'aligned/same': 10, 'aligned/different': 10,
    'small-misaligned/same': 5, 'small-misaligned/different': 5,
    'large-misaligned/same': 5, 'large-misaligned/different': 5,
  });
});

test('a same trial shows the studied face on top; a different trial never does', () => {
  for (const t of cfTrials(9)) {
    const { study, top, bottom, answer } = t.values.item;
    if (answer === 'same') assert.equal(top, study, 'a same trial did not show the studied face');
    else assert.notEqual(top, study, 'a different trial showed the studied face on top');
    // The bottom half is always someone else, or there is no composite to see past.
    assert.notEqual(bottom, top, 'both halves are the same person');
    assert.notEqual(bottom, study, 'the bottom half is the studied face');
  }
});

test('only the aligned condition has its halves flush; the others are slid', () => {
  const offsets = {};
  for (const t of cfTrials(9)) offsets[t.values.item.condition] = t.values.item.offset;
  assert.equal(offsets.aligned, 0);
  assert.ok(offsets['small-misaligned'] > 0);
  assert.ok(offsets['large-misaligned'] > offsets['small-misaligned'],
    'the large misalignment is not larger than the small one');
});

test('the composite is cut at the nose and stays the size of the studied face', () => {
  const test = CF.trial.phases.find(p => p.name === 'test');
  assert.equal(test.display.kind, 'composite');
  assert.equal(test.display.cut, 0.55);
  const study = CF.trial.phases.find(p => p.name === 'study');
  assert.equal(test.display.size, study.display.size);
});

test('the face is shown for 800ms, after a 500ms fixation and before a 500ms blank', () => {
  const at = name => CF.trial.phases.find(p => p.name === name);
  assert.equal(at('fixation').durationMs, 500);
  assert.equal(at('study').durationMs, 800);
  assert.equal(at('blank').durationMs, 500);
  assert.equal(CF.trial.itiMs, 300);
  // The judgement waits; nothing else on the trial does.
  assert.equal(at('test').awaitsResponse, true);
});

test('answering with what the trial actually shows is correct', () => {
  const trials = cfTrials(9);
  const same = trials.find(t => t.values.item.answer === 'same');
  const diff = trials.find(t => t.values.item.answer === 'different');
  assert.equal(isCorrect(CF, same, 'same'), true);
  assert.equal(isCorrect(CF, same, 'different'), false);
  assert.equal(isCorrect(CF, diff, 'different'), true);
});

test('two participants do not see the same forty faces', () => {
  const facesFor = seed => cfTrials(seed).map(t => t.values.item.study).join();
  assert.notEqual(facesFor(1), facesFor(2));
});

test('practice is six trials from faces the main experiment never uses', () => {
  const practice = buildTrials(CF, { practice: true, rng: seededRandom(4) });
  assert.equal(practice.length, 6);
  const mainFaces = new Set(cfTrials(9).flatMap(t =>
    [t.values.item.study, t.values.item.top, t.values.item.bottom]));
  for (const t of practice) {
    assert.ok(!mainFaces.has(t.values.item.study),
      `practice previewed ${t.values.item.study}, which the main block also uses`);
  }
});

test('every face a trial names is one the site actually serves', () => {
  const served = new Set(
    readdirSync(join(process.cwd(), 'public', 'faces'))
      .filter(f => f.endsWith('.jpg'))
      .map(f => `/faces/${f}`),
  );
  const all = [...cfTrials(9), ...buildTrials(CF, { practice: true, rng: seededRandom(4) })];
  for (const t of all) {
    for (const key of ['study', 'top', 'bottom']) {
      assert.ok(served.has(t.values.item[key]),
        `${t.values.item[key]} is not in public/faces, so it would 404 in front of a class`);
    }
  }
});

test('mock data shows the composite effect: aligned is the hard condition', () => {
  const rows = generateMockRows(CF);
  const byCondition = Object.fromEntries(
    aggregate(CF.dashboard.charts[0], rows).map(p => [String(p.group), p.value]),
  );
  const aligned = byCondition['Aligned'];
  const large = byCondition['Misaligned (large)'];
  assert.ok(large > aligned + 10, `aligned ${aligned}% is not clearly worse than misaligned ${large}%`);
});

test('no two built-in experiments share a slug', () => {
  // The lookup takes the FIRST match, so a duplicate slug does not error — it silently
  // serves whichever was listed earlier. The visual search port shipped behind its own
  // round-trip exactly that way: fully tested, registered, and never once reached.
  const registry = readFileSync(join(process.cwd(), 'lib', 'experiment-runtime', 'registry.ts'), 'utf8');
  const listed = (registry.split('const BUILT_IN')[1] ?? '').split('];')[0]
    .split(/[^A-Za-z0-9_]+/).filter(Boolean);

  const modules = { ...roundTrips, ...probe, ...templates, ...ports };
  const slugs = new Map();
  for (const name of listed) {
    const def = modules[name];
    if (!def || typeof def !== 'object' || !def.slug) continue;
    const already = slugs.get(def.slug);
    assert.ok(
      !already,
      `${already} and ${name} are both registered as "${def.slug}"; only ${already} would ever be served`,
    );
    slugs.set(def.slug, name);
  }
  assert.ok(slugs.size > 10, `only found ${slugs.size} registered definitions`);
});

// ── S. Visual search ──────────────────────────────────────────────────────────

const VS = ports.VISUAL_SEARCH_PORT;
const vsFirst = seed => planStages(VS, seededRandom(seed))[0];
const vsTrials = seed => {
  const b = vsFirst(seed);
  return buildTrials(b.design, { rng: seededRandom(seed), context: b.context });
};

test('128 trials: four set sizes crossed with four, present and absent, four times over', () => {
  assert.equal(vsTrials(3).length, 128);
});

test('every cell of the design is run equally often', () => {
  const counts = {};
  for (const t of vsTrials(3)) {
    const key = `${t.values.targetSetSize}/${t.values.distractorSetSize}/${t.values.targetPresent}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  assert.equal(Object.keys(counts).length, 32, 'not every cell was built');
  assert.ok(Object.values(counts).every(n => n === 4), `uneven cells: ${JSON.stringify(counts)}`);
});

test('a participant hunts one colour, and the distractors are the other', () => {
  const group = vsFirst(3).context.group;
  assert.ok(['red', 'blue'].includes(group.label));
  assert.notEqual(group.target, group.other);
});

test('the class is split between the two target colours', () => {
  const labels = new Set(
    Array.from({ length: 12 }, (_, i) => vsFirst(i + 1).context.group.label),
  );
  assert.deepEqual([...labels].sort(), ['blue', 'red']);
});

test('a present trial shows one target and one fewer same-colour distractor', () => {
  for (const t of vsTrials(3)) {
    const expected = t.values.targetPresent ? 1 : 0;
    assert.equal(t.values.nTarget, expected,
      `targetPresent ${t.values.targetPresent} produced ${t.values.nTarget} targets`);
    // The same-colour items always add up to the set size, target included.
    assert.equal(t.values.nTarget + t.values.nSameColour, t.values.targetSetSize,
      `set size ${t.values.targetSetSize} does not add up`);
  }
});

test('the array holds three kinds at once, which is what makes it a conjunction search', () => {
  const search = VS.trial.phases.find(p => p.name === 'search');
  assert.equal(search.display.kind, 'array');
  assert.equal(search.display.groups.length, 3);

  const [target, sameColour, sameShape] = search.display.groups;
  assert.equal(target.item.text, 'T');
  assert.equal(sameColour.item.text, 'L');
  assert.equal(sameShape.item.text, 'T');
  // Target colour for the first two, the other colour for the third.
  assert.equal(target.item.color, sameColour.item.color);
  assert.notEqual(target.item.color, sameShape.item.color);
});

test('the target is never rotated, and every distractor can be', () => {
  const [target, sameColour, sameShape] = VS.trial.phases
    .find(p => p.name === 'search').display.groups;
  // A T on its side reads as an L, so rotating the target would make it unfindable.
  assert.equal(target.rotate, undefined);
  assert.deepEqual(sameColour.rotate, [0, 90, 180, 270]);
  assert.deepEqual(sameShape.rotate, [0, 90, 180, 270]);
});

test('answering with what the display holds is correct', () => {
  const trials = vsTrials(3);
  const present = trials.find(t => t.values.targetPresent === true);
  const absent = trials.find(t => t.values.targetPresent === false);
  assert.equal(isCorrect(VS, present, 'present'), true);
  assert.equal(isCorrect(VS, present, 'absent'), false);
  assert.equal(isCorrect(VS, absent, 'absent'), true);
});

test('a search that has not finished in five seconds is recorded and moved on', () => {
  const search = VS.trial.phases.find(p => p.name === 'search');
  assert.equal(search.timeoutMs, 5000);
  assert.equal(VS.trial.itiMs, 500);
});

test('mock data shows search time climbing with the number of items', () => {
  const rows = generateMockRows(VS);
  const bySize = Object.fromEntries(
    aggregate(VS.dashboard.charts[1], rows).map(p => [String(p.group), p.value]),
  );
  assert.ok(bySize['8'] > bySize['1'] + 300, `8 items (${bySize['8']}) is not far slower than 1 (${bySize['1']})`);
  assert.ok(bySize['4'] > bySize['2'], 'the climb is not monotonic');
});

test('mock data shows an absent search costing more than a present one', () => {
  const rows = generateMockRows(VS);
  const present = rows.filter(r => String(r.targetPresent) === 'true' && r.is_correct && r.reaction_time_ms != null);
  const absent = rows.filter(r => String(r.targetPresent) === 'false' && r.is_correct && r.reaction_time_ms != null);
  const mean = xs => xs.reduce((a, b) => a + b.reaction_time_ms, 0) / xs.length;
  assert.ok(mean(absent) > mean(present) + 200,
    `absent ${Math.round(mean(absent))}ms is not clearly slower than present ${Math.round(mean(present))}ms`);
});

// ── T. What a lecturer can edit ───────────────────────────────────────────────
//
// The edit list on /create used to read published rows alone, so the nine ported
// experiments — the ones a class actually runs — could not be opened at all. It now reads
// the homepage catalogue, which means a port becomes editable at the moment its card is
// pointed at /run and nothing has to be remembered separately.

const catalogueSource = readFileSync(join(process.cwd(), 'lib', 'experiments.ts'), 'utf8');

test('every experiment the homepage sends to /run has a definition behind it', () => {
  // The precondition for editing: listEditable pairs each linked slug with a definition,
  // and a slug with neither a published row nor a built-in silently drops out of the list.
  const builtInSource = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'registry.ts'), 'utf8');
  const registered = (builtInSource.split('const BUILT_IN')[1] ?? '').split('];')[0];
  const modules = { ...roundTrips, ...probe, ...templates, ...ports };
  const slugs = new Set(
    registered.split(/[^A-Za-z0-9_]+/)
      .map(name => modules[name]?.slug)
      .filter(Boolean),
  );
  // Published-only experiments are legitimate too; these are the ones shipped as code.
  const published = ['lexicalDecisionPairs'];

  for (const slug of catalogue.RUN_SLUGS) {
    assert.ok(
      slugs.has(slug) || published.includes(slug),
      `the homepage sends students to /run/${slug}, but nothing is registered under that slug`,
    );
  }
});

test('every ported experiment is reachable from the homepage, and so editable', () => {
  for (const port of ports.PORTS) {
    assert.ok(
      catalogue.RUN_SLUGS.includes(port.slug),
      `${port.slug} is ported but its homepage card does not point at /run/${port.slug}, `
      + 'so it cannot be edited',
    );
  }
});

test('the catalogue marks a moved experiment by its href, and nothing else', () => {
  // This is the whole mechanism: `href` starting /run/ IS the record that an experiment has
  // moved. A second list of "which ones are ported" would be a second thing to forget.
  const moved = catalogue.EXPERIMENTS.filter(e => e.href?.startsWith('/run/'));
  assert.equal(moved.length, catalogue.RUN_SLUGS.length);
  for (const exp of moved) {
    assert.equal(exp.href, `/run/${exp.href.slice('/run/'.length)}`);
  }
  // And an experiment without one is still a hand-built page, not a broken definition.
  for (const exp of catalogue.EXPERIMENTS) {
    if (!exp.href) continue;
    assert.ok(exp.href.startsWith('/run/'), `"${exp.id}" has an href that is not a /run link`);
  }
});

test('the homepage no longer keeps its own copy of the catalogue', () => {
  // Two copies is how an experiment ends up runnable but not editable. If the list ever
  // moves back into the page, this fails rather than the edit list quietly going stale.
  const homepageSource = readFileSync(join(process.cwd(), 'app', 'page.tsx'), 'utf8');
  assert.ok(
    /from '@\/lib\/experiments'/.test(homepageSource),
    'app/page.tsx does not import the shared catalogue',
  );
  assert.ok(
    !/const EXPERIMENTS\s*:/.test(homepageSource),
    'app/page.tsx declares its own EXPERIMENTS list again',
  );
});

test('the edit list is exactly what the homepage links, and nothing else', () => {
  // The invariant, not a fixed list: an experiment a class can reach is one a lecturer can
  // correct, and an experiment nobody can reach is not worth an afternoon of refining. Both
  // sides of that used to be a hardcoded catalogue; now both grow with what is published,
  // and they have to grow together or one of them is lying.
  const rows = [
    { slug: 'lexicalDecisionPairs', title: 'Lexical decision', category: 'language', revision: 5 },
    // Published from the deployed site, so in neither source file.
    { slug: 'wmLoadAssociation', title: 'WM load', category: 'MEMORY', revision: 2 },
    // Retired: reachable at its URL, but off both lists on purpose.
    { slug: 'boubaKikiDemo', title: 'Bouba/Kiki demo', category: 'perception', revision: 1 },
    { slug: 'kanizsaWordPrime', title: 'Kanizsa prime', category: 'perception', revision: 1 },
  ];

  const listed = editableFrom(rows).map(e => e.slug);
  const onHomepage = catalogue.catalogue(rows).categories.flatMap(c => c.ids);

  assert.deepEqual([...listed].sort(), [...onHomepage].sort(),
    'the edit list and the homepage no longer agree on which experiments exist');
  assert.ok(listed.includes('wmLoadAssociation'),
    'an experiment published from the live site cannot be edited afterwards');
  for (const orphan of ['boubaKikiDemo', 'kanizsaWordPrime']) {
    assert.ok(!listed.includes(orphan), `${orphan} is retired but is offered for editing`);
  }
  // The curated ones keep their order at the front, which is the order a lecturer knows.
  assert.deepEqual(listed.slice(0, catalogue.RUN_SLUGS.length), [...catalogue.RUN_SLUGS]);
});

test('a published row supersedes the built-in it was refined from', () => {
  // Which copy the Edit button opens is the difference between changing what students run
  // and changing a starting point that has already been overridden.
  const [ported] = catalogue.RUN_SLUGS;
  const bare = editableFrom([]).find(e => e.slug === ported);
  assert.equal(bare.builtIn, true, 'a port with no row should be marked as built in');
  assert.equal(bare.revision, undefined);

  const edited = editableFrom([
    { slug: ported, title: 'Refined', category: 'memory', revision: 3 },
  ]).find(e => e.slug === ported);
  assert.equal(edited.builtIn, false, 'a port with a published row is no longer the built-in');
  assert.equal(edited.revision, 3);
  assert.equal(edited.title, 'Refined', 'the list shows the built-in title over the published one');
});

test('an unreachable database still lists every experiment that ships as code', () => {
  // listPublished throwing is caught, not propagated, so a paused Supabase project degrades
  // the list rather than emptying it. What drops out is only what exists solely as a row —
  // and that one could not be opened with the database down anyway, so listing it would
  // offer an Edit button that cannot work.
  const listed = editableFrom([]).map(e => e.slug);
  for (const port of ports.PORTS) {
    assert.ok(listed.includes(port.slug), `${port.slug} ships as code but vanished with the database`);
  }
  assert.ok(
    !listed.includes('lexicalDecisionPairs'),
    'a published-only experiment cannot be listed when its row is unreachable',
  );
});

test('the create page reads the editable list, not the published rows', () => {
  const createSource = readFileSync(join(process.cwd(), 'app', 'create', 'page.tsx'), 'utf8');
  assert.ok(/listEditable\(\)/.test(createSource), 'the edit list is not built from listEditable');
  assert.ok(
    !/listPublished\(\)/.test(createSource),
    'the create page still lists published rows, so ported experiments would be missing',
  );
  // And it opens the LIVE copy, which for a port is the built-in rather than a row.
  assert.ok(/loadLive\(/.test(createSource), 'editing does not load the live definition');
});

test('a ported experiment can be opened for editing before it has ever been published', () => {
  // The bug this guards: loadDefinition reads the database, so a built-in with no row
  // answered null and the Edit button reported the experiment as unpublished.
  const registrySource = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'registry.ts'), 'utf8');
  const loadLive = registrySource.split('export async function loadLive')[1] ?? '';
  assert.ok(
    /BUILT_IN\.find/.test(loadLive),
    'loadLive does not fall back to the built-in, so a port could not be edited',
  );
});

test('every experiment on the homepage runs on the definition runtime', () => {
  // The migration is finished: every card points at /run. This used to assert the opposite —
  // that SOME were still hand-built — which was the right check while any were.
  //
  // What it guards now is a regression: a card pointed back at a hand-built page would take
  // an experiment out of the edit list and split its results across two tables.
  const stillHandBuilt = catalogue.EXPERIMENTS.filter(e => !e.href).map(e => e.id);
  assert.deepEqual(stillHandBuilt, [],
    `${stillHandBuilt.join(', ')} no longer point at /run`);
});

test('the catalogue is a plain data module with no page imports', () => {
  // It is read by the homepage AND by /create; pulling a page into it would make the edit
  // list depend on the homepage rendering.
  assert.ok(!/from '@\/app\//.test(catalogueSource), 'the catalogue imports from a page');
  assert.ok(/export const RUN_SLUGS/.test(catalogueSource));
});

// ── U. What a participant is told before they answer anything ─────────────────
//
// The blind spot every other test in this file shares: they all begin by responding to a
// trial, so nothing here can see the screen a participant reads FIRST. visualSearch shipped
// without ever saying which colour to hunt for, and 472 green tests said nothing — it was
// found by running it. A sweep of all nine ports against their original landing pages then
// turned up three more, which these tests pin.

/** The instruction lines of a hand-built landing page, both languages, as authored. */
function landingLines(slug) {
  const source = readFileSync(join(process.cwd(), 'app', slug, 'page.tsx'), 'utf8');
  const lines = [];
  for (const block of source.matchAll(/(?:inst|steps|instructions):\s*\[([\s\S]*?)\]/g)) {
    for (const quoted of block[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)) {
      lines.push(quoted[1].replace(/\\'/g, "'"));
    }
  }
  assert.ok(lines.length > 0, `found no instruction lines in app/${slug}/page.tsx`);
  return lines;
}

const portBySlug = slug => ports.PORTS.find(p => p.slug === slug);

test('the composite face task tells participants exactly what it always told them', () => {
  // Not a style point. The composite effect IS the failure to ignore the irrelevant half,
  // so an added "ignore the bottom half entirely" — which this port briefly had, and the
  // original never said anywhere — changes the manipulation rather than clarifying it, and
  // results collected under it would not be comparable with the rows already in the table.
  const def = portBySlug('CompositeFace');
  const both = `${def.instructions.en}\n${def.instructions.he}`;
  for (const line of landingLines('CompositeFace')) {
    assert.ok(both.includes(line), `the original says "${line}" and the port no longer does`);
  }
  assert.ok(
    !/ignore the bottom half|התעלמ/i.test(both),
    'the port tells participants to ignore the bottom half; the original never did',
  );
});

test('the serial position task still forbids writing the words down', () => {
  // The one experimental control on that page, and the port dropped it. The serial-position
  // curve is the entire result: a participant who jots words during presentation produces
  // one that measures nothing, and nothing downstream can tell that they did.
  const def = portBySlug('serialOrder');
  assert.match(def.instructions.en, /do not write anything down/i);
  assert.match(def.instructions.he, /אל תרשמ/);
});

test('every port that promises a length promises one it can keep', () => {
  // /run's landing screen renders `instructions` and nothing else — there is no automatic
  // trial count — so a length the hand-built page promised is gone unless it is written
  // into the definition. Where one IS written, it has to match what the design builds, or
  // the page is lying in the other direction.
  const rng = seededRandom(7);
  for (const def of ports.PORTS) {
    const stated = def.instructions.en.match(/(\d+)\s+practice\s*\+\s*(\d+)\s+trials/i);
    if (!stated) continue;
    const plan = planStages(def, rng);
    const main = plan.reduce((n, b) => n + buildTrials(b.design, { rng, context: b.context }).length, 0);
    const practice = buildTrials(plan[0].design, { practice: true, rng, context: plan[0].context }).length;
    assert.equal(Number(stated[2]), main, `${def.slug} promises ${stated[2]} trials and builds ${main}`);
    assert.equal(Number(stated[1]), practice,
      `${def.slug} promises ${stated[1]} practice trials and builds ${practice}`);
  }
});

test('the long ports say how long they are', () => {
  // Anything past a few minutes has to warn people, or they quit in the middle and the row
  // is unusable. visualSearch is 128 trials and said nothing at all.
  for (const slug of ['visualSearch', 'posnerCueing', 'stroop', 'wordSuperiority']) {
    const def = portBySlug(slug);
    assert.match(def.instructions.en, /\d+\s+trials/i, `${slug} never says how many trials it is`);
    assert.match(def.instructions.he, /ניסיונות|ניסויים/, `${slug} never says its length in Hebrew`);
  }
});

// ── V. Mental representation ──────────────────────────────────────────────────
//
// Two experiments in one session, both claiming that a mental image keeps the properties of
// the thing it depicts: scanning time rises with distance on a map that is no longer on
// screen, rotation time rises with the angle between two figures. Both findings are a SLOPE
// rather than a difference between conditions, which is why this is the port that taught the
// runtime to report a correlation, and why it needed a practice block that is not the first.

const MENTAL_REP = ports.PORTS.find(p => p.slug === 'mentalRep');
const mrPlan = () => planStages(MENTAL_REP, seededRandom(11));
const mrBlock = name => mrPlan().find(b => b.stage === name);

test('mentalRep runs the map, then 21 scans, then 40 rotations', () => {
  const rng = seededRandom(11);
  const plan = planStages(MENTAL_REP, rng);
  assert.deepEqual(plan.map(b => b.stage), ['mapStudy', 'scanning', 'rotation']);

  const counts = plan.map(b => buildTrials(b.design, { rng, context: b.context }).length);
  assert.deepEqual(counts, [1, 21, 40], 'the original studies one map, scans 21 pairs, rotates 40');
});

test('the map is studied for thirty seconds and asks for nothing', () => {
  // The whole scanning result rests on the map being in memory rather than on screen. A
  // study phase that ended early, or that took a keypress, would be measuring perception.
  const [phase] = MENTAL_REP.trial.phases;
  assert.equal(phase.durationMs, 30000);
  assert.equal(MENTAL_REP.trial.response.kind, 'none');
  assert.ok(!phase.awaitsResponse, 'the study phase must not wait for a response');
});

test('rotation practises before its own trials, though it is the second half', () => {
  // The capability this port added. Before it, `practice` on a stage typechecked, validated
  // and was silently never run: only the definition's first block was ever practised, so a
  // participant met the rotation task cold after the whole of a different task.
  const rotation = mrBlock('rotation');
  assert.ok(rotation.design.practice, 'the rotation block declares no practice');
  assert.equal(rotation.design.practice.count, 5);
  assert.equal(rotation.design.practice.feedback, true);

  const rng = seededRandom(3);
  const practice = buildTrials(rotation.design, { practice: true, rng, context: rotation.context });
  assert.equal(practice.length, 5, 'the original gives five practice trials with feedback');
});

test('a later block that practises is actually taken through the practice', () => {
  // The definition half of the above is worth nothing if the page ignores it, which is
  // exactly what it did. Both routes into a block have to practise: the one through the
  // intro screen, and the one that skips the intro because autoAdvanceMs is zero.
  const source = readFileSync(join(process.cwd(), 'app', 'run', '[slug]', 'page.tsx'), 'utf8');
  assert.ok(/'stagePractice'/.test(source), 'the run page has no stage-practice step');
  const routes = source.match(/design\.practice \? 'stagePractice' : 'stageRun'/g) ?? [];
  assert.equal(routes.length, 2,
    'both ways into a block — through the intro and straight past it — must practise first');
});

test('rotation samples five pairs from each angle and answer', () => {
  const rotation = mrBlock('rotation');
  const trials = buildTrials(rotation.design, { rng: seededRandom(5), context: rotation.context });

  for (const angle of [0, 60, 120, 180]) {
    for (const answer of ['same', 'different']) {
      const n = trials.filter(t => t.values.pair.angle === angle && t.values.pair.answer === answer).length;
      assert.equal(n, 5, `expected 5 trials at ${angle} degrees answered "${answer}", found ${n}`);
    }
  }
});

test('a "different" pair is the mirror of the same figure, not another figure', () => {
  // What makes the task a rotation task. Two DIFFERENT objects can be told apart by their
  // shape without rotating anything; a mirror image cannot, so the only way to decide is to
  // turn it — which is the whole reason time rises with angle.
  const rotation = mrBlock('rotation');
  const trials = buildTrials(rotation.design, { rng: seededRandom(9), context: rotation.context });

  for (const trial of trials) {
    const { left, right, answer, figure } = trial.values.pair;
    assert.ok(left.includes(figure) && right.includes(figure),
      `a ${answer} trial pairs ${left} with ${right}, which are not the same figure`);
    assert.equal(right.endsWith('_m.svg'), answer === 'different',
      `a "${answer}" trial should ${answer === 'different' ? '' : 'not '}mirror the right figure`);
    assert.ok(!left.endsWith('_m.svg'), 'the left figure is never the mirrored one');
  }
});

test('every figure a rotation trial names exists on disk', () => {
  // The figures are files now, not a React component drawing cubes. A path that is right in
  // the pool and absent from public/ is a blank square in the middle of the experiment.
  const rotation = mrBlock('rotation');
  const trials = buildTrials(rotation.design, { rng: seededRandom(21), context: rotation.context });
  for (const trial of trials) {
    for (const src of [trial.values.pair.left, trial.values.pair.right]) {
      assert.ok(existsSync(join(process.cwd(), 'public', src.replace(/^\//, ''))), `${src} does not exist`);
    }
  }
});

test('no rotation figure is cut off by its own frame', () => {
  // The figures were drawn with the origin a sixth of the way below the middle of a 200x200
  // box, so the lower cubes of most of them fell outside it and were clipped — 54 of the 64,
  // by up to 26px. A figure with a corner sliced off is a different figure, and "is this the
  // same shape rotated?" is the entire question being asked.
  //
  // They also all share one frame. A figure drawn to fit its own extent would be drawn at
  // its own scale, and two drawings of one shape at two sizes is a different question again.
  const dir = join(process.cwd(), 'public', 'mental-rep');
  const files = readdirSync(dir).filter(f => f.startsWith('figure_') && f.endsWith('.svg'));
  assert.equal(files.length, 64, `expected 64 figures, found ${files.length}`);

  const frames = new Set();
  for (const file of files) {
    const svg = readFileSync(join(dir, file), 'utf8');
    const box = /viewBox="([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)"/.exec(svg);
    assert.ok(box, `${file} has no viewBox`);
    frames.add(box[0]);

    // The polygon coordinates are compared against the frame directly, so there must be
    // nothing between them moving the drawing around — otherwise this checks arithmetic
    // that is not the arithmetic the browser does.
    assert.ok(!/transform=/.test(svg), `${file} moves its drawing, so these coordinates are not where it lands`);

    const [x0, y0, w, h] = box.slice(1).map(Number);
    for (const points of svg.matchAll(/points="([^"]+)"/g)) {
      for (const point of points[1].trim().split(/\s+/)) {
        const [x, y] = point.split(',').map(Number);
        // Half a pixel in from each edge, because half the 1px stroke sits outside the
        // polygon and is ink like any other.
        assert.ok(x >= x0 + 0.5 && x <= x0 + w - 0.5 && y >= y0 + 0.5 && y <= y0 + h - 0.5,
          `${file} draws at ${x},${y}, outside its frame ${box[0]}`);
      }
    }
  }

  assert.equal(frames.size, 1, `the figures are drawn at ${frames.size} different scales`);
});

test('scanning takes seven pairs from each distance band', () => {
  const scanning = mrBlock('scanning');
  const trials = buildTrials(scanning.design, { rng: seededRandom(7), context: scanning.context });

  for (const band of ['short', 'medium', 'long']) {
    const n = trials.filter(t => t.values.pair.band === band).length;
    assert.equal(n, 7, `expected 7 ${band} scans, found ${n}`);
  }

  // And the bands are genuinely ordered, or "distance" would not be the manipulation.
  const mean = band => {
    const d = trials.filter(t => t.values.pair.band === band).map(t => t.values.pair.distance);
    return d.reduce((a, b) => a + b, 0) / d.length;
  };
  assert.ok(mean('short') < mean('medium'), 'short scans are not shorter than medium ones');
  assert.ok(mean('medium') < mean('long'), 'medium scans are not shorter than long ones');
});

test('a scan trial names both landmarks before the clock starts', () => {
  // The original shows "starting at X, scan to Y" for 1.5s and only then starts timing. Time
  // the reading of two words into the measure and short scans gain a fixed cost that long
  // ones also have — which flattens the very slope the experiment is looking for.
  const scanning = mrBlock('scanning');
  const phases = scanning.design.trial.phases;
  const ready = phases.find(p => p.name === 'ready');
  const scan = phases.find(p => p.name === 'scan');

  assert.ok(ready, 'there is no naming phase before the scan');
  assert.equal(ready.durationMs, 1500);
  assert.ok(!ready.startsClock, 'the clock must not start while the pair is being read');
  assert.ok(scan.startsClock && scan.awaitsResponse);
});

test('scanning is not scored, because there is no right answer', () => {
  // Pressing space when you "arrive" cannot be correct or incorrect. Scoring it would put a
  // fabricated accuracy on the dashboard and, worse, let `correctOnly` silently drop trials.
  const scanning = mrBlock('scanning');
  assert.equal(scanning.design.trial.correct.kind, 'none');
  assert.equal(scanning.design.trial.response.options.length, 1);
  assert.equal(scanning.design.trial.response.options[0].key, ' ');
});

// ── W. Correlation as a measure ───────────────────────────────────────────────
//
// "RT rises with X" is one of the most common claims in the field, and the number that
// states it is an r, which no group mean can express.

test('pearson matches a correlation worked by hand', () => {
  // A perfect positive relationship, a perfect negative one, and a real one.
  assert.equal(pearson([{ x: 1, y: 2 }, { x: 2, y: 4 }, { x: 3, y: 6 }]), 1);
  assert.equal(pearson([{ x: 1, y: 6 }, { x: 2, y: 4 }, { x: 3, y: 2 }]), -1);
  const r = pearson([{ x: 0, y: 500 }, { x: 60, y: 620 }, { x: 120, y: 700 }, { x: 180, y: 900 }]);
  assert.ok(r > 0.97 && r < 0.99, `expected about .98, got ${r}`);
});

test('an unmeasurable correlation is absent, not zero', () => {
  // Zero reads as "no relationship". For someone who pressed at one speed all through, or
  // saw one value of x, the truth is "not measurable from this person" — and averaging a
  // zero in would drag everyone else's real correlation towards nothing.
  assert.equal(pearson([{ x: 1, y: 2 }, { x: 2, y: 4 }]), null, 'two points is not a correlation');
  assert.equal(pearson([{ x: 5, y: 1 }, { x: 5, y: 2 }, { x: 5, y: 3 }]), null, 'no spread in x');
  assert.equal(pearson([{ x: 1, y: 7 }, { x: 2, y: 7 }, { x: 3, y: 7 }]), null, 'no spread in y');
});

test('a correlation is computed per participant, then averaged', () => {
  // The reason it must be: one uniformly slow participant sits above everyone else at EVERY
  // value of x, so pooling the class would read their slowness as a relationship. Here two
  // people each have a perfect within-person correlation; pooled, the cloud is a mess.
  const row = (participant, angle, rt) => ({
    participant_name: participant, pair_angle: angle, reaction_time_ms: rt, is_correct: true,
  });
  const rows = [
    row('fast', 0, 400), row('fast', 60, 500), row('fast', 120, 600), row('fast', 180, 700),
    row('slow', 0, 1400), row('slow', 60, 1500), row('slow', 120, 1600), row('slow', 180, 1700),
  ];
  const stat = { label: 'angle', measure: 'correlation', against: 'pair.angle' };
  const value = statValue(stat, rows);
  assert.ok(value > 0.999, `each participant is a perfect line, so the mean r should be 1, got ${value}`);
});

test('a correlation card ignores rows from other blocks', () => {
  // mentalRep has two correlations on one dashboard, over two different fields. Without the
  // stage filter each would be computed over the other block's rows as well — where its own
  // field is absent, so the number would quietly be built from whichever trials had it.
  const stats = MENTAL_REP.dashboard.stats.filter(s => s.measure === 'correlation');
  assert.equal(stats.length, 2);
  for (const stat of stats) {
    assert.ok(stat.filter && stat.filter.stage, `"${stat.label}" is not filtered to one block`);
  }
});

test('a correlation against an unstored field is reported, not left blank', () => {
  const broken = {
    ...MENTAL_REP,
    dashboard: {
      ...MENTAL_REP.dashboard,
      stats: [{ label: 'Nonsense', measure: 'correlation', against: 'pair.nothing' }],
    },
  };
  const messages = validate(broken).map(i => i.message).join('\n');
  assert.match(messages, /pair\.nothing/);
});

// ── X. Ensemble perception ────────────────────────────────────────────────────
//
// People report the AVERAGE size of a set they saw for 800ms accurately, while being near
// chance on whether any particular member was in it — and they accept the set's mean, which
// was never shown, almost as readily as an item that was. Everything below protects one of
// the three constructions that comparison depends on.

const SUMMARY_STATS = ports.PORTS.find(p => p.slug === 'summaryStats');
const ssTrials = (seed = 4) => firstBlock(SUMMARY_STATS, seededRandom(seed));

test('summaryStats runs 72 trials, half of each question', () => {
  const trials = ssTrials();
  assert.equal(trials.length, 72);

  const ensemble = trials.filter(t => t.values.display.question === 'ensemble');
  const recognition = trials.filter(t => t.values.display.question === 'recognition');
  assert.equal(ensemble.length, 36, 'the original runs 36 of each question');
  assert.equal(recognition.length, 36);
});

test('the two questions are interleaved, not blocked', () => {
  // The heart of the design. If the question were predictable a participant could encode for
  // it — hold the average, or hold the items — and the comparison between the two abilities
  // would become a comparison between two strategies.
  const kinds = ssTrials().map(t => t.values.display.question);
  const runs = kinds.reduce((acc, k) => (acc[acc.length - 1]?.[0] === k ? acc[acc.length - 1].push(k) : acc.push([k]), acc), []);
  const longest = Math.max(...runs.map(r => r.length));
  assert.ok(longest <= 8, `${longest} trials of the same question in a row is not interleaved`);
  assert.ok(runs.length > 20, 'the two questions barely alternate');
});

test('every set size and both stimuli appear equally often', () => {
  const trials = ssTrials();
  for (const n of [3, 5, 7]) {
    for (const type of ['circles', 'line-lengths']) {
      const cell = trials.filter(t => t.values.display.n === n && t.values.display.type === type);
      assert.equal(cell.length, 12, `expected 12 trials at ${type} x ${n}, found ${cell.length}`);
    }
  }
});

test('the three probe kinds are equally represented', () => {
  // The finding is a comparison ACROSS these three, so an imbalance is a thumb on the scale.
  const recognition = ssTrials().filter(t => t.values.display.question === 'recognition');
  for (const probe of ['target', 'foilMean', 'foilNonMean']) {
    const n = recognition.filter(t => t.values.display.probeType === probe).length;
    assert.equal(n, 12, `expected 12 ${probe} probes, found ${n}`);
  }
});

test('the mean of a set is never one of its own members', () => {
  // The constraint the whole paradigm rests on. If the rounded mean were sometimes genuinely
  // present, "people say they saw the mean" would collapse into "people saw the mean".
  for (const trial of ssTrials()) {
    const { items, trueMean } = trial.values.display;
    const values = items.map(i => i.value);
    assert.ok(!values.includes(trueMean),
      `a set of [${values}] has mean ${trueMean}, which is one of its own members`);
    assert.equal(trueMean, Math.round(values.reduce((a, b) => a + b, 0) / values.length));
  }
});

test('a mean probe is absent, a target probe is present, a control probe is far from both', () => {
  const recognition = ssTrials().filter(t => t.values.display.question === 'recognition');
  for (const trial of recognition) {
    const { items, probeValue, probeType, trueMean, answer, type } = trial.values.display;
    const values = items.map(i => i.value);
    const range = type === 'circles' ? 60 : 160;

    if (probeType === 'target') {
      assert.ok(values.includes(probeValue), `a target probe ${probeValue} is not in [${values}]`);
      assert.equal(answer, 'yes');
    } else {
      assert.ok(!values.includes(probeValue), `a ${probeType} probe ${probeValue} was actually shown`);
      assert.equal(answer, 'no', 'only an item that was really there is answered "yes"');
    }
    if (probeType === 'foilMean') {
      assert.equal(probeValue, trueMean, 'the mean probe is not the mean');
    }
    if (probeType === 'foilNonMean') {
      // The control has to be clearly different from every member, or "absent" becomes a
      // judgement about resolution rather than about memory.
      const nearest = Math.min(...values.map(v => Math.abs(v - probeValue)));
      assert.ok(nearest >= Math.round(range * 0.15) - 1,
        `a control probe ${probeValue} sits ${nearest} from a real member of [${values}]`);
      assert.notEqual(probeValue, trueMean, 'the control probe is the mean, so it is not a control');
    }
  }
});

test('an estimate is scored against the true mean, a recognition against what was shown', () => {
  // Two tasks in one block, so one scoring rule cannot serve both. Before this port the
  // runtime had no way to say that.
  const trials = ssTrials();
  const ensemble = trials.find(t => t.values.display.question === 'ensemble');
  const recognition = trials.find(t => t.values.display.question === 'recognition');

  const { trueMean, tolerance } = ensemble.values.display;
  assert.equal(isCorrect(SUMMARY_STATS, ensemble, String(trueMean)), true, 'the exact mean is right');
  assert.equal(isCorrect(SUMMARY_STATS, ensemble, String(trueMean + tolerance)), true, 'the edge of tolerance counts');
  assert.equal(isCorrect(SUMMARY_STATS, ensemble, String(trueMean + tolerance + 1)), false, 'past tolerance does not');
  assert.equal(isCorrect(SUMMARY_STATS, ensemble, 'not a number'), false);

  assert.equal(isCorrect(SUMMARY_STATS, recognition, recognition.values.display.answer), true);
  assert.equal(
    isCorrect(SUMMARY_STATS, recognition, recognition.values.display.answer === 'yes' ? 'no' : 'yes'),
    false,
  );
});

test('the tolerance puts guessing at 50%, so the two bars can be read together', () => {
  // The dashboard shows ensemble accuracy beside recognition accuracy. That is only honest
  // if chance is the same on both: a quarter of the range each way is half the range.
  for (const trial of ssTrials()) {
    const { type, tolerance, scaleMin, scaleMax } = trial.values.display;
    assert.equal(tolerance, Math.round((scaleMax - scaleMin) / 4), `${type} tolerance is not a quarter of its range`);
  }
});

test('practice covers both questions and every probe kind', () => {
  // Fixed rather than sampled: a participant whose practice happened to be all ensemble
  // would meet the recognition question for the first time in a scored trial.
  const practice = buildTrials(SUMMARY_STATS, { practice: true, rng: seededRandom(2) });
  assert.equal(practice.length, 10);
  const kinds = practice.map(t => t.values.display.question);
  assert.equal(kinds.filter(k => k === 'ensemble').length, 5);
  assert.equal(kinds.filter(k => k === 'recognition').length, 5);

  const probes = new Set(practice.map(t => t.values.display.probeType).filter(p => p !== 'none'));
  for (const probe of ['target', 'foilMean', 'foilNonMean']) {
    assert.ok(probes.has(probe), `practice never shows a ${probe} probe`);
  }
});

test('practice never previews a display the main block will use', () => {
  const main = new Set(ssTrials().map(t => JSON.stringify(t.values.display.items)));
  const practice = buildTrials(SUMMARY_STATS, { practice: true, rng: seededRandom(2) });
  for (const trial of practice) {
    assert.ok(!main.has(JSON.stringify(trial.values.display.items)),
      'a practice display also appears in the scored block');
  }
});

test('every row carries every stored column, on both kinds of trial', () => {
  // An interleaved block is where this goes wrong: a column that only exists on half the
  // trials reads in the export as missing data rather than as "this trial had no probe".
  for (const trial of ssTrials()) {
    const payload = payloadOf(SUMMARY_STATS, trial);
    for (const key of SUMMARY_STATS.store) {
      assert.notEqual(payload[key.replace(/\./g, '_')], undefined,
        `${key} is missing on a ${trial.values.display.question} trial`);
    }
  }
});

// ── Y. Per-trial branching ────────────────────────────────────────────────────

test('a display, a response and a scoring rule can each branch on the same factor', () => {
  // The three have to move together. A response that branched while the display did not
  // would ask one question and offer the other one's buttons.
  const question = SUMMARY_STATS.trial.phases.find(p => p.name === 'question');
  assert.equal(question.display.kind, 'switch');
  assert.equal(question.display.by, 'display.question');
  assert.equal(SUMMARY_STATS.trial.response.by, 'display.question');
  assert.equal(SUMMARY_STATS.trial.correct.by, 'display.question');

  const branches = ['ensemble', 'recognition'];
  for (const branch of branches) {
    assert.ok(question.display.cases[branch], `the display has no "${branch}" case`);
    assert.ok(SUMMARY_STATS.trial.response.sets[branch], `the response has no "${branch}" set`);
    assert.ok(SUMMARY_STATS.trial.correct.sets[branch], `the scoring has no "${branch}" rule`);
  }
});

test('a branch with no case for a level is reported', () => {
  // It falls back to the first case rather than crashing, which on screen is a trial asking
  // the wrong question and in the data an answer scored by the wrong rule — neither of which
  // looks like a fault. It looks like a participant doing badly.
  const broken = structuredClone({
    ...SUMMARY_STATS,
    factors: [{ name: 'kind', levels: ['a', 'b'] }],
    pools: {},
    trial: {
      phases: [{
        name: 'stim',
        display: { kind: 'switch', by: 'kind', cases: { a: { kind: 'text', text: 'A' } } },
        awaitsResponse: true,
        startsClock: true,
      }],
      response: { kind: 'choice', layout: 'row', options: [{ value: 'x', label: 'X' }] },
      correct: { kind: 'none' },
      itiMs: 0,
    },
    store: [],
    practice: undefined,
  });
  const messages = validate(broken).map(i => i.message).join('\n');
  assert.match(messages, /no case for "b"/);
});

test('an estimate with no margin is rejected rather than scoring everyone zero', () => {
  const broken = {
    ...SUMMARY_STATS,
    trial: { ...SUMMARY_STATS.trial, correct: { kind: 'within', factor: 'display.trueMean', tolerance: 0 } },
  };
  const messages = validate(broken).map(i => i.message).join('\n');
  assert.match(messages, /tolerance of 0/);
});

// ── Z. The escape hatch ───────────────────────────────────────────────────────
//
// A phase may be code when the runtime's three assumptions genuinely break: the participant
// authors the stimulus so there are no trials to plan, the display cannot be declared, or
// the input is not an HTML control. The mechanism matters less than the boundary around it —
// an escape hatch that is easy to reach for is how a declarative runtime stops growing.

const componentNames = await import('../lib/experiment-runtime/component-names.ts');

/** A minimal definition with one component phase, for checking the rules around it. */
const withComponent = (component, extra = {}) => ({
  version: 1,
  slug: 'e2eHatch',
  title: 'Hatch',
  titleHe: 'Hatch',
  category: 'REASONING',
  instructions: { en: 'x', he: 'x' },
  factors: [{ name: 'only', levels: ['a'] }],
  repetitions: 1,
  trial: {
    phases: [{
      name: 'task',
      display: { kind: 'text', text: 'placeholder' },
      component,
      awaitsResponse: true,
      startsClock: true,
    }],
    response: { kind: 'text' },
    correct: { kind: 'none' },
    itiMs: 0,
  },
  store: ['only'],
  thanks: { showResults: false },
  dashboard: { charts: [{ title: 'c', kind: 'bar', groupBy: 'only', measure: 'count' }] },
  ...extra,
});

test('a phase may name a component that exists', () => {
  assert.deepEqual(errorsOf(withComponent('wasonRuleDiscovery')), []);
});

test('a component this site does not have is an error, not a blank screen', () => {
  // The failure it replaces: an empty box where a phase should be, a hundred times, which a
  // participant assumes is meant to be like that and never reports.
  const messages = errorsOf(withComponent('flashSuppression')).join('\n');
  assert.match(messages, /"flashSuppression", which this site does not have/);
  assert.match(messages, /a definition cannot introduce one/);
});

test('the guest list and the registry cannot drift apart', () => {
  // Two files: names the validator can read without React, and the components themselves.
  // A name in one and not the other is a definition that validates and renders nothing, or
  // a component nothing is allowed to use.
  const registry = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'components.tsx'), 'utf8');
  const mapBody = (registry.split('PHASE_COMPONENT_MAP')[1] ?? '').split('};')[0];
  const registered = [...mapBody.matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*):/gm)].map(m => m[1]);

  assert.deepEqual(
    [...componentNames.PHASE_COMPONENTS].sort(),
    registered.sort(),
    'component-names.ts and components.tsx list different components',
  );
});

test('the escape hatch stays small, and each entry earns its place', () => {
  // Not a style rule. Ensemble perception looked like a candidate — two interleaved tasks, a
  // slider, a per-trial scoring rule — and building it declaratively is what gave every
  // experiment interleaving, estimation and sliders. A component would have bought one
  // experiment and taught the runtime nothing. If this number climbs, that trade is being
  // made repeatedly and silently.
  const total = componentNames.PHASE_COMPONENTS.length + componentNames.ONBOARDING_COMPONENTS.length;
  assert.ok(total <= 5,
    `${total} components. Before adding another, check it breaks one of the three rules in `
    + 'component-names.ts rather than being merely hard to declare.');
});

test('the rule for when a phase may be code is in the generator prompt', () => {
  // schema.ts is read from disk and passed to the model verbatim, so this is the only place
  // the boundary can be stated where generation will actually see it.
  const schema = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'schema.ts'), 'utf8');
  // The whole doc block, not a fixed window: it grows, and a window would quietly stop
  // covering the sentence this test exists to protect.
  // Comment markers and line breaks stripped: the sentence this protects wraps across
  // lines, and a raw match would pass or fail on where the paragraph happened to break.
  const doc = schema
    .split('Render this phase with a named built-in component')[1]
    .split('component?: string;')[0]
    .replace(/^\s*\*\s?/gm, ' ')
    .replace(/\s+/g, ' ');
  assert.match(doc, /never a path|cannot introduce|CANNOT INTRODUCE/i,
    'the schema does not tell the generator it may not invent a component');
  assert.match(doc, /Wason|authors the stimulus/,
    'the schema does not say when a phase is allowed to be code');
});

test('a component phase still declares what it collects', () => {
  // The component draws its own controls, but the declared response is what scoring and the
  // results table are built from — so a component answer lands in the same column as every
  // other experiment's rather than in a shape only one dashboard understands.
  const def = withComponent('wasonRuleDiscovery');
  assert.deepEqual(errorsOf(def), []);
  assert.equal(def.trial.response.kind, 'text');

  const broken = withComponent('wasonRuleDiscovery');
  broken.trial.phases[0].awaitsResponse = false;
  assert.ok(errorsOf(broken).length > 0, 'a component phase collecting nothing should be reported');
});

test('an unknown onboarding gate is reported too', () => {
  const messages = errorsOf(withComponent('wasonRuleDiscovery', { onboarding: 'calibrateScreen' })).join('\n');
  assert.match(messages, /"calibrateScreen", which this site does not have/);
});

test('no definition in the repo reaches for the hatch without needing it', () => {
  // Every component phase in the corpus, named, so adding one is a visible decision rather
  // than something that arrives inside a large diff.
  const used = [];
  for (const [name, def] of CORPUS) {
    for (const phase of def.trial?.phases ?? []) {
      if (phase.component) used.push(`${name}:${phase.component}`);
    }
    for (const stage of def.stages ?? []) {
      for (const phase of stage.trial?.phases ?? []) {
        if (phase.component) used.push(`${name}:${phase.component}`);
      }
    }
  }
  // DISTINCT components, not phase occurrences: bRMS shares one trial across three blocks,
  // which is one escape-hatch decision rather than three.
  const distinct = [...new Set(used.map(u => u.split(':')[1]))];
  assert.ok(distinct.length <= 3,
    `${distinct.length} components are in use: ${distinct.join(', ')}. Each one is a phase no`
    + ' lecturer can edit and no paper can generate — check it breaks one of the three rules.');
});

// ── AA. Reasoning biases ──────────────────────────────────────────────────────
//
// Twenty-three questions, seven of them SPLIT: the same question asked two ways, one
// wording per participant, because seeing both is what makes a framing effect disappear.
// The questions are imported from lib/logics/questions.ts rather than copied, so most of
// what could go wrong here is in the wiring — which wording a participant gets, which
// questions are scored, and whether the answer key still matches the one the hand-built
// dashboard uses.

const LOGICS = ports.PORTS.find(p => p.slug === 'logics');
const logicsPlan = () => planStages(LOGICS, seededRandom(13));
const logicsBlock = name => logicsPlan().find(b => b.stage === name);
const originalQuestions = await import('../lib/logics/questions.ts');

test('logics runs all 23 questions the original asks', () => {
  const rng = seededRandom(13);
  const plan = planStages(LOGICS, rng);
  const counts = plan.map(b => buildTrials(b.design, { rng, context: b.context }).length);
  assert.deepEqual(plan.map(b => b.stage), ['questions', 'ruleDiscovery', 'anchoring', 'multiplication']);
  assert.deepEqual(counts, [19, 1, 2, 1]);
  assert.equal(counts.reduce((a, b) => a + b, 0), 23);
});

test('every question in the original reaches the port, and none is invented', () => {
  // The text is imported, not copied — this checks nothing was dropped on the way through.
  const asked = new Set();
  const rng = seededRandom(13);
  for (const block of planStages(LOGICS, rng)) {
    for (const trial of buildTrials(block.design, { rng, context: block.context })) {
      asked.add(trial.values.q.code);
    }
  }

  const expected = new Set([
    ...originalQuestions.SINGLE_QUESTIONS.map(q => q.code),
    originalQuestions.Q_RULE.code,
    ...originalQuestions.ANCHORING_BLOCKS.map(b => b.code),
  ]);
  assert.deepEqual([...asked].sort(), [...expected].sort());
});

test('a participant is given one wording of a split question, never both', () => {
  // The whole design of the framing and anchoring questions. A participant who saw "90%
  // survive" and "10% die" would notice they are the same fact, and there would be no effect
  // left to measure.
  const questions = logicsBlock('questions');
  const trials = buildTrials(questions.design, { rng: seededRandom(4), context: questions.context });
  const group = questions.context.group.label;
  assert.ok(group === 'A' || group === 'B');

  const display = LOGICS.trial.phases[0].display;
  assert.equal(display.kind, 'switch');
  assert.equal(display.by, 'group.label');
  // Each branch reads that group's wording and nothing else.
  assert.match(display.cases.A.text, /textAEn/);
  assert.match(display.cases.B.text, /textBEn/);

  // And every question carries both wordings, equal where it does not split, so the branch
  // is safe on questions that have only one form.
  for (const trial of trials) {
    const q = trial.values.q;
    assert.ok(q.textAEn && q.textBEn, `${q.code} is missing a wording`);
    const original = originalQuestions.SINGLE_QUESTIONS.find(o => o.code === q.code);
    if (original && !original.split) {
      assert.equal(q.textAEn, q.textBEn, `${q.code} does not split but has two wordings`);
    }
  }
});

test('the split questions are exactly the ones the original splits', () => {
  const split = originalQuestions.SINGLE_QUESTIONS.filter(q => q.split).map(q => q.code);
  const questions = logicsBlock('questions');
  const trials = buildTrials(questions.design, { rng: seededRandom(6), context: questions.context });
  for (const trial of trials) {
    const q = trial.values.q;
    const differs = q.textAEn !== q.textBEn;
    assert.equal(differs, split.includes(q.code),
      `${q.code} ${differs ? 'has' : 'lacks'} two wordings, which does not match the original`);
  }
});

test('the answer key still matches the dashboard it came from', () => {
  // The right answers have always lived in app/logics/teacher/page.tsx. Copied into the port
  // so the definition can score a trial as it happens, and checked here, because two copies
  // of an answer key that drift apart is a class being marked against the wrong one.
  const teacher = readFileSync(join(process.cwd(), 'app', 'logics', 'teacher', 'page.tsx'), 'utf8');
  const portSource = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'ports', 'logics.ts'), 'utf8');

  // The multiple-choice answers, written in the dashboard as `correct: 'same'`.
  for (const [, code, answer] of teacher.matchAll(/code: '(Q-[A-Z0-9-]+)'[^}]*?correct: '([^']+)'/g)) {
    assert.match(portSource, new RegExp(`'${code}': '${answer}'`),
      `the dashboard marks ${code} correct as "${answer}" and the port does not`);
  }

  // The reflection answers, written as a table of accepted spellings.
  const crt = (teacher.split('const CRT_CORRECT')[1] ?? '').split('};')[0];
  for (const [, code, answers] of crt.matchAll(/'(Q-CRT-\d)': \[([^\]]+)\]/g)) {
    const first = answers.split(',')[0].trim();
    assert.ok(portSource.includes(`'${code}': ${first}`) || portSource.includes(`'${code}': [${first}`),
      `the dashboard marks ${code} correct as ${first} and the port does not`);
  }
});

test('a question with a right answer is scored and an opinion is not', () => {
  // A battery that scored the framing questions would report a class as wrong for having a
  // preference. One rule per kind of trial is what makes both possible in one block.
  const questions = logicsBlock('questions');
  const trials = buildTrials(questions.design, { rng: seededRandom(8), context: questions.context });

  const reflection = trials.find(t => t.values.q.set === 'reflection');
  const framing = trials.find(t => t.values.q.set === 'framing');
  assert.ok(reflection && framing, 'expected both a scored and an unscored question');

  assert.equal(isCorrect(LOGICS, reflection, 'nonsense'), false);
  assert.equal(isCorrect(LOGICS, framing, 'nonsense'), null, 'an opinion was scored');

  // And the right answer really is right.
  const bat = trials.find(t => t.values.q.code === 'Q-CRT-1');
  assert.equal(isCorrect(LOGICS, bat, '5'), true);
  assert.equal(isCorrect(LOGICS, bat, '10'), false, 'the tempting answer counted as correct');
});

test('the reflection questions accept the word as well as the number', () => {
  const questions = logicsBlock('questions');
  const trials = buildTrials(questions.design, { rng: seededRandom(10), context: questions.context });
  const race = trials.find(t => t.values.q.code === 'Q-CRT-4');
  for (const answer of ['2', 'second', 'שני']) {
    assert.equal(isCorrect(LOGICS, race, answer), true, `"${answer}" should count as correct`);
  }
  assert.equal(isCorrect(LOGICS, race, '1'), false);
});

test('each question brings its own options', () => {
  // Twenty questions cannot share one set of buttons, and twenty blocks to give each its own
  // would fix the order for every participant.
  const questions = logicsBlock('questions');
  const trials = buildTrials(questions.design, { rng: seededRandom(12), context: questions.context });
  const choices = trials.filter(t => t.values.q.type === 'multiple-choice');
  assert.ok(choices.length >= 5);

  for (const trial of choices) {
    const options = trial.values.q.options;
    assert.ok(options.length >= 2, `${trial.values.q.code} offers fewer than two answers`);
    for (const option of options) {
      assert.ok(option.value && option.label && option.labelHe,
        `${trial.values.q.code} has an option missing a value or a label`);
    }
  }
  // And the response reads them from the item rather than from a fixed list.
  assert.equal(LOGICS.trial.response.sets['multiple-choice'].optionsFrom, '{q.options}');
});

test('the card task is a multi-select, and its answer is a set', () => {
  // "Which cards must you turn over" has a set as its answer. Offered one at a time it would
  // become four separate problems, and the finding is about which combination people pick.
  const questions = logicsBlock('questions');
  const trials = buildTrials(questions.design, { rng: seededRandom(14), context: questions.context });
  const cards = trials.find(t => t.values.q.code === 'Q-WASON-A');
  assert.equal(cards.values.q.type, 'multi-select');
  assert.equal(LOGICS.trial.response.sets['multi-select'].kind, 'multiSelect');

  // Scored against the one set that could actually falsify the rule.
  assert.equal(isCorrect(LOGICS, cards, 'E,7'), true);
  assert.equal(isCorrect(LOGICS, cards, 'E,4'), false, 'the confirming choice counted as correct');
});

test('an anchoring block asks the judgement before the estimate', () => {
  // The order is the manipulation: the judgement exists only to put a number in mind, and
  // the estimate that follows is the measure. Reversed, there is no anchor.
  const anchoring = logicsBlock('anchoring');
  const [judgement, estimate] = anchoring.design.trial.phases;
  assert.equal(judgement.name, 'judgement');
  assert.equal(estimate.name, 'estimate');
  assert.ok(!judgement.startsClock, 'the clock should time the estimate, not the anchor');
  assert.ok(estimate.startsClock);

  const steps = anchoring.design.trial.response;
  assert.equal(steps[0].phase, 'judgement');
  assert.equal(steps[1].kind, 'number');
  assert.equal(steps[1].phase, 'estimate');
});

test('the multiplication block shows the product for five seconds and does not wait', () => {
  // Long enough to read, too short to calculate — which is the condition the effect needs.
  const block = logicsBlock('multiplication');
  const [view, estimate] = block.design.trial.phases;
  assert.equal(view.durationMs, 5000);
  assert.ok(!view.awaitsResponse, 'the view must move on by itself');
  assert.ok(estimate.awaitsResponse);
});

test('the rule task is the only phase in the battery that is code', () => {
  const rule = logicsBlock('ruleDiscovery');
  assert.equal(rule.design.trial.phases[0].component, 'wasonRuleDiscovery');

  const coded = [];
  for (const block of logicsPlan()) {
    for (const phase of block.design.trial.phases) {
      if (phase.component) coded.push(`${block.stage}.${phase.name}`);
    }
  }
  assert.deepEqual(coded, ['ruleDiscovery.rule']);
});

test('the port declares what it does differently from the original', () => {
  // The original shuffles all 23 into one sequence; this cannot, because the shape of a
  // trial differs between them. Declared rather than quietly done, so a lecturer can judge it.
  assert.ok(LOGICS.simplifications?.length, 'the port claims to be identical, and it is not');
  const text = LOGICS.simplifications.map(s => `${s.what} ${s.why}`).join(' ');
  assert.match(text, /shuffle/i);
});

// ── AB. Creativity ────────────────────────────────────────────────────────────
//
// Three tasks measuring creativity in two directions. DIVERGENT — how many ideas, how far
// apart — has no right answers at all, which is the thing most likely to be got wrong by a
// runtime built around scoring. CONVERGENT has exactly one, typed rather than pressed.

const CREATIVITY = ports.PORTS.find(p => p.slug === 'creativity');
const creativityPlan = () => planStages(CREATIVITY, seededRandom(17));
const creativityBlock = name => creativityPlan().find(b => b.stage === name);
const originalCreativity = await import('../lib/creativity/stimuli.ts');

test('creativity runs four objects, thirty circles and fifteen triples', () => {
  const rng = seededRandom(17);
  const plan = planStages(CREATIVITY, rng);
  const counts = plan.map(b => buildTrials(b.design, { rng, context: b.context }).length);

  assert.equal(plan.filter(b => b.stage.startsWith('uses')).length, 4, 'the original uses four objects');
  assert.deepEqual(counts.slice(-2), [30, 15]);
});

test('each task is bounded by the clock the original gives it', () => {
  // The whole design of a divergent task is the time limit — an unbounded minute is not one
  // minute, and a class that sat there until they ran dry would produce a different measure.
  const plan = creativityPlan();
  for (const block of plan.filter(b => b.stage.startsWith('uses'))) {
    assert.equal(block.design.endsAfterMs, originalCreativity.AUT_TIME_PER_OBJECT_MS);
  }
  assert.equal(creativityBlock('circles').design.endsAfterMs, originalCreativity.CIRCLES_TIME_MS);
  assert.equal(creativityBlock('associates').design.endsAfterMs, originalCreativity.RAT_TIME_MS);
});

test('every object and triple the original uses reaches the port', () => {
  const rng = seededRandom(17);
  const objects = [];
  const triples = [];
  for (const block of planStages(CREATIVITY, rng)) {
    for (const trial of buildTrials(block.design, { rng, context: block.context })) {
      if (trial.values.object) objects.push(trial.values.object.nameEn);
      if (trial.values.triplet) triples.push(trial.values.triplet.index);
    }
  }
  assert.deepEqual(objects, originalCreativity.AUT_OBJECTS.map(o => o.nameEn));
  assert.deepEqual(triples.sort((a, b) => a - b), originalCreativity.RAT_TRIPLETS.map(t => t.index));
});

test('the Hebrew triples are their own puzzles, not translations', () => {
  // A word puzzle cannot be translated and stay a puzzle. Each index carries its own three
  // words and its own solution per language; showing the English words to a Hebrew reader
  // would be showing them an unsolvable task.
  const associates = creativityBlock('associates');
  const trials = buildTrials(associates.design, { rng: seededRandom(3), context: associates.context });
  for (const trial of trials) {
    const t = trial.values.triplet;
    assert.ok(t.wordsEn && t.wordsHe, `triple ${t.index} is missing a language`);
    assert.notEqual(t.wordsEn, t.wordsHe, `triple ${t.index} shows the same words in both languages`);
    assert.ok(/[֐-׿]/.test(String(t.wordsHe)), `triple ${t.index} has no Hebrew words`);
    assert.ok(/[֐-׿]/.test(String(t.solutionHe)), `triple ${t.index} has no Hebrew solution`);
  }
});

test('a typed answer is matched forgivingly, but not loosely', () => {
  // "Cheese", "cheese " and "cheeses" are the same answer; marking any of them wrong makes a
  // class look worse at the task than it is. A different word is still wrong.
  const associates = creativityBlock('associates');
  const trials = buildTrials(associates.design, { rng: seededRandom(5), context: associates.context });
  const trial = trials.find(t => t.values.triplet.solutionEn === 'CHEESE');
  assert.ok(trial, 'expected the cottage/swiss/cake triple');

  // The BLOCK's design, not the definition: scoring belongs to the block a trial ran in,
  // and this experiment's three tasks score differently on purpose.
  for (const answer of ['CHEESE', 'cheese', '  Cheese ', 'cheeses']) {
    assert.equal(isCorrect(associates.design, trial, answer), true, `"${answer}" should be accepted`);
  }
  for (const answer of ['chees', 'butter', '']) {
    assert.equal(isCorrect(associates.design, trial, answer), false, `"${answer}" should not be accepted`);
  }
});

test('a divergent task scores nothing, and says so', () => {
  // There is no right answer, and inventing one would put a fabricated accuracy on the
  // dashboard for the task where accuracy means least.
  for (const name of ['usesBrick', 'circles']) {
    const block = creativityBlock(name);
    assert.equal(block.design.trial.correct.kind, 'none', `${name} scores answers`);
  }
});

test('a free list becomes one row per idea, in the order they came', () => {
  // How MANY someone produced is the measure. A single row holding "door stop, paperweight,
  // weapon" can be counted only by splitting it again in a spreadsheet, and the position an
  // idea arrived at — early ones are the obvious ones — would be gone entirely.
  const block = creativityBlock('usesBrick');
  const trial = buildTrials(block.design, { rng: seededRandom(2), context: block.context })[0];

  const rows = expandRecall(block.design, trial, 'door stop, paperweight, weapon');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(r => r.response), ['door stop', 'paperweight', 'weapon']);
  assert.deepEqual(rows.map(r => r.payload.outputPosition), [1, 2, 3]);
  // The block's own fields travel with every row, so a chart can ask about one object.
  assert.equal(rows[0].payload.object_nameEn, 'Brick');
});

test('a multi-word idea stays one idea', () => {
  // Splitting on spaces would turn "door stop" into two ideas and inflate the only measure
  // this task has. Commas and newlines only.
  const block = creativityBlock('usesBrick');
  const trial = buildTrials(block.design, { rng: seededRandom(2), context: block.context })[0];
  const rows = expandRecall(block.design, trial, 'door stop\nbook end, garden path');
  assert.deepEqual(rows.map(r => r.response), ['door stop', 'book end', 'garden path']);
});

test('the circles task collects a drawing and a name', () => {
  // Both are the answer: a rater needs the picture, and the label is what makes an ambiguous
  // drawing interpretable. The guide circle is drawn into the canvas, so what is stored is
  // what the participant saw.
  const circles = creativityBlock('circles');
  const [draw, name] = circles.design.trial.response;
  assert.equal(draw.kind, 'drawing');
  assert.equal(draw.guide, 'circle');
  assert.equal(draw.phase, 'draw');
  assert.equal(name.kind, 'text');
  assert.equal(name.phase, 'name');
});

test('there are more circles and triples than anyone finishes', () => {
  // Deliberate: the measure is how far someone got, so the list must never run out before
  // the clock does.
  const circles = creativityBlock('circles');
  const associates = creativityBlock('associates');
  assert.equal(
    buildTrials(circles.design, { rng: seededRandom(1), context: circles.context }).length,
    originalCreativity.CIRCLES_TOTAL);
  assert.equal(
    buildTrials(associates.design, { rng: seededRandom(1), context: associates.context }).length,
    originalCreativity.RAT_TRIPLETS.length);
});

test('mock data fills the fluency chart rather than leaving it empty', () => {
  // The Mock Data toggle exists so a lecturer can demo with no participants. A free list
  // that mocked nothing would show them an empty chart for the task whose whole finding is
  // a count.
  const rows = generateMockRows(CREATIVITY);
  const ideas = rows.filter(r => r.outputPosition !== undefined && r.outputPosition !== null);
  assert.ok(ideas.length > 50, `only ${ideas.length} mock ideas`);
  assert.ok(ideas.every(r => Number(r.outputPosition) >= 1));
});

test('the port declares the one thing it cannot do yet', () => {
  assert.ok(CREATIVITY.simplifications?.length);
  const text = CREATIVITY.simplifications.map(s => `${s.what} ${s.why}`).join(' ');
  assert.match(text, /Hebrew/);
});

// ── AC. bRMS ──────────────────────────────────────────────────────────────────
//
// A face suppressed by flashing masks, and the measure is how long it stays invisible. The
// point of this port is how ORDINARY it is: crossed factors, a spine-and-payload row, bar
// charts the runtime already draws. One phase is code, and one screen is.

const BRMS = ports.PORTS.find(p => p.slug === 'bRMS');
const brmsPlan = () => planStages(BRMS, seededRandom(23));
const brmsStimuli = await import('../lib/brms-emotion/stimuli.ts');

test('bRMS runs 108 trials in three blocks, plus practice', () => {
  const rng = seededRandom(23);
  const plan = planStages(BRMS, rng);
  const counts = plan.map(b => buildTrials(b.design, { rng, context: b.context }).length);

  assert.equal(counts.length, 3, 'the original breaks every 36 trials, which is three blocks');
  assert.deepEqual(counts, [36, 36, 36]);
  assert.equal(counts.reduce((a, b) => a + b, 0), brmsStimuli.TRIALS_PER_CELL * 6);
  assert.equal(BRMS.practice.count, brmsStimuli.PRACTICE_TOTAL);
});

test('every cell of the design gets the trials the original gives it', () => {
  // 3 emotions x 2 orientations x 18 each. Identity is crossed so each appears three times
  // in every cell, which is what the original's shuffled cycle produces.
  const rng = seededRandom(23);
  const trials = brmsPlan().flatMap(b => buildTrials(b.design, { rng, context: b.context }));

  for (const emotion of ['fearful', 'happy', 'neutral']) {
    for (const orientation of ['upright', 'inverted']) {
      const cell = trials.filter(t => t.values.emotion === emotion && t.values.orientation === orientation);
      assert.equal(cell.length, brmsStimuli.TRIALS_PER_CELL,
        `${emotion}/${orientation} has ${cell.length} trials`);

      for (const id of brmsStimuli.IDENTITY_IDS) {
        const forId = cell.filter(t => t.values.identity === id).length;
        assert.equal(forId, 3, `identity ${id} appears ${forId} times in ${emotion}/${orientation}`);
      }
    }
  }
});

test('the face appears on each side equally often', () => {
  // Counterbalanced rather than crossed: it has to be even, and crossing it would double a
  // 108-trial session to 216.
  const rng = seededRandom(23);
  const trials = brmsPlan().flatMap(b => buildTrials(b.design, { rng, context: b.context }));
  const left = trials.filter(t => t.values.side === 'left').length;
  assert.equal(left, trials.length / 2, `${left} of ${trials.length} trials had the face on the left`);
});

test('the suppression phase is code, and it is the only part that is', () => {
  // The escape hatch's second case, and the clearest: masks for four frames, face for two,
  // at 60Hz, with contrast ramping over exactly three seconds. A phase with a duration
  // cannot say that, and running a frame long lets the face through early — which shortens
  // the very number the experiment exists to measure.
  const [fixation, suppression] = BRMS.trial.phases;
  assert.equal(fixation.component, undefined, 'a fixation cross does not need code');
  assert.equal(suppression.component, 'bRMSSuppression');
  assert.ok(suppression.awaitsResponse && suppression.startsClock);
  // It still declares what it collects, so the answer lands in the ordinary column.
  assert.equal(BRMS.trial.response.kind, 'choice');
  assert.deepEqual(BRMS.trial.response.options.map(o => o.value), ['left', 'right']);
});

test('the run is gated on measuring the display', () => {
  // The stimulus is specified in degrees of visual angle. A frame sized in pixels is a
  // different experiment on every screen, so this cannot start until the physical width is
  // known — which no definition can describe and no trial can measure.
  assert.equal(BRMS.onboarding, 'calibrateDisplay');
  assert.ok(componentNames.ONBOARDING_COMPONENTS.includes('calibrateDisplay'));
});

test('everything except those two is ordinary', () => {
  // The whole argument for an escape hatch rather than a second platform. If this experiment
  // needed its own results shape or its own dashboard, it would have been the case for one.
  assert.equal(BRMS.trial.correct.kind, 'matchesFactor');
  assert.deepEqual(BRMS.store, ['emotion', 'orientation', 'identity', 'side']);
  for (const chart of BRMS.dashboard.charts) {
    assert.ok(['bar', 'line', 'xy', 'scatter'].includes(chart.kind),
      `chart "${chart.title}" needs a kind the runtime does not have`);
  }
  assert.deepEqual(errorsOf(BRMS), []);
});

test('the timing flag and the rescue are recorded, not hidden', () => {
  // A trial rendered on a struggling machine has a breakthrough time that is partly about
  // the machine, and one answered after the masks began to fade is not a breakthrough at
  // all. A lecturer excluding those has to be able to see which they were.
  const source = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'components.tsx'), 'utf8');
  const component = source.split('function BRMSSuppression')[1] ?? '';
  for (const field of ['timing_flag', 'rescue_triggered', 'side_shown', 'stimulus_set']) {
    assert.ok(component.includes(field), `the component does not record ${field}`);
  }
});

test('the suppression timings are the original\'s, not retyped', () => {
  // Imported from lib/brms-emotion/stimuli.ts, so the flicker cannot drift from the file the
  // hand-built experiment uses.
  const source = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'components.tsx'), 'utf8');
  assert.match(source, /from '\.\.\/brms-emotion\/stimuli'/);
  for (const constant of ['CYCLE_FRAMES', 'MASK_FRAMES', 'RAMP_MS', 'MAX_CONTRAST', 'RESCUE_START_MS']) {
    assert.ok(source.includes(constant), `${constant} is not imported`);
  }
  // And the cycle really is four mask frames and two face frames.
  assert.equal(brmsStimuli.CYCLE_FRAMES, 6);
  assert.equal(brmsStimuli.MASK_FRAMES, 4);
});

test('the port declares the ordering rule it cannot express', () => {
  assert.ok(BRMS.simplifications?.length);
  const text = BRMS.simplifications.map(s => `${s.what} ${s.why}`).join(' ');
  assert.match(text, /consecutive|neighbour/i);
});

test('mock data shows a fearful face breaking through first', () => {
  const rows = generateMockRows(BRMS);
  const meanFor = emotion => {
    const times = rows
      .filter(r => r.emotion === emotion && r.is_correct && typeof r.reaction_time_ms === 'number')
      .map(r => r.reaction_time_ms);
    return times.reduce((a, b) => a + b, 0) / times.length;
  };
  assert.ok(meanFor('fearful') < meanFor('neutral'),
    `fearful ${Math.round(meanFor('fearful'))}ms is not faster than neutral ${Math.round(meanFor('neutral'))}ms`);
});


// ── AD. The two-step task ─────────────────────────────────────────────────────
//
// A choice leads — usually, not always — to one of two worlds, and the choice you make
// there sometimes pays. The design separates two ways of learning that look identical from
// outside, and it comes apart on the RARE transitions, so the probabilistic branch is the
// experiment rather than a detail of it.

const TWO_STEP = ports.PORTS.find(p => p.slug === 'twoStepTask');
const twoStepBlock = () => planStages(TWO_STEP, seededRandom(29))[0];
const twoStepStimuli = await import('../lib/two-step-task/stimuli.ts');

test('twoStepTask runs 100 trials plus practice, in order', () => {
  const block = twoStepBlock();
  const trials = buildTrials(block.design, { rng: seededRandom(29), context: block.context });
  assert.equal(trials.length, twoStepStimuli.MAIN_TRIALS);
  assert.equal(TWO_STEP.practice.count, twoStepStimuli.PRACTICE_TRIALS);

  // The walk is a sequence. Shuffling it would destroy the slow drift, which is the only
  // thing in the task there is to learn.
  assert.equal(TWO_STEP.order, 'fixed');
  assert.deepEqual(trials.map(t => t.values.trial.index), trials.map((_, i) => i));
});

test('a participant is given one walk for the whole session', () => {
  // A fresh walk per trial would be noise with no structure to find.
  assert.equal(TWO_STEP.assign.as, 'run');
  const block = twoStepBlock();
  const trials = buildTrials(block.design, { rng: seededRandom(29), context: block.context });
  const walks = new Set(trials.map(t => t.values.trial.walk));
  assert.equal(walks.size, 1, `a session drew ${walks.size} walks`);
});

test('every branch a participant could take is decided before the trial starts', () => {
  // The schema has no arithmetic on purpose, so randomness is pre-drawn: where each choice
  // would lead, and whether each world-and-choice pair pays. It also means the road not
  // taken is in the stored row, which is the counterfactual a model-based analysis needs.
  const block = twoStepBlock();
  const trials = buildTrials(block.design, { rng: seededRandom(29), context: block.context });
  for (const t of trials) {
    const v = t.values.trial;
    assert.ok(['A', 'B'].includes(v.stateIfLeft), `stateIfLeft is ${v.stateIfLeft}`);
    assert.ok(['A', 'B'].includes(v.stateIfRight));
    assert.ok(['common', 'rare'].includes(v.transitionIfLeft));
    assert.ok(['common', 'rare'].includes(v.transitionIfRight));
    assert.equal(typeof v.rewardA.left, 'boolean');
    assert.equal(typeof v.rewardB.right, 'boolean');
  }
});

test('the common transition really is about 70%', () => {
  // The manipulation. At 50% the two learners are indistinguishable; at 100% there are no
  // rare trials and the experiment has nothing to measure.
  const block = twoStepBlock();
  const trials = buildTrials(block.design, { rng: seededRandom(29), context: block.context });
  const common = trials.filter(t => t.values.trial.transitionIfLeft === 'common').length;
  const share = common / trials.length;
  assert.ok(share > 0.55 && share < 0.85,
    `${Math.round(share * 100)}% of first choices led to the common world, expected about 70%`);
});

test('a common transition goes where the choice usually goes, and a rare one does not', () => {
  // Left commonly leads to A and right to B. If that were not so, "rare" would mean nothing.
  const block = twoStepBlock();
  const trials = buildTrials(block.design, { rng: seededRandom(29), context: block.context });
  for (const t of trials) {
    const v = t.values.trial;
    assert.equal(v.stateIfLeft, v.transitionIfLeft === 'common' ? 'A' : 'B');
    assert.equal(v.stateIfRight, v.transitionIfRight === 'common' ? 'B' : 'A');
  }
});

test('the reward probabilities drift slowly and stay inside their bounds', () => {
  // Slow is the point. An abrupt change cannot be tracked, and no change leaves nothing to
  // learn — the drift is what forces a participant to keep updating.
  const block = twoStepBlock();
  const trials = buildTrials(block.design, { rng: seededRandom(29), context: block.context });
  const series = trials.map(t => t.values.trial.probA1);

  for (const p of series) {
    assert.ok(p >= 0.24 && p <= 0.76, `a reward probability reached ${p}`);
  }
  const steps = series.slice(1).map((p, i) => Math.abs(p - series[i]));
  const biggest = Math.max(...steps);
  assert.ok(biggest < 0.15, `a probability jumped by ${biggest} in one trial`);
  // And it does move: a flat walk would be a different experiment.
  assert.ok(Math.max(...series) - Math.min(...series) > 0.1, 'the walk barely moved');
});

test('what follows from a choice is looked up, never computed', () => {
  // Four outcomes, chained: the choice picks a world, the world picks a reward pair, and the
  // second choice picks within it. Every case reads a field that was drawn in advance.
  const names = TWO_STEP.trial.outcomes.map(o => o.name);
  assert.deepEqual(names, ['state', 'transition', 'reward', 'rewarded']);

  const by = Object.fromEntries(TWO_STEP.trial.outcomes.map(o => [o.name, o.by]));
  assert.equal(by.state, 'answer.stage1');
  assert.equal(by.transition, 'answer.stage1');
  assert.equal(by.reward, 'state', 'the reward pair should follow the world, not the choice');
  assert.equal(by.rewarded, 'answer.stage2');

  for (const outcome of TWO_STEP.trial.outcomes) {
    for (const [level, value] of Object.entries(outcome.cases)) {
      assert.match(String(value), /^\{.+\}$/,
        `${outcome.name}.${level} is "${value}", which is a literal rather than a pre-drawn value`);
    }
  }
});

test('the second stage shows the world it belongs to, not the one that was expected', () => {
  // On a rare trial the participant lands somewhere they did not intend, and the symbols
  // have to be that world's. Branching on the outcome rather than on the choice is the
  // difference between the task working and not.
  const stage2 = TWO_STEP.trial.phases.find(p => p.name === 'stage2');
  assert.equal(stage2.display.kind, 'switch');
  assert.equal(stage2.display.by, 'state');
  assert.ok(stage2.display.cases.A && stage2.display.cases.B);

  const transition = TWO_STEP.trial.phases.find(p => p.name === 'transition');
  assert.equal(transition.display.by, 'state');
});

test('the row records what happened, including which road was taken', () => {
  for (const key of ['state', 'transition', 'rewarded', 'trial.index', 'trial.walk']) {
    assert.ok(TWO_STEP.store.includes(key), `${key} is not stored`);
  }
  // And the probabilities in force on that trial, so the drift is reconstructable.
  assert.ok(TWO_STEP.store.some(k => k.startsWith('trial.probA')));
});

test('nothing in the task is scored', () => {
  // Which strategy someone uses is the finding. Scoring a choice would invent a correctness
  // the task does not have and put a meaningless accuracy on the dashboard.
  assert.equal(TWO_STEP.trial.correct.kind, 'none');
});

test('the timings are the original\'s', () => {
  const [stage1, transition, stage2, reward] = TWO_STEP.trial.phases;
  assert.equal(stage1.timeoutMs, twoStepStimuli.STAGE1_CHOICE_MS);
  assert.equal(transition.durationMs, twoStepStimuli.TRANSITION_MS);
  assert.equal(stage2.timeoutMs, twoStepStimuli.STAGE2_CHOICE_MS);
  assert.equal(reward.durationMs, twoStepStimuli.REWARD_MS);
  assert.equal(TWO_STEP.trial.itiMs, twoStepStimuli.ISI_MS);
});

test('mock data fills the outcome charts rather than leaving them empty', () => {
  // The outcomes do not exist until a trial is answered, so a mock participant has to make
  // the choices. Without that the whole dashboard is empty under Mock Data.
  const rows = generateMockRows(TWO_STEP);
  const withState = rows.filter(r => r.state === 'A' || r.state === 'B');
  assert.ok(withState.length > 100, `only ${withState.length} mock rows carried a world`);
  const transitions = new Set(rows.map(r => r.transition).filter(Boolean));
  assert.deepEqual([...transitions].sort(), ['common', 'rare']);
});

test('the port says which analysis it cannot draw yet', () => {
  // The headline result compares a trial with the one before it, and the dashboard has no
  // notion of a previous row. Everything needed is stored, so the export supports it.
  assert.ok(TWO_STEP.simplifications?.length);
  const text = TWO_STEP.simplifications.map(s => `${s.what} ${s.why}`).join(' ');
  assert.match(text, /previous|before it/i);
});


// ── AE. The testing effect ────────────────────────────────────────────────────
//
// Learn thirty-six pairs; reread a third, be tested on a third, leave a third alone; come
// back a week later. The pairs you had to RETRIEVE are the ones that stay. Two sittings,
// which is the thing the runtime had to learn — and it turned out to need only that one
// assignment be remembered rather than redrawn.

const TESTING = ports.PORTS.find(p => p.slug === 'testingEffect');
const testingStimuli = await import('../lib/testing-effect/stimuli.ts');
const testingBlock = (name, remembered) =>
  planStages(TESTING, seededRandom(31), remembered).find(b => b.stage === name);

test('testingEffect studies 36 pairs, practises 24 twice, then tests all 36', () => {
  const rng = seededRandom(31);
  const plan = planStages(TESTING, rng);
  assert.deepEqual(plan.map(b => b.stage), ['study', 'practice', 'test']);

  const counts = plan.map(b => buildTrials(b.design, { rng, context: b.context }).length);
  const pairs = testingStimuli.SET_A.length * 3;
  assert.deepEqual(counts, [pairs, (pairs / 3) * 2 * 2, pairs]);
});

test('each sitting runs its own blocks, and only its own', () => {
  // A second visit that reran the study block would teach the pairs again, and the test
  // would measure ten minutes of memory rather than a week of it.
  const [learn, test] = TESTING.sessions;
  assert.deepEqual(learn.blocks, ['study', 'practice']);
  assert.deepEqual(test.blocks, ['test']);
  assert.equal(test.requires, 'learn');
  assert.equal(learn.requires, undefined, 'the first sitting must not require anything');
});

test('the second sitting remembers the assignment rather than redrawing it', () => {
  // The whole reason this needed anything new. A fresh draw would test someone on pairs
  // they never studied, and every row would look perfectly valid.
  assert.equal(TESTING.assign.remember, 'group.label');
  assert.ok(TESTING.store.includes('group.label'), 'the field it recovers is not stored');

  for (const label of ['1', '2', '3']) {
    const block = testingBlock('test', label);
    assert.equal(String(block.context.group.label), label,
      `asking for group ${label} gave group ${block.context.group.label}`);
  }
});

test('a remembered group brings back exactly the same pairs in the same conditions', () => {
  // What session two depends on: the same word in the same treatment, a week later.
  const first = testingBlock('study', '2');
  const second = testingBlock('test', '2');
  const conditionOf = block => Object.fromEntries(
    buildTrials(block.design, { rng: seededRandom(2), context: block.context })
      .map(t => [t.values.pair.cue, t.values.pair.condition]));

  assert.deepEqual(conditionOf(second), conditionOf(first));
});

test('the sets rotate through the conditions, so no word set is tied to a treatment', () => {
  // Without this a difference between conditions could just be a difference between word
  // lists, and the experiment would measure nothing.
  const seen = { A: new Set(), B: new Set(), C: new Set() };
  for (const label of ['1', '2', '3']) {
    const block = testingBlock('study', label);
    for (const trial of buildTrials(block.design, { rng: seededRandom(3), context: block.context })) {
      seen[trial.values.pair.set].add(trial.values.pair.condition);
    }
  }
  for (const set of ['A', 'B', 'C']) {
    assert.deepEqual([...seen[set]].sort(), ['baseline', 'restudy', 'retrieval'],
      `set ${set} does not appear in all three conditions across the groups`);
  }
});

test('the baseline third is studied once and then left alone', () => {
  // Its entire role. A baseline that got any further exposure would not be one.
  const practice = testingBlock('practice');
  const trials = buildTrials(practice.design, { rng: seededRandom(4), context: practice.context });
  assert.ok(trials.length > 0);
  for (const trial of trials) {
    assert.notEqual(trial.values.pair.condition, 'baseline',
      'a baseline pair appeared in the practice block');
  }
  const conditions = new Set(trials.map(t => t.values.pair.condition));
  assert.deepEqual([...conditions].sort(), ['restudy', 'retrieval']);
});

test('restudy pairs are shown and retrieval pairs are asked, in the same block', () => {
  // Interleaved on purpose: knowing which is coming would change how the screen is read,
  // and the comparison is between two ways of spending the same minute.
  const practice = testingBlock('practice');
  const responses = practice.design.trial.response;
  assert.equal(responses.by, 'pair.condition');
  assert.equal(responses.sets.restudy.kind, 'none', 'a restudy pair should ask nothing');
  assert.equal(responses.sets.retrieval.kind, 'text');

  // And the showing phase is four seconds for one and skipped for the other.
  const trials = buildTrials(practice.design, { rng: seededRandom(5), context: practice.context });
  for (const trial of trials) {
    const expected = trial.values.pair.condition === 'restudy' ? testingStimuli.RESTUDY_DISPLAY_MS : 0;
    assert.equal(trial.values.pair.showMs, expected);
  }
});

test('a response phase with nothing bound to it does not wait', () => {
  // The runtime half of the above. Without it a restudy trial would sit on the recall phase
  // waiting for an answer that was never going to be asked for.
  const source = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'Runner.tsx'), 'utf8');
  assert.match(source, /const bound = steps\.some/);
  assert.match(source, /phase\.awaitsResponse && bound/);
});

test('recall typed a week later forgives a slip but not a different word', () => {
  const test = testingBlock('test');
  const trials = buildTrials(test.design, { rng: seededRandom(6), context: test.context });
  const castle = trials.find(t => t.values.pair.target === 'castle');
  assert.ok(castle, 'expected the castle pair');

  for (const answer of ['castle', 'CASTLE', ' castle ', 'castel', 'castles']) {
    assert.equal(isCorrect(test.design, castle, answer), true, `"${answer}" should be accepted`);
  }
  for (const answer of ['cat', 'palace', '']) {
    assert.equal(isCorrect(test.design, castle, answer), false, `"${answer}" should not be accepted`);
  }
});

test('the test gives no feedback, because it is the measure', () => {
  // Telling someone the answer would turn the measurement into another round of learning.
  const test = testingBlock('test');
  assert.equal(test.design.trial.feedback, undefined);
  // Practice does give it — that is what makes retrieval practice practice.
  assert.ok(testingBlock('practice').design.trial.feedback);
});

test('a returning participant is found by name, or refused', () => {
  // Exactly three answers, and the difference matters: no earlier visit, an ambiguous name,
  // or the assignment. Guessing at either of the first two corrupts the comparison.
  const storeSource = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'store.ts'), 'utf8');
  assert.match(storeSource, /export const AMBIGUOUS/);
  assert.match(storeSource, /found\.size > 1\) return AMBIGUOUS/);

  const pageSource = readFileSync(
    join(process.cwd(), 'app', 'run', '[slug]', 'page.tsx'), 'utf8');
  // Refused, not drawn fresh.
  assert.match(pageSource, /setLookupError\('missing'\); return;/);
  assert.match(pageSource, /setLookupError\('ambiguous'\); return;/);
});

test('mock data shows retrieval practice beating rereading a week later', () => {
  const rows = generateMockRows(TESTING);
  const recall = condition => {
    const ofCondition = rows.filter(r => r.stage === 'test' && r.pair_condition === condition);
    return ofCondition.filter(r => r.is_correct).length / ofCondition.length;
  };
  assert.ok(recall('retrieval') > recall('restudy'),
    `tested ${recall('retrieval').toFixed(2)} did not beat reread ${recall('restudy').toFixed(2)}`);
  assert.ok(recall('restudy') > recall('baseline'),
    'rereading did not beat studying once');
});


// ── AF. What a phone shows ────────────────────────────────────────────────────
//
// Found by taking the experiments on a phone, which is what most students use. None of it
// was visible to any test here, because these are all questions about pixels and direction.

test('a stimulus can never be wider than the screen', () => {
  // The longest Hebrew colour word at the size Stroop asks for is wider than a phone, and
  // the half that does not fit is simply missing — which a participant reads as part of the
  // task rather than as a fault.
  const source = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'DisplayView.tsx'), 'utf8');
  // The whole file rather than a slice: splitting on "case " is brittle and was cutting
  // away the very block this checks.
  assert.match(source, /min\(\$\{asked\}px/, 'the requested size is not capped against the viewport');
  assert.match(source, /maxWidth: '86vw'/);
  // `min` only ever shrinks: a short word on a laptop still gets the size it asked for.
  assert.ok(!source.includes('fontSize: `max('),
    'the cap must never make text larger than asked');
});

test('a positioned stimulus and its button use one geometry, and it fits a phone', () => {
  // The two boxes at the sides of serial reaction time ran off a 375px screen. The button IS
  // the answer there, so a participant cannot press what they cannot see.
  const display = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'DisplayView.tsx'), 'utf8');
  const runner = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'Runner.tsx'), 'utf8');

  assert.match(display, /export const POSITIONED_OFFSET = 'min\(180px, 32vw\)'/);
  // One constant, used by both — if they drifted, a button would sit somewhere other than
  // the stimulus it answers for.
  assert.ok(!/calc\(50% [-+] 180px\)/.test(display), 'the display still hard-codes 180px');
  assert.ok(!/calc\(50% [-+] 180px\)/.test(runner), 'the response buttons still hard-code 180px');
  // Both place through positionedPlace, which is built on POSITIONED_OFFSET.
  assert.match(display, /export function positionedPlace[\s\S]*POSITIONED_OFFSET/);
  assert.match(runner, /positionedPlace\(resolve\(opt\.at/);
  assert.match(display, /const where = String\(resolve\(node\.at[\s\S]*positionedPlace\(where, offset\)/);
});

test('text direction follows the content, not the language of the run', () => {
  // "_ _ ? _" marks which letter is being asked about, and every character in it is
  // directionally NEUTRAL — so it takes the direction around it and mirrors on a Hebrew run.
  // The marker would point at the second letter while the question is about the third.
  const source = readFileSync(
    join(process.cwd(), 'lib', 'experiment-runtime', 'DisplayView.tsx'), 'utf8');
  assert.match(source, /const hebrew = \/\[/, 'direction is not decided by the content');
  // An explicit direction wins where the content cannot decide — a marker of underscores
  // and a question mark has none of its own, and has to run the way its word runs.
  assert.match(source, /dir=\{node\.dir \?\? \(hebrew \? 'rtl' : 'ltr'\)\}/);
});

test('the marker points at the letter under test, in a Hebrew word', () => {
  // These stimuli are HEBREW, so a word runs right to left and its third letter is the third
  // FROM THE RIGHT. The marker is made entirely of directionally neutral characters, so it
  // has none of its own: left to right it would mark the third letter from the END, which is
  // a different letter and not the one in question.
  const ws = ports.PORTS.find(p => p.slug === 'wordSuperiority');
  const trials = firstBlock(ws, seededRandom(12));

  // The whole trial is declared right to left, so the marker runs the way the word does.
  for (const phase of ws.trial.phases) {
    if (phase.display?.kind === 'text') {
      assert.equal(phase.display.dir, 'rtl', `phase "${phase.name}" does not run right to left`);
    }
  }

  for (const trial of trials.slice(0, 12)) {
    const marker = String(trial.values.item.shape).split(' ');
    const at = marker.indexOf('?');
    const word = [...String(trial.values.item.stimulus)];
    assert.ok(at >= 0, 'no position is marked');
    assert.equal(marker.length, word.length, 'the marker is not the length of the word');
    // Both are in LOGICAL order and both render right to left, so the marked slot sits over
    // the same letter however either one is displayed.
    assert.equal(word[at], trial.values.item.correctLetter,
      'the marker does not point at the letter that was shown');
    assert.notEqual(trial.values.item.correctLetter, trial.values.item.foilLetter);
    // And the letter really is Hebrew, which is why direction matters here at all.
    assert.match(String(trial.values.item.correctLetter), /[֐-׿]/);
  }
});

test('every Hebrew instruction addresses a group, not one person', () => {
  // The site speaks to a class. A few ports inherited singular forms from their originals —
  // one addressed one woman, another one man — which reads as written for somebody else.
  const singular = [
    'תראי ', 'נסי ', 'הקלידי', 'תחליטי', 'החליטי', 'בטוחה', 'תפתרי', 'תקלידי', 'תתבקשי',
    'דמיין ', 'סרוק ', 'החלט ', 'תקבל ', 'לחץ ', 'הזן ', 'תראה ',
  ];
  const offenders = [];
  for (const def of ports.PORTS) {
    const texts = [def.instructions.he, ...(def.stages ?? []).map(s => s?.instructions?.he)];
    for (const text of texts.filter(Boolean)) {
      for (const form of singular) {
        if (String(text).includes(form)) offenders.push(`${def.slug}: "${form.trim()}"`);
      }
    }
  }
  assert.deepEqual(offenders, [], `singular Hebrew in: ${offenders.join(', ')}`);
});

// ─── An experiment published from the deployed site ───────────────────────────
//
// Publishing writes a database row. It cannot write this repo — the homepage catalogue and
// the lock list are source files, and Vercel's filesystem is read-only at runtime — so the
// registration step that adds a card is skipped in production without saying so. The result
// was an experiment that ran at its URL, appeared on no page, could not be edited again and
// could not be locked, while the wizard reported success.

const PUBLISHED = [
  { slug: 'wmLoadAssociation', title: 'Working Memory Load and Free Association', titleHe: 'עומס זיכרון עבודה', category: 'MEMORY' },
];

test('a published experiment gets a card without a deploy', () => {
  const { experiments, categories } = catalogue.catalogue(PUBLISHED);

  const card = experiments.find(e => e.id === 'wmLoadAssociation');
  assert.ok(card, 'a published experiment still has no card');
  assert.equal(card.href, '/run/wmLoadAssociation', 'the card must point at where it runs');
  assert.ok(card.titleHe, 'the homepage is Hebrew-first, so a card needs a Hebrew title');

  // In the category it declared, not dumped at the end.
  const memory = categories.find(c => c.name === 'MEMORY');
  assert.ok(memory.ids.includes('wmLoadAssociation'), `expected it under MEMORY, got ${memory.ids}`);
});

test('the curated catalogue keeps its order and is never duplicated', () => {
  // lexicalDecisionPairs is both in the source list and published; it must appear once.
  const { experiments, categories } = catalogue.catalogue([
    { slug: 'lexicalDecisionPairs', title: 'Word Pair Lexical Decision', category: 'LANGUAGE' },
    ...PUBLISHED,
  ]);
  const seen = experiments.filter(e => e.id === 'lexicalDecisionPairs');
  assert.equal(seen.length, 1, 'an experiment in both places was listed twice');

  const plain = catalogue.catalogue();
  assert.deepEqual(
    plain.experiments.map(e => e.id),
    catalogue.EXPERIMENTS.map(e => e.id),
    'with nothing published the homepage must be exactly the curated list',
  );
});

test('a retired experiment stays off the homepage', () => {
  // These are still published and still reachable at their URLs — hiding a card is not a
  // way to retire an experiment, which is what exp:unpublish is for. But resurrecting them
  // as cards would undo a deliberate removal.
  const { experiments } = catalogue.catalogue(
    [...catalogue.HIDDEN_SLUGS].map(slug => ({ slug, title: slug, category: 'PERCEPTION' })),
  );
  for (const slug of catalogue.HIDDEN_SLUGS) {
    assert.ok(!experiments.some(e => e.id === slug), `"${slug}" is hidden but got a card`);
  }
});

test('an experiment whose category is unknown is still findable', () => {
  // Better a row called OTHER than an experiment that is published, runnable and invisible.
  const { categories } = catalogue.catalogue([
    { slug: 'oddOne', title: 'Odd One', category: 'PSYCHOPHYSICS' },
  ]);
  const other = categories.find(c => c.name === 'OTHER');
  assert.ok(other?.ids.includes('oddOne'), 'an unrecognised category lost the experiment');

  // And that row does not exist when nothing needs it.
  assert.ok(!catalogue.catalogue().categories.some(c => c.name === 'OTHER'),
    'an empty OTHER row is a heading with nothing under it');
});

test('the lock reaches an experiment published after the build', () => {
  const matcher = middleware.split('export const config')[1] ?? '';
  assert.ok(matcher.includes(`'/run/:path*'`),
    'the matcher enumerates slugs, so anything published later ships unlockable');

  // And the function must not re-impose a list on what the matcher let through: the guard
  // may only turn away a NON-/run path that is not a known hand-built experiment.
  const fn = middleware.split('export const config')[0];
  const guard = /if \(rest\.length === 0 \|\| \(!isRun && !EXPERIMENT_SLUGS\.has\(rest\[0\]\)\)\)/;
  assert.ok(guard.test(fn),
    'the slug list is still gating /run paths, so a new experiment cannot be locked');
});

test('a published experiment can be opened for editing', () => {
  const editable = editableFrom(
    PUBLISHED.map(p => ({ ...p, revision: 2, updatedAt: '2026-09-26' })),
  );
  const row = editable.find(e => e.slug === 'wmLoadAssociation');
  assert.ok(row, 'a published experiment cannot be refined, so it can never be corrected');
  assert.equal(row.builtIn, false);
  assert.equal(row.revision, 2);

  // Retired ones stay out of the edit list too, as they always did.
  const hidden = editableFrom(
    [...catalogue.HIDDEN_SLUGS].map(slug => ({ slug, title: slug, category: 'PERCEPTION' })),
  );
  for (const slug of catalogue.HIDDEN_SLUGS) {
    assert.ok(!hidden.some(e => e.slug === slug), `"${slug}" is retired but offered for editing`);
  }
});
