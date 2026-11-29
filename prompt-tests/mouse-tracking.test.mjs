// Mouse tracking (lib/experiment-runtime/mouse.ts): the measures taken from a pointer path —
// how far it strays from the straight line, when it starts, how often it changes direction,
// and the path itself at 21 even moments. The recording in a browser is covered by
// tests/run-mouse-tracking.spec.ts.
//
//   node --test prompt-tests/mouse-tracking.test.mjs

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

const { trackMeasures, PATH_POINTS } = await import('../lib/experiment-runtime/mouse.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { MOUSE_TRACKING } = await import('../lib/experiment-runtime/paradigms.ts');

/** From the bottom centre to the top-left corner in `n` steps, bowed toward the right by `bow`. */
function path(n, bow, still = 0) {
  const out = [];
  for (let i = 0; i < still; i++) out.push({ t: i * 10, x: 0.5, y: 0.9 });
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    out.push({ t: (still + i) * 10, x: 0.5 - 0.4 * f + bow * Math.sin(Math.PI * f), y: 0.9 - 0.8 * f });
  }
  return out;
}

test('a straight path has almost no deviation and no direction changes', () => {
  const m = trackMeasures(path(30, 0), 'mouse');
  assert.ok(m.track_max_deviation < 0.01, String(m.track_max_deviation));
  assert.equal(m.track_x_flips, 0);
  assert.equal(m.track_pointer, 'mouse');
});

test('a path bowed toward the other answer deviates, and turns back once', () => {
  const m = trackMeasures(path(30, 0.3), 'mouse');
  assert.ok(m.track_max_deviation > 0.25, String(m.track_max_deviation));
  assert.equal(m.track_x_flips, 1, 'out toward the other side, then back');
});

test('initiation is when the hand first really moves', () => {
  const m = trackMeasures(path(20, 0, 15), 'mouse');
  assert.ok(m.track_initiation_ms >= 150 && m.track_initiation_ms <= 170, String(m.track_initiation_ms));
});

test('the path is resampled to 21 even moments, from the start to the click', () => {
  const s = path(57, 0.2);
  const m = trackMeasures(s, 'mouse');
  assert.equal(m.track_path.length, PATH_POINTS);
  assert.deepEqual(m.track_path[0], [0.5, 0.9]);
  assert.deepEqual(m.track_path[PATH_POINTS - 1], [Math.round(s.at(-1).x * 1000) / 1000, Math.round(s.at(-1).y * 1000) / 1000]);
});

test('too few points, or a tap with no movement, gives no measures rather than wrong ones', () => {
  assert.equal(trackMeasures([], 'touch').track_max_deviation, null);
  assert.equal(trackMeasures([{ t: 0, x: 0.5, y: 0.5 }], 'touch').track_path, null);
  const tap = trackMeasures([{ t: 0, x: 0.5, y: 0.5 }, { t: 90, x: 0.501, y: 0.5 }], 'touch');
  assert.equal(tap.track_max_deviation, null, 'no line to deviate from');
  assert.equal(tap.track_initiation_ms, null);
  assert.equal(tap.track_pointer, 'touch');
});

test('the worked example is valid, and its deviation chart reads a stored field', () => {
  assert.deepEqual(validate(MOUSE_TRACKING).filter(i => i.severity !== 'info'), []);
});

test('"track" belongs on a choice, and is true or false', () => {
  const def = JSON.parse(JSON.stringify(MOUSE_TRACKING));
  def.trial.response.track = 'yes';
  assert.ok(validate(def).some(i => i.severity === 'error' && /"track" is true or false/.test(i.message)));

  const rating = JSON.parse(JSON.stringify(MOUSE_TRACKING));
  rating.trial.response = { kind: 'rating', min: 1, max: 7, track: true };
  rating.trial.correct = { kind: 'none' };
  assert.ok(validate(rating).some(i => i.severity === 'error' && /belongs on a "choice" answer/.test(i.message)));
});

test('without tracking, a chart of the path is warned as reading nothing', () => {
  const def = JSON.parse(JSON.stringify(MOUSE_TRACKING));
  delete def.trial.response.track;
  assert.ok(validate(def).some(i => i.severity === 'warning' && /averages "track_max_deviation"/.test(i.message)));
});
