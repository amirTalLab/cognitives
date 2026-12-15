// Aggregating stored rows into what a chart needs, and generating mock rows when there
// are none.
//
// Both live here because they are the same shape of problem: a definition says what it
// measures, and this file turns that into numbers. Keeping the mock generator generic is
// what lets a brand-new experiment demo on day one — the sixteen hand-written experiments
// each needed a bespoke generator, and that is 16 files of work this replaces.

import type { Bound, ChartSpec, ExperimentDefinition, PoolItem, TrialDesign } from './schema';
import {
  buildTrials, correctRuleFor, isCorrect, locationParts, lookup, MISSED, NO_RESPONSE, planStages, RECALLED, resolve, seededRandom, SHOWN, stepStaircase, typedCredit,
} from './trials';
import type { StairState } from './trials';

/** A stored trial, flattened — the fixed spine plus the definition's payload keys. */
export interface ResultRow {
  session_id: string;
  participant_name: string;
  trial_index: number;
  is_practice: boolean;
  response: string;
  is_correct: boolean | null;
  /** Null when nothing was timed: a timeout, or a press that came too early. */
  reaction_time_ms: number | null;
  /**
   * Which published version of the experiment this trial ran under. Null or absent for
   * trials collected before revisions existed, or from a built-in experiment.
   */
  definition_revision?: number | null;
  [key: string]: unknown;
}

/** Reads a dotted path such as "trialType.validity" out of a trial's values. */
function valueAt(values: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>(
    (acc, key) => (acc === null || acc === undefined ? undefined : (acc as Record<string, unknown>)[key]),
    values);
}

const NAMES = ['Noa', 'Yael', 'Tamar', 'Shira', 'Maya', 'Ori', 'Amit', 'Itai',
  'Lior', 'Rotem', 'Omer', 'Talia', 'Dani', 'Gal', 'Yuval'];

/**
 * Builds a deterministic mock dataset that shows the definition's stated effect.
 *
 * Deterministic so a lecturer can rehearse a class and see the same chart twice, and so a
 * screenshot stays valid. Each simulated participant gets their own speed and ability
 * offset, otherwise the by-participant charts are a flat line and the class learns the
 * wrong lesson about individual differences.
 */
export function generateMockRows(def: ExperimentDefinition): ResultRow[] {
  const spec = def.mock ?? { participants: 15, baseRtMs: 700, baseAccuracy: 0.85 };
  const rows: ResultRow[] = [];
  const meanFields = meanFieldsOf(def);

  for (let p = 0; p < spec.participants; p++) {
    const rng = seededRandom(p * 1000 + 7);
    const name = NAMES[p % NAMES.length] + (p >= NAMES.length ? ` ${Math.floor(p / NAMES.length) + 1}` : '');
    const speed = 0.85 + rng() * 0.35;          // individual speed factor
    const ability = (rng() - 0.5) * 0.12;       // individual accuracy offset

    // EVERY block, not just the first. A multi-block experiment's dashboard asks about its
    // later blocks — DRM's figures are almost all about recall and recognition — so a mock
    // set covering only the opening block leaves the whole dashboard empty, which is
    // precisely when a lecturer reaches for the Mock Data toggle.
    const plan = planStages(def, rng);
    const multiBlock = plan.length > 1;

    for (const block of plan) {
      const design = block.design;
      const switching = design.factors.some(f => f.switchAfter);
      const stamp: Record<string, unknown> = {
        ...(multiBlock ? { stage: block.stage } : {}),
        ...(block.repetition !== undefined ? { repetition: block.repetition } : {}),
      };

      // Staircases run as the task runs them: each starts at `start` in every block and steps
      // with this demo participant's answers. Drawn at `start` for every trial instead, the
      // pitch staircase was a flat line and its threshold card showed the starting value.
      const stairRules = design.factors.filter(f => f.staircase && typeof f.staircase.start === 'number' && !f.derivedFrom);
      const stairs: Record<string, StairState> = Object.fromEntries(
        stairRules.map(f => [f.name, { level: f.staircase!.start, right: 0, wrong: 0 }]));

      /** How likely this item is to go right, given the effects that name its values. */
      const chanceFor = (values: Record<string, unknown>, chance = 0.02) => {
        let acc = spec.baseAccuracy + ability;
        // At a staircase's level, the demo participant is as good as that level is easy: about
        // three in four right at their threshold, nearly always right well above it, at chance
        // well below. Only on the trials the staircase covers (`when`).
        for (const f of stairRules) {
          const rule = f.staircase!;
          if (rule.when && String(values[rule.when.factor]) !== String(rule.when.is)) continue;
          const level = Number(values[f.name]);
          if (!Number.isFinite(level)) continue;
          const easier = rule.harder === 'higher' ? -1 : 1;
          const hardEnd = rule.harder === 'higher' ? rule.max : rule.min;
          const threshold = spec.thresholds?.[f.name]
            ?? (hardEnd !== undefined ? (rule.start + hardEnd) / 2 : rule.start - easier * 4 * rule.step);
          const spread = Math.max(Math.abs(rule.start - threshold) / 2, rule.step);
          const ease = (easier * (level - threshold)) / spread;
          acc = chance + (0.98 - chance) / (1 + Math.exp(-ease * 1.1)) + ability;
        }
        for (const effect of spec.effects ?? []) {
          if (!effectApplies(effect, values)) continue;
          acc += effect.accuracyDelta ?? 0;
        }
        return Math.min(0.99, Math.max(0.02, acc));
      };

      // A block bounded by a clock offers far more trials than anyone finishes — that is how
      // it guarantees it never runs out. Mocking all of them would say every participant
      // answered ninety sums in thirty seconds, so only as many as the time allows are kept.
      const built = buildTrials(design, { rng, context: block.context });
      const affordable = design.endsAfterMs
        ? Math.max(1, Math.round(design.endsAfterMs / (spec.baseRtMs * speed + 300)))
        : built.length;

      for (const planned of built.slice(0, affordable)) {
        // Written into the trial, as the runner does, so its scoring and stored row see the level.
        const trial = stairRules.length
          ? { ...planned, values: { ...planned.values, ...Object.fromEntries(Object.entries(stairs).map(([k, st]) => [k, st.level])) } }
          : planned;
        const stored: Record<string, unknown> = {};
        for (const key of design.store) {
          stored[key.replace(/\./g, '_')] = key.split('.').reduce<unknown>(
            (acc2, k) => (acc2 as Record<string, unknown>)?.[k], trial.values as unknown);
        }
        const base = {
          session_id: `mock-${p}`,
          participant_name: name,
          trial_index: trial.index,
          is_practice: false,
        };

        // A block that asks nothing presents and moves on, exactly as the runner records it.
        if (responseValues(design).length === 0 && design.trial.response
            && !Array.isArray(design.trial.response) && !('sets' in design.trial.response)
            && design.trial.response.kind === 'none') {
          rows.push({ ...base, response: SHOWN, is_correct: null, reaction_time_ms: null, ...stamp, ...stored });
          continue;
        }

        // A recall block answers once about many items, so it produces a row per studied
        // word — the shape the runner writes, and the only shape a serial-position curve or
        // a lure rate can be drawn from.
        // A FREE list — "name as many uses as you can" — has no studied pool to check
        // against, so the mock invents a plausible NUMBER of ideas rather than plausible
        // ideas. How many is the measure of a divergent task, and a preview that showed an
        // empty fluency chart would be showing a lecturer the opposite of the finding.
        if (design.trial.recall && !design.trial.recall.against) {
          const ideas = Math.max(2, Math.round((5 + rng() * 6) / speed));
          for (let i = 1; i <= ideas; i++) {
            rows.push({
              ...base,
              response: `idea ${i}`,
              is_correct: null,
              reaction_time_ms: null,
              ...stamp,
              ...stored,
              outputPosition: i,
            });
          }
          continue;
        }

        if (design.trial.recall?.against) {
          const against = design.trial.recall.against;
          const probes = (against.startsWith('{')
            ? valueAt(trial.values, against.slice(1, -1))
            : design.pools?.[against] ?? def.pools?.[against]) as PoolItem[] | undefined;
          let output = 0;
          for (const item of probes ?? []) {
            const came = rng() < chanceFor(item as Record<string, unknown>);
            if (came) output++;
            rows.push({
              ...base,
              response: came ? RECALLED : MISSED,
              is_correct: null,
              reaction_time_ms: null,
              ...stamp,
              ...stored,
              ...(item as Record<string, unknown>),
              outputPosition: came ? output : null,
            });
          }
          continue;
        }

        // What an effect may name: the trial's values, and the BLOCK it is in. The effect of an
        // IAT is the block — "incompatible" — and an effect keyed on `stage` never matched,
        // so the demo IAT showed no effect at all.
        const scope: Record<string, unknown> = {
          ...trial.values,
          stage: block.stage,
          ...(block.repetition !== undefined ? { repetition: block.repetition } : {}),
        };
        let rt = spec.baseRtMs;
        for (const effect of spec.effects ?? []) {
          // Read as a path, so an effect can name a pool field such as "trialType.validity".
          if (!effectApplies(effect, scope)) continue;
          rt += (effect.rtDeltaMs ?? 0) + (effect.rtPerTrialMs ?? 0) * trial.index;
        }

        // A value the experiment could really have produced, so proportion charts count
        // something. Falls back to the old literals where a definition offers no fixed set —
        // free text, or options whose labels change from trial to trial.
        // Options that come from the item (`optionsFrom`) are this trial's own: a mock that
        // offered the fixed list — empty — answered with a made-up value, and a chart of what
        // people chose came out blank.
        const offered = itemOptions(design, trial.values) ?? responseValues(design);
        const expected = expectedResponse(design, scope);

        let correct = rng() < chanceFor(scope, offered.length >= 2 ? 1 / offered.length : 0.02);
        // Errors are slower than correct responses, as they are in real data.
        const jitter = (rng() - 0.5) * 260;
        const reaction = Math.max(220, Math.round(rt * speed + jitter + (correct ? 0 : 120)));

        // Where the right answer is to press nothing, a correct trial has no response and no
        // RT — exactly as the runner records it — so RT charts are never fed invented times.
        const withheld = correct && expected.includes(NO_RESPONSE);

        const wrongOnes = offered.filter(v => !expected.includes(v));
        let answered = correct
          ? (expected[Math.floor(rng() * expected.length)] ?? offered[Math.floor(rng() * offered.length)] ?? 'correct')
          : (wrongOnes[Math.floor(rng() * wrongOnes.length)] ?? 'incorrect');

        // An effect that says how often each answer is given (`chooses`) decides the answer
        // itself: a preference with no right answer (the ultimatum's rejected low offers), or
        // the typical wrong answer (the CRT's intuitive "10 cents"). Scored like a real one.
        const chosen = withheld ? undefined : chosenAnswer(spec.effects, scope, offered, rng);
        if (chosen !== undefined) {
          answered = chosen;
          if (expected.length) correct = expected.includes(chosen);
        }

        for (const f of stairRules) stairs[f.name] = stepStaircase(f.staircase!, stairs[f.name], correct, trial.values);

        // What would have followed from those choices. A mock participant has to make them
        // for the outcomes to exist at all — without it a two-stage task's dashboard is empty
        // under Mock Data, which is exactly when a lecturer reaches for it.
        if (design.trial.outcomes?.length) {
          const outcomes: Record<string, unknown> = {};
          const answer: Record<string, string> = {};
          stepsOf(design).forEach((step, i) => {
            const choices = step.kind === 'choice' || step.kind === 'multiSelect'
              ? (step.options ?? []).map(o => String(o.value))
              : [answered];
            // The first question's answer is the trial's answer — what the ultimatum's
            // earnings follow when the demo rejects a low offer. Later ones are drawn.
            // Drawn apart from it before, a demo row could say "reject" and still be paid.
            answer[step.phase] = i === 0 && choices.includes(answered)
              ? answered
              : choices[Math.floor(rng() * choices.length)] ?? answered;
          });
          for (const outcome of design.trial.outcomes) {
            const scope = { ...trial.values, answer, ...outcomes };
            const key = String(valueAt(scope, outcome.by) ?? '');
            if (!(key in outcome.cases)) continue;
            const chosen = outcome.cases[key];
            outcomes[outcome.name] = typeof chosen === 'string' && /^{.+}$/.test(chosen)
              ? valueAt(scope, chosen.slice(1, -1))
              : chosen;
          }
          for (const [key, value] of Object.entries(outcomes)) {
            if (design.store.includes(key)) stored[key] = value;
          }
        }

        // NUMBERS FOR THE "MEAN" CHARTS. Reading times, path deviation, tower moves and slider
        // estimates are measured by the answer control itself, so a mock participant who only
        // "pressed" something left them empty — and the demo chart was blank.
        const numbers = mockNumbers({
          def, design, spec, values: scope, wanted: meanFields, rng, reaction, correct,
          has: key => stored[key] !== undefined,
        });
        // The true value only where the rule names one: a rating with no right answer was
        // centred on a random button, so its effect was noise.
        const numeric = numericAnswer(design, scope, spec, rng, expected.includes(answered) ? answered : '');
        // A report scored by how many letters were right: all of them on a correct trial,
        // some on a wrong one.
        const credit = typedCredit(design, trial, '');
        if (credit) {
          numbers.text_total = credit.text_total;
          numbers.text_matched = correct ? credit.text_total
            : Math.max(0, Math.min(credit.text_total - 1, Math.round(credit.text_total * (0.3 + rng() * 0.45))));
        }

        // A tapped place: somewhere near the target, off by the demo's bias (mock.numbers and an
        // effect's deltas on location_dx / location_dy), scored as the runner would score it.
        const tapped = chosen === undefined ? mockPlace(design, trial, scope, spec, rng) : null;
        if (tapped) {
          answered = tapped;
          const scored = isCorrect(design, trial, tapped);
          if (typeof scored === 'boolean') correct = scored;
        }
        const place = tapped ? locationParts(design, trial, tapped) : null;

        rows.push({
          ...base,
          // A typed number scored as exactly right is exactly the right number; a near-miss
          // estimate is drawn around it. A rate from `chooses` is the answer as given.
          response: withheld ? NO_RESPONSE
            : chosen ?? tapped ?? (correct && expected.includes(answered) && !scoredWithin(design, scope) ? answered : numeric ?? answered),
          is_correct: correct,
          reaction_time_ms: withheld ? null : reaction,
          ...stamp,
          ...numbers,
          ...(place ?? {}),
          ...laterAnswers(design, rng),
          // A rule that changes with performance (card sorting) adds two columns of its own as it
          // runs; the demo fills them too, or the chart of perseverative errors stayed blank.
          ...(switching ? {
            perseverative: !correct && rng() < 0.55,
            categories_completed: Math.min(5, Math.floor(trial.index / 12)),
          } : {}),
          ...stored,
        });
      }
    }
  }

  return rows;
}

// ─── Aggregation ──────────────────────────────────────────────────────────────

/** Every stored field a "mean" chart, axis or statistic averages, as rows spell it. */
export function meanFieldsOf(def: ExperimentDefinition): string[] {
  const found = new Set<string>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const n = node as { measure?: unknown; of?: unknown };
    if (n.measure === 'mean' && typeof n.of === 'string' && n.of !== 'response') found.add(n.of.replace(/\./g, '_'));
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v);
  };
  walk(def.dashboard);
  return [...found];
}

/** Roughly normal, from two uniform draws. */
/**
 * The answer an effect's `chooses` gives on this trial, or undefined to answer as usual.
 *
 * The matching effects' rates are merged (a later effect overrides a shared answer). Drawn
 * once: below the summed rates, the named answer; above it, one of the offered answers NOT
 * named — "accept" 20% leaves "reject" 80% — or, with none left (a typed answer), undefined.
 */
export function chosenAnswer(
  effects: NonNullable<ExperimentDefinition['mock']>['effects'],
  scope: Record<string, unknown>,
  offered: string[],
  rng: () => number,
): string | undefined {
  const rates: Record<string, number> = {};
  for (const effect of effects ?? []) {
    if (!effect.chooses || !effectApplies(effect, scope)) continue;
    for (const [answer, rate] of Object.entries(effect.chooses)) {
      if (Number.isFinite(rate) && rate > 0) rates[answer] = rate;
    }
  }
  const named = Object.entries(rates);
  if (!named.length) return undefined;
  const r = rng();
  let sum = 0;
  for (const [answer, rate] of named) {
    sum += rate;
    if (r < sum) return answer;
  }
  const others = offered.filter(v => !(v in rates));
  if (!others.length) return undefined;
  return others[Math.floor(((r - sum) / Math.max(1e-9, 1 - sum)) * others.length) % others.length];
}

/**
 * Where a demo participant taps, for a `location` answer: the target (or anywhere, when the
 * rule names none), moved by the demo's bias — `mock.numbers.location_dx` / `location_dy`
 * (mean and sd, on the 0–1 scale) and an effect's `deltas` on them — and by a scatter about
 * the size of the rule's tolerance. Line bisection's leftward miss is a mean dx of -0.01.
 */
function mockPlace(
  design: TrialDesign,
  trial: { values: Record<string, unknown> },
  scope: Record<string, unknown>,
  spec: NonNullable<ExperimentDefinition['mock']>,
  rng: () => number,
): string | null {
  const step = firstStepFor(design, trial.values) as { kind: string } | undefined;
  if (!step || step.kind !== 'location') return null;
  const rule = correctRuleFor(design.trial.correct, trial as Parameters<typeof correctRuleFor>[1]);
  let target: [number, number] = [0.15 + rng() * 0.7, 0.15 + rng() * 0.7];
  let within = 0.1;
  if (rule.kind === 'near') {
    const v = lookup(rule.factor, trial.values);
    const p = Array.isArray(v) ? [Number(v[0]), Number(v[1])]
      : v && typeof v === 'object' ? [Number((v as { x?: unknown }).x), Number((v as { y?: unknown }).y)]
        : typeof v === 'string' ? v.split(',').map(Number) : [];
    if (p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) target = [p[0], p[1]];
    const w = Number(resolve(rule.within, trial.values));
    if (Number.isFinite(w) && w > 0) within = w;
  }
  const axis = (field: 'location_dx' | 'location_dy') => {
    const given = spec.numbers?.[field];
    const mean = Number(resolve(given?.mean as Bound<number> | undefined, scope));
    const sd = Number(resolve(given?.sd as Bound<number> | undefined, scope));
    let delta = 0;
    for (const effect of spec.effects ?? []) {
      if (effectApplies(effect, scope)) delta += effect.deltas?.[field] ?? 0;
    }
    return (Number.isFinite(mean) ? mean : 0) + delta + gauss(rng) * (Number.isFinite(sd) ? sd : within * 0.7);
  };
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  return `${clamp(target[0] + axis('location_dx')).toFixed(3)},${clamp(target[1] + axis('location_dy')).toFixed(3)}`;
}

/**
 * Whether a demo effect applies here: its factor has its level, and every condition in its
 * `where` holds too — an effect of the WORDING on ONE question (the disease problem's frame),
 * or of consistency only in the LOCAL block (Navon), names both.
 */
export function effectApplies(
  effect: { factor: string; level: string | number | boolean; where?: Record<string, string | number | boolean> },
  scope: Record<string, unknown>,
): boolean {
  if (String(valueAt(scope, effect.factor)) !== String(effect.level)) return false;
  return Object.entries(effect.where ?? {}).every(([k, v]) => String(valueAt(scope, k)) === String(v));
}

function gauss(rng: () => number): number {
  return (rng() + rng() + rng() - 1.5) * 2;
}

/**
 * Plausible values for the stored numbers the dashboard averages. A `mock.numbers` entry
 * says what a field looks like and `deltas` on an effect moves it; otherwise the fields the
 * runtime's own answer controls write get a typical value, and any other "…_ms" field
 * follows the reaction time (which already carries the effects).
 */
function mockNumbers(o: {
  def: ExperimentDefinition;
  design: TrialDesign;
  spec: NonNullable<ExperimentDefinition['mock']>;
  values: Record<string, unknown>;
  wanted: string[];
  rng: () => number;
  reaction: number;
  correct: boolean;
  has: (key: string) => boolean;
}): Record<string, number> {
  const out: Record<string, number> = {};
  for (const field of o.wanted) {
    if (o.has(field)) continue;
    let delta = 0;
    for (const effect of o.spec.effects ?? []) {
      if (!effectApplies(effect, o.values)) continue;
      delta += effect.deltas?.[field] ?? 0;
    }
    const given = o.spec.numbers?.[field];
    const givenMean = given ? Number(resolve(given.mean as Bound<number>, o.values)) : NaN;
    let value: number;
    if (given && Number.isFinite(givenMean)) {
      const sd = Number(resolve(given.sd as Bound<number> | undefined, o.values));
      value = givenMean + delta + gauss(o.rng) * (Number.isFinite(sd) ? sd : Math.abs(givenMean) * 0.15);
    } else if (field === 'track_max_deviation') {
      value = Math.max(0, 0.12 + delta + (o.correct ? 0 : 0.15) + gauss(o.rng) * 0.05);
    } else if (field === 'track_x_flips') {
      value = Math.max(0, Math.round(0.4 + delta + o.rng() * 1.2));
    } else if (field === 'track_initiation_ms') {
      value = Math.max(80, 260 + delta + gauss(o.rng) * 60);
    } else if (field === 'towers_excess') {
      value = Math.max(0, Math.round(1.5 + delta + o.rng() * 3));
    } else if (field === 'towers_moves' || field === 'towers_minimum') {
      value = Math.max(1, Math.round(6 + delta + o.rng() * 4));
    } else if (field === 'towers_illegal') {
      value = Math.max(0, Math.round(delta + o.rng() * 1.4));
    } else if (field.endsWith('_ms')) {
      value = Math.max(150, o.reaction + delta);
    } else {
      continue;      // Nothing known about it: left empty rather than invented.
    }
    out[field] = Math.round(value * 1000) / 1000;
  }
  return out;
}

/**
 * The number a slider or a number box would have produced. The true value where the rule
 * names one (the mock is then right), otherwise somewhere sensible in the range, moved by
 * any `deltas.response` an effect gives — Müller-Lyer's fins-out figure is set longer.
 */
function numericAnswer(
  design: TrialDesign,
  values: Record<string, unknown>,
  spec: NonNullable<ExperimentDefinition['mock']>,
  rng: () => number,
  answered: string,
): string | undefined {
  const step = firstStepFor(design, values) as { kind: string; min?: unknown; max?: unknown; step?: unknown } | undefined;
  // A rating scale too: mere exposure's liking from 1 to 7 was the random button of a mock that
  // knew nothing of mock.numbers or deltas, and the effect never showed.
  if (!step || (step.kind !== 'slider' && step.kind !== 'number' && step.kind !== 'rating')) return undefined;
  const rating = step.kind === 'rating';
  const hasRange = step.min !== undefined && step.max !== undefined;
  const lo = Number(resolve(step.min as Bound<number>, values) ?? (hasRange ? 0 : -Infinity));
  const hi = Number(resolve(step.max as Bound<number>, values) ?? (hasRange ? 100 : Infinity));
  // With no range given, a number answer is not clamped to an invented 0–100.
  const min = Number.isFinite(lo) ? lo : hasRange ? 0 : -Infinity;
  const max = Number.isFinite(hi) && hi > min ? hi : hasRange ? min + 100 : Infinity;
  let delta = 0;
  for (const effect of spec.effects ?? []) {
    if (!effectApplies(effect, values)) continue;
    delta += effect.deltas?.response ?? 0;
  }
  const truth = Number(answered);
  // A mean bound to the item — `"{q.truth}"` — puts each question on its own scale: an
  // estimate of Everest's height and of the number of bones cannot share one guess.
  const givenMean = Number(resolve(spec.numbers?.response?.mean as Bound<number> | undefined, values));
  const givenSd = Number(resolve(spec.numbers?.response?.sd as Bound<number> | undefined, values));
  const centre = (Number.isFinite(truth) && answered !== '' ? truth : Number.isFinite(givenMean) ? givenMean : hasRange ? (min + max) / 2 : 50) + delta;
  const spread = Number.isFinite(givenSd) ? givenSd : !hasRange ? Math.abs(Number.isFinite(givenMean) ? givenMean : 50) * 0.15 : (max - min) * (rating ? 0.2 : 0.06);
  const grain = Number(resolve(step.step as Bound<number>, values) ?? 1) || 1;
  const value = Math.min(max, Math.max(min, Math.round((centre + gauss(rng) * spread) / grain) * grain));
  return String(Math.round(value * 1000) / 1000);
}

/**
 * A chart value, rounded for display without losing the measure. One decimal suits reaction
 * times and percentages, but a measure that lives between 0 and 1 — path deviation, a
 * proportion — came out as 0.1 or 0.2 for every group, and a bar equal to the axis's lowest
 * tick was drawn with no height at all. Small numbers keep three significant figures.
 */
export function tidy(n: number): number {
  if (!Number.isFinite(n) || n === 0) return n;
  if (Math.abs(n) >= 100) return Math.round(n * 10) / 10;
  const digits = 3 - Math.ceil(Math.log10(Math.abs(n)));
  const f = 10 ** Math.max(1, digits);
  return Math.round(n * f) / f;
}

/**
 * The first answer THIS trial asks for. A block that interleaves two questions (`response.sets`)
 * asks a slider on some trials and yes/no on others; taking the first set's step for every
 * trial made the demo answer recognition questions with numbers, and the chart of saying
 * "yes" came out empty.
 */
function firstStepFor(design: TrialDesign, values: Record<string, unknown>): Record<string, unknown> | undefined {
  const spec = design.trial.response;
  if (!Array.isArray(spec) && 'sets' in spec) {
    const chosen = spec.sets[String(valueAt(values, spec.by))] ?? Object.values(spec.sets)[0];
    const first = Array.isArray(chosen) ? chosen[0] : chosen;
    return first as Record<string, unknown> | undefined;
  }
  return stepsOf(design)[0] as Record<string, unknown> | undefined;
}

/**
 * Answers to the questions AFTER the first, saved under each one's phase name as the runner
 * saves them. Left out, a chart grouped by a later answer — "did you notice anything?" after
 * an inattentional-blindness task — had nothing to group by in the demo.
 */
function laterAnswers(design: TrialDesign, rng: () => number): Record<string, string> {
  const spec = design.trial.response;
  if (!Array.isArray(spec) || spec.length < 2) return {};
  const out: Record<string, string> = {};
  for (const step of spec.slice(1) as { phase: string; kind: string; options?: { value: unknown }[]; min?: unknown; max?: unknown }[]) {
    if ((step.kind === 'choice' || step.kind === 'multiSelect') && step.options?.length) {
      out[step.phase] = String(step.options[Math.floor(rng() * step.options.length)].value);
    } else if (step.kind === 'rating' && typeof step.min === 'number' && typeof step.max === 'number') {
      out[step.phase] = String(step.min + Math.floor(rng() * (step.max - step.min + 1)));
    }
  }
  return out;
}

/** The values a trial's first answer offers when its options come from the item, else null. */
function itemOptions(design: TrialDesign, values: Record<string, unknown>): string[] | null {
  const step = firstStepFor(design, values) as { kind: string; optionsFrom?: string } | undefined;
  if (!step || (step.kind !== 'choice' && step.kind !== 'multiSelect') || !step.optionsFrom) return null;
  const list = valueAt(values, step.optionsFrom.replace(/^\{|\}$/g, ''));
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.map(o => String((o as { value?: unknown })?.value ?? o));
}

/** Standard error of the mean. Always fed per-participant means, never raw trials. */
export function sem(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance / values.length);
}

/** The response steps of a design, flattened — one form covers all three shapes. */
function stepsOf(design: TrialDesign): { kind: string; phase: string; options?: { value: string }[] }[] {
  const spec = design.trial.response;
  const list = Array.isArray(spec)
    ? spec
    : 'sets' in spec
      ? Object.values(spec.sets).flatMap(s => (Array.isArray(s) ? s : [s]))
      : [spec];
  const fallback = design.trial.phases.find(p => p.awaitsResponse)?.name ?? 'response';
  return list.map(step => ({
    ...(step as { kind: string; options?: { value: string }[] }),
    phase: (step as { phase?: string }).phase ?? fallback,
  }));
}

/** The response(s) a trial's correctness rule expects, when the rule names any. */
function expectedResponse(
  def: TrialDesign,
  values: Record<string, unknown>,
): string[] {
  const correct = def.trial.correct;
  // A block interleaving two tasks carries one rule per kind of trial; pick this trial's.
  const rule = 'sets' in correct
    ? correct.sets[String(valueAt(values, correct.by))] ?? Object.values(correct.sets)[0]
    : correct;
  if (!rule) return [];

  if (rule.kind === 'mapping') {
    const expected = rule.expect[String(valueAt(values, rule.factor))];
    if (expected === undefined) return [];
    return Array.isArray(expected) ? expected : [expected];
  }
  if (rule.kind === 'matchesFactor') return [String(valueAt(values, rule.factor))];
  // An estimate task: the mock answers with the true value, which is within any tolerance.
  // Left out, a mock participant would answer an estimate with a button label and the
  // dashboard a lecturer previews would show zero accuracy on a task nobody got wrong.
  if (rule.kind === 'within') return [String(valueAt(values, rule.factor))];
  return [];
}

/** Whether this trial is scored by a tolerance (an estimate), not by one exact answer. */
function scoredWithin(def: TrialDesign, values: Record<string, unknown>): boolean {
  const correct = def.trial.correct;
  const rule = 'sets' in correct
    ? correct.sets[String(valueAt(values, correct.by))] ?? Object.values(correct.sets)[0]
    : correct;
  return rule?.kind === 'within';
}

/**
 * Every value a participant could answer with, read off the definition's own response spec.
 *
 * Mock rows used to record the literal words "correct" and "incorrect", which meant every
 * `proportion` chart aggregated to zero under Mock Data — the toggle a lecturer uses to
 * demonstrate an effect with no participants showed them an empty chart. Answering with a
 * value the experiment can actually produce is what makes those charts mean anything.
 *
 * Bound values like "{item.optionA}" are skipped: they name a different word on every trial,
 * so there is no fixed value to count.
 */
function responseValues(def: TrialDesign): string[] {
  const spec = def.trial.response;
  const specs = Array.isArray(spec)
    ? spec
    : 'sets' in spec
      ? Object.values(spec.sets).flatMap(s => (Array.isArray(s) ? s : [s]))
      : [spec];

  const out = new Set<string>();
  for (const one of specs) {
    if (one.kind === 'choice') {
      for (const option of one.options) {
        const value = String(option.value);
        if (!value.includes('{')) out.add(value);
      }
    } else if (one.kind === 'rating') {
      for (let n = one.min; n <= one.max; n++) out.add(String(n));
    }
  }
  return [...out];
}

function measureOf(chart: ChartSpec, rows: ResultRow[]): number {
  if (rows.length === 0) return 0;
  switch (chart.measure) {
    case 'meanRt': {
      // Only trials that were timed. A timeout or an early press has no RT, and averaging it
      // in as zero would drag the mean toward an impossible speed.
      const timed = rows.filter(r => typeof r.reaction_time_ms === 'number');
      if (timed.length === 0) return 0;
      return timed.reduce((a, r) => a + (r.reaction_time_ms as number), 0) / timed.length;
    }
    case 'proportion': {
      // A list counts any of several answers as a hit: a recognition test's "said old" is
      // two of its four buttons, since each carries a confidence as well as a decision.
      const wanted = (Array.isArray(chart.ofResponse) ? chart.ofResponse : [chart.ofResponse]).map(String);
      // Of the ANSWER by default; of a stored field when `of` names one — "the share of trials
      // that were rewarded" is a proportion of `rewarded`, not of anything the participant
      // pressed. Without it the two-step task's reward chart counted answers equal to "true",
      // which no button gives, and stayed empty with real data as well as demo data.
      const field = chart.of && chart.of !== 'response' ? chart.of.replace(/\./g, '_') : null;
      const hits = rows.filter(r => wanted.includes(String(field ? (r[field] ?? r[chart.of as string]) : r.response))).length;
      return (hits / rows.length) * 100;
    }
    case 'count':
      return rows.length;
    case 'mean': {
      // A stored number, read the way rows are flattened: payload keys have "_" for ".".
      const key = String(chart.of ?? 'response');
      const flat = key.replace(/\./g, '_');
      const nums = rows
        .map(r => (r[flat] ?? r[key]) as unknown)
        .filter(v => v !== null && v !== '' && v !== undefined)
        .map(Number)
        .filter(Number.isFinite);
      return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
    }
    case 'accuracy':
    default: {
      const scored = rows.filter(r => r.is_correct !== null);
      if (scored.length === 0) return 0;
      return (scored.filter(r => r.is_correct).length / scored.length) * 100;
    }
  }
}

export interface ChartPoint {
  group: string;
  value: number;
  sem: number;
  /** One key per series when the chart splits by a second factor. */
  [series: string]: string | number;
}

/** Whether a row passes a chart's `filter` and `correctOnly`. */
function included(chart: ChartSpec, row: ResultRow): boolean {
  if (chart.correctOnly && row.is_correct !== true) return false;
  for (const [field, wanted] of Object.entries(chart.filter ?? {})) {
    const actual = String(row[field.replace(/\./g, '_')]);
    const allowed = Array.isArray(wanted) ? wanted : [wanted];
    if (!allowed.some(v => String(v) === actual)) return false;
  }
  return true;
}

/**
 * One participant's value for a chart cell.
 *
 * With `difference`, the gap between two levels WITHIN that participant, so an effect is
 * computed per person and then averaged — never mean(invalid) minus mean(valid) across
 * people, which lets one slow participant set the whole class's effect. NaN when the
 * participant has nothing measurable at either level, so they are left out rather than
 * counted as an effect of zero or of minus their whole RT.
 */
function cellMeasure(chart: ChartSpec, cell: ResultRow[]): number {
  const d = chart.difference;
  if (!d) return measureOf(chart, cell);

  const key = d.factor.replace(/\./g, '_');
  const usable = (r: ResultRow) => chart.measure !== 'meanRt' || typeof r.reaction_time_ms === 'number';
  const a = cell.filter(r => String(r[key]) === String(d.level) && usable(r));
  const b = cell.filter(r => String(r[key]) === String(d.minus) && usable(r));
  if (a.length === 0 || b.length === 0) return NaN;
  return measureOf(chart, a) - measureOf(chart, b);
}

/**
 * Turns rows into chart points.
 *
 * Per-participant means are computed first and the SEM taken across participants, not
 * across raw trials. Doing it the other way inflates n by the trial count and produces
 * error bars far too small — a mistake that looks like a much stronger result than the
 * data supports.
 */
export function aggregate(chart: ChartSpec, allRows: ResultRow[]): ChartPoint[] {
  // Narrowed first, so everything below — groups, series, participants — only ever sees the
  // trials the chart is about.
  const rows = chart.filter || chart.correctOnly ? allRows.filter(r => included(chart, r)) : allRows;

  // "sequence" is a row's place among ITS PARTICIPANT's rows in this chart, in the order they
  // were run — that person's 1st, 2nd, 3rd exogenous trial, whatever trial numbers those
  // happened to be. Counted after filtering, so it only counts what the chart counts.
  const position = new Map<ResultRow, number>();
  if (chart.groupBy === 'sequence') {
    const bySession = new Map<string, ResultRow[]>();
    for (const r of rows) {
      const list = bySession.get(r.session_id);
      if (list) list.push(r);
      else bySession.set(r.session_id, [r]);
    }
    for (const list of bySession.values()) {
      [...list]
        .sort((a, b) => Number(a.trial_index) - Number(b.trial_index))
        .forEach((r, i) => position.set(r, i));
    }
  }

  const key = chart.groupBy.replace(/\./g, '_');
  const bin = typeof chart.bin === 'number' && chart.bin > 0 ? chart.bin : 0;
  const groupValue = (r: ResultRow) => {
    if (chart.groupBy === 'participant') return String(r.participant_name);
    if (chart.groupBy === 'all') return 'All';
    const raw = chart.groupBy === 'sequence' ? position.get(r) : r[key];
    if (bin) {
      // Numbered from 1: with a bin of 33, trial_index 0–32 is group 1.
      const n = Number(raw);
      return raw !== undefined && Number.isFinite(n) ? String(Math.floor(n / bin) + 1) : 'undefined';
    }
    // Unbinned sequence positions are numbered from 1 too.
    if (chart.groupBy === 'sequence') return raw === undefined ? 'undefined' : String(Number(raw) + 1);
    return String(r[key]);
  };

  const seriesKey = chart.seriesBy?.replace(/\./g, '_');
  const NO_SERIES = ' ';

  // Bucketed in ONE pass rather than re-filtering the rows for every group and again for
  // every participant inside it. That was quadratic, and a chart grouped by a high
  // cardinality field — a word, an item id — took seconds to a minute on real mock data
  // and froze the dashboard. Grouping is what a Map is for.
  const buckets = new Map<string, Map<string, Map<string, ResultRow[]>>>();
  const seriesSeen = new Map<string, true>();

  for (const row of rows) {
    const group = groupValue(row);
    if (group === 'undefined') continue;
    const series = seriesKey ? String(row[seriesKey]) : NO_SERIES;
    if (series === 'undefined') continue;
    if (series !== NO_SERIES) seriesSeen.set(series, true);

    let bySeries = buckets.get(group);
    if (!bySeries) { bySeries = new Map(); buckets.set(group, bySeries); }
    let bySession = bySeries.get(series);
    if (!bySession) { bySession = new Map(); bySeries.set(series, bySession); }
    const list = bySession.get(row.session_id);
    if (list) list.push(row);
    else bySession.set(row.session_id, [row]);
  }

  // Every series a chart has, so a group missing one still emits a zero for it rather than
  // a hole the chart would render as a gap.
  const seriesValues: (string | null)[] = seriesKey ? [...seriesSeen.keys()] : [null];

  return [...buckets.entries()].map(([group, bySeries]) => {
    const point: ChartPoint = { group, value: 0, sem: 0 };
    let measured = false;

    for (const series of seriesValues) {
      const bySession = bySeries.get(series === null ? NO_SERIES : series);
      // A participant with nothing measurable for a difference comes back NaN and is left out.
      // Pooled charts instead treat the whole class's trials as one set, each trial counting
      // once — one value, so no error bar.
      const byParticipant = !bySession
        ? []
        : chart.pooled
          ? [cellMeasure(chart, [...bySession.values()].flat())].filter(Number.isFinite)
          : [...bySession.values()].map(cell => cellMeasure(chart, cell)).filter(Number.isFinite);
      if (byParticipant.length) measured = true;

      const mean = byParticipant.length
        ? byParticipant.reduce((a, b) => a + b, 0) / byParticipant.length
        : 0;

      if (series === null) {
        point.value = tidy(mean);
        point.sem = tidy(sem(byParticipant));
      } else {
        point[series] = tidy(mean);
        point[`${series}__sem`] = tidy(sem(byParticipant));
      }
    }

    // Only a `difference` can leave a group with no measurable participant at all, and a bar
    // of zero there would read as "no effect" rather than "no data".
    return measured ? point : null;
  }).filter((p): p is ChartPoint => p !== null).sort((a, b) => {
    // Groups the definition lists come first, in its order.
    const ra = groupRank(chart, a.group), rb = groupRank(chart, b.group);
    if (ra !== rb) return ra - rb;
    // Numeric groups sort numerically, so set sizes read 1, 2, 4, 8 rather than 1, 2, 4, 8
    // being alphabetised into 1, 2, 4, 8 — which breaks as soon as there is a 10.
    const na = Number(a.group), nb = Number(b.group);
    return !isNaN(na) && !isNaN(nb) ? na - nb : String(a.group).localeCompare(String(b.group));
  }).map(p => ({ ...p, group: groupLabel(chart, p.group) }));
}

/** Where a group sits under `chart.groups`. Unlisted groups follow, so none is ever hidden. */
function groupRank(chart: ChartSpec, group: string): number {
  const i = chart.groups?.findIndex(g => String(g.value) === group) ?? -1;
  return i === -1 ? Number.MAX_SAFE_INTEGER : i;
}

function groupLabel(chart: ChartSpec, group: string): string {
  return chart.groups?.find(g => String(g.value) === group)?.label ?? group;
}

/**
 * What the original study reported for one group, or undefined when it reported nothing.
 *
 * Looked up by the group's own value and by the label `groups` may have renamed it to, so a
 * definition can write either — "exo_invalid" or "Exogenous" — and neither silently misses.
 */
export function originalValue(chart: ChartSpec, group: string): number | undefined {
  const values = chart.original?.values;
  if (!values) return undefined;
  const key = originalKeyFor(chart, group);
  return key !== undefined && typeof values[key] === 'number' ? values[key] : undefined;
}

/**
 * A name as the paper and the chart may each spell it: "Critical lure", "critical_lure" and
 * "critical-lure" are one group. Case, spaces, hyphens and underscores only — never signs or
 * digits, so "Rp+" and "Rp-" stay two groups.
 */
export function looseName(name: string): string {
  return name.toLowerCase().replace(/[\s_\-–—]+/g, '');
}

/**
 * Which key of the chart's original figures belongs to this group, if any.
 *
 * Exactly first, by the group's value or the label `groups` renamed it to. Then loosely
 * (`looseName`), but only when exactly one key matches: the paper's "Congruent" over a chart's
 * "congruent" drew nothing at all before, and the class read their own bar as the finding.
 */
export function originalKeyFor(chart: ChartSpec, group: string): string | undefined {
  const values = chart.original?.values;
  if (!values) return undefined;
  // `group` is what the chart shows — the label where `groups` renamed it — so the value it
  // was renamed from is a name for it too.
  const named = chart.groups?.find(g => (g.label ?? String(g.value)) === group);
  const names = [group, ...(named ? [String(named.value), named.label ?? ''] : [])].filter(Boolean);
  for (const name of names) if (typeof values[name] === 'number') return name;
  const wanted = new Set(names.map(looseName));
  const loose = Object.keys(values).filter(k => wanted.has(looseName(k)));
  return loose.length === 1 ? loose[0] : undefined;
}

/** The key the original series is plotted under. Never a group's own name. */
export const ORIGINAL_KEY = '__original';

/**
 * Chart points with the original study's numbers attached, ready to plot beside the class.
 *
 * Kept out of aggregate() on purpose: aggregate answers "what did this class do", and the
 * paper's reported figures are not data anyone collected here.
 */
export function withOriginal(chart: ChartSpec, points: ChartPoint[]): ChartPoint[] {
  if (!chart.original) return points;
  const lines = seriesOfPoints(points);
  return points.map(p => {
    let out: ChartPoint = p;
    const value = originalValue(chart, p.group);
    if (value !== undefined) out = { ...out, [ORIGINAL_KEY]: value };
    // A chart with several lines can carry one figure per line: "English|congruent".
    for (const line of lines) {
      const key = originalSeriesKeyFor(chart, p.group, line);
      if (key !== undefined) out = { ...out, [originalSeriesKey(line)]: chart.original!.values[key] };
    }
    return out;
  });
}

/** Where a line's own paper figure is plotted: one key per line, never a group's name. */
export function originalSeriesKey(line: string): string {
  return `${ORIGINAL_KEY}:${line}`;
}

/** The lines (series) a set of chart points carries, as they are named on the chart. */
export function seriesOfPoints(points: ChartPoint[]): string[] {
  const names = new Set<string>();
  for (const p of points) {
    for (const k of Object.keys(p)) {
      if (k === 'group' || k === 'value' || k === 'sem' || k.endsWith('__sem') || k.startsWith(ORIGINAL_KEY)) continue;
      names.add(k);
    }
  }
  return [...names];
}

/**
 * The key of a "group|line" figure for this group and line, matched as groups are — exactly,
 * then loosely when exactly one key fits.
 */
export function originalSeriesKeyFor(chart: ChartSpec, group: string, line: string): string | undefined {
  const values = chart.original?.values;
  if (!values) return undefined;
  const paired = Object.keys(values).filter(k => k.includes('|'));
  if (!paired.length) return undefined;
  const named = chart.groups?.find(g => (g.label ?? String(g.value)) === group);
  const groupNames = [group, ...(named ? [String(named.value)] : [])];
  const exact = paired.find(k => {
    const [g, l] = k.split('|');
    return groupNames.includes(g) && l === line;
  });
  if (exact) return exact;
  const looseGroups = new Set(groupNames.map(looseName));
  const loose = paired.filter(k => {
    const [g, l] = k.split('|');
    return looseGroups.has(looseName(g)) && looseName(l ?? '') === looseName(line);
  });
  return loose.length === 1 ? loose[0] : undefined;
}

/** Groups the original names that no chart point matches — a typo plots nothing at all. */
export function unmatchedOriginals(chart: ChartSpec, points: ChartPoint[]): string[] {
  if (!chart.original) return [];
  // The same matching the chart draws with, so this never disagrees with what is on screen.
  const lines = seriesOfPoints(points);
  const used = new Set<string>();
  for (const p of points) {
    const key = originalKeyFor(chart, p.group);
    if (key !== undefined) used.add(key);
    for (const line of lines) {
      const paired = originalSeriesKeyFor(chart, p.group, line);
      if (paired !== undefined) used.add(paired);
    }
  }
  return Object.keys(chart.original.values).filter(name => !used.has(name));
}

type StatSpec = NonNullable<ExperimentDefinition['dashboard']['stats']>[number];

/**
 * The number on a stat card: the same aggregation a chart does, over the whole class as a
 * single group — so a card and a chart of the same measure can never disagree.
 */
/**
 * A stat card's number as shown. A correlation keeps two decimals — rounded to a whole number,
 * every r read -1, 0 or 1, and "RT rises with number" said 1. Other values keep one decimal
 * below 10 (3.4 letters recalled), and are whole above it (+57ms, 67%).
 */
export function formatStat(stat: StatSpec, value: number): string {
  const sign = stat.signed && value >= 0 ? '+' : '';
  // Below 1, two significant figures: a miss of 0.007 of the line (line bisection) rounded to
  // one decimal was "0" — the card said there was no bias at all.
  const shown = stat.measure === 'correlation' ? value.toFixed(2)
    : Math.abs(value) < 1 && value !== 0 ? String(Number(value.toPrecision(2)))
    : Math.abs(value) < 10 && !Number.isInteger(value) ? String(Math.round(value * 10) / 10)
      : String(Math.round(value));
  return `${sign}${shown}${stat.unit ?? ''}`;
}

export function statValue(stat: StatSpec, rows: ResultRow[]): number | null {
  if (stat.measure === 'correlation') return correlationValue(stat, rows);
  // Past the guard above, the measure is one a chart understands — but the union still
  // carries 'correlation', which no ChartSpec has.
  const measure = stat.measure as ChartSpec['measure'];
  // A card's paper value is one number, not a chart's figures by group, so it is left behind.
  const { original: _paper, ...asChart } = stat;
  void _paper;
  const [point] = aggregate({ ...asChart, measure, title: stat.label, kind: 'bar', groupBy: 'all' }, rows);
  return point ? point.value : null;
}

/**
 * Mean within-participant correlation between a stored number and reaction time.
 *
 * "RT rises with X" is one of the most common claims in the field — with rotation angle,
 * with distance scanned, with set size, with memory load — and the number that states it is
 * a correlation, which no group mean can express. Every other measure here answers "how much
 * on average"; this one answers "how tightly does it track".
 *
 * Per participant FIRST, then averaged, for the same reason the error bars are: one person
 * who is uniformly slow would otherwise inflate the correlation for the whole class, since
 * their slow trials sit above everyone else's at every value of X. The class mean of
 * individual rs is the number the hand-built dashboards reported, and it is the honest one.
 *
 * Participants with fewer than three usable trials, or with no variation in X or in RT, are
 * left out rather than counted as zero: r is undefined there, and zero would read as "no
 * relationship" when the truth is "not measurable from this person".
 */
function correlationValue(stat: StatSpec, allRows: ResultRow[]): number | null {
  const against = stat.against;
  if (!against) return null;
  const field = against.replace(/\./g, '_');

  const chart = { ...stat, title: stat.label, kind: 'bar', groupBy: 'all' } as ChartSpec;
  const rows = allRows.filter(r =>
    included(chart, r)
    && typeof r.reaction_time_ms === 'number'
    && typeof r[field] === 'number');

  const byParticipant = new Map<string, { x: number; y: number }[]>();
  for (const row of rows) {
    const key = String(row.participant_name);
    if (!byParticipant.has(key)) byParticipant.set(key, []);
    byParticipant.get(key)!.push({ x: row[field] as number, y: row.reaction_time_ms as number });
  }

  const rs: number[] = [];
  for (const points of byParticipant.values()) {
    const r = pearson(points);
    if (r !== null) rs.push(r);
  }
  if (!rs.length) return null;
  return rs.reduce((a, b) => a + b, 0) / rs.length;
}

/** Pearson's r, or null where it is undefined — fewer than three points, or no spread. */
export function pearson(points: { x: number; y: number }[]): number | null {
  const n = points.length;
  if (n < 3) return null;

  const sumX = points.reduce((a, p) => a + p.x, 0);
  const sumY = points.reduce((a, p) => a + p.y, 0);
  const sumXY = points.reduce((a, p) => a + p.x * p.y, 0);
  const sumX2 = points.reduce((a, p) => a + p.x * p.x, 0);
  const sumY2 = points.reduce((a, p) => a + p.y * p.y, 0);

  const numerator = n * sumXY - sumX * sumY;
  const denominator = Math.sqrt((n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY));
  // A participant who pressed at the same speed every time, or saw one value of x: the
  // relationship is not zero, it is unmeasurable, and averaging a zero in would dilute
  // everyone else's real correlation towards nothing.
  if (denominator === 0) return null;
  return numerator / denominator;
}

/** One point of an `xy` chart: a participant, placed by two different measures. */
export interface XYPoint {
  group: string;
  series: string;
  x: number;
  y: number;
}

/**
 * Points for a chart whose axes measure two different things.
 *
 * Both axes are computed WITHIN one participant (or whatever `groupBy` names), so a point
 * is that person's own congruent RT against their own incongruent RT. A participant with
 * nothing to measure on either axis is dropped rather than placed at zero: the hand-built
 * Stroop dashboard put non-words — which can never be congruent — on the x = 0 line, where
 * they read as impossibly fast rather than as absent.
 */
export function aggregateXY(chart: ChartSpec, allRows: ResultRow[]): XYPoint[] {
  if (!chart.axes) return [];
  const rows = chart.filter || chart.correctOnly ? allRows.filter(r => included(chart, r)) : allRows;

  const key = chart.groupBy.replace(/\./g, '_');
  const seriesKey = chart.seriesBy?.replace(/\./g, '_');
  const NO_SERIES = ' ';
  const groupValue = (r: ResultRow) =>
    chart.groupBy === 'participant' ? String(r.participant_name) : String(r[key]);

  // Keyed by group then series, exactly as aggregate() buckets, so one pass builds every
  // point rather than re-filtering the rows per axis per participant.
  const buckets = new Map<string, Map<string, ResultRow[]>>();
  for (const row of rows) {
    const group = groupValue(row);
    if (group === 'undefined') continue;
    const series = seriesKey ? String(row[seriesKey]) : NO_SERIES;
    if (series === 'undefined') continue;
    let bySeries = buckets.get(group);
    if (!bySeries) { bySeries = new Map(); buckets.set(group, bySeries); }
    const list = bySeries.get(series);
    if (list) list.push(row);
    else bySeries.set(series, [row]);
  }

  /** One axis's value over a participant's rows, or undefined when it has none to measure. */
  const axisValue = (axis: NonNullable<ChartSpec['axes']>['x'], cell: ResultRow[]) => {
    const narrowed = cell.filter(r => included(
      { ...chart, filter: axis.filter, correctOnly: axis.correctOnly ?? chart.correctOnly },
      r,
    ));
    if (narrowed.length === 0) return undefined;
    // meanRt over rows that were never timed has nothing to report either.
    if (axis.measure === 'meanRt' && !narrowed.some(r => typeof r.reaction_time_ms === 'number')) {
      return undefined;
    }
    return measureOf({ ...chart, measure: axis.measure, ofResponse: axis.ofResponse, of: axis.of }, narrowed);
  };

  const points: XYPoint[] = [];
  for (const [group, bySeries] of buckets) {
    for (const [series, cell] of bySeries) {
      const x = axisValue(chart.axes.x, cell);
      const y = axisValue(chart.axes.y, cell);
      if (x === undefined || y === undefined) continue;
      points.push({
        group,
        series: series === NO_SERIES ? '' : series,
        x: tidy(x),
        y: tidy(y),
      });
    }
  }
  return points;
}

/** Series names for a multi-series chart, in a stable order. */
export function seriesNames(chart: ChartSpec, rows: ResultRow[]): string[] {
  if (!chart.seriesBy) return [];
  const key = chart.seriesBy.replace(/\./g, '_');
  // Only rows the chart actually draws. Reading every row instead named a series for values
  // the chart filters out — a serial-position chart split by block listed all five blocks of
  // the experiment, so the legend advertised three series that were empty everywhere.
  return [...new Set(rows.filter(r => included(chart, r)).map(r => String(r[key])))]
    .filter(s => s !== 'undefined')
    .sort();
}

/** Names a lecturer reads, for the numbers the runtime itself stores. */
const FIELD_LABELS: Record<string, string> = {
  response: 'Mean answer',
  reading_critical_ms: 'Reading time at the critical part (ms)',
  reading_total_ms: 'Total reading time (ms)',
  track_max_deviation: 'Pull toward the other answer (max deviation)',
  track_initiation_ms: 'Time to start moving (ms)',
  track_x_flips: 'Changes of direction',
  towers_excess: 'Moves beyond the minimum',
  towers_moves: 'Moves',
  towers_first_move_ms: 'Planning time before the first move (ms)',
  towers_illegal: 'Illegal moves tried',
  text_matched: 'Parts reported correctly',
  perseverative: 'Perseverative errors',
  categories_completed: 'Categories completed',
  location_dx: 'Miss sideways (− left, + right)',
  location_dy: 'Miss up or down (− up, + down)',
  location_error: 'Distance from the target',
  location_x: 'Where tapped, across (0 = left edge)',
  location_y: 'Where tapped, down (0 = top edge)',
};

/** A stored field as an axis label: a known one by name, any other with its words spaced. */
export function readableField(field: string): string {
  const key = field.replace(/\./g, '_');
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const words = field.split('.').pop()!.replace(/_ms$/, ' (ms)').replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().trim();
  return `Mean ${words}`;
}

/** The axis label for a measure, honouring `correctMeans` on preference tasks. */
export function measureLabel(chart: ChartSpec, def: ExperimentDefinition): string {
  if (chart.yLabel) return chart.yLabel;
  if (chart.measure === 'meanRt') return 'RT (ms)';
  if (chart.measure === 'count') return 'Trials';
  if (chart.measure === 'mean') return readableField(chart.of ?? 'response');
  if (chart.measure === 'proportion') {
    const wanted = Array.isArray(chart.ofResponse) ? chart.ofResponse : [chart.ofResponse];
    if (chart.of && chart.of !== 'response') return `${readableField(chart.of).replace(/^Mean /, '')}: ${wanted.join(' or ')} (%)`;
    return `Chose "${wanted.join('" or "')}" (%)`;
  }
  return def.correctMeans ? `${def.correctMeans} (%)` : 'Accuracy (%)';
}
