// The displays that move: dots, sequence, moving and overlay (lib/experiment-runtime/motion.ts,
// the validator's display checks, and practice-only values).
//
// What can be checked without a browser is the arithmetic — how many dots carry the signal,
// which way they go, which letter of a stream is on screen at 120ms — and the validator.
// Those are exactly the parts that look fine on screen when they are wrong: a field at 50%
// coherence instead of 5% still looks like moving dots. The drawing itself is covered by
// tests/run-motion-display.spec.ts.
//
//   node --test prompt-tests/motion.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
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

const { validate, DISPLAY_KINDS } = await import('../lib/experiment-runtime/validate.ts');
const { buildTrials, seededRandom } = await import('../lib/experiment-runtime/trials.ts');
const { dotParams, dotField, sequenceIndex, sequenceLength, movingAt, MAX_DOTS } =
  await import('../lib/experiment-runtime/motion.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const warnings = def => validate(def).filter(i => i.severity === 'warning').map(i => i.message);

/** A small valid direction task drawn entirely with the built-in `dots` display. */
function dotsDef(dots = {}, extra = {}) {
  return {
    slug: 'dotsTest',
    version: 1,
    title: 'Dots',
    titleHe: 'נקודות',
    category: 'PERCEPTION',
    instructions: { en: 'Watch the dots.', he: 'הסתכלו על הנקודות.' },
    factors: [
      { name: 'direction', levels: [0, 180] },
      { name: 'coherence', levels: [10, 40] },
    ],
    repetitions: 4,
    practice: { count: 4, feedback: true },
    trial: {
      phases: [
        { name: 'fixation', display: { kind: 'fixation' }, durationMs: 500 },
        {
          name: 'dots',
          display: { kind: 'dots', coherence: '{coherence}', direction: '{direction}', ...dots },
          durationMs: 1000,
        },
        { name: 'response', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true },
      ],
      response: {
        kind: 'choice',
        options: [
          { label: 'Right', labelHe: 'ימין', value: '0' },
          { label: 'Left', labelHe: 'שמאל', value: '180' },
        ],
      },
      correct: { kind: 'matchesFactor', factor: 'direction' },
    },
    store: ['direction', 'coherence'],
    dashboard: { charts: [{ title: 'Accuracy', groupBy: 'coherence', measure: 'accuracy' }] },
    ...extra,
  };
}

/** Same task with the stimulus phase's display replaced. */
function withDisplay(display, phase = {}) {
  const def = dotsDef();
  def.trial.phases[1] = { name: 'stim', display, durationMs: 1000, ...phase };
  return def;
}

// ── Dot field arithmetic ────────────────────────────────────────────────────

test('dot settings: defaults, a percent coherence, and clamping', () => {
  const p = dotParams({ coherence: 5, direction: 90 });
  assert.equal(p.coherence, 0.05);
  assert.equal(p.count, 100);
  assert.equal(p.size, 360);
  assert.equal(p.noise, 'position');
  assert.equal(p.signal, 'same');
  assert.equal(p.aperture, 'circle');
  assert.equal(dotParams({ coherence: 250 }).coherence, 1);
  assert.equal(dotParams({ coherence: -3 }).coherence, 0);
  assert.equal(dotParams({ count: 1e6 }).count, MAX_DOTS);
  // A bound value that arrives as a string still reads as a number.
  assert.equal(dotParams({ coherence: '10', direction: '45' }).coherence, 0.1);
  assert.equal(dotParams({ noise: 'sideways' }).noise, 'position', 'an unknown noise falls back');
});

test('the number of signal dots is exact, not a coin flip per dot', () => {
  for (const [coherence, count, expected] of [[5, 110, 6], [10, 110, 11], [50, 100, 50], [0, 80, 0], [100, 40, 40]]) {
    for (const signal of ['same', 'fresh']) {
      const field = dotField(dotParams({ coherence, count, signal }), seededRandom(7));
      for (let s = 0; s < 20; s++) {
        assert.equal(field.dots.filter(d => d.signal).length, expected, `${coherence}% of ${count} (${signal})`);
        field.step(16);
      }
    }
  }
});

test('signal dots move the stated distance in the stated direction (90° is up)', () => {
  for (const [direction, dx, dy] of [[0, 1, 0], [90, 0, -1], [180, -1, 0], [270, 0, 1]]) {
    const field = dotField(dotParams({ coherence: 100, count: 30, direction, speed: 100, size: 2000 }), seededRandom(3));
    const before = field.dots.map(d => ({ x: d.x, y: d.y }));
    field.step(100); // 100 px/s for 0.1 s = 10 px
    let checked = 0;
    field.dots.forEach((d, i) => {
      const moved = Math.hypot(d.x - before[i].x, d.y - before[i].y);
      if (moved > 11) return; // replotted after leaving the aperture
      checked++;
      assert.ok(Math.abs(d.x - before[i].x - dx * 10) < 1e-9, `x at ${direction}°`);
      assert.ok(Math.abs(d.y - before[i].y - dy * 10) < 1e-9, `y at ${direction}°`);
    });
    assert.ok(checked > 20, 'most dots should simply have moved');
  }
});

test('"fresh" picks a new signal set every step; "same" keeps it', () => {
  const ids = field => field.dots.map((d, i) => (d.signal ? i : -1)).filter(i => i >= 0).join(',');
  const fresh = dotField(dotParams({ coherence: 20, count: 100, signal: 'fresh' }), seededRandom(11));
  fresh.step(16);
  const a = ids(fresh);
  fresh.step(16);
  assert.notEqual(ids(fresh), a);
  const same = dotField(dotParams({ coherence: 20, count: 100, signal: 'same' }), seededRandom(11));
  const b = ids(same);
  for (let i = 0; i < 10; i++) same.step(16);
  assert.equal(ids(same), b);
});

test('every dot stays inside the aperture, whatever the noise', () => {
  for (const noise of ['position', 'direction', 'walk']) {
    for (const aperture of ['circle', 'square']) {
      const p = dotParams({ coherence: 30, count: 200, noise, aperture, speed: 600, lifetimeMs: 200 });
      const field = dotField(p, seededRandom(5));
      const R = p.size / 2;
      for (let s = 0; s < 120; s++) {
        field.step(16);
        for (const d of field.dots) {
          const inside = aperture === 'square'
            ? Math.abs(d.x) <= R + 1e-9 && Math.abs(d.y) <= R + 1e-9
            : Math.hypot(d.x, d.y) <= R + 1e-9;
          assert.ok(inside, `${noise}/${aperture}: a dot at (${d.x}, ${d.y}) is outside`);
        }
      }
    }
  }
});

test('a limited lifetime replots dots, staggered rather than all at once', () => {
  const field = dotField(dotParams({ coherence: 100, count: 200, lifetimeMs: 100, speed: 1, size: 4000 }), seededRandom(9));
  const before = field.dots.map(d => ({ x: d.x, y: d.y }));
  field.step(20);
  const jumped = field.dots.filter((d, i) => Math.hypot(d.x - before[i].x, d.y - before[i].y) > 5).length;
  // About a fifth of the dots reach 100ms in any 20ms window.
  assert.ok(jumped > 10 && jumped < 90, `${jumped} of 200 replotted in one 20ms step`);
});

test('the same seed draws the same field', () => {
  const p = dotParams({ coherence: 10, count: 50, signal: 'fresh' });
  const a = dotField(p, seededRandom(42)), b = dotField(p, seededRandom(42));
  for (let i = 0; i < 5; i++) { a.step(16); b.step(16); }
  assert.deepEqual(a.dots, b.dots);
});

// ── Streams and gliding objects ─────────────────────────────────────────────

test('a stream shows each item for itemMs, then a gap, then stops', () => {
  // The exposure stream: ten letters, 33ms on and 17ms off.
  assert.equal(sequenceIndex(0, 10, 33, 17, false), 0);
  assert.equal(sequenceIndex(32.9, 10, 33, 17, false), 0);
  assert.equal(sequenceIndex(33, 10, 33, 17, false), -1, 'the gap');
  assert.equal(sequenceIndex(50, 10, 33, 17, false), 1);
  assert.equal(sequenceIndex(455, 10, 33, 17, false), 9);
  assert.equal(sequenceIndex(500, 10, 33, 17, false), -1, 'after the last item');
  assert.equal(sequenceLength(10, 33, 17), 500);
  // With no gap the items run back to back.
  assert.equal(sequenceIndex(99, 3, 100, 0, false), 0);
  assert.equal(sequenceIndex(100, 3, 100, 0, false), 1);
  // repeat: flicker and apparent motion go round until the phase ends.
  assert.equal(sequenceIndex(250, 2, 50, 0, true), 1);
  assert.equal(sequenceIndex(1000, 2, 50, 0, true), 0);
  assert.equal(sequenceIndex(10, 0, 50, 0, true), -1, 'an empty stream shows nothing');
  assert.equal(sequenceIndex(10, 3, 0, 0, true), -1, 'a zero item time shows nothing');
});

test('a moving object goes from → to, and loops, bounces or vanishes as asked', () => {
  const base = { from: { x: -100, y: 0 }, to: { x: 100, y: 0 }, durationMs: 1000, delayMs: 0, repeat: 'none', spin: 0, hideAtEnd: false };
  assert.equal(movingAt(0, base).x, -100);
  assert.equal(movingAt(500, base).x, 0);
  assert.equal(movingAt(5000, base).x, 100, 'stops at the end');
  assert.equal(movingAt(5000, base).visible, true);
  assert.equal(movingAt(1000, { ...base, hideAtEnd: true }).visible, false);
  assert.equal(movingAt(999, { ...base, hideAtEnd: true }).visible, true);
  assert.equal(movingAt(1500, { ...base, repeat: 'loop' }).x, 0);
  assert.equal(movingAt(1500, { ...base, repeat: 'bounce' }).x, 0);
  assert.equal(movingAt(1750, { ...base, repeat: 'bounce' }).x, -50);
  assert.equal(movingAt(300, { ...base, delayMs: 500 }).x, -100, 'waits for its delay');
  assert.equal(movingAt(2000, { ...base, spin: 90 }).angle, 180);
});

// ── The validator ──────────────────────────────────────────────────────────

test('a task drawn with the built-in dots display is valid', () => {
  assert.deepEqual(errors(dotsDef()), []);
  assert.deepEqual(errors(dotsDef({ count: 200, speed: 300, signal: 'fresh', noise: 'walk', aperture: 'square', frameMs: 50, lifetimeMs: 200 })), []);
});

test('a display kind that does not exist is an error, with the likely one named', () => {
  for (const [kind, guess] of [['randomDots', 'dots'], ['rdk', 'dots'], ['rsvp', 'sequence'], ['animation', 'moving'], ['layers', 'overlay']]) {
    const found = errors(withDisplay({ kind }));
    assert.equal(found.length, 1, kind);
    assert.match(found[0], new RegExp(`"${kind}" display, which does not exist`));
    assert.match(found[0], new RegExp(`Did you mean "${guess}"`));
  }
  assert.match(errors(withDisplay({ text: 'hi' })).join('\n'), /has no "kind"/);
});

test('displays are checked wherever they are: nested, in options, in later blocks', () => {
  const nested = withDisplay({ kind: 'overlay', items: [{ kind: 'fixation' }, { kind: 'stack', items: [{ kind: 'wiggle' }] }] });
  assert.match(errors(nested).join('\n'), /display → items #2 → items #1 is a "wiggle" display/);

  const option = dotsDef();
  option.trial.response.options[0].display = { kind: 'arow' };
  assert.match(errors(option).join('\n'), /Option "0".*"arow" display/);

  const staged = dotsDef({}, {
    stages: [{
      name: 'later',
      factors: [{ name: 'x', levels: [1, 2] }],
      repetitions: 2,
      trial: {
        phases: [{ name: 'show', display: { kind: 'sparkle' }, awaitsResponse: true, startsClock: true }],
        response: { kind: 'choice', options: [{ value: '1', label: '1' }, { value: '2', label: '2' }] },
        correct: { kind: 'matchesFactor', factor: 'x' },
      },
      store: ['x'],
    }],
  });
  assert.match(errors(staged).join('\n'), /block "later".*"sparkle"/);
});

test('dots: required fields, a percent coherence and sane counts', () => {
  assert.match(errors(withDisplay({ kind: 'dots', direction: 0 })).join('\n'), /needs "coherence"/);
  assert.match(errors(withDisplay({ kind: 'dots', coherence: 10 })).join('\n'), /needs "direction"/);
  assert.match(errors(withDisplay({ kind: 'dots', coherence: 150, direction: 0 })).join('\n'), /percent from 0 to 100/);
  assert.match(errors(withDisplay({ kind: 'dots', coherence: 10, direction: 0, count: 5000 })).join('\n'), /between 1 and 1000/);
  assert.match(errors(withDisplay({ kind: 'dots', coherence: 10, direction: 0, noise: 'pink' })).join('\n'), /"noise" is "pink"/);
  assert.match(errors(withDisplay({ kind: 'dots', coherence: 10, direction: 0, frameMs: 0 })).join('\n'), /"frameMs" must be a positive/);
  // 0.05 is almost certainly 5% written as a fraction — a warning, because 0.05% is legal.
  assert.match(warnings(withDisplay({ kind: 'dots', coherence: 0.05, direction: 0 })).join('\n'), /PERCENT\. Write 5 for 5%/);
});

test('sequence: needs a clock and something to show; a list item is in scope', () => {
  assert.match(errors(withDisplay({ kind: 'sequence', items: [{ kind: 'text', text: 'A' }] })).join('\n'), /needs "itemMs"/);
  assert.match(errors(withDisplay({ kind: 'sequence', itemMs: 100 })).join('\n'), /needs "items".*or "from"/);
  assert.match(errors(withDisplay({ kind: 'sequence', itemMs: -5, items: [{ kind: 'blank' }] })).join('\n'), /positive number of milliseconds/);

  const stream = dotsDef();
  stream.pools = { streams: [{ id: 'a', letters: [{ ch: 'K', color: '#000' }], answer: 'K' }] };
  stream.factors.push({ name: 'stream', from: 'streams' });
  stream.trial.phases[1] = {
    name: 'stream', durationMs: 500,
    display: { kind: 'sequence', from: '{stream.letters}', as: 'letter', itemMs: 33, gapMs: 17,
      item: { kind: 'text', text: '{letter.ch}', color: '{letter.color}' } },
  };
  assert.deepEqual(errors(stream), [], 'the "letter" scope is opened by the sequence');

  // A reference to a scope nobody opened is still caught.
  stream.trial.phases[1].display.item.text = '{nope.ch}';
  assert.match(errors(stream).join('\n'), /"\{nope\.ch\}" is referenced/);
});

test('a fixed stream longer than its phase is a warning', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ kind: 'text', text: String(i) }));
  const def = withDisplay({ kind: 'sequence', items, itemMs: 100 }, { durationMs: 500 });
  assert.match(warnings(def).join('\n'), /lasting 1000ms, but the phase lasts 500ms/);
  assert.ok(!/lasting/.test(warnings(withDisplay({ kind: 'sequence', items, itemMs: 50 }, { durationMs: 500 })).join('\n')));
});

test('moving and overlay are checked', () => {
  assert.deepEqual(errors(withDisplay({ kind: 'moving', content: { kind: 'shape', shape: 'circle' }, from: { x: -200, y: 0 }, to: { x: 200, y: 0 }, durationMs: 1000 })), []);
  assert.match(errors(withDisplay({ kind: 'moving', from: { x: 0, y: 0 }, to: { x: 1, y: 0 } })).join('\n'), /needs "content"/);
  assert.match(errors(withDisplay({ kind: 'moving', content: { kind: 'fixation' }, to: { x: 5 } })).join('\n'), /"to" must be a point/);
  assert.match(errors(withDisplay({ kind: 'moving', content: { kind: 'fixation' }, spin: 90, repeat: 'forever' })).join('\n'), /"repeat" is "forever"/);
  assert.match(errors(withDisplay({ kind: 'overlay' })).join('\n'), /"items" as a list/);
  assert.deepEqual(errors(withDisplay({ kind: 'overlay', items: [{ kind: 'dots', coherence: 5, direction: 90 }, { kind: 'fixation' }] })), []);
});

test('a positioned display with its content under another name is caught', () => {
  // experiments/simonTask.json shipped like this: "position" and "item" instead of "at" and
  // "content", which drew nothing at all.
  const found = errors(withDisplay({ kind: 'positioned', position: 'left', item: { kind: 'fixation' } }));
  assert.match(found.join('\n'), /"positioned" display needs "content"/);
});

// ── Practice made easier ───────────────────────────────────────────────────

test('practice.set changes practice trials only', () => {
  const def = dotsDef({}, { practice: { count: 4, feedback: true, set: { coherence: 60 } } });
  assert.deepEqual(errors(def), []);
  const practice = buildTrials(def, { practice: true });
  assert.equal(practice.length, 4);
  assert.ok(practice.every(t => t.values.coherence === 60));
  // The direction is still drawn, so practice still rehearses the whole task.
  assert.ok(practice.every(t => [0, 180].includes(t.values.direction)));
  const main = buildTrials(def);
  assert.ok(main.every(t => t.values.coherence === 10 || t.values.coherence === 40));
});

test('practice.set must name factors', () => {
  const def = dotsDef({}, { practice: { count: 4, feedback: true, set: { coherance: 60 } } });
  assert.match(errors(def).join('\n'), /sets "coherance", which is not a factor/);
});

// ── Renderer, schema and validator agree ───────────────────────────────────

test('every display kind the validator accepts is drawn by the renderer and documented', () => {
  const view = readFileSync(join(process.cwd(), 'lib', 'experiment-runtime', 'DisplayView.tsx'), 'utf8');
  const schema = readFileSync(join(process.cwd(), 'lib', 'experiment-runtime', 'schema.ts'), 'utf8');
  for (const kind of DISPLAY_KINDS) {
    assert.match(view, new RegExp(`case '${kind}':`), `DisplayView does not draw "${kind}"`);
    assert.match(schema, new RegExp(`kind: '${kind}'`), `schema.ts does not document "${kind}"`);
  }
  // And nothing the schema declares is missing from the validator's list.
  const declared = [...schema.matchAll(/\|\s*\{\s*kind: '([a-zA-Z]+)'/g)].map(m => m[1]);
  const displaySection = schema.slice(schema.indexOf('export type Display ='), schema.indexOf('export interface Phase'));
  for (const kind of [...displaySection.matchAll(/kind: '([a-zA-Z]+)'/g)].map(m => m[1])) {
    assert.ok(DISPLAY_KINDS.includes(kind), `schema declares "${kind}" but the validator does not know it`);
  }
  assert.ok(declared.length > 0);
});

test('the website prompts point motion at the built-in displays first', () => {
  const prompts = readFileSync(join(process.cwd(), 'lib', 'create-project', 'prompts.ts'), 'utf8');
  for (const kind of ['dots', 'sequence', 'moving', 'overlay']) {
    assert.match(prompts, new RegExp(`"${kind}"`), `prompts.ts never names "${kind}"`);
  }
});

test('no experiment file here uses a script for what a display kind draws', () => {
  const dir = join(process.cwd(), 'experiments');
  for (const name of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const def = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    assert.deepEqual(errors(def), [], name);
    const scripts = JSON.stringify(def).match(/"script":"[^"]*coheren/g);
    assert.equal(scripts, null, `${name} draws moving dots in a script; use the "dots" display`);
  }
});
