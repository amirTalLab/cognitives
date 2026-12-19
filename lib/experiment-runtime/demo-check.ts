// The dashboard, checked with demo data.
//
// The validator reads a definition and the dry run plays its trials, but nothing looked at
// what the TEACHER sees. Two paper trials found the same kind of fault again and again there:
// a chart that stays blank, a "chose X" chart counting an answer nobody can give, a demo
// effect that never applies, a stat card with nothing in it. Each was invisible until someone
// opened the dashboard and pressed Mock Data — usually in front of a class.
//
// So every definition's demo data is generated here, the way the Mock Data button does, and
// every chart and stat card is computed from it. What comes out empty is reported, with the
// likely cause. Warnings only: a design can be right and its demo merely thin, and the
// lecturer decides — but they now see it before the class does.

import type { ChartSpec, ExperimentDefinition } from './schema';
import {
  aggregate, aggregateXY, effectApplies, generateMockRows, ORIGINAL_KEY, originalSeriesKey, seriesOfPoints, statValue,
  unmatchedOriginals, withOriginal,
} from './aggregate';
import { buildTrials, lookup, planStages, seededRandom } from './trials';

export interface DemoIssue {
  severity: 'warning';
  message: string;
}

/** Enough simulated participants to fill every chart; few, because this runs on every check. */
const DEMO_PARTICIPANTS = 6;

/** Every number a chart point carries — its value, or one per series. */
function numbersOf(point: Record<string, unknown>): number[] {
  return Object.entries(point)
    .filter(([k, v]) => k !== 'group' && k !== 'sem' && !k.endsWith('__sem') && typeof v === 'number' && Number.isFinite(v))
    .map(([, v]) => v as number);
}

/**
 * Whether the demo shows the paper's finding, on a chart that carries the paper's figures.
 *
 * Only the paper's biggest contrast is compared — its highest group against its lowest, on
 * each line that has figures — so the few demo participants' noise does not raise false
 * alarms. Two faults are reported: the demo going the OTHER way (the reasoning battery's demo
 * once had more people choosing the sure program under "400 will die"), and the demo showing
 * no difference where the paper found one (mental rotation's demo was a flat line).
 */
function demoAgainstPaper(points: Record<string, unknown>[]): string[] {
  const out: string[] = [];
  // On a chart of several lines the class has no single "value" (it is a placeholder), and a
  // paper figure for the whole group cannot say which line it is; only "group|line" figures
  // are compared there, each with its own line.
  const drawnLines = seriesOfPoints(points as never);
  const lines: [string, string, string][] = drawnLines.length ? [] : [[ORIGINAL_KEY, 'value', '']];
  for (const line of drawnLines) lines.push([originalSeriesKey(line), line, ` (${line})`]);
  for (const [paperKey, demoKey, which] of lines) {
    const pairs = points
      .map(p => ({ group: String(p.group), paper: p[paperKey], demo: p[demoKey] }))
      .filter((x): x is { group: string; paper: number; demo: number } =>
        typeof x.paper === 'number' && typeof x.demo === 'number' && Number.isFinite(x.demo));
    if (pairs.length < 2) continue;
    const hi = pairs.reduce((a, b) => (b.paper > a.paper ? b : a));
    const lo = pairs.reduce((a, b) => (b.paper < a.paper ? b : a));
    const paperGap = hi.paper - lo.paper;
    const paperScale = Math.max(Math.abs(hi.paper), Math.abs(lo.paper), 1e-9);
    // A difference the paper itself calls small is not one to hold a demo to.
    if (paperGap < 0.1 * paperScale) continue;
    const demoGap = hi.demo - lo.demo;
    const demoScale = Math.max(Math.abs(hi.demo), Math.abs(lo.demo), 1e-9);
    const said = `the paper has "${hi.group}" ${round(hi.paper)} above "${lo.group}" ${round(lo.paper)}, `
      + `the demo ${round(hi.demo)} and ${round(lo.demo)}`;
    if (demoGap < -0.1 * demoScale) {
      out.push(`the demo shows the opposite of the paper${which} — ${said}. Set "mock" so the demo shows the finding.`);
    } else if (Math.abs(demoGap) < 0.02 * demoScale) {
      out.push(`the demo shows no difference where the paper found one${which} — ${said}. Give "mock" the effect.`);
    }
  }
  return out;
}

const round = (n: number) => (Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 10) / 10);

/** Whether the answers are typed (a number or words) rather than chosen from buttons. */
function typedAnswers(def: ExperimentDefinition): boolean {
  const r = def.trial.response;
  const steps = Array.isArray(r) ? r : 'sets' in r ? Object.values(r.sets).flat() : [r];
  return steps.length > 0 && steps.every(s => s.kind === 'number' || s.kind === 'text' || s.kind === 'wordList');
}

const answerList = (v: ChartSpec['ofResponse']) => (Array.isArray(v) ? v : [v]).map(x => `"${String(x)}"`).join(' or ');

export function demoCheck(def: ExperimentDefinition): DemoIssue[] {
  const issues: DemoIssue[] = [];
  const warn = (message: string) => issues.push({ severity: 'warning', message });
  const spec = def.mock ?? { participants: DEMO_PARTICIPANTS, baseRtMs: 700, baseAccuracy: 0.85 };
  const rows = generateMockRows({ ...def, mock: { ...spec, participants: Math.min(spec.participants || DEMO_PARTICIPANTS, DEMO_PARTICIPANTS) } });
  if (rows.length === 0) return issues;

  for (const chart of def.dashboard?.charts ?? []) {
    const name = `Chart "${chart.title}"`;
    if (chart.kind === 'xy') {
      if (aggregateXY(chart, rows).length === 0) {
        warn(`${name} shows nothing with demo data: no participant has trials on both axes. Check each axis's measure and filter.`);
      }
      continue;
    }
    const points = aggregate(chart, rows);
    if (points.length === 0) {
      warn(`${name} shows nothing with demo data: no trial matches its "groupBy" ("${chart.groupBy}")`
        + `${chart.filter ? ' and filter' : ''}. Check that the field is stored and the filter values are ones the trials have.`);
      continue;
    }
    if (chart.original) {
      const drawn = withOriginal(chart, points);
      // Against the bars actually drawn — groups that come from the items are known only here.
      const missed = unmatchedOriginals(chart, drawn);
      if (missed.length) {
        warn(`${name} has the paper's figures for ${missed.map(m => `"${m}"`).join(', ')}, which match no bar it draws `
          + `(${drawn.map(p => `"${p.group}"`).join(', ')}), so they would not appear. Name them as the bars are named.`);
      }
      for (const problem of demoAgainstPaper(drawn)) warn(`${name}: ${problem}`);
    }
    const values = points.flatMap(p => numbersOf(p as Record<string, unknown>));
    const allZero = values.length > 0 && values.every(v => v === 0);
    if (values.length === 0 || allZero) {
      const why = chart.measure === 'proportion'
        ? typedAnswers(def)
          ? `no demo answer is ${answerList(chart.ofResponse)}. A typed answer is right or wrong in the demo, never a particular wrong answer — `
            + `say how often it is given with an effect's "chooses", e.g. { "factor": "…", "level": "…", "chooses": { "${String([chart.ofResponse ?? ''].flat()[0])}": 0.5 } }`
          : `no demo answer is ${answerList(chart.ofResponse)}. Check that some button's value is exactly that, `
            + 'or, for a choice with no right answer, say how often it is chosen with an effect\'s "chooses"'
        : chart.measure === 'mean'
          ? `"${chart.of ?? 'response'}" is never a number in the demo data. Give "mock.numbers" a typical value for it, or check that it is stored`
          : chart.measure === 'meanRt'
            ? 'no demo trial has a reaction time'
            : chart.measure === 'accuracy'
              ? 'no demo trial is scored correct. Check the correctness rule against the buttons'
              : 'every group is empty';
      warn(`${name} is empty with demo data: ${why}.`);
    }
    // A typed number with no range and no typical value in `mock.numbers`: the demo has no
    // idea of its scale and guesses around 50 — Everest's height came out at 50 m. Say so.
    if (chart.measure === 'mean' && (chart.of ?? 'response') === 'response' && !def.mock?.numbers?.response) {
      const r = def.trial.response;
      const first = Array.isArray(r) ? r[0] : 'sets' in r ? undefined : r;
      if (first?.kind === 'number' && (first.min === undefined || first.max === undefined)) {
        warn(`${name} averages typed numbers, but the demo data does not know their scale and will show placeholders near 50. `
          + 'Give "mock.numbers": { "response": { "mean": … } } — it may come from the item, e.g. "{q.truth}".');
      }
    }
    const seen = new Set(points.map(p => String(p.group)));
    for (const g of chart.groups ?? []) {
      const label = g.label ?? String(g.value);
      if (!seen.has(String(g.value)) && !seen.has(label)) {
        warn(`${name} lists the group "${String(g.value)}", which no demo trial has — check its spelling against the values of "${chart.groupBy}".`);
      }
    }
  }

  for (const stat of def.dashboard?.stats ?? []) {
    const value = statValue(stat, rows);
    if (value === null || !Number.isFinite(value)) {
      warn(`Stat "${stat.label}" has no value with demo data${stat.difference ? ` — check that "${stat.difference.factor}" takes the values "${String(stat.difference.level)}" and "${String(stat.difference.minus)}"` : ''}.`);
    } else if (stat.measure === 'correlation' && typeof stat.original?.value === 'number'
      && Math.abs(stat.original.value - value) > 0.3) {
      // Sternberg's r = .997 was across six condition means; the card is each person's own r
      // across single trials, which no class gets near — the comparison would always "fail".
      warn(`Stat "${stat.label}" puts the paper's r = ${stat.original.value} beside a demo r of ${Math.round(value * 100) / 100}. `
        + 'This card is each participant\'s own correlation across single trials; a paper\'s r across condition means is far higher and not comparable. '
        + 'Keep the paper\'s value only if it too was computed within each participant.');
    }
  }

  // A demo effect that never applies leaves the demo without the very finding it was written
  // to show: the IAT's effect named its block, which effects could not see, and the demo IAT
  // effect came out at -1 ms. Effects may name a trial's values or its block (`stage`).
  const effects = def.mock?.effects ?? [];
  effects.forEach(e => {
    if (!e.chooses) return;
    const rates = Object.values(e.chooses);
    const total = rates.reduce((a, b) => a + (Number(b) || 0), 0);
    if (rates.some(r => !(Number(r) >= 0 && Number(r) <= 1)) || total > 1.0001) {
      warn(`The demo effect on "${e.factor}" = "${String(e.level)}" has "chooses" rates that are not proportions adding up to 1 or less (they add up to ${Math.round(total * 100) / 100}). Write 0.2 for 20%.`);
    }
  });
  let designs: { factors: ExperimentDefinition['factors'] }[] = [def];
  try { designs = [def, ...planStages(def, seededRandom(11)).map(b => b.design)]; } catch { /* the planner's errors are the validator's */ }
  const stairNames = new Set(designs.flatMap(d => d.factors.filter(f => f.staircase).map(f => f.name)));
  for (const name of Object.keys(def.mock?.thresholds ?? {})) {
    if (!stairNames.has(name)) warn(`"mock.thresholds" names "${name}", which is not a staircase factor, so the demo ignores it.`);
  }
  if (effects.length) {
    const applied = new Set<number>();
    try {
      // Several participants, not one: a between-subjects condition (the wording a person is
      // assigned) appears in only some of them, and one plan called its effect "never applies".
      const blocks = [11, 12, 13, 14, 15, 16].flatMap(seed => planStages(def, seededRandom(seed)));
      for (const block of blocks) {
        const trials = buildTrials(block.design, { rng: seededRandom(13), context: block.context });
        for (const trial of trials) {
          const scopes: Record<string, unknown>[] = [{ ...trial.values, stage: block.stage, repetition: block.repetition }];
          // A recall block writes a row per STUDIED item, and an effect may name the item's own
          // fields — serial position's primacy and recency, DRM's critical lure.
          const against = block.design.trial.recall?.against;
          if (against) {
            const items = against.startsWith('{')
              ? lookup(against.slice(1, -1), trial.values)
              : block.design.pools?.[against] ?? def.pools?.[against];
            if (Array.isArray(items)) for (const item of items) if (item && typeof item === 'object') scopes.push(item as Record<string, unknown>);
          }
          effects.forEach((e, i) => {
            if (!applied.has(i) && scopes.some(sc => effectApplies(e, sc))) applied.add(i);
          });
        }
      }
    } catch { return issues; }
    effects.forEach((e, i) => {
      if (!applied.has(i)) {
        warn(`The demo effect on "${e.factor}" = "${String(e.level)}" never applies: no trial has that value, so the demo data will not show it. Check the name and the level.`);
      }
    });
  }

  return issues;
}
