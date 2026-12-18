// Structural validation for a definition.
//
// This exists because of a bug the runtime tests caught: a factor asking for 20 items from
// a pool holding 3 produced a 3-trial experiment, silently. Nothing was thrown, the pages
// rendered, and the only symptom would have been a class finishing suspiciously fast.
//
// That is the definition path's version of the failure the SQL allow-list guards against
// on the code path — a mismatch that only shows up as missing data after the fact. So the
// rule is the same: catch it before anyone runs the experiment, and say exactly what is
// wrong.

// `import type` rather than a plain import so this module can also be loaded by
// scripts/definition.mjs, which runs the real validator from the terminal under Node's
// type stripping — that leaves a value import of a types-only module behind and fails.
import type { ExperimentDefinition, Factor, PoolItem, ResponseStep, Stage } from './schema';
import { endsWithVideo, excluded, isCrossed, LOCATION_FIELDS, MAX_TRIALS, NO_RESPONSE, showsVideo } from './trials';
import { TRACK_FIELDS } from './mouse';
import { TOWER_FIELDS, towerProblem } from './towers';
import { READING_FIELDS, readingSegments } from './reading';
import { ONBOARDING_COMPONENTS, PHASE_COMPONENTS } from './component-names';
import { SANDBOX_MAX_SCRIPT, scriptSyntaxError } from './sandbox';
import { dryRun } from './dryrun';
import { demoCheck } from './demo-check';
import { looseName } from './aggregate';

/** The places a positioned option can sit — kept in step with positionedPlace in DisplayView. */
const POSITIONS: string[] = [
  'center', 'left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right',
];

export interface ValidationIssue {
  severity: 'error' | 'warning';
  message: string;
}

const REF = /^\{([^}]+)\}$/;

/**
 * The list behind a reference like `"{run.trials}"`.
 *
 * The name before the dot is something drawn for this participant — a between-subject item,
 * or a stage group's item — and the field after it holds a list of pool items. Returns null
 * where it cannot be worked out, so the caller warns nothing rather than guessing.
 */
function listBehind(def: ExperimentDefinition, reference: string): PoolItem[] | null {
  const [holder, field] = reference.replace(/^\{|\}$/g, '').split('.');
  if (!holder || !field) return null;

  const candidates: PoolItem[][] = [];
  if (def.assign?.as === holder && def.pools?.[def.assign.pool]) {
    candidates.push(def.pools[def.assign.pool]);
  }
  for (const entry of def.stages ?? []) {
    const group = entry as unknown as { forEach?: string; as?: string };
    if (group.as === holder && group.forEach && def.pools?.[group.forEach]) {
      candidates.push(def.pools[group.forEach]);
    }
  }

  for (const pool of candidates) {
    const found = pool[0]?.[field];
    if (Array.isArray(found)) return found as PoolItem[];
  }
  return null;
}

/** Factor names a definition makes available, including pool item fields as `factor.field`. */
function availableNames(def: ExperimentDefinition): Set<string> {
  const names = new Set<string>();

  const fromFactors = (factors: Factor[] | undefined, pools: ExperimentDefinition['pools']) => {
    for (const factor of factors ?? []) {
      if (!factor?.name) continue;
      names.add(factor.name);
      // Both spellings, since a chart may be written either way and the aggregator flattens
      // dots to underscores before it looks.
      const draws = [
        ...(factor.from ? [factor.from] : []),
        ...(factor.fromEach ?? []).map(p => p?.pool).filter(Boolean),
      ];
      for (const name of draws) {
        // A pool NAME, or a REFERENCE to a list carried on an item this participant was
        // given — "{run.trials}", the hundred-trial walk assigned for the whole session.
        // Without this, every field of every trial in that list reads as naming nothing.
        const item = String(name).startsWith('{')
          ? listBehind(def, String(name))?.[0]
          : pools?.[name as string]?.[0];
        for (const key of Object.keys(item ?? {})) names.add(`${factor.name}.${key}`);
      }
    }
  };

  fromFactors(def.factors, def.pools);

  // What the participant did, and what followed from it. Neither is a factor — they do not
  // exist until the trial is under way — but both are in scope for the phases after them,
  // for `store`, and for each other.
  for (const phase of def.trial?.phases ?? []) names.add(`answer.${phase.name}`);
  for (const outcome of def.trial?.outcomes ?? []) {
    names.add(outcome.name);
    // An outcome may be an object — a pair of reward flags, say — and the field read out of
    // it is only knowable at run time, so the whole subtree is treated as in scope.
    names.add(`${outcome.name}.*`);
  }
  // A running total is a value like any other once the run is under way.
  if (typeof def.trial?.tally?.name === 'string') names.add(def.trial.tally.name);
  for (const entry of def.stages ?? []) {
    const blocks = (entry as unknown as { stages?: Stage[] }).stages ?? [entry as Stage];
    for (const block of blocks) {
      const tally = (block as Stage | undefined)?.trial?.tally;
      if (typeof tally?.name === 'string') names.add(tally.name);
    }
  }

  // The between-subject item is in scope everywhere, exactly like a factor, so a display
  // saying "{group.target}" is referring to something real.
  if (def.assign?.as) {
    names.add(def.assign.as);
    const item = def.pools?.[def.assign.pool]?.[0];
    for (const key of Object.keys(item ?? {})) names.add(`${def.assign.as}.${key}`);
  }

  // Later blocks store their OWN fields, and a chart is usually about one of them. Reading
  // only the first block's `store` made every chart of a multi-block experiment look like it
  // would show nothing — nine such warnings on a correct definition, which is the kind of
  // false alarm that makes someone abandon a design that was never wrong.
  if (def.stages?.length) {
    names.add('stage');
    names.add('repetition');

    const walk = (stage: Stage) => {
      fromFactors(stage.factors, { ...def.pools, ...stage.pools });
      for (const key of stage.store ?? []) names.add(key);

      // A recall block writes a row per studied item, carrying that item's own fields
      // rather than the block's factors — that is where `serialPosition` and `itemType`
      // come from, and no `store` entry mentions them.
      const recall = stage.trial?.recall;
      if (!recall) return;
      names.add('outputPosition');
      if (recall.intrusions) names.add('intrusion');
      // A free list is scored against nothing, so there is no pool whose fields travel.
      const against = recall.against;
      if (!against) return;
      const pool = against.startsWith('{')
        // "{list.words}" — the list is a pool item, so look inside the pool it comes from.
        ? Object.values({ ...def.pools, ...stage.pools })
          .flat()
          .map(entry => (entry as Record<string, unknown>)[against.slice(1, -1).split('.')[1]])
          .find(Array.isArray) as Record<string, unknown>[] | undefined
        : { ...def.pools, ...stage.pools }[against];
      for (const key of Object.keys(pool?.[0] ?? {})) names.add(key);
    };

    for (const entry of def.stages) {
      const group = entry as unknown as { forEach?: unknown; stages?: Stage[]; as?: string };
      if (group.forEach === undefined) { walk(entry as Stage); continue; }
      if (typeof group.as === 'string') names.add(group.as);
      for (const inner of group.stages ?? []) walk(inner);
    }
  }

  return names;
}

/** Every `{reference}` inside a nested structure. */
function referencesIn(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') {
    const whole = node.match(REF);
    if (whole) out.push(whole[1]);
    else for (const m of node.matchAll(/\{([^}]+)\}/g)) out.push(m[1]);
  } else if (Array.isArray(node)) {
    for (const item of node) referencesIn(item, out);
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      // A custom display's script is JavaScript, full of braces that are blocks and object
      // literals rather than references. It reads factors through exp.values instead.
      if (key === 'custom') continue;
      referencesIn(value, out);
    }
  }
  return out;
}

/** Every `src` on an image, sound or video display, however deeply nested inside pairs, stacks and arrays. */
function imageSources(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) imageSources(item, out);
  } else if (node && typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if ((rec.kind === 'image' || rec.kind === 'sound' || rec.kind === 'video') && typeof rec.src === 'string') out.push(rec.src);
    for (const value of Object.values(rec)) imageSources(value, out);
  }
  return out;
}

/** The values a `{reference}` can take, or null when they cannot be enumerated. */
function valuesFor(def: ExperimentDefinition, ref: string): string[] | null {
  const [name, field] = ref.split('.');
  const factor = def.factors.find(f => f.name === name);
  if (!factor) return null;

  if (field) {
    const pool = factor.from ? def.pools?.[factor.from] : undefined;
    if (!pool) return null;
    const values = pool.map(item => item[field]).filter(v => v !== undefined);
    return values.length === pool.length ? values.map(String) : null;
  }
  if (factor.levels) return factor.levels.map(String);
  if (factor.mapping) return Object.values(factor.mapping).map(String);
  return null;
}

/**
 * Every filename one `src` can produce.
 *
 * Null when the answer is "cannot tell" — an unknown reference, or a cross too large to be
 * worth enumerating. Reported as a warning rather than guessed at: a false "this file is
 * missing" would send someone hunting for a problem that is not there.
 */
const MAX_EXPANSION = 500;

function expandSrc(def: ExperimentDefinition, src: string): string[] | null {
  const refs = [...new Set(referencesIn(src))];
  if (refs.length === 0) return [src];

  let candidates = [src];
  for (const ref of refs) {
    const options = valuesFor(def, ref);
    if (!options || options.length === 0) return null;
    candidates = candidates.flatMap(s => options.map(v => s.split(`{${ref}}`).join(v)));
    if (candidates.length > MAX_EXPANSION) return null;
  }
  return candidates;
}

/** Already addressable — an absolute URL, a data URI, or a path this site already serves. */
const ADDRESSABLE = /^(https?:|data:|blob:|\/)/;

/**
 * How many values a factor contributes to the cross.
 *
 * A stratified draw takes `sample` at EACH level of `per`, so it yields the number of
 * distinct levels times the sample; a plain sample yields the sample; several pools yield
 * the sum of their draws. Counting a stratified draw as `sample` would report DRM's
 * fifty-item recognition test as two trials.
 */
/** Whether the trials come from inside the participant's assigned item — `{group.items}`. */
function assignedTrials(def: ExperimentDefinition): boolean {
  const as = def.assign?.as;
  if (!as) return false;
  return def.factors.some(f => typeof f.from === 'string' && f.from.startsWith(`{${as}.`));
}

/**
 * Figures that read as proportions (.78) where a percentage (78) is meant: every one between
 * 0 and 1, and at least one strictly between — 0 and 1 alone could be either.
 */
function looksLikeProportions(values: number[]): boolean {
  const nums = values.filter(v => Number.isFinite(v));
  return nums.length > 0 && nums.every(v => v >= 0 && v <= 1) && nums.some(v => v > 0 && v < 1);
}

/** A block of questions that bring their own answers: options from the item. */
function questionnaire(def: ExperimentDefinition): boolean {
  const r = def.trial.response;
  const steps = Array.isArray(r) ? r : 'sets' in r ? [] : [r];
  if (steps.some(s => (s.kind === 'choice' || s.kind === 'multiSelect') && !!s.optionsFrom)) return true;
  // Questions that each bring their own text from a pool, answered by typing or on a scale,
  // with no reaction time charted: the Cognitive Reflection Test's three problems are the
  // study, not three trials of one. A typed answer timed and charted (a naming task) is not.
  const fromPool = def.factors.some(f => typeof f.from === 'string' && !!def.pools?.[f.from]);
  const answered = steps.length > 0
    && steps.every(s => ['number', 'text', 'wordList', 'rating', 'slider'].includes(s.kind));
  const timed = (def.dashboard?.charts ?? []).some(c => c.measure === 'meanRt')
    || (def.dashboard?.stats ?? []).some(s => s.measure === 'meanRt');
  return fromPool && answered && !timed;
}

function levelCount(
  f: Factor,
  pools: ExperimentDefinition['pools'],
  /** Items a name in braces may stand for — the participant's assigned condition. */
  scope: Record<string, unknown[]> = {},
): number {
  if (f.levels) return f.levels.length;

  // A list inside the item this participant was assigned — "{group.items}" — has as many
  // levels as that list, which may differ between conditions; the smallest is the safe count.
  // Counted as 1 before, so an eight-sentence reading study was warned it had one trial.
  if (typeof f.from === 'string' && /^\{.+\}$/.test(f.from)) {
    const [head, ...rest] = f.from.slice(1, -1).split('.');
    const lengths = (scope[head] ?? []).map(item => {
      const list = rest.reduce<unknown>((a, k) => (a as Record<string, unknown>)?.[k], item);
      return Array.isArray(list) ? list.length : typeof list === 'string' ? list.length : 0;
    }).filter(n => n > 0);
    if (lengths.length) return f.sample ? Math.min(f.sample, Math.min(...lengths)) : Math.min(...lengths);
  }

  const drawSize = (name: string, sample?: number, per?: string): number => {
    const pool = pools?.[name];
    if (!pool) return sample ?? 1;
    if (!sample) return pool.length;
    if (!per) return Math.min(sample, pool.length);
    const levels = new Set(pool.map(item => String(
      per.split('.').reduce<unknown>((a, k) => (a as Record<string, unknown>)?.[k], item) ?? '',
    )));
    return levels.size * sample;
  };

  if (f.fromEach) {
    return Array.isArray(f.fromEach)
      ? f.fromEach.reduce((n: number, p) => n + (p && typeof p.pool === 'string' ? drawSize(p.pool, p.sample, p.per) : 0), 0)
      : 1;
  }
  if (f.from) return drawSize(f.from, f.sample, f.per);
  return 1;
}

export function validate(def: ExperimentDefinition): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const err = (message: string) => issues.push({ severity: 'error', message });
  const warn = (message: string) => issues.push({ severity: 'warning', message });

  // ── Structure ──────────────────────────────────────────────────────────────
  //
  // A definition can arrive half-written: a model can stop anywhere, and a reply that was
  // cut off still reaches here. Every check below indexes into this shape, so a missing
  // piece has to be reported now — reading through it would throw a TypeError, which the
  // route turns into a 500 saying nothing the lecturer could act on.
  if (!def || typeof def !== 'object') {
    return [{ severity: 'error', message: 'The definition is empty.' }];
  }

  const required: [unknown, string][] = [
    [Array.isArray(def.factors) ? def.factors : undefined, '"factors"'],
    [def.trial && typeof def.trial === 'object' ? def.trial : undefined, '"trial"'],
    [Array.isArray(def.trial?.phases) ? def.trial.phases : undefined, '"trial.phases"'],
    [def.trial?.response, '"trial.response"'],
    [def.trial?.correct, '"trial.correct"'],
    [Array.isArray(def.store) ? def.store : undefined, '"store"'],
    [Array.isArray(def.dashboard?.charts) ? def.dashboard.charts : undefined, '"dashboard.charts"'],
  ];
  const missing = required.filter(([value]) => value === undefined).map(([, name]) => name);
  if (missing.length) {
    err(`The definition is incomplete — ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing. This usually means the reply was cut off before it finished.`);
    return issues;
  }

  // ── Shapes ─────────────────────────────────────────────────────────────────
  //
  // Every check past this point reads a field by its shape — `factor.name.replace`,
  // `levels.map`, `chart.groupBy.replace` — so a field of the wrong TYPE throws a
  // TypeError instead of producing a message. The definition is written by a model, and
  // one that emits `"levels": "x"` or `"groupBy": 3` has to be told which field is wrong;
  // a stack trace reaches the lecturer as a 500 with nothing to act on.
  //
  // Fuzzing found ten distinct crashes of exactly this kind, and one shape the validator
  // ACCEPTED and the trial builder then choked on — a factor whose `levels` was not an
  // array. So this pass is also what makes "validated" mean "buildable": stop here when
  // anything is the wrong type, and everything downstream can trust what it reads.
  const isStr = (v: unknown): v is string => typeof v === 'string';
  const isObj = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  const label = (i: number, name: unknown) => (isStr(name) && name ? `"${name}"` : `#${i + 1}`);
  const shapes: string[] = [];
  const bad = (what: string, expected: string) => shapes.push(`${what} must be ${expected}.`);

  def.factors.forEach((f, i) => {
    if (!isObj(f)) return bad(`Factor #${i + 1}`, 'an object');
    const at = `Factor ${label(i, f.name)}`;
    if (!isStr(f.name) || !f.name) bad(`${at}'s "name"`, 'a non-empty string');
    if (f.levels !== undefined && !Array.isArray(f.levels)) bad(`${at}'s "levels"`, 'an array');
    if (f.from !== undefined && !isStr(f.from)) bad(`${at}'s "from"`, 'a pool name');
    if (f.sample !== undefined && !Number.isFinite(f.sample)) bad(`${at}'s "sample"`, 'a number');
    if (f.derivedFrom !== undefined && (!Array.isArray(f.derivedFrom) || !f.derivedFrom.every(isStr))) {
      bad(`${at}'s "derivedFrom"`, 'an array of factor names');
    }
    if (f.mapping !== undefined && !isObj(f.mapping)) bad(`${at}'s "mapping"`, 'an object');
  });

  if (def.pools !== undefined) {
    if (!isObj(def.pools)) bad('"pools"', 'an object of named lists');
    else {
      for (const [name, pool] of Object.entries(def.pools)) {
        if (!Array.isArray(pool)) bad(`Pool "${name}"`, 'an array');
        else if (!pool.every(isObj)) bad(`Pool "${name}"`, 'an array of objects');
      }
    }
  }

  if (!Number.isFinite(def.repetitions) || def.repetitions < 1 || !Number.isInteger(def.repetitions)) {
    bad('"repetitions"', 'a whole number of at least 1');
  }

  // Checked rather than ignored: anything but "fixed" shuffles, so a typo here would quietly
  // scramble a design whose order is the whole point, and the data would look merely noisy.
  if (def.order !== undefined && def.order !== 'shuffled' && def.order !== 'fixed') {
    bad('"order"', 'either "shuffled" or "fixed"');
  }

  if (def.endsAfterMs !== undefined
      && (!Number.isFinite(def.endsAfterMs) || (def.endsAfterMs as number) <= 0)) {
    bad('"endsAfterMs"', 'a number of milliseconds above zero');
  }

  // A between-subject condition drawn from nothing would leave every participant in no
  // condition at all, and every reference to it blank — the kind of failure that looks like
  // a design flaw rather than a typo.
  if (def.assign !== undefined) {
    if (!isObj(def.assign) || !isStr(def.assign.pool) || !isStr(def.assign.as) || !def.assign.as) {
      bad('"assign"', 'an object naming the pool to draw from ("pool") and a name for it ("as")');
    } else {
      const pool = def.pools?.[def.assign.pool];
      if (!pool) {
        err(`Participants are assigned from pool "${def.assign.pool}", which this experiment does not have.`);
      } else if (pool.length === 0) {
        err(`Participants are assigned from pool "${def.assign.pool}", which is empty, so nobody would be in any condition.`);
      } else if (pool.length === 1) {
        warn(`Every participant is assigned the only item in pool "${def.assign.pool}", so this is not a between-subject manipulation.`);
      }
      if (def.factors.some(f => f.name === def.assign!.as)) {
        err(`"${def.assign.as}" is both an assigned condition and a factor, so one would silently overwrite the other.`);
      }
    }
  }

  def.store.forEach((key, i) => { if (!isStr(key)) bad(`Entry #${i + 1} of "store"`, 'a string'); });

  def.trial.phases.forEach((p, i) => {
    if (!isObj(p)) return bad(`Phase #${i + 1}`, 'an object');
    if (!isStr(p.name) || !p.name) bad(`Phase ${label(i, p.name)}'s "name"`, 'a non-empty string');
    if (!isObj(p.display)) bad(`Phase ${label(i, p.name)}'s "display"`, 'an object');

    // The escape hatch is a fixed guest list. A name that is not on it renders nothing, and
    // a blank screen in the middle of an experiment is the failure a participant cannot
    // report — they assume it is meant to be like that.
    //
    // This is also the line the PIPELINE cannot cross: a component is code that ships with
    // the site, and generation writes JSON. A model asked for continuous flash suppression
    // might reasonably invent `"component": "flashSuppression"`, and the honest answer is
    // that this site cannot run that experiment — not a definition that silently shows an
    // empty box for 200ms a hundred times.
    if (p.component !== undefined) {
      if (!isStr(p.component)) {
        bad(`Phase ${label(i, p.name)}'s "component"`, 'the name of a built-in component');
      } else if (!(PHASE_COMPONENTS as readonly string[]).includes(p.component)) {
        issues.push({
          severity: 'error',
          message: `Phase ${label(i, p.name)} asks for a component named "${p.component}", which `
            + `this site does not have. The ones that exist are: ${PHASE_COMPONENTS.join(', ') || 'none'}. `
            + 'A component is code, so a definition cannot introduce one — an experiment that '
            + 'needs a new kind of phase has to be built by hand rather than generated.',
        });
      }
    }
    if (p.timeoutMs !== undefined && !Number.isFinite(p.timeoutMs) && !isStr(p.timeoutMs)) {
      bad(`Phase ${label(i, p.name)}'s "timeoutMs"`, 'a number of milliseconds');
    }
    if (p.jitterMs !== undefined && !Number.isFinite(p.jitterMs) && !isStr(p.jitterMs)) {
      bad(`Phase ${label(i, p.name)}'s "jitterMs"`, 'a number of milliseconds');
    }
  });

  if (def.trial.earlyFrom !== undefined && !isStr(def.trial.earlyFrom)) {
    bad('"trial.earlyFrom"', 'a phase name');
  }
  if (def.trial.feedback !== undefined) {
    const fb = def.trial.feedback as unknown as Record<string, unknown>;
    if (!isObj(fb)) bad('"trial.feedback"', 'an object');
    else {
      if (!Number.isFinite(fb.durationMs)) bad('"trial.feedback.durationMs"', 'a number of milliseconds');
      for (const key of ['correct', 'incorrect', 'timeout', 'early']) {
        const message = fb[key] as Record<string, unknown> | undefined;
        if (message !== undefined && (!isObj(message) || !isStr(message.en) || !isStr(message.he))) {
          bad(`"trial.feedback.${key}"`, 'an object with "en" and "he" text');
        }
      }
      if (fb.display !== undefined && !isObj(fb.display)) bad('"trial.feedback.display"', 'a display object');
    }
  }
  if (def.trial.itiDisplay !== undefined && !isObj(def.trial.itiDisplay)) {
    bad('"trial.itiDisplay"', 'a display object');
  }
  if (def.trial.recordEarly !== undefined && typeof def.trial.recordEarly !== 'boolean') {
    bad('"trial.recordEarly"', 'true or false');
  }
  if (def.nameOptional !== undefined && typeof def.nameOptional !== 'boolean') {
    bad('"nameOptional"', 'true or false');
  }
  if (def.thanks !== undefined) {
    const th = def.thanks as unknown as Record<string, unknown>;
    if (!isObj(th)) bad('"thanks"', 'an object');
    else {
      const title = th.title as Record<string, unknown> | undefined;
      if (title !== undefined && (!isObj(title) || !isStr(title.en) || !isStr(title.he))) {
        bad('"thanks.title"', 'an object with "en" and "he" text');
      }
      if (th.showResults !== undefined && typeof th.showResults !== 'boolean') bad('"thanks.showResults"', 'true or false');
    }
  }
  if (def.practice !== undefined) {
    const pr = def.practice as unknown as Record<string, unknown>;
    if (!isObj(pr)) bad('"practice"', 'an object with "count" and "feedback"');
    else {
      if (!Number.isFinite(pr.count)) bad('"practice.count"', 'a number');
      if (pr.record !== undefined && typeof pr.record !== 'boolean') bad('"practice.record"', 'true or false');
      if (pr.retryUntilCorrect !== undefined && typeof pr.retryUntilCorrect !== 'boolean') {
        bad('"practice.retryUntilCorrect"', 'true or false');
      }
      const from = pr.from as Record<string, unknown> | undefined;
      if (from !== undefined && (!isObj(from) || !isStr(from.factor) || !isStr(from.pool))) {
        bad('"practice.from"', 'an object with "factor" and "pool"');
      }
    }
  }
  if (def.dashboard.stats !== undefined) {
    if (!Array.isArray(def.dashboard.stats)) bad('"dashboard.stats"', 'an array');
    else def.dashboard.stats.forEach((s, i) => {
      if (!isObj(s)) return bad(`Stat #${i + 1}`, 'an object');
      const at = `Stat ${label(i, s.label)}`;
      if (!isStr(s.label)) bad(`${at}'s "label"`, 'text');
      if (!isStr(s.measure)) bad(`${at}'s "measure"`, 'a measure name');
      if (s.filter !== undefined && !isObj(s.filter)) bad(`${at}'s "filter"`, 'an object of field values');
      if (s.correctOnly !== undefined && typeof s.correctOnly !== 'boolean') bad(`${at}'s "correctOnly"`, 'true or false');
      if (s.difference !== undefined) {
        const d = s.difference as unknown as Record<string, unknown>;
        if (!isObj(d) || !isStr(d.factor) || d.level === undefined || d.minus === undefined) {
          bad(`${at}'s "difference"`, 'an object with "factor", "level" and "minus"');
        }
      }
      // A correlation needs something to correlate against. Whether that field is actually
      // stored is checked further down, where every block's `store` is in scope.
      if (s.measure === 'correlation' && !isStr((s as { against?: unknown }).against)) {
        bad(`${at}'s "against"`, 'the name of a stored number to correlate RT against');
      }
    });
  }

  // Three forms, and the per-trial one carries its options one level deeper.
  const responseForm = def.trial.response as Record<string, unknown> | unknown[];
  const asSets = !Array.isArray(responseForm) && isObj(responseForm) && 'sets' in responseForm
    ? (responseForm as { by?: unknown; sets?: unknown })
    : null;
  if (asSets) {
    if (!isStr(asSets.by)) bad('"trial.response.by"', 'a factor name whose value picks the set');
    if (!isObj(asSets.sets) || Object.keys(asSets.sets as object).length === 0) {
      bad('"trial.response.sets"', 'an object with at least one named set of options');
    }
  }
  const responseShapes: unknown[] = asSets
    ? Object.values((asSets.sets ?? {}) as Record<string, unknown>).flatMap(s => (Array.isArray(s) ? s : [s]))
    : Array.isArray(def.trial.response) ? def.trial.response : [def.trial.response];
  responseShapes.forEach((s, i) => {
    if (!isObj(s)) return bad(`Response #${i + 1}`, 'an object');
    if (!isStr((s as ResponseStep).kind)) bad(`Response #${i + 1}'s "kind"`, 'a string');
    const r = s as Record<string, unknown>;
    // A kind the runner does not know draws no controls, and the trial waits for ever.
    const KINDS = ['choice', 'multiSelect', 'rating', 'slider', 'number', 'text', 'wordList', 'drawing', 'location', 'ordered', 'towers', 'reading', 'none'];
    if (isStr(r.kind) && !KINDS.includes(r.kind)) {
      err(`Response #${i + 1} is a "${r.kind}" response, which does not exist, so there would be no way to answer. The kinds are: ${KINDS.join(', ')}.`);
    }
    if (r.kind === 'reading') {
      if (r.text === undefined || (isStr(r.text) && !r.text.trim())) bad(`Response #${i + 1}'s "text"`, 'the sentence to read, split with "/" into phrases or word by word');
      if (r.mode !== undefined && r.mode !== 'window' && r.mode !== 'center') bad(`Response #${i + 1}'s "mode"`, '"window" or "center"');
      if (isStr(r.text) && !r.text.includes('{') && r.critical !== undefined && typeof r.critical === 'number') {
        const count = readingSegments(r.text).length;
        if (!(Number.isInteger(r.critical) && r.critical >= 0 && r.critical < count)) {
          err(`Response #${i + 1}: "critical" is segment ${String(r.critical)}, but the text has ${count} segments (counted from 0).`);
        }
      }
    }
    if (r.kind === 'towers') {
      const rule = r.rule === undefined ? 'hanoi' : r.rule;
      if (rule !== 'hanoi' && rule !== 'any') bad(`Response #${i + 1}'s "rule"`, '"hanoi" (disks by size) or "any" (Tower of London)');
      const capacity = r.capacity;
      if (capacity !== undefined && !(Array.isArray(capacity) && capacity.every(c => Number.isInteger(c) && (c as number) >= 1))) {
        bad(`Response #${i + 1}'s "capacity"`, 'a list of whole numbers, one height per peg');
      }
      const ref = (v: unknown) => isStr(v) && /^\{.+\}$/.test(v);
      if (r.start === undefined || r.goal === undefined) {
        err(`Response #${i + 1} is a tower puzzle and needs "start" and "goal" — the pegs, each listed bottom first.`);
      } else if (!ref(r.start) && !ref(r.goal)) {
        // Literal puzzles are played out here; a referenced one is checked on every trial by the dry run.
        const problem = towerProblem(r.start, r.goal, Array.isArray(capacity) ? capacity as number[] : undefined, rule === 'any' ? 'any' : 'hanoi');
        if (problem) err(`Response #${i + 1} (tower puzzle): ${problem}`);
      }
      if (r.maxMoves !== undefined && !(Number.isInteger(r.maxMoves) && (r.maxMoves as number) >= 1)) {
        bad(`Response #${i + 1}'s "maxMoves"`, 'a whole number of moves');
      }
      const rule0 = def.trial.correct as { kind?: string } | undefined;
      if (rule0?.kind && rule0.kind !== 'reported' && rule0.kind !== 'none') {
        warn(`A tower puzzle reports whether it was solved in the fewest moves; score it with {"kind": "reported"} rather than "${rule0.kind}".`);
      }
    }
    if (r.kind === 'ordered') {
      if (!Array.isArray(r.options) || r.options.length < 2) bad(`Response #${i + 1}'s "options"`, 'at least two buttons to tap in order');
      const len = r.length;
      if (len === undefined) bad(`Response #${i + 1}'s "length"`, 'how many taps make an answer');
      else if (!(isStr(len) && /^\{.+\}$/.test(len)) && !(Number.isInteger(len) && (len as number) >= 1)) {
        bad(`Response #${i + 1}'s "length"`, 'a whole number of taps, or a reference to one');
      }
    }
  });

  // Same guest list for the gate before the first trial.
  if (def.onboarding !== undefined) {
    if (!isStr(def.onboarding)) {
      bad('"onboarding"', 'the name of a built-in gate');
    } else if (!(ONBOARDING_COMPONENTS as readonly string[]).includes(def.onboarding)) {
      issues.push({
        severity: 'error',
        message: `"onboarding" asks for a gate named "${def.onboarding}", which this site does `
          + `not have. The ones that exist are: ${ONBOARDING_COMPONENTS.join(', ') || 'none'}.`,
      });
    }
  }

  // One rule, or one per kind of trial for a block that interleaves two tasks.
  const correctForm = def.trial.correct as Record<string, unknown>;
  if (!isObj(correctForm)) {
    bad('"trial.correct"', 'an object with a "kind"');
  } else if ('sets' in correctForm) {
    if (!isStr(correctForm.by)) {
      bad('"trial.correct.by"', 'a factor name whose value picks the rule');
    }
    const sets = correctForm.sets;
    if (!isObj(sets) || Object.keys(sets as object).length === 0) {
      bad('"trial.correct.sets"', 'an object with at least one named rule');
    } else {
      for (const [name, rule] of Object.entries(sets as Record<string, unknown>)) {
        if (!isObj(rule) || !isStr((rule as { kind?: unknown }).kind)) {
          bad(`"trial.correct.sets.${name}"`, 'a rule with a "kind"');
        } else {
          checkWithin(rule as Record<string, unknown>, `"trial.correct.sets.${name}"`);
        }
      }
    }
  } else if (!isStr(correctForm.kind)) {
    bad('"trial.correct"', 'an object with a "kind"');
  } else {
    checkWithin(correctForm, '"trial.correct"');
  }

  /**
   * A tolerance rule with no tolerance scores every estimate wrong.
   *
   * Zero is the trap rather than a missing field: an estimate landing EXACTLY on the true
   * value is vanishingly rare, so a zero tolerance reads on the dashboard as a class that
   * could not do the task at all, which is indistinguishable from a real floor effect.
   */
  function checkWithin(rule: Record<string, unknown>, at: string) {
    // A rule the scorer does not know would score every trial as nothing at all.
    const RULES = ['matchesFactor', 'mapping', 'within', 'textMatch', 'reported', 'near', 'none'];
    if (typeof rule.kind === 'string' && !RULES.includes(rule.kind)) {
      issues.push({ severity: 'error', message: `${at} is a "${rule.kind}" rule, which does not exist. The rules are: ${RULES.join(', ')}.` });
      return;
    }
    if (rule.kind === 'near') {
      if (!isStr(rule.factor)) bad(`${at}'s "factor"`, 'the name of where the target is');
      const w = rule.within;
      if (!(isStr(w) && /^\{.+\}$/.test(w)) && !(typeof w === 'number' && w > 0 && w <= 1.5)) {
        bad(`${at}'s "within"`, 'how close counts as right, on the 0–1 scale of the area (e.g. 0.1)');
      }
      return;
    }
    if (rule.kind !== 'within') return;
    if (!isStr(rule.factor)) bad(`${at}'s "factor"`, 'the name of the value being estimated');
    // A reference is allowed and often necessary: the margin belongs to the stimulus, and a
    // circle's radius and a line's length are not measured on the same scale.
    if (isStr(rule.tolerance) && /^\{.+\}$/.test(rule.tolerance)) {
      // Checked with every other reference further down.
    } else if (typeof rule.tolerance !== 'number' || !Number.isFinite(rule.tolerance)) {
      bad(`${at}'s "tolerance"`, 'a number, or a reference to one — how far off an estimate may be and still count');
    } else if (rule.tolerance <= 0) {
      issues.push({
        severity: 'error',
        message: `${at} has a tolerance of ${rule.tolerance}, so only an exactly right estimate `
          + 'would count and the task would read as impossible. Give it a real margin — a '
          + 'quarter of the stimulus range puts chance at 50%.',
      });
    }
  }

  // Later blocks — DRM's recall, serial order's distractor. Each is a design in its own
  // right, so the essentials are checked here and the trials themselves are built by the
  // corpus tests, which is what catches a factor that refers to a pool it does not have.
  if (def.stages !== undefined) {
    if (!Array.isArray(def.stages) || def.stages.length === 0) {
      bad('"stages"', 'a non-empty list of blocks, or nothing at all');
    } else {
      const seen = new Set<string>([def.stageName ?? 'main']);

      const checkStage = (stage: Record<string, unknown>, label: string) => {
        const at = `Stage ${isStr(stage.name) ? `"${stage.name}"` : label}`;
        if (!isStr(stage.name)) bad(`${at}'s "name"`, 'a name, stored on every row of the block');
        else if (seen.has(stage.name)) {
          err(`Two blocks are called "${stage.name}", so their rows could not be told apart.`);
        } else seen.add(stage.name);

        if (!Array.isArray(stage.factors)) bad(`${at}'s "factors"`, 'a list of factors');
        if (!Number.isFinite(stage.repetitions)) bad(`${at}'s "repetitions"`, 'a number');
        if (stage.order !== undefined && stage.order !== 'shuffled' && stage.order !== 'fixed') {
          bad(`${at}'s "order"`, 'either "shuffled" or "fixed"');
        }
        if (stage.endsAfterMs !== undefined
            && (!Number.isFinite(stage.endsAfterMs) || (stage.endsAfterMs as number) <= 0)) {
          bad(`${at}'s "endsAfterMs"`, 'a number of milliseconds above zero');
        }
        if (!isObj(stage.trial)) bad(`${at}'s "trial"`, 'an object with phases and a response');
        else {
          const trial = stage.trial as Record<string, unknown>;
          if (!Array.isArray(trial.phases) || trial.phases.length === 0) {
            bad(`${at}'s "trial.phases"`, 'at least one phase');
          }
          if (trial.response === undefined) bad(`${at}'s "trial.response"`, 'a response');
          // One rule, or one per kind of trial — a block may interleave trials that are
          // scored with trials that are only shown.
          const stageCorrect = trial.correct as Record<string, unknown> | undefined;
          const branching = !!stageCorrect && isObj(stageCorrect) && 'sets' in stageCorrect;
          if (!stageCorrect || !isObj(stageCorrect) || (!branching && !isStr(stageCorrect.kind))) {
            bad(`${at}'s "trial.correct"`, 'an object with a "kind", or a "by"/"sets" pair');
          }
        }
        if (!Array.isArray(stage.store)) bad(`${at}'s "store"`, 'a list of fields to save');
      };

      def.stages.forEach((s, i) => {
        const entry = s as unknown as Record<string, unknown>;
        if (!isObj(entry)) return bad(`Stage #${i + 1}`, 'an object');

        // A plain block, or a group that repeats its own blocks once per drawn item.
        // A list of blocks with no "forEach" is a group missing its one key — checked as a
        // block it got five errors about a trial it never had, none naming the real slip.
        if (entry.forEach === undefined && Array.isArray(entry.stages)) {
          return err(`Stage #${i + 1} holds a list of blocks ("stages") but no "forEach": a group of blocks repeats once per item of a pool, named by "forEach" (with "as" naming the item). Give "forEach": "<pool name>", or list the blocks directly in "stages".`);
        }
        if (entry.forEach === undefined) return checkStage(entry, `#${i + 1}`);

        const at = `Stage group #${i + 1}`;
        if (!isStr(entry.forEach)) {
          bad(`${at}'s "forEach"`, 'the name of the pool to repeat over');
        } else if (!def.pools?.[entry.forEach]) {
          err(`${at} repeats over pool "${entry.forEach}", which this experiment does not have.`);
        } else if (def.pools[entry.forEach].length === 0) {
          err(`${at} repeats over pool "${entry.forEach}", which is empty, so its blocks would never run.`);
        }

        if (!isStr(entry.as) || !entry.as) {
          bad(`${at}'s "as"`, 'a name for the drawn item, so its blocks can refer to it');
        }
        if (entry.take !== undefined
            && (!Number.isInteger(entry.take) || (entry.take as number) < 1)) {
          bad(`${at}'s "take"`, 'a whole number of at least 1');
        } else if (isStr(entry.forEach) && typeof entry.take === 'number'
                   && entry.take > (def.pools?.[entry.forEach]?.length ?? 0)) {
          // The same silent shortfall as a factor sampling more than its pool holds: the
          // experiment would simply run fewer passes than it says, and nothing would show it.
          err(`${at} takes ${entry.take} items from pool "${entry.forEach}", which holds only ${def.pools?.[entry.forEach]?.length ?? 0}.`);
        }

        if (!Array.isArray(entry.stages) || entry.stages.length === 0) {
          bad(`${at}'s "stages"`, 'at least one block to repeat');
        } else {
          entry.stages.forEach((inner, j) => {
            if (!isObj(inner)) return bad(`${at}, block #${j + 1}`, 'an object');
            checkStage(inner as Record<string, unknown>, `#${j + 1} of ${at}`);
          });
        }
      });
    }
  }
  if (def.stageName !== undefined && !isStr(def.stageName)) {
    bad('"stageName"', 'a name for the first block');
  }
  if (def.stageName !== undefined && !def.stages?.length) {
    warn('"stageName" names the first block, but this experiment has only one, so nothing reads it.');
  }

  def.dashboard.charts.forEach((c, i) => {
    if (!isObj(c)) return bad(`Chart #${i + 1}`, 'an object');
    const at = `Chart ${label(i, c.title)}`;
    if (!isStr(c.groupBy)) bad(`${at}'s "groupBy"`, 'a factor name');
    if (!isStr(c.measure)) bad(`${at}'s "measure"`, 'a measure name');
    // An unknown measure is drawn as accuracy, which looks like a result rather than a typo.
    else if (!['accuracy', 'meanRt', 'proportion', 'count', 'mean'].includes(c.measure)) {
      bad(`${at}'s "measure"`, 'one of accuracy, meanRt, proportion, count or mean');
    }
    if (c.measure === 'mean' && !isStr((c as { of?: unknown }).of)) {
      bad(`${at}`, 'an "of" naming the stored number to average — "response" for a typed number');
    }
    // A kind the renderer does not know falls through to a bar chart, which looks like a
    // design choice rather than a typo. Named here so it reads as the mistake it is.
    if (c.kind !== undefined
        && !['bar', 'line', 'scatter', 'histogram', 'xy', 'pie'].includes(String(c.kind))) {
      bad(`${at}'s "kind"`, 'one of bar, line, scatter, histogram, xy or pie');
    }
    // A pie divides one whole, so it needs counts to divide — an average has no whole.
    if (c.kind === 'pie' && c.measure !== 'count') {
      err(`${at} is a pie, so it must measure "count" — a pie divides one whole, and an average of "${c.measure}" has no whole to divide.`);
    }
    if (c.seriesBy !== undefined && !isStr(c.seriesBy)) bad(`${at}'s "seriesBy"`, 'a factor name');
    if (c.filter !== undefined && !isObj(c.filter)) bad(`${at}'s "filter"`, 'an object of field values');
    if (c.correctOnly !== undefined && typeof c.correctOnly !== 'boolean') bad(`${at}'s "correctOnly"`, 'true or false');
    if (c.bin !== undefined && (!Number.isFinite(c.bin) || c.bin <= 0)) bad(`${at}'s "bin"`, 'a positive number');
    if (c.pooled !== undefined && typeof c.pooled !== 'boolean') bad(`${at}'s "pooled"`, 'true or false');
    if (c.description !== undefined && !isStr(c.description)) bad(`${at}'s "description"`, 'text');
    if (c.xLabel !== undefined && !isStr(c.xLabel)) bad(`${at}'s "xLabel"`, 'text');
    if (c.groups !== undefined
      && (!Array.isArray(c.groups) || !c.groups.every(g => isObj(g) && g.value !== undefined))) {
      bad(`${at}'s "groups"`, 'a list of { "value", "label" }');
    }
    if (c.kind === 'xy') {
      const axes = c.axes as unknown as { x?: unknown; y?: unknown } | undefined;
      const sides: [string, Record<string, unknown> | undefined][] = [
        ['x', axes?.x as Record<string, unknown> | undefined],
        ['y', axes?.y as Record<string, unknown> | undefined],
      ];
      if (!isObj(axes) || sides.some(([, axis]) => !isObj(axis))) {
        bad(`${at}'s "axes"`, 'an object with "x" and "y", each naming a measure');
      } else {
        for (const [side, axis] of sides) {
          const a = axis as Record<string, unknown>;
          if (!isStr(a.measure)) bad(`${at}'s "axes.${side}.measure"`, 'a measure name');
          // A list is as good as a single value: several responses may count as one answer.
          const named = isStr(a.ofResponse)
            || (Array.isArray(a.ofResponse) && a.ofResponse.length > 0 && a.ofResponse.every(isStr));
          if (a.measure === 'mean' && !isStr(a.of)) {
            bad(`${at}'s "axes.${side}"`, 'an "of" naming the stored number to average');
          }
          if (a.measure === 'proportion' && !named) {
            bad(`${at}'s "axes.${side}"`, 'an "ofResponse" — a proportion has to be of some response');
          }
          if (a.filter !== undefined && !isObj(a.filter)) {
            bad(`${at}'s "axes.${side}.filter"`, 'an object of field values');
          }
        }
      }
    } else if (c.axes !== undefined) {
      bad(`${at}'s "axes"`, `only set on an "xy" chart, not a "${String(c.kind)}" one`);
    }
    if (c.original !== undefined) {
      const o = c.original as unknown as Record<string, unknown>;
      if (!isObj(o) || !isStr(o.source) || !isObj(o.values)) {
        bad(`${at}'s "original"`, 'an object with "source" and "values"');
      } else if (!Object.values(o.values as Record<string, unknown>).every(v => Number.isFinite(v))) {
        bad(`${at}'s "original.values"`, 'one number per group');
      }
    }
    if (c.difference !== undefined) {
      const d = c.difference as unknown as Record<string, unknown>;
      if (!isObj(d) || !isStr(d.factor) || d.level === undefined || d.minus === undefined) {
        bad(`${at}'s "difference"`, 'an object with "factor", "level" and "minus"');
      }
    }
  });

  if (def.exclude !== undefined) {
    if (!Array.isArray(def.exclude)) bad('"exclude"', 'an array of cells to drop');
    else def.exclude.forEach((cell, i) => {
      if (!isObj(cell)) bad(`Entry #${i + 1} of "exclude"`, 'an object of factor values');
    });
  }

  if (def.assets !== undefined) {
    if (!isObj(def.assets)) bad('"assets"', 'an object with "base" and "files"');
    else {
      if (!isStr(def.assets.base)) bad('"assets.base"', 'a URL ending in "/"');
      if (!Array.isArray(def.assets.files) || !def.assets.files.every(isStr)) {
        bad('"assets.files"', 'a list of filenames');
      }
    }
  }

  if (shapes.length) {
    for (const message of shapes) err(message);
    return issues;
  }

  // ── Factors and pools ──────────────────────────────────────────────────────
  if (def.factors.length === 0) err('The design has no factors, so there is nothing to vary.');

  const factorNames = new Set(def.factors.map(f => f.name));
  for (const factor of def.factors) {
    if (factor.derivedFrom) {
      for (const source of factor.derivedFrom) {
        // A dotted source names a FIELD of a pool-drawn factor — "item.location" — so the
        // factor is the part before the dot. Requiring the whole path to be a factor name
        // rejected every design that derives from a pool item, which is most of them once a
        // pool is reached through a stage group or an assignment.
        if (!factorNames.has(source.split('.')[0])) {
          err(`Factor "${factor.name}" is derived from "${source}", which is not a factor.`);
        }
      }
      // A missing key yields undefined at run time, which would render as a blank stimulus.
      // Distinct levels: a level listed twice ("go","go","go","stop") weights how often it
      // comes up, and is still one key in the mapping.
      const expected = factor.derivedFrom
        .map(name => new Set((def.factors.find(f => f.name === name)?.levels ?? []).map(String)).size)
        .reduce((a, b) => a * b, 1);
      const given = Object.keys(factor.mapping ?? {}).length;
      if (expected > 0 && given < expected) {
        err(`Factor "${factor.name}" needs ${expected} mapping entries for every combination of ${factor.derivedFrom.join(' x ')}, but has ${given}.`);
      }
      continue;
    }
    // Set by the sequence rather than drawn: checked on their own, in sequenceFactorIssues.
    if (factor.schedule || factor.previous || factor.nBack || factor.staircase) continue;
    if (!factor.levels && !factor.from && !factor.fromEach) {
      err(`Factor "${factor.name}" has neither levels nor a pool to draw from.`);
      continue;
    }
    if (factor.levels && factor.levels.length === 0) {
      err(`Factor "${factor.name}" has an empty list of levels.`);
    }

    /** One draw's pool: named, sized, and sampled no further than it goes. */
    const checkDraw = (name: string, sample?: number) => {
      // A "{list.words}" reference is resolved from the item a stage group drew, so there is
      // no pool of that name to find and nothing to check until the run.
      if (name.startsWith('{')) {
        // Resolved at run time from an item this experiment draws — either the one a stage
        // group drew for this pass, or the one assigned to this participant. With neither,
        // there is nothing for the reference to name and the factor would find no levels.
        const drawsItems = def.assign !== undefined
          || !!def.stages?.some(s => (s as { forEach?: unknown }).forEach !== undefined);
        if (!drawsItems) {
          err(`Factor "${factor.name}" draws from "${name}", which only means something inside a stage group or with "assign", and this experiment has neither.`);
        }
        return;
      }
      const pool = def.pools?.[name];
      if (!pool) {
        err(`Factor "${factor.name}" draws from pool "${name}", which is not defined.`);
      } else if (pool.length === 0) {
        err(`Pool "${name}" is empty.`);
      } else if (sample && sample > pool.length) {
        // The bug this file exists for.
        err(
          `Factor "${factor.name}" samples ${sample} items from pool "${name}", ` +
          `which holds only ${pool.length}. The experiment would silently run ${pool.length} of them.`,
        );
      }
    };

    if (factor.from) checkDraw(factor.from, factor.sample);

    if (factor.fromEach !== undefined) {
      if (!Array.isArray(factor.fromEach) || factor.fromEach.length === 0) {
        bad(`Factor "${factor.name}"'s "fromEach"`, 'a non-empty list of pools to draw from');
      } else {
        for (const part of factor.fromEach) {
          if (!isObj(part) || !isStr(part.pool)) {
            bad(`One of factor "${factor.name}"'s "fromEach" entries`, 'an object naming a "pool"');
            continue;
          }
          checkDraw(part.pool, typeof part.sample === 'number' ? part.sample : undefined);
        }
      }
    }
    if (factor.per !== undefined && !factor.sample) {
      warn(`Factor "${factor.name}" says "per" but takes no "sample", so it draws the whole pool and "per" does nothing.`);
    }
  }

  // ── Trial count ────────────────────────────────────────────────────────────
  //
  // How many values a factor contributes, for counting the trials a design will build. A
  // stratified draw takes `sample` at EACH level, so the count is the number of levels times
  // the sample — not the sample.
  const cells = def.factors
    .filter(isCrossed)
    .reduce((n, f) => n * levelCount(f, def.pools,
      def.assign && def.pools?.[def.assign.pool] ? { [def.assign.as]: def.pools[def.assign.pool] } : {}), 1);
  const total = cells * def.repetitions;
  if (total === 0) err('The design produces no trials.');
  // Only where this block IS the session. In a multi-block experiment the first block is
  // often a short warm-up — DRM's is three practice words — and calling that too few trials
  // to show an effect would be advice about the wrong thing.
  // Nor where each person is ONE condition of a between-subjects design: a framing question
  // asked once is the whole study, and the effect is read across people, not trials.
  // The same for any between-subjects design whose trials do NOT come from the assigned item —
  // anchoring asks six questions, and the effect is the anchor each person was given — and
  // for a questionnaire, whose questions bring their own answers (`optionsFrom`): three
  // reasoning problems are the study, not too few trials of one.
  else if (total < 8 && !def.stages?.length && !(def.assign && (total === 1 || !assignedTrials(def)))
           && !questionnaire(def)) {
    warn(`Only ${total} trials — too few to show an effect reliably.`);
  }
  else if (total > MAX_TRIALS) {
    // An error rather than a warning, because nothing downstream survives it. The trial
    // list is built in memory and the mock generator multiplies it by the participant
    // count, so a design this size does not run slowly — it exhausts the tab. Fuzzing
    // produced `repetitions: 1e9` on an otherwise valid definition and took the process
    // down with "JavaScript heap out of memory".
    err(`${total.toLocaleString()} trials is far more than any session can run, and building it would exhaust memory. Reduce the repetitions or the number of levels.`);
  } else if (total > 400 && !def.endsAfterMs) {
    // Not for a timed block: its list is deliberately longer than anyone can finish, and the
    // clock — not the count — decides how long the participant is there.
    warn(`${total} trials is a long session; consider fewer repetitions.`);
  }

  // A timed block stops on whichever comes first, clock or list. A list that runs out cuts
  // the delay short, and a filled delay whose length depends on how fast someone answers is
  // the one thing it must not be. One trial per second is faster than anyone sustains, so a
  // list shorter than that is certainly too short.
  if (typeof def.endsAfterMs === 'number' && def.endsAfterMs > 0 && total > 0
      && total < def.endsAfterMs / 1000) {
    warn(
      `This block runs for ${Math.round(def.endsAfterMs / 1000)}s but offers only ${total} trials, ` +
      `so a quick participant would run out and get a shorter delay than a slow one. Give it more trials.`,
    );
  }

  if (def.practice && def.practice.count > total) {
    warn(`Practice is ${def.practice.count} trials but the design only has ${total}.`);
  }

  // Retrying until correct needs a notion of correct. On a preference task there is none,
  // so the trial could never be answered "right" and practice would never end.
  const soleRule = 'sets' in def.trial.correct ? null : def.trial.correct;
  if (def.practice?.retryUntilCorrect && soleRule?.kind === 'none') {
    err('Practice is set to retry until correct, but this task has no correct answer ("correct" is "none"), so practice could never finish.');
  }
  if (def.practice?.retryUntilCorrect && def.practice.feedback !== true) {
    warn('Practice retries until correct but has no feedback, so a participant is given no clue what the right answer was.');
  }

  // ── Phases and responses ───────────────────────────────────────────────────
  const responsePhases = def.trial.phases.filter(p => p.awaitsResponse).map(p => p.name);
  // A study presentation asks nothing and so has no response phase — that is the point of
  // it. Every other trial needs one, or it would play its phases and then wait for an answer
  // it never offered any way to give.
  const passive = !Array.isArray(def.trial.response)
    && !('sets' in def.trial.response)
    && def.trial.response.kind === 'none';

  if (passive && responsePhases.length > 0) {
    err(`This block asks for no response, but phase "${responsePhases[0]}" awaits one. Remove "awaitsResponse", or give the block a response.`);
  } else if (!passive && responsePhases.length === 0) {
    err('No phase collects a response.');
  }
  // An information screen — one Continue button, nothing scored — times nothing worth a
  // warning: there is no reaction time anyone will read.
  const infoScreen = soleRule?.kind === 'none'
    && (Array.isArray(def.trial.response) ? def.trial.response : [def.trial.response])
      .every(r => (r as { kind?: string }).kind === 'choice'
        && Array.isArray((r as { options?: unknown[] }).options)
        && ((r as { options: unknown[] }).options.length <= 1));
  if (!passive && !infoScreen && !def.trial.phases.some(p => p.startsClock)) {
    warn('No phase starts the reaction-time clock, so RT will be measured from the response phase.');
  }
  if (passive && soleRule?.kind !== 'none') {
    err('This block asks for no response, so there is nothing to score. Its "trial.correct" must be {"kind": "none"}.');
  }
  if (passive && def.trial.earlyFrom !== undefined) {
    err('This block asks for no response, so no press can be too early. Remove "trial.earlyFrom".');
  }

  // Recall scoring compares typed words against a pool. Every way of getting that wrong
  // fails the same silent way — nothing matches, every item reads as "missed", and the
  // result looks like a class that remembered nothing rather than like a broken definition.
  const recall = def.trial.recall;
  if (recall !== undefined) {
    // Two shapes. Scored against a studied pool, which needs BOTH names; or a free list with
    // neither, where every typed entry is simply a row. One of the two without the other is
    // a definition that would silently score nothing.
    const freeList = isObj(recall) && recall.against === undefined && recall.match === undefined;
    if (!isObj(recall) || (!freeList && (!isStr(recall.against) || !isStr(recall.match)))) {
      bad('"trial.recall"', 'either both "against" (the studied pool) and "match" (the field holding each word), or neither — a free list is scored against nothing');
    } else if (!freeList) {
      const studied = def.pools?.[recall.against!];
      const match = recall.match!;
      if (!studied) {
        err(`Recall is scored against pool "${recall.against}", which this experiment does not have.`);
      } else if (studied.length === 0) {
        err(`Recall is scored against pool "${recall.against}", which is empty, so every word would count as an intrusion.`);
      } else if (!studied.some(item => isStr(item?.[match]) && String(item[match]).trim() !== '')) {
        err(`Recall matches on "${match}", but no item in pool "${recall.against}" has that field, so nothing could ever be recalled.`);
      }
    }
  }

  // A per-trial form is checked through its first set: every set binds to the same phases,
  // and the options of all of them were shape-checked above.
  const primaryResponse = !Array.isArray(def.trial.response) && 'sets' in def.trial.response
    ? (Object.values(def.trial.response.sets)[0] ?? { kind: 'choice', options: [] })
    : def.trial.response;
  const steps: ResponseStep[] = Array.isArray(primaryResponse)
    ? primaryResponse
    : responsePhases.slice(0, 1).map(phase => ({ ...primaryResponse, phase } as ResponseStep));

  // Response phases that end by themselves. Not pressing is an answer there, which is the
  // only thing that makes a single "go" button a real choice rather than a trial that
  // cannot be failed.
  const timeoutPhases = new Set(
    def.trial.phases.filter(p => p.awaitsResponse && p.timeoutMs !== undefined).map(p => p.name),
  );

  for (const step of steps) {
    if (!responsePhases.includes(step.phase)) {
      err(`A response is bound to phase "${step.phase}", which does not await a response.`);
    }
    // A questionnaire's options come from the item, and there is nothing to count here —
    // the reference is checked with every other one, and an empty list at run time falls
    // back to whatever `options` holds.
    if (step.kind === 'choice' && !step.optionsFrom) {
      // One button is fine where nothing is scored: an information screen's Continue, a
      // "ready?" screen, a simple reaction-time task. Only a SCORED single button with no
      // timeout is a mistake — there is no way to answer it wrongly.
      const unscored = (def.trial.correct as { kind?: string } | undefined)?.kind === 'none';
      if (timeoutPhases.has(step.phase) || unscored ? step.options.length < 1 : step.options.length < 2) {
        err(timeoutPhases.has(step.phase) || unscored
          ? `The choice in phase "${step.phase}" has no options.`
          : `The choice in phase "${step.phase}" has fewer than two options. A single "go" button needs "timeoutMs" on that phase, so that not pressing is also an answer.`);
      }
      if (step.layout === 'positioned') {
        // Two buttons on one spot are one button: the lower one can never be pressed.
        const taken = new Map<string, string>();
        for (const opt of step.options) {
          const at = opt.at ?? 'center';
          if (typeof at !== 'string' || at.includes('{')) continue;
          if (!POSITIONS.includes(at)) {
            err(`Option "${opt.value}" in phase "${step.phase}" is placed at "${at}", which is not a place. Use one of: ${POSITIONS.join(', ')}.`);
            continue;
          }
          const other = taken.get(at);
          if (other !== undefined) {
            err(`Options "${other}" and "${opt.value}" in phase "${step.phase}" are both placed at "${at}", so one covers the other and cannot be pressed. Give every option its own place (${POSITIONS.join(', ')}).`);
          } else taken.set(at, String(opt.value));
        }
      }
    }
  }
  for (const phase of responsePhases) {
    if (!steps.some(s => s.phase === phase)) {
      err(`Phase "${phase}" awaits a response but no response is defined for it.`);
    }
  }

  // Checked here rather than beside the rest of the recall rules, which run before `steps`
  // has been worked out.
  if (recall !== undefined && steps.length > 0 && !steps.some(s => s.kind === 'wordList')) {
    warn('Recall is scored but nothing collects a word list, so there would be no typed words to score.');
  }

  for (const phase of def.trial.phases) {
    // A custom display may end itself with exp.done(); customIssues checks that it does.
    // A video with no duration ends its phase when it ends (endsWithVideo).
    if (!phase.awaitsResponse && phase.durationMs === undefined && !phase.custom && !endsWithVideo(phase)) {
      err(showsVideo(phase.display)
        ? `Phase "${phase.name}" shows a looping video and has no duration, so it would never advance. Give it "durationMs", or drop "loop" so it ends with the video.`
        : `Phase "${phase.name}" is timed but has no duration, so it would never advance.`);
    }
    if (typeof phase.durationMs === 'number' && phase.durationMs < 0) {
      err(`Phase "${phase.name}" has a negative duration.`);
    }
    if (phase.timeoutMs !== undefined) {
      if (!phase.awaitsResponse) {
        err(`Phase "${phase.name}" has "timeoutMs" but does not await a response — a timed phase already ends after its "durationMs".`);
      }
      if (typeof phase.timeoutMs === 'number' && phase.timeoutMs <= 0) {
        err(`Phase "${phase.name}" has a "timeoutMs" of ${phase.timeoutMs}; it must be above zero.`);
      }
    }
    if (phase.jitterMs !== undefined) {
      if (phase.awaitsResponse) {
        err(`Phase "${phase.name}" has "jitterMs" but awaits a response — only a timed phase has a duration to vary.`);
      }
      if (typeof phase.jitterMs === 'number' && phase.jitterMs < 0) {
        err(`Phase "${phase.name}" has a negative "jitterMs".`);
      }
    }
  }

  // A fixed practice set swaps one pool for another, so both ends of the swap must exist —
  // otherwise practice silently falls back to nothing at all.
  if (def.practice?.from) {
    const { factor, pool } = def.practice.from;
    const target = def.factors.find(f => f.name === factor);
    // `fromEach` counts: a factor composed of several pools is still drawn from pools, and
    // swapping the whole set for a practice pool is exactly as meaningful there.
    if (!target || (!target.from && !target.fromEach)) {
      err(`"practice.from" names "${factor}", which is not a factor drawn from a pool.`);
    }
    const items = def.pools?.[pool];
    if (!items) err(`"practice.from" uses pool "${pool}", which is not defined.`);
    else if (items.length === 0) err(`"practice.from" uses pool "${pool}", which is empty.`);
  }

  // Practice-only values replace factors by name. A name that is no factor changes nothing,
  // and practice then looks exactly as hard as the test it was meant to lead into.
  if (def.practice?.set !== undefined) {
    const set = def.practice.set as unknown;
    if (!isObj(set) || Array.isArray(set)) {
      err('"practice.set" must be an object of factor values, like { "coherence": 60 }.');
    } else {
      const factorNames = new Set(def.factors.map(f => f.name));
      for (const key of Object.keys(set as Record<string, unknown>)) {
        if (!factorNames.has(key)) {
          err(`"practice.set" sets "${key}", which is not a factor, so practice would not change. Factors: ${[...factorNames].join(', ')}.`);
        }
        const follower = def.factors.find(f => f.derivedFrom?.includes(key));
        if (follower) {
          warn(`"practice.set" sets "${key}", but "${follower.name}" is derived from it and keeps the value drawn before the change. Set "${follower.name}" too if it should follow.`);
        }
      }
    }
  }

  if (def.trial.earlyFrom !== undefined) {
    const at = def.trial.phases.findIndex(p => p.name === def.trial.earlyFrom);
    const first = def.trial.phases.findIndex(p => p.name === steps[0]?.phase);
    if (at === -1) {
      err(`"trial.earlyFrom" names "${def.trial.earlyFrom}", which is not a phase.`);
    } else if (first !== -1 && at >= first) {
      err(`"trial.earlyFrom" must name a phase before the response phase "${steps[0].phase}", or no press could ever count as too early.`);
    }
  }

  if (def.trial.feedback) {
    const fb = def.trial.feedback;
    if (fb.durationMs <= 0) {
      err('"trial.feedback.durationMs" must be above zero, or the message would never be seen.');
    }
    if (!fb.correct && !fb.incorrect && !fb.timeout && !fb.early) {
      warn('"trial.feedback" has no messages, so it shows nothing.');
    }
    if (!fb.inMain && !def.practice?.feedback) {
      warn('"trial.feedback" shows nowhere: it needs "inMain": true, or "practice.feedback": true.');
    }
  }

  // ── Exclusions ─────────────────────────────────────────────────────────────
  //
  // An exclusion that matches nothing is the dangerous case: the impossible trials stay in
  // the experiment and nothing says so. Every failure below is therefore named rather than
  // ignored, and the values are compared as strings because a JSON definition writes
  // numeric levels either way.
  if (def.exclude?.length) {
    const crossedFactors = new Map(
      def.factors.filter(isCrossed).map(f => [f.name, f]),
    );

    for (const [i, pattern] of def.exclude.entries()) {
      const where = `Exclusion ${i + 1}`;
      const keys = Object.keys(pattern);
      if (keys.length === 0) {
        err(`${where} is empty, so it would drop every trial.`);
        continue;
      }

      for (const [name, value] of Object.entries(pattern)) {
        const factor = crossedFactors.get(name);
        if (!factor) {
          const other = def.factors.find(f => f.name === name);
          err(other
            ? `${where} names "${name}", which is ${other.derivedFrom ? 'derived' : 'counterbalanced'} — those are assigned after the cross, so excluding on them would do nothing.`
            : `${where} names "${name}", which is not a factor.`);
          continue;
        }
        // Pool-drawn factors hold whole items, and sampling means the levels differ per
        // participant, so there is nothing stable to check the value against.
        if (!factor.levels) continue;
        if (!factor.levels.some(level => String(level) === String(value))) {
          err(`${where} excludes ${name}=${JSON.stringify(value)}, which is not one of its levels (${factor.levels.join(', ')}).`);
        }
      }
    }

    // Does anything survive? Answered exactly by rebuilding the cross, using the SAME
    // matcher buildTrials uses — a validator that matched differently from the builder
    // would be worse than none. Skipped when a factor draws from a pool, since sampling
    // makes the levels a per-participant matter.
    const explicit = [...crossedFactors.values()];
    const cells = explicit.reduce((n, f) => n * (f.levels?.length ?? 0), 1);
    if (explicit.every(f => f.levels?.length) && cells > 0 && cells <= 20_000) {
      let rows: Record<string, unknown>[] = [{}];
      for (const factor of explicit) {
        rows = rows.flatMap(row => factor.levels!.map(level => ({ ...row, [factor.name]: level })));
      }
      const kept = rows.filter(row => !excluded(row, def.exclude!));

      if (kept.length === 0) {
        err('The exclusions remove every cell of the design, so there would be no trials.');
      } else if (kept.length < rows.length / 2) {
        warn(`The exclusions remove ${rows.length - kept.length} of ${rows.length} cells, leaving ${kept.length}. Check that is intended.`);
      }
    }
  }

  // ── References resolve ─────────────────────────────────────────────────────
  const available = availableNames(def);
  const internal = new Set(['__seed', '__assetBase', '__language']);

  // Two scopes exist only while something is being drawn, so no factor provides them and
  // none should: the element of a list-driven array, and the live position of a slider
  // inside its own preview. Collected from the definition, so referencing a scope that was
  // never opened is still an error.
  const scopes = new Set<string>();
  const findScopes = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    if ((rec.kind === 'array' || rec.kind === 'sequence') && rec.from) scopes.add(String(rec.as ?? 'each'));
    if (rec.kind === 'slider' && rec.preview) scopes.add('value');
    for (const value of Object.values(rec)) findScopes(value);
  };
  findScopes(def.trial);

  for (const ref of referencesIn(def.trial)) {
    if (scopes.has(ref.split('.')[0])) continue;
    // A field read out of an outcome, whose shape is only known once the trial has run.
    if (available.has(`${ref.split('.')[0]}.*`)) continue;
    if (!available.has(ref) && !internal.has(ref)) {
      err(`"{${ref}}" is referenced but no factor provides it.`);
    }
  }

  // ── Assets ─────────────────────────────────────────────────────────────────
  //
  // A missing image is invisible until it is on screen in front of a class, and then it is
  // a broken-picture icon where the stimulus should be. Every filename a definition can
  // ask for is knowable in advance, so it is checked here instead.
  if (def.assets && !def.assets.base.endsWith('/')) {
    err(`The asset base "${def.assets.base}" must end with "/", or every filename will be joined onto the folder name.`);
  }

  // Expanded before being judged, because a src is usually a reference: pointing a pool at
  // images hosted elsewhere is a legitimate way to supply stimuli, and only the expanded
  // value shows whether that is what is happening.
  const needed = new Set<string>();
  let uncheckable = 0;

  for (const src of imageSources(def.trial)) {
    const expanded = expandSrc(def, src);
    if (!expanded) {
      if (!ADDRESSABLE.test(src)) uncheckable++;
      continue;
    }
    for (const name of expanded) if (!ADDRESSABLE.test(name)) needed.add(name);
  }

  if (needed.size > 0 && !def.assets) {
    const shown = [...needed].slice(0, 3).map(s => `"${s}"`).join(', ');
    err(
      `This experiment uses files (${shown}) but has no assets. ` +
      'Upload the files with `npm run exp:assets`, or point src at a full URL.',
    );
  } else if (def.assets) {
    const have = new Set(def.assets.files);
    const missing = [...needed].filter(name => !have.has(name));

    if (missing.length > 0) {
      const shown = missing.slice(0, 5).join(', ');
      const rest = missing.length > 5 ? ` (and ${missing.length - 5} more)` : '';
      err(`These files are used but were not uploaded: ${shown}${rest}.`);
    }
    if (def.assets.files.length === 0) {
      warn('The assets manifest is empty, so nothing was uploaded.');
    }
  }

  if (uncheckable > 0) {
    warn(`${uncheckable} image source${uncheckable === 1 ? '' : 's'} could not be checked against a file list. Preview the experiment and look for broken images.`);
  }

  // ── Scoring ────────────────────────────────────────────────────────────────
  //
  // Checked field by field rather than trusting the declared type. Every caller feeds this
  // function JSON from outside the type system — a model's output, or a file someone
  // wrote by hand — so a missing key here has to become a message the author can act on.
  // Throwing instead would take down the API route that exists to catch exactly this.
  // A block interleaving two tasks carries a rule per kind; each is checked on its own, and
  // the shared structural checks below run against whichever single rule there is.
  const correctSets = def.trial.correct as Partial<{ by: string; sets: Record<string, { kind?: string; factor?: string }> }> | undefined;
  if (correctSets?.sets) {
    for (const [name, branch] of Object.entries(correctSets.sets)) {
      if (branch?.kind && branch.kind !== 'none' && branch.factor && !available.has(branch.factor)) {
        err(`Correctness rule "${name}" is judged against "${branch.factor}", which no factor provides.`);
      }
    }
  }
  const rule = (correctSets?.sets ? undefined : def.trial.correct) as Partial<{ kind: string; factor: string; expect: Record<string, string> }> | undefined;

  if (!correctSets?.sets && !rule?.kind) {
    err('trial.correct is missing. Use {"kind":"none"} when the task has no right answer.');
  } else if (rule && rule.kind !== 'none' && rule.kind !== 'reported') {
    if (!rule.factor) {
      err(`Correctness rule "${rule.kind}" needs a "factor" naming what the response is judged against.`);
    } else if (!available.has(rule.factor)) {
      err(`Correctness is judged on "${rule.factor}", which no factor provides.`);
    }
  }

  if (rule?.kind === 'mapping') {
    if (!rule.expect || typeof rule.expect !== 'object') {
      err('Correctness rule "mapping" needs an "expect" object giving the correct response for each level of the factor.');
    } else {
      const responses = steps.flatMap(s => (s.kind === 'choice' ? s.options.map(o => o.value) : []));
      const literal = responses.filter(v => !v.includes('{'));
      // Wherever a response phase can run out, "none" is a real answer — the right one on a
      // catch or no-go trial.
      if (timeoutPhases.size > 0 && literal.length > 0) literal.push(NO_RESPONSE);
      // A value may be a LIST where several answers are right — a recognition button says
      // "yes" and how sure at once — so each one is checked separately. Flattening with
      // String() would report the whole list as one unknown response.
      for (const value of Object.values(rule.expect)) {
        for (const expected of Array.isArray(value) ? value : [value]) {
          if (literal.length > 0 && !literal.includes(expected)) {
            err(`Correctness expects the response "${expected}", which is not one of the options.`);
          }
        }
      }
    }
  }

  // ── Stored fields and charts ───────────────────────────────────────────────
  for (const key of def.store) {
    if (!available.has(key)) warn(`"${key}" is stored but no factor provides it.`);
  }
  if (def.dashboard.charts.length === 0) {
    warn('No dashboard charts, so the teacher view will have nothing to show.');
  }
  // trial_index is on every row's spine, which is what lets a chart bin by position in the
  // session without the definition storing it.
  // "sequence" and "all" are computed by the aggregation itself rather than read off a row.
  const derived = new Set(['participant', 'is_correct', 'confidence', 'trial_index', 'sequence', 'all', 'response']);
  // Every block's stored fields, not just the first one's. A chart on a multi-block
  // experiment is usually about a LATER block, and reading only `def.store` reported nine
  // false alarms on a correct definition — each one saying a working chart "would show
  // nothing", which is exactly the advice that makes someone rewrite a design that was fine.
  // The answer to every question after the first is saved under its phase's name, so a
  // chart can group by it ("noticed" in a yes/no after a count).
  const laterAnswers = steps.slice(1).map(s => s.phase);
  // A tracked question stores the pointer path's measures on every row (mouse.ts).
  const tracked = steps.filter(s => (s as { track?: unknown }).track !== undefined);
  for (const t of tracked) {
    if (t.kind !== 'choice') err(`Phase "${t.phase}": "track" records the path to a button, so it belongs on a "choice" answer, not "${t.kind}".`);
    else if (typeof (t as { track?: unknown }).track !== 'boolean') err(`Phase "${t.phase}": "track" is true or false.`);
  }
  // The columns the runtime adds by itself, from EVERY block: a chart is often about a later
  // one — the letters typed in an exposure block, after a direction test — and reading the
  // first block only called that chart empty.
  const blocks = [def, ...(def.stages ?? []).flatMap(s => ('forEach' in s ? s.stages : [s]))]
    .filter(b => b && b.trial && b.factors);
  const everyStep = blocks.flatMap(b => {
    const r = b.trial.response;
    return Array.isArray(r) ? r : 'sets' in r ? Object.values(r.sets).flatMap(x => (Array.isArray(x) ? x : [x])) : [r];
  });
  const everyRule = blocks.flatMap(b => ('sets' in b.trial.correct ? Object.values(b.trial.correct.sets) : [b.trial.correct]));
  const towerFields = [
    ...(everyStep.some(s => s.kind === 'towers') ? TOWER_FIELDS : []),
    ...(everyStep.some(s => s.kind === 'reading') ? READING_FIELDS : []),
    // A tapped place stores where, and how far from the target (trials.ts, locationParts).
    ...(everyStep.some(s => s.kind === 'location') ? LOCATION_FIELDS : []),
    ...(blocks.some(b => b.factors.some(f => f.switchAfter)) ? ['perseverative', 'categories_completed'] : []),
    // A typed report scored by how many letters were right stores the count (trials.ts).
    ...(everyRule.some(r => r?.kind === 'textMatch' && !!(r as { count?: unknown }).count) ? ['text_matched', 'text_total'] : []),
  ];
  const trackFields = tracked.some(t => t.kind === 'choice' && (t as { track?: unknown }).track === true) ? TRACK_FIELDS : [];
  const stored = [...available, ...def.store, ...laterAnswers, ...trackFields, ...towerFields].map(s => s.replace(/\./g, '_'));
  // A custom script saves columns of its own — `exp.done(answer, { rt1, rt2 })`,
  // `exp.record({ … })` — which no list here can know. A field the script's text names is
  // taken as stored: warning that a chart of it "would show nothing" told a lecturer a working
  // chart was broken (the PRP's second-task RT).
  const scripts = def.trial.phases.map(p => p.custom?.script).filter((s): s is string => typeof s === 'string');
  const scriptSaves = (field: string) => {
    const name = field.replace(/\./g, '_');
    return /^[A-Za-z_$][\w$]*$/.test(name) && scripts.some(s => new RegExp(`\\b${name}\\b`).test(s));
  };
  const readable = (field: string) => stored.includes(field.replace(/\./g, '_')) || derived.has(field) || scriptSaves(field);

  // A branch with no case for some level of its factor falls back to the first one, which
  // on screen is a trial asking the wrong question and in the data is an answer scored by
  // the wrong rule. Neither looks like a fault — they look like a participant doing badly.
  const branches: { at: string; by: unknown; cases: unknown }[] = [];
  const collectBranches = (node: unknown, at: string) => {
    if (Array.isArray(node)) return node.forEach(n => collectBranches(n, at));
    if (!node || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    if (rec.kind === 'switch') branches.push({ at, by: rec.by, cases: rec.cases });
    Object.values(rec).forEach(v => collectBranches(v, at));
  };
  for (const [i, phase] of def.trial.phases.entries()) {
    collectBranches(phase.display, `Phase ${label(i, phase.name)}'s display`);
  }
  if ('sets' in def.trial.correct) {
    branches.push({ at: '"trial.correct"', by: def.trial.correct.by, cases: def.trial.correct.sets });
  }

  for (const branch of branches) {
    if (!isStr(branch.by) || !isObj(branch.cases)) continue;
    const levels = valuesFor(def, branch.by);
    if (!levels) continue;
    const named = new Set(Object.keys(branch.cases as object));
    const missing = [...new Set(levels)].filter(level => !named.has(level));
    if (missing.length) {
      warn(`${branch.at} branches on "${branch.by}" but has no case for `
        + `${missing.map(m => `"${m}"`).join(', ')}, so those trials fall back to `
        + `"${Object.keys(branch.cases as object)[0]}".`);
    }
  }

  // A correlation card reads one stored NUMBER off every row. Unstored, it is permanently
  // blank and reads as "no data yet" rather than as a definition that never asked for it.
  for (const stat of def.dashboard.stats ?? []) {
    if (stat.original !== undefined) {
      const o = stat.original as unknown as Record<string, unknown>;
      if (!o || typeof o !== 'object' || typeof o.source !== 'string' || !o.source || !Number.isFinite(o.value)) {
        err(`Stat "${stat.label}": "original" must be { "source": "Author (year)", "value": <number> }.`);
      } else if ((stat.measure === 'accuracy' || stat.measure === 'proportion') && !stat.difference
                 && looksLikeProportions([Number(o.value)])) {
        warn(`Stat "${stat.label}" is a percentage, but its original figure (${String(o.value)}) looks like a proportion. Write 41 for .41.`);
      }
    }
    if (stat.measure !== 'correlation') {
      if (stat.against !== undefined) {
        warn(`Stat "${stat.label}" names "against", which only "correlation" uses.`);
      }
      continue;
    }
    if (stat.against && !readable(stat.against)) {
      warn(`Stat "${stat.label}" correlates reaction time against "${stat.against}", which is `
        + 'not in the stored fields, so the card would always be blank.');
    }
  }

  for (const chart of def.dashboard.charts) {
    if (!readable(chart.groupBy)) {
      warn(`Chart "${chart.title}" groups by "${chart.groupBy}", which is not in the stored fields.`);
    }
    if (chart.measure === 'mean' && typeof chart.of === 'string' && !readable(chart.of)) {
      warn(`Chart "${chart.title}" averages "${chart.of}", which is not in the stored fields, so it would show nothing.`);
    }
    if (chart.measure === 'proportion' && typeof chart.of === 'string' && chart.of !== 'response' && !readable(chart.of)) {
      warn(`Chart "${chart.title}" counts "${chart.of}", which is not in the stored fields, so it would show nothing.`);
    }
    // A filter or difference over a field no row has matches nothing, so the chart is empty.
    for (const field of Object.keys(chart.filter ?? {})) {
      if (!readable(field)) {
        warn(`Chart "${chart.title}" filters on "${field}", which is not in the stored fields, so it would show nothing.`);
      }
    }
    if (chart.difference && !readable(chart.difference.factor)) {
      warn(`Chart "${chart.title}" takes a difference over "${chart.difference.factor}", which is not in the stored fields, so it would show nothing.`);
    }
    // The original study's figures are keyed by group. A name that matches no level of the
    // grouping factor draws nothing at all, and a comparison that silently is not there is
    // worse than none — the class reads the class's own bar as agreeing with the paper.
    if (chart.original) {
      const levels = def.factors.find(f => f.name === chart.groupBy)?.levels?.map(String);
      const labels = chart.groups?.map(g => (g.label ?? String(g.value))) ?? [];
      const known = new Set([...(levels ?? []), ...labels, ...(chart.groups?.map(g => String(g.value)) ?? [])]);
      if (known.size > 0) {
        // Matched as the chart matches it (aggregate.ts, originalKeyFor): "Congruent" draws on
        // the "congruent" bar, so it is not reported as missing.
        const loose = new Set([...known].map(looseName));
        for (const key of Object.keys(chart.original.values)) {
          // "group|line" names a line's own figure; its group is what is checked here (the
          // dashboard check, which has the drawn lines, checks the rest).
          const name = key.includes('|') ? key.split('|')[0] : key;
          if (key.includes('|') && !chart.seriesBy) {
            warn(`Chart "${chart.title}" has an original figure for "${key}", but "group|line" is only for a chart with "seriesBy" — it would not be drawn.`);
            continue;
          }
          if (!known.has(name) && !loose.has(looseName(name))) {
            warn(`Chart "${chart.title}" has an original figure for "${name}", which is not one of its groups (${[...known].join(', ')}), so it would not be drawn.`);
          }
        }
      }
      if (chart.kind !== 'bar' && chart.kind !== 'histogram' && chart.kind !== 'line') {
        warn(`Chart "${chart.title}" carries the original study's numbers, but a ${chart.kind} chart cannot draw them. Use a bar or line chart.`);
      }
      // A percentage chart's axis runs 0-100: a paper's ".78" left as 0.78 is a sliver on the
      // floor, and the comparison reads as the class doing a hundred times better.
      if ((chart.measure === 'accuracy' || chart.measure === 'proportion') && looksLikeProportions(Object.values(chart.original.values))) {
        warn(`Chart "${chart.title}" shows percentages, but its original figures (${Object.values(chart.original.values).join(', ')}) look like proportions. Write 78 for .78.`);
      }
    }
  }

  // ── Custom displays ────────────────────────────────────────────────────────
  //
  // Checked in every block, not only the first: a script in a later block that does not
  // parse fails in the middle of a class just the same.
  issues.push(...customIssues(def.trial.phases, def.trial.correct, '', reportsItself(def.trial.response)));
  for (const entry of def.stages ?? []) {
    const blocks = isObjLike(entry) && Array.isArray((entry as { stages?: unknown }).stages)
      ? (entry as { stages: unknown[] }).stages
      : [entry];
    for (const block of blocks) {
      if (!isObjLike(block)) continue;
      const trial = (block as { trial?: { phases?: unknown; correct?: unknown; response?: unknown } }).trial;
      const name = (block as { name?: unknown }).name;
      if (trial) issues.push(...customIssues(trial.phases, trial.correct, typeof name === 'string' ? ` (block "${name}")` : ' (a later block)', reportsItself(trial.response)));
    }
  }

  // ── Every display, in every block ──────────────────────────────────────────
  issues.push(...displayIssuesIn(def));

  // ── Factors set by the sequence, in every block ────────────────────────────
  issues.push(...sequenceFactorIssues(def.factors, ''));
  for (const entry of def.stages ?? []) {
    const blocks = isObjLike(entry) && Array.isArray((entry as { stages?: unknown }).stages)
      ? (entry as { stages: unknown[] }).stages
      : [entry];
    for (const block of blocks) {
      if (!isObjLike(block) || !Array.isArray(block.factors)) continue;
      const name = typeof block.name === 'string' ? ` (block "${block.name}")` : ' (a later block)';
      issues.push(...sequenceFactorIssues(block.factors as Factor[], name));
    }
  }

  // ── A dry run, once the definition is sound enough to plan ──────────────────
  //
  // Builds every block for several simulated participants and looks at every trial: a
  // reference that comes out empty on some of them, an answer no button can give. Only on a
  // definition with no errors so far — planning a broken one says nothing new, and the
  // message that matters is the structural one above.
  if (!issues.some(i => i.severity === 'error')) {
    try {
      issues.push(...dryRun(def));
    } catch (error) {
      warn(`The trial-by-trial check could not finish (${error instanceof Error ? error.message : String(error)}). The design itself validated.`);
    }
    // Then the teacher's side: every chart and stat card computed from demo data.
    try {
      issues.push(...demoCheck(def));
    } catch (error) {
      warn(`The dashboard check could not finish (${error instanceof Error ? error.message : String(error)}). The design itself validated.`);
    }
  }

  return issues;
}

// ─── Factors set by the sequence ──────────────────────────────────────────────
//
// weights, schedule, previous, nBack and staircase are filled in once the order is known.
// Each is checked for the shape the builder needs: a schedule with no values would leave the
// factor empty on every trial, a staircase with no step would never move.

function sequenceFactorIssues(factors: Factor[], where: string): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const err = (message: string) => out.push({ severity: 'error', message });
  if (!Array.isArray(factors)) return out;
  const byName = new Map(factors.filter(f => f && typeof f.name === 'string').map(f => [f.name, f]));
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

  for (const f of factors) {
    if (!f || typeof f !== 'object') continue;
    const at = `Factor "${f.name}"${where}`;
    const raw = f as unknown as Record<string, unknown>;
    const kinds = ['weights', 'schedule', 'previous', 'nBack', 'staircase', 'switchAfter', 'derivedFrom']
      .filter(k => raw[k] !== undefined);
    if (kinds.length > 1) {
      err(`${at} is set more than one way (${kinds.join(', ')}). Give it exactly one.`);
      continue;
    }

    if (f.weights !== undefined) {
      if (!Array.isArray(f.levels) || f.levels.length === 0) {
        err(`${at} has "weights" but no "levels" to weigh.`);
      } else if (!Array.isArray(f.weights) || f.weights.length !== f.levels.length || !f.weights.every(w => num(w) && w >= 0)) {
        err(`${at} needs one non-negative weight per level: ${f.levels.length} level(s), so ${f.levels.length} weight(s).`);
      } else if (!(f.weights.reduce((a, b) => a + b, 0) > 0)) {
        err(`${at}'s weights are all zero, so no level could ever be drawn.`);
      }
    }

    if (f.schedule !== undefined) {
      if (!Array.isArray(f.schedule) || f.schedule.length === 0) {
        err(`${at}'s "schedule" must be a list of { "count": n, "value": ... } segments.`);
      } else {
        f.schedule.forEach((seg, i) => {
          if (!seg || typeof seg !== 'object' || seg.value === undefined) {
            err(`${at}'s schedule segment #${i + 1} has no "value".`);
          } else if (seg.count !== undefined && !(Number.isInteger(seg.count) && seg.count > 0)) {
            err(`${at}'s schedule segment #${i + 1} needs a whole-number "count" of at least 1 (or none, on the last segment).`);
          } else if (seg.count === undefined && i < f.schedule!.length - 1) {
            err(`${at}'s schedule segment #${i + 1} has no "count", so the segments after it could never be reached. Only the last segment may leave it out.`);
          }
        });
      }
    }

    if (f.previous !== undefined) {
      const p = f.previous;
      if (!p || typeof p !== 'object' || typeof p.factor !== 'string') {
        err(`${at}'s "previous" must name the "factor" to compare with the trial before.`);
      } else {
        const source = byName.get(p.factor.split('.')[0]);
        if (!source) err(`${at} compares "${p.factor}" with the previous trial, but there is no such factor.`);
        else if (source.derivedFrom || source.previous || source.nBack) {
          err(`${at} compares "${p.factor}", which is itself computed from other factors. Compare one that is drawn or crossed.`);
        }
        if (p.same === undefined || p.different === undefined) err(`${at}'s "previous" needs both "same" and "different" values.`);
      }
    }

    if (f.nBack !== undefined) {
      const nb = f.nBack;
      if (!nb || typeof nb !== 'object') {
        err(`${at}'s "nBack" must be { "n", "target", "when", "levels" }.`);
      } else {
        if (!(Number.isInteger(nb.n) && nb.n >= 1)) err(`${at}'s "nBack.n" must be a whole number of at least 1.`);
        if (!Array.isArray(nb.levels) || nb.levels.length < 2) {
          err(`${at}'s "nBack.levels" needs at least two values, or a non-target could never differ from the one n back.`);
        }
        const target = typeof nb.target === 'string' ? byName.get(nb.target) : undefined;
        if (!target) err(`${at}'s "nBack.target" must name the factor that marks target trials.`);
        else if (!target.levels?.some(l => String(l) === String(nb.when))) {
          err(`${at} repeats on trials where "${nb.target}" is "${String(nb.when)}", but that is not one of its levels, so there would never be a target.`);
        }
      }
    }

    if (f.switchAfter !== undefined) {
      if (!(Number.isInteger(f.switchAfter) && f.switchAfter >= 1)) {
        err(`${at}'s "switchAfter" must be a whole number of right answers in a row.`);
      } else if (!Array.isArray(f.levels) || new Set(f.levels.map(String)).size < 2) {
        err(`${at} switches after ${f.switchAfter} right answers, but needs at least two "levels" to switch between.`);
      }
    }

    if (f.staircase !== undefined) {
      const st = f.staircase;
      if (!st || typeof st !== 'object' || !num(st.start) || !num(st.step) || !(st.step > 0)) {
        err(`${at}'s "staircase" needs a numeric "start" and a positive "step".`);
      } else {
        if (st.min !== undefined && !num(st.min)) err(`${at}'s staircase "min" must be a number.`);
        if (st.max !== undefined && !num(st.max)) err(`${at}'s staircase "max" must be a number.`);
        if (num(st.min) && num(st.max) && st.min > st.max) err(`${at}'s staircase "min" is above its "max".`);
        if ((num(st.min) && st.start < st.min) || (num(st.max) && st.start > st.max)) {
          err(`${at}'s staircase starts at ${st.start}, outside its own range.`);
        }
        for (const key of ['down', 'up'] as const) {
          const v = st[key];
          if (v !== undefined && !(Number.isInteger(v) && v >= 1)) err(`${at}'s staircase "${key}" must be a whole number of at least 1.`);
        }
        if (st.harder !== undefined && st.harder !== 'lower' && st.harder !== 'higher') {
          err(`${at}'s staircase "harder" must be "lower" or "higher".`);
        }
        if (st.when !== undefined) {
          const w = st.when as { factor?: unknown; is?: unknown } | null;
          const source = w && typeof w.factor === 'string' ? byName.get(w.factor) : undefined;
          if (!w || typeof w !== 'object' || typeof w.factor !== 'string' || w.is === undefined) {
            err(`${at}'s staircase "when" needs a "factor" and the value "is" it moves on, e.g. {"factor":"type","is":"stop"}.`);
          } else if (!source) {
            err(`${at}'s staircase moves only when "${w.factor}" is "${String(w.is)}", but there is no factor "${w.factor}".`);
          } else if (source.levels && !source.levels.some(l => String(l) === String(w.is))) {
            err(`${at}'s staircase moves only when "${w.factor}" is "${String(w.is)}", which is not one of its levels — it would never move.`);
          }
        }
      }
    }
  }
  return out;
}

// ─── Displays ─────────────────────────────────────────────────────────────────
//
// The renderer draws what it recognises and nothing else, so before this check a display it
// did not recognise — a kind the model invented, a misspelling, a "dots" written before
// "dots" existed — rendered as an empty screen with no error anywhere. A blank stimulus is
// the failure a participant cannot report: they assume it is meant to be like that, answer
// at random, and the data looks like a null result.

/** Every display kind the renderer draws. Kept in step with the switch in DisplayView. */
export const DISPLAY_KINDS = [
  'text', 'fixation', 'blank', 'mask', 'pair', 'svgPath', 'shape', 'image', 'composite',
  'array', 'positioned', 'stack', 'row', 'frame', 'switch',
  'dots', 'sequence', 'moving', 'overlay',
  'tone', 'sound', 'gabor', 'spot', 'video',
] as const;

/**
 * What a made-up kind most likely meant. Motion is where models invent kinds — there was no
 * motion display for a long time — so those are named; anything else gets the full list.
 */
const LIKELY_KIND: [RegExp, string][] = [
  [/dot|rdk|kinemato|coheren/i, 'dots'],
  [/rsvp|stream|sequen|flicker|flash|serial/i, 'sequence'],
  [/mov|motion|anim|glide|translat|spin|rotat/i, 'moving'],
  [/layer|overlay|over|behind|superim/i, 'overlay'],
  [/tone|beep|pitch|freq|sine|oscil/i, 'tone'],
  [/video|movie|clip|film|mp4|webm/i, 'video'],
  [/sound|audio|voice|speech|music|wav|mp3/i, 'sound'],
  [/gabor|grating|stripe|sinus/i, 'gabor'],
  [/word|label|letter|string/i, 'text'],
  [/cross|fix/i, 'fixation'],
  [/empty|none|nothing/i, 'blank'],
  [/pic|img|photo|face/i, 'image'],
  [/grid|search|cloud/i, 'array'],
  [/column|vertical/i, 'stack'],
  [/box|border|rect/i, 'frame'],
];

const DOT_NOISE = ['position', 'direction', 'walk'];
const DOT_SIGNAL = ['same', 'fresh'];
const APERTURES = ['circle', 'square'];
const MOVE_REPEAT = ['none', 'loop', 'bounce'];
const EARS = ['both', 'left', 'right'];
const WAVES = ['sine', 'square', 'triangle', 'sawtooth'];
/** Kept in step with MAX_DOTS in motion.ts. */
const MAX_DOT_COUNT = 1000;

/** A literal value, or undefined when it is a "{reference}" decided per trial. */
function literal(v: unknown): unknown {
  return typeof v === 'string' && /\{[^}]+\}/.test(v) ? undefined : v;
}

/** Every display in the definition, in every block, with a name a person can find it by. */
function displaysIn(def: ExperimentDefinition): { at: string; node: unknown; phase?: Record<string, unknown> }[] {
  const out: { at: string; node: unknown; phase?: Record<string, unknown> }[] = [];
  if (def.instructionsDisplay !== undefined) out.push({ at: '"instructionsDisplay"', node: def.instructionsDisplay });

  const fromTrial = (trial: unknown, where: string) => {
    if (!isObjLike(trial)) return;
    if (Array.isArray(trial.phases)) {
      trial.phases.forEach((p: unknown, i: number) => {
        if (!isObjLike(p) || p.display === undefined) return;
        const name = typeof p.name === 'string' ? `"${p.name}"` : `#${i + 1}`;
        out.push({ at: `Phase ${name}${where}'s display`, node: p.display, phase: p });
      });
    }
    if (trial.itiDisplay !== undefined) out.push({ at: `"trial.itiDisplay"${where}`, node: trial.itiDisplay });
    if (isObjLike(trial.feedback) && trial.feedback.display !== undefined) {
      out.push({ at: `The feedback display${where}`, node: trial.feedback.display });
    }
    // Option pictures and slider previews, however the response is nested (steps, sets).
    const inResponse = (node: unknown, path: string) => {
      if (Array.isArray(node)) return node.forEach((n, i) => inResponse(n, `${path} #${i + 1}`));
      if (!isObjLike(node)) return;
      for (const [key, value] of Object.entries(node)) {
        if ((key === 'display' || key === 'preview') && isObjLike(value)) {
          const label = typeof node.value === 'string' ? `Option "${node.value}"` : 'A response';
          out.push({ at: `${label}${where}'s ${key}`, node: value });
        } else if (value && typeof value === 'object') inResponse(value, path);
      }
    };
    inResponse(trial.response, 'response');
  };

  fromTrial(def.trial, '');
  for (const entry of def.stages ?? []) {
    const blocks = isObjLike(entry) && Array.isArray((entry as { stages?: unknown }).stages)
      ? (entry as { stages: unknown[] }).stages
      : [entry];
    for (const block of blocks) {
      if (!isObjLike(block)) continue;
      const name = typeof block.name === 'string' ? ` (block "${block.name}")` : ' (a later block)';
      fromTrial(block.trial, name);
    }
  }
  return out;
}

function displayIssuesIn(def: ExperimentDefinition): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  for (const { at, node, phase } of displaysIn(def)) {
    // A phase whose display is not an object is already reported by the shape check above.
    if (phase && !isObjLike(node)) continue;
    checkDisplay(node, at, out);
    if (phase) streamFitsPhase(node, at, phase, out);
  }
  return out;
}

function checkDisplay(node: unknown, at: string, out: ValidationIssue[]): void {
  const err = (message: string) => out.push({ severity: 'error', message });
  const warn = (message: string) => out.push({ severity: 'warning', message });
  if (!isObjLike(node)) {
    err(`${at} must be a display object with a "kind", e.g. { "kind": "text", "text": "..." }.`);
    return;
  }
  const kind = node.kind;
  if (typeof kind !== 'string') {
    err(`${at} has no "kind". Use one of: ${DISPLAY_KINDS.join(', ')}.`);
    return;
  }
  if (!(DISPLAY_KINDS as readonly string[]).includes(kind)) {
    const guess = LIKELY_KIND.find(([re]) => re.test(kind))?.[1];
    err(`${at} is a "${kind}" display, which does not exist, so nothing would be drawn.`
      + (guess ? ` Did you mean "${guess}"? See its entry in the schema.` : '')
      + ` The kinds are: ${DISPLAY_KINDS.join(', ')}.`);
    return;
  }

  const child = (value: unknown, label: string, required = true) => {
    if (value === undefined) {
      if (required) err(`${at}: a "${kind}" display needs "${label}".`);
      return;
    }
    checkDisplay(value, `${at} → ${label}`, out);
  };
  const list = (value: unknown, label: string) => {
    if (!Array.isArray(value)) {
      err(`${at}: a "${kind}" display needs "${label}" as a list of displays.`);
      return;
    }
    value.forEach((item, i) => checkDisplay(item, `${at} → ${label} #${i + 1}`, out));
  };
  const oneOf = (field: string, allowed: string[]) => {
    const v = literal(node[field]);
    if (v !== undefined && !allowed.includes(String(v))) {
      err(`${at}: "${field}" is "${String(v)}", which is not one of ${allowed.map(a => `"${a}"`).join(', ')}.`);
    }
  };
  const positiveMs = (field: string, required: boolean) => {
    const raw = node[field];
    if (raw === undefined) {
      if (required) err(`${at}: a "${kind}" display needs "${field}" (milliseconds).`);
      return;
    }
    const v = literal(raw);
    if (v !== undefined && !(Number(v) > 0)) err(`${at}: "${field}" must be a positive number of milliseconds, not ${JSON.stringify(v)}.`);
  };

  switch (kind) {
    case 'text':
      if (node.text === undefined) err(`${at}: a "text" display needs "text".`);
      break;
    case 'pair':
      child(node.left, 'left');
      child(node.right, 'right');
      break;
    case 'positioned':
      child(node.content, 'content');
      oneOf('at', POSITIONS);
      break;
    case 'stack':
    case 'row':
    case 'overlay':
      list(node.items, 'items');
      break;
    case 'frame':
      child(node.content, 'content', false);
      break;
    case 'array':
      child(node.item, 'item', !Array.isArray(node.groups));
      child(node.distractor, 'distractor', false);
      if (Array.isArray(node.groups)) {
        node.groups.forEach((g: unknown, i: number) => {
          if (isObjLike(g)) checkDisplay(g.item, `${at} → group #${i + 1}'s item`, out);
        });
      }
      break;
    case 'switch':
      if (!isObjLike(node.cases) || Object.keys(node.cases).length === 0) {
        err(`${at}: a "switch" display needs "cases", one display per value of "${String(node.by)}".`);
      } else {
        for (const [name, branch] of Object.entries(node.cases)) checkDisplay(branch, `${at} → case "${name}"`, out);
      }
      break;
    case 'shape':
      if (node.shape === undefined) err(`${at}: a "shape" display needs "shape".`);
      break;
    case 'image':
      if (node.src === undefined) err(`${at}: an "image" display needs "src".`);
      break;
    case 'svgPath':
      if (node.d === undefined) err(`${at}: an "svgPath" display needs "d".`);
      break;

    case 'dots': {
      for (const field of ['coherence', 'direction']) {
        if (node[field] === undefined) err(`${at}: a "dots" display needs "${field}".`);
      }
      const coherence = literal(node.coherence);
      if (coherence !== undefined) {
        const c = Number(coherence);
        if (!Number.isFinite(c) || c < 0 || c > 100) {
          err(`${at}: "coherence" is a percent from 0 to 100, not ${JSON.stringify(coherence)}.`);
        } else if (c > 0 && c < 1) {
          warn(`${at}: "coherence" is ${c}, which is ${c}% — it is a PERCENT. Write ${Math.round(c * 100)} for ${Math.round(c * 100)}%.`);
        }
      }
      const count = literal(node.count);
      if (count !== undefined && !(Number(count) >= 1 && Number(count) <= MAX_DOT_COUNT)) {
        err(`${at}: "count" must be between 1 and ${MAX_DOT_COUNT} dots, not ${JSON.stringify(count)}.`);
      }
      oneOf('noise', DOT_NOISE);
      oneOf('signal', DOT_SIGNAL);
      oneOf('aperture', APERTURES);
      if (node.frameMs !== undefined) positiveMs('frameMs', false);
      if (node.lifetimeMs !== undefined) positiveMs('lifetimeMs', false);
      break;
    }

    case 'sequence': {
      positiveMs('itemMs', true);
      const gap = literal(node.gapMs);
      if (gap !== undefined && !(Number(gap) >= 0)) err(`${at}: "gapMs" must be 0 or more milliseconds.`);
      if (node.from !== undefined) {
        if (typeof node.from !== 'string') err(`${at}: "from" must be a reference to a list, like "{stream.letters}".`);
        child(node.item, 'item');
      } else if (!Array.isArray(node.items) || node.items.length === 0) {
        err(`${at}: a "sequence" display needs "items" (the displays in order) or "from" (a list in the trial's data) with an "item".`);
      } else {
        list(node.items, 'items');
      }
      break;
    }

    case 'tone': {
      if (node.frequency === undefined) err(`${at}: a "tone" display needs "frequency" (in Hz, e.g. 440).`);
      const hz = literal(node.frequency);
      if (hz !== undefined && !(Number(hz) >= 20 && Number(hz) <= 20000)) {
        err(`${at}: "frequency" must be an audible pitch between 20 and 20000 Hz, not ${JSON.stringify(hz)}.`);
      }
      if (node.durationMs !== undefined) positiveMs('durationMs', false);
      const vol = literal(node.volume);
      if (vol !== undefined && !(Number(vol) > 0 && Number(vol) <= 1)) err(`${at}: "volume" is from 0 to 1, not ${JSON.stringify(vol)}.`);
      oneOf('ear', EARS);
      oneOf('wave', WAVES);
      child(node.visual, 'visual', false);
      break;
    }
    case 'sound': {
      if (node.src === undefined) err(`${at}: a "sound" display needs "src", the sound file.`);
      const vol = literal(node.volume);
      if (vol !== undefined && !(Number(vol) > 0 && Number(vol) <= 1)) err(`${at}: "volume" is from 0 to 1, not ${JSON.stringify(vol)}.`);
      oneOf('ear', EARS);
      child(node.visual, 'visual', false);
      break;
    }
    case 'video': {
      if (node.src === undefined) err(`${at}: a "video" display needs "src", the video file.`);
      const vol = literal(node.volume);
      if (vol !== undefined && !(Number(vol) > 0 && Number(vol) <= 1)) err(`${at}: "volume" is from 0 to 1, not ${JSON.stringify(vol)}.`);
      const w = literal(node.width);
      if (w !== undefined && !(Number(w) > 0)) err(`${at}: "width" is in pixels and must be above 0.`);
      if (node.loop !== undefined && typeof node.loop !== 'boolean') err(`${at}: "loop" is true or false.`);
      break;
    }
    case 'spot': {
      for (const axis of ['x', 'y']) {
        if (node[axis] === undefined) { err(`${at}: a "spot" display needs "${axis}" (0 to 1).`); continue; }
        const v = literal(node[axis]);
        if (v !== undefined && !(Number(v) >= 0 && Number(v) <= 1)) err(`${at}: "${axis}" is from 0 to 1 across the square, not ${JSON.stringify(v)}.`);
      }
      break;
    }
    case 'gabor': {
      if (node.orientation === undefined) err(`${at}: a "gabor" display needs "orientation" (degrees; 0 is vertical stripes).`);
      const c = literal(node.contrast);
      if (c !== undefined && !(Number(c) >= 0 && Number(c) <= 100)) err(`${at}: "contrast" is a percent from 0 to 100, not ${JSON.stringify(c)}.`);
      const cycles = literal(node.cycles);
      if (cycles !== undefined && !(Number(cycles) > 0 && Number(cycles) <= 40)) err(`${at}: "cycles" must be between 0 and 40 stripes across the patch.`);
      break;
    }

    case 'moving':
      child(node.content, 'content');
      oneOf('repeat', MOVE_REPEAT);
      if (node.durationMs !== undefined) positiveMs('durationMs', false);
      for (const end of ['from', 'to']) {
        const p = node[end];
        if (p !== undefined && (!isObjLike(p) || p.x === undefined || p.y === undefined)) {
          err(`${at}: "${end}" must be a point { "x": ..., "y": ... } in pixels from the centre.`);
        }
      }
      if (node.from === undefined && node.to === undefined && node.spin === undefined) {
        warn(`${at}: a "moving" display with no "from", "to" or "spin" stays still in the centre.`);
      }
      break;
  }
}

/**
 * A fixed stream longer than its phase is cut off before its last items — in an RSVP task
 * those are often the second target, so the trial cannot be answered and nothing says why.
 */
function streamFitsPhase(node: unknown, at: string, phase: Record<string, unknown>, out: ValidationIssue[]): void {
  if (!isObjLike(node) || node.kind !== 'sequence' || node.repeat || !Array.isArray(node.items)) return;
  const item = Number(literal(node.itemMs));
  const gap = Number(literal(node.gapMs) ?? 0);
  const duration = Number(literal(phase.durationMs));
  if (!(item > 0) || !(duration > 0) || phase.awaitsResponse) return;
  const length = node.items.length * (item + (gap > 0 ? gap : 0)) - (gap > 0 ? gap : 0);
  if (length > duration) {
    out.push({ severity: 'warning', message: `${at} is a stream of ${node.items.length} items lasting ${length}ms, but the phase lasts ${duration}ms, so the last items are never shown.` });
  }
}

function isObjLike(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * The rules for a phase drawn by a script.
 *
 * What can be known without running it: that it parses, that it is not enormous, that a
 * script meant to answer the trial can actually answer it, and that a display-only phase
 * with no duration has some way to end. Whether it DRAWS the right thing is for the preview
 * and the /create smoke test, which run it.
 */
/** Whether an answer says for itself whether it was right — a tower puzzle does. */
function reportsItself(response: unknown): boolean {
  return JSON.stringify(response ?? null).includes('"kind":"towers"');
}

function customIssues(phases: unknown, correct: unknown, where: string, answerReports = false): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const err = (message: string) => out.push({ severity: 'error', message });
  if (!Array.isArray(phases)) return out;

  let customCount = 0;
  for (const p of phases) {
    if (!isObjLike(p)) continue;
    const name = typeof p.name === 'string' ? p.name : '?';
    const custom = p.custom;
    if (custom === undefined) continue;
    customCount++;

    if (!isObjLike(custom) || typeof custom.script !== 'string' || !custom.script.trim()) {
      err(`Phase "${name}"${where}: "custom" must be an object with a non-empty "script".`);
      continue;
    }
    const script = custom.script;
    if (script.length > SANDBOX_MAX_SCRIPT) {
      err(`Phase "${name}"${where}: the custom script is ${script.length} characters, over the ${SANDBOX_MAX_SCRIPT} limit. Draw only the part the display kinds cannot, and leave the rest declarative.`);
    }
    const syntax = scriptSyntaxError(script);
    if (syntax) {
      err(`Phase "${name}"${where}: the custom script does not parse as JavaScript — ${syntax}`);
    }
    if (p.component !== undefined) {
      err(`Phase "${name}"${where} has both "component" and "custom". Use one.`);
    }
    if (custom.responds !== undefined && typeof custom.responds !== 'boolean') {
      err(`Phase "${name}"${where}: "custom.responds" must be true or false.`);
    }
    const callsDone = /\bdone\s*\(/.test(script);
    if (custom.responds === true) {
      if (!p.awaitsResponse) {
        err(`Phase "${name}"${where}: the custom script answers the trial ("responds": true), so the phase must have "awaitsResponse": true.`);
      }
      if (!callsDone) {
        err(`Phase "${name}"${where}: the custom script answers the trial but never calls exp.done(...), so the trial could never end.`);
      }
    } else if (!p.awaitsResponse && p.durationMs === undefined && !callsDone) {
      err(`Phase "${name}"${where} has no "durationMs" and its script never calls exp.done(), so it would never end. Give it a duration, or end it from the script.`);
    }
  }

  // `reported` reads a verdict only a script can give.
  const rules: unknown[] = isObjLike(correct) && isObjLike(correct.sets)
    ? Object.values(correct.sets)
    : [correct];
  if (rules.some(r => isObjLike(r) && r.kind === 'reported') && customCount === 0 && !answerReports) {
    err(`Correctness is "reported"${where}, but no phase has a custom script to report it, so every trial would score as wrong.`);
  }
  return out;
}

/** Convenience: true when nothing would stop the experiment running. */
export function isRunnable(def: ExperimentDefinition): boolean {
  return !validate(def).some(i => i.severity === 'error');
}
