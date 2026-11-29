// Charts of a stored number (measure "mean", lib/experiment-runtime/aggregate.ts): estimates,
// ratings, points, staircase levels, counts. Before it, a dashboard could show accuracy, RT,
// a proportion or a count — and nothing at all about the number a participant typed.
//
//   node --test prompt-tests/mean-measure.test.mjs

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

const { aggregate, measureLabel } = await import('../lib/experiment-runtime/aggregate.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { STOP_SIGNAL } = await import('../lib/experiment-runtime/paradigms.ts');

const row = (participant, anchor, response, extra = {}) =>
  ({ session_id: participant, participant_name: participant, anchor, response: String(response), is_correct: null, reaction_time_ms: 900, trial_index: 0, ...extra });

test('a typed estimate is averaged per group', () => {
  const rows = [row('a', 'low', 20), row('a', 'low', 30), row('b', 'low', 40), row('a', 'high', 80), row('b', 'high', 100)];
  const points = aggregate({ title: 'Estimate', kind: 'bar', groupBy: 'anchor', measure: 'mean', of: 'response' }, rows);
  const by = Object.fromEntries(points.map(p => [p.group, p.value]));
  // Per participant first (a: 25, b: 40), then across them — so one fast typer does not count double.
  assert.equal(by.low, 32.5);
  assert.equal(by.high, 90);
});

test('a stored payload number is averaged, dotted names read the flattened way', () => {
  const rows = [row('a', 'x', 'none', { ssd: 250 }), row('a', 'x', 'none', { ssd: 350 }), row('a', 'x', 'left', { item_value: 4 })];
  const [ssd] = aggregate({ title: 'SSD', kind: 'bar', groupBy: 'anchor', measure: 'mean', of: 'ssd' }, rows);
  assert.equal(ssd.value, 300, 'rows without the number are left out, not counted as zero');
  const [dotted] = aggregate({ title: 'V', kind: 'bar', groupBy: 'anchor', measure: 'mean', of: 'item.value' }, rows);
  assert.equal(dotted.value, 4);
});

test('the axis is labelled with what is averaged', () => {
  assert.equal(measureLabel({ title: 't', groupBy: 'g', measure: 'mean', of: 'ssd' }, {}), 'Mean ssd');
});

test('a mean with nothing to average, or an unknown measure, is an error', () => {
  const def = JSON.parse(JSON.stringify(STOP_SIGNAL));
  def.dashboard.charts.push({ kind: 'bar', title: 'Delay', groupBy: 'type', measure: 'mean' });
  assert.ok(validate(def).some(i => i.severity === 'error' && /"of" naming the stored number/.test(i.message)));

  def.dashboard.charts[2] = { kind: 'bar', title: 'Delay', groupBy: 'type', measure: 'average', of: 'ssd' };
  assert.ok(validate(def).some(i => i.severity === 'error' && /one of accuracy, meanRt, proportion, count or mean/.test(i.message)));
});

test('a mean of a stored field is valid; of an unstored one, warned', () => {
  const def = JSON.parse(JSON.stringify(STOP_SIGNAL));
  def.dashboard.charts.push({ kind: 'line', title: 'Stop-signal delay', groupBy: 'type', measure: 'mean', of: 'ssd' });
  assert.deepEqual(validate(def).filter(i => i.severity === 'error'), []);
  def.dashboard.charts[2].of = 'nothingStored';
  assert.ok(validate(def).some(i => i.severity === 'warning' && /averages "nothingStored"/.test(i.message)));
});
