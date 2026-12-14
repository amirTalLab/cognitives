// Turning a definition into a trial list, and resolving trial-bound values.
//
// This is the half of the runtime that has no UI, so it is the half worth testing. The
// build order matches what every hand-written experiment in this repo does: cross the
// factors, draw pool items, repeat, counterbalance, shuffle.

// Type-only import: see the note in validate.ts — scripts/definition.mjs loads this
// module directly under Node's type stripping.
import type {
  Bound, CorrectRule, ExperimentDefinition, Factor, PoolItem, Stage, StageGroup, TrialDesign,
} from './schema';

/** One trial: the factor values chosen for it, plus its place in the run. */
export interface Trial {
  index: number;
  isPractice: boolean;
  /** Factor name -> chosen level. Pool factors hold the whole item object. */
  values: Record<string, unknown>;
  /** Seeds anything drawn during render, so a layout is stable within a trial. */
  seed: number;
}

// ─── Resolving bound values ───────────────────────────────────────────────────

const WHOLE = /^\{([^}]+)\}$/;
const EMBEDDED = /\{([^}]+)\}/g;

/** Reads `item.target` style paths out of a trial's values. */
export function lookup(path: string, values: Record<string, unknown>): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc === null || acc === undefined) return undefined;
    return (acc as Record<string, unknown>)[key];
  }, values);
}

/**
 * Resolves a literal or a `"{factor}"` reference against the current trial.
 *
 * Two cases on purpose. A whole-string reference returns the RAW value, so `"{soa}"`
 * yields the number 300 rather than the string "300" — phase durations depend on that.
 * An embedded reference interpolates into text, for labels like `"₪{amount} today"`.
 */
export function resolve<T>(value: Bound<T> | undefined, values: Record<string, unknown>): T | undefined {
  if (typeof value !== 'string') return value as T | undefined;

  const whole = value.match(WHOLE);
  if (whole) return lookup(whole[1], values) as T;

  if (!value.includes('{')) return value as unknown as T;
  return value.replace(EMBEDDED, (_m, path) => {
    const found = lookup(path, values);
    return found === undefined ? '' : String(found);
  }) as unknown as T;
}

// ─── Building the trial list ──────────────────────────────────────────────────

/**
 * Deterministic RNG, seeded per trial.
 *
 * Used for anything drawn during render — array layouts especially. Math.random there
 * would be impure (so React may recompute it unpredictably) and, worse, a memo keyed on
 * set size alone would reuse the same layout on two consecutive trials with the same set
 * size. Seeding on the trial index fixes both, and makes what a participant saw
 * reconstructable from the stored row.
 */
export function seededRandom(seed: number) {
  // The seed is scrambled before use. A bare Lehmer generator started at a small number
  // returns a FIRST value proportional to it — seeded 1 to 12, every first draw is under
  // 0.0001 — so anything decided on a single draw gives every seed the same answer. That
  // surfaced as all twenty-four mock participants being assigned the same between-subject
  // condition, which would have shown a counterbalanced chart with one of its two series
  // permanently empty.
  let s = ((Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0) % 2147483646) + 1;
  return () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
}

/**
 * Trials past which a design is not long, but impossible.
 *
 * A classroom task is 40-120 trials, and 400 already earns a warning from the validator.
 * This is the point where the list stops being something to sit through and becomes
 * something that cannot be allocated — generous enough that no real design reaches it by
 * accident. Lives here rather than in validate.ts because the validator imports from this
 * module, and the reverse would be a cycle.
 */
export const MAX_TRIALS = 5000;

/** Fisher-Yates. Genuinely random, unlike a comparator-based sort shuffle. */
export function shuffle<T>(items: T[], rng: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * The pool a factor draws from.
 *
 * Usually a name from the definition's own `pools`. Inside a stage group it may instead be
 * a reference like `"{list.words}"`, which reads the list drawn for this repetition — the
 * trials of DRM's study block come from whichever themed list this pass got.
 */
function poolFor(
  from: string,
  pools: Record<string, PoolItem[]> | undefined,
  context: Record<string, unknown>,
): PoolItem[] {
  if (from.startsWith('{')) {
    const found = resolve<unknown>(from, context);
    return Array.isArray(found) ? found as PoolItem[] : [];
  }
  return pools?.[from] ?? [];
}

/** One draw: a whole pool, a sample of it, or a fixed number from each level of a field. */
function drawFrom(
  spec: { pool: string; sample?: number; per?: string },
  pools: Record<string, PoolItem[]> | undefined,
  rng: () => number,
  context: Record<string, unknown>,
): PoolItem[] {
  const pool = poolFor(spec.pool, pools, context);
  if (!spec.sample) return pool;

  // Stratified: that many for each distinct value of the named field, rather than that many
  // overall. Drawing 20 items at random from 50 would leave some serial positions probed
  // four times and others not at all, and the curve those produce is not the one the design
  // asks for.
  if (spec.per) {
    const strata = new Map<string, PoolItem[]>();
    for (const item of pool) {
      const key = String(lookup(spec.per, item) ?? '');
      const bucket = strata.get(key);
      if (bucket) bucket.push(item);
      else strata.set(key, [item]);
    }
    return [...strata.values()].flatMap(items => shuffle(items, rng).slice(0, spec.sample));
  }

  // Sampling is per participant, so two people see different subsets of the same pool —
  // which is what the hand-written experiments do to avoid item-specific effects.
  return shuffle(pool, rng).slice(0, spec.sample);
}

/** The levels a factor contributes: explicit, or drawn from one pool or several. */
function levelsOf(
  factor: Factor,
  pools: Record<string, PoolItem[]> | undefined,
  rng: () => number,
  context: Record<string, unknown> = {},
): unknown[] {
  if (factor.levels) return factor.levels;
  // Several pools, each drawn its own way, making one item set — a recognition test's
  // studied words, lures and foils.
  if (factor.fromEach) return factor.fromEach.flatMap(s => drawFrom(s, pools, rng, context));
  if (!factor.from) return [];
  return drawFrom({ pool: factor.from, sample: factor.sample, per: factor.per }, pools, rng, context);
}

/**
 * Whether a factor is part of the cross. The others are filled in afterwards: derived ones
 * from a table, counterbalanced ones alternately, and the ones below from the trial's
 * place in the sequence or a fresh draw — none of them multiplies the number of trials.
 */
export function isCrossed(f: Factor): boolean {
  return !f.counterbalance && !f.derivedFrom && !f.weights && !f.schedule && !f.previous && !f.nBack && !f.staircase && !f.switchAfter;
}

/** A factor whose value depends on the trials before it, so it is set once the order is fixed. */
function isHistory(f: Factor): boolean {
  return !!(f.previous || f.nBack);
}

/** One value drawn with the given weights. */
function weighted(levels: unknown[], weights: number[], rng: () => number): unknown {
  const total = weights.reduce((a, w) => a + (w > 0 ? w : 0), 0);
  if (!(total > 0)) return levels[Math.floor(rng() * levels.length)];
  let r = rng() * total;
  for (let i = 0; i < levels.length; i++) {
    r -= weights[i] > 0 ? weights[i] : 0;
    if (r < 0) return levels[i];
  }
  return levels[levels.length - 1];
}

/** The value a schedule gives the trial at this position. */
function scheduled(schedule: NonNullable<Factor['schedule']>, position: number): unknown {
  let start = 0;
  for (const segment of schedule) {
    const count = segment.count ?? Infinity;
    if (position < start + count) return segment.value;
    start += count;
  }
  return schedule[schedule.length - 1]?.value;
}

/**
 * Values that depend on the trials before: "same task as last time or a switch", "the
 * letter from two back". Set on the list in the order the participant will meet it, so it
 * is right for the sequence actually run — practice included.
 */
function applyHistory(rows: Record<string, unknown>[], factors: Factor[], rng: () => number): Record<string, unknown>[] {
  const history = factors.filter(isHistory);
  if (history.length === 0) return rows;
  const out: Record<string, unknown>[] = [];
  rows.forEach((source, i) => {
    // A copy: repetitions share row objects, and a value written into one would appear in
    // every repeat of it.
    const row = { ...source };
    for (const f of history) {
      if (f.previous) {
        const p = f.previous;
        const before = out[i - 1];
        row[f.name] = !before
          ? (p.first ?? 'first')
          : String(lookup(p.factor, before)) === String(lookup(p.factor, row)) ? p.same : p.different;
      }
      if (f.nBack) {
        const nb = f.nBack;
        const back = out[i - nb.n];
        const isTarget = String(row[nb.target]) === String(nb.when);
        if (isTarget && back) {
          row[f.name] = back[f.name];
        } else {
          // Too early in the list to repeat anything: it cannot be a target, whatever the
          // cross drew. Recorded as the other level, so the data says what was shown.
          if (isTarget && !back) {
            const other = factors.find(x => x.name === nb.target)?.levels?.find(l => String(l) !== String(nb.when));
            if (other !== undefined) row[nb.target] = other;
          }
          const choices = nb.levels.filter(l => !back || String(l) !== String(back[f.name]));
          row[f.name] = (choices.length ? choices : nb.levels)[Math.floor(rng() * (choices.length || nb.levels.length))];
        }
      }
    }
    out.push(row);
  });
  return out;
}

/** Cartesian product of the crossed factors. */
function cross(
  factors: Factor[],
  pools: Record<string, PoolItem[]> | undefined,
  rng: () => number,
  context: Record<string, unknown>,
) {
  // Seeded with the group's drawn item rather than an empty row, so it is in scope for
  // everything that follows — exclusions, derived factors, displays and `store` alike.
  let rows: Record<string, unknown>[] = [{ ...context }];
  for (const factor of factors) {
    const levels = levelsOf(factor, pools, rng, context);
    if (levels.length === 0) continue;
    rows = rows.flatMap(row => levels.map(level => ({ ...row, [factor.name]: level })));
  }
  return rows;
}

/**
 * Whether a row matches one exclusion pattern — every named value, not just one.
 *
 * Compared as strings so a definition written in JSON matches levels declared as numbers.
 * `2` and `"2"` are the same cell to anyone reading the design, and a silent miss here
 * would leave the impossible trials in place with nothing to show why.
 */
export function excluded(row: Record<string, unknown>, patterns: Record<string, string | number | boolean>[]): boolean {
  return patterns.some(pattern =>
    Object.entries(pattern).every(([name, value]) => String(lookup(name, row)) === String(value)));
}

/**
 * Builds the trial list for one participant.
 *
 * Counterbalanced factors are assigned evenly ACROSS the finished list rather than crossed
 * into it. Crossing left/right position would double every design for a nuisance variable;
 * alternating it keeps the count right while still balancing it.
 */
export function buildTrials(
  def: TrialDesign,
  opts: {
    practice?: boolean;
    rng?: () => number;
    /**
     * Values in scope for every trial of this block — the item a stage group drew for this
     * repetition. Present in each trial's values, so displays, `store` and a factor's `from`
     * can all reach it, and absent for every block that is not inside a group.
     */
    context?: Record<string, unknown>;
  } = {},
): Trial[] {
  const rng = opts.rng ?? Math.random;
  const practice = opts.practice ?? false;
  const context = opts.context ?? {};

  const derived = def.factors.filter(f => f.derivedFrom);
  const hasHistory = def.factors.some(isHistory);
  // A fixed practice set: the named factor draws every item of the practice pool instead of
  // its own levels — the hand-picked practice trials an experiment was designed with, rather
  // than a random handful of the main design.
  const fixed = practice ? def.practice?.from : undefined;
  const crossed = def.factors
    .filter(isCrossed)
    .map(f => (fixed && f.name === fixed.factor
      // Every other way of choosing items is cleared, not just `levels`: a fixed practice
      // set means this pool and nothing else.
      ? { ...f, levels: undefined, from: fixed.pool, fromEach: undefined, sample: undefined, per: undefined }
      : f));
  const balanced = def.factors.filter(f => f.counterbalance && !f.derivedFrom);
  // Drawn per trial, set by position, or adapted as the run goes: none are crossed.
  const drawn = def.factors.filter(f => f.weights && f.levels && !f.derivedFrom);
  const timed = def.factors.filter(f => f.schedule && !f.derivedFrom);
  const adaptive = def.factors.filter(f => f.staircase && !f.derivedFrom);
  const switching = def.factors.filter(f => f.switchAfter && f.levels?.length && !f.derivedFrom);

  let rows = cross(crossed, def.pools, rng, context);

  // Dropped here, on the bare cross: before repetition so the work is done once, and
  // before counterbalancing so that alternates evenly over the trials that survive rather
  // than over a list with holes in it.
  if (def.exclude?.length) rows = rows.filter(row => !excluded(row, def.exclude!));

  // Checked before allocating, not after. The validator rejects a design this large, but
  // this runs on definitions that did not necessarily come through it — a row read straight
  // from the database, a preview built from sessionStorage — and `repetitions: 1e9` here
  // does not fail slowly, it takes the tab down with it. Refusing with a message the
  // lecturer can act on is the better failure.
  const planned = rows.length * def.repetitions;
  if (!Number.isFinite(planned) || planned > MAX_TRIALS) {
    throw new Error(
      `This experiment asks for ${Number.isFinite(planned) ? planned.toLocaleString() : 'an unlimited number of'} trials, ` +
      `which is more than can be built (the limit is ${MAX_TRIALS.toLocaleString()}). Reduce "repetitions" or the number of levels.`,
    );
  }

  rows = Array.from({ length: def.repetitions }, () => rows).flat();
  // `fixed` leaves the list in the order the cross produced — for a design where the order
  // IS the manipulation: a repeating motor sequence, or a study list whose serial positions
  // are the measure. See TrialOrder.
  const fixedOrder = def.order === 'fixed';
  if (!fixedOrder) rows = shuffle(rows, rng);

  for (const factor of balanced) {
    const levels = levelsOf(factor, def.pools, rng, context);
    if (levels.length === 0) continue;
    rows = rows.map((row, i) => ({ ...row, [factor.name]: levels[i % levels.length] }));
  }

  for (const factor of drawn) {
    rows = rows.map(row => ({ ...row, [factor.name]: weighted(factor.levels!, factor.weights!, rng) }));
  }
  for (const factor of timed) {
    rows = rows.map((row, i) => ({ ...row, [factor.name]: scheduled(factor.schedule!, i) }));
  }
  // The starting level; the runner moves it as answers come in.
  for (const factor of adaptive) {
    rows = rows.map(row => ({ ...row, [factor.name]: factor.staircase!.start }));
  }
  // The first rule; the runner moves on after enough right answers in a row.
  for (const factor of switching) {
    rows = rows.map(row => ({ ...row, [factor.name]: factor.levels![0] }));
  }

  // Derived factors are computed last, since they read the values chosen above — including
  // counterbalanced ones, which is exactly the Posner case (cue side needs target side).
  const derive = () => {
    for (const factor of derived) {
      rows = rows.map(row => {
        const key = factor.derivedFrom!.map(name => String(lookup(name, row))).join('|');
        const mapped = factor.mapping?.[key];
        // A mapping value may itself point at another factor, so word superiority can say
        // "in the word condition show {item.word}, in the single-letter condition show
        // {item.letters}" — one item, three renderings, without three parallel pools.
        return { ...row, [factor.name]: resolve(mapped, row) };
      });
    }
  };
  derive();

  // A practice block is drawn from the same design, so it rehearses the real task. Under
  // fixed order it takes the opening trials rather than a random handful, so practice
  // rehearses the beginning of the sequence the participant is about to meet.
  if (practice) {
    const count = def.practice?.count ?? 0;
    // Under trial history the order is already random and IS the design; reshuffling the
    // practice subset would leave its "switch" and "two back" describing a different order.
    rows = (fixedOrder || hasHistory ? rows : shuffle(rows, rng)).slice(0, count);
    // Practice made easier on purpose — strong motion before the near-threshold test. Laid
    // over the drawn trials, so everything else about them (direction, scoring) is unchanged.
    const set = def.practice?.set;
    if (set && typeof set === 'object') rows = rows.map(row => ({ ...row, ...set }));
  }

  // Trial history last, on the list exactly as it will run, then anything derived from it.
  if (hasHistory) {
    rows = applyHistory(rows, def.factors, rng);
    derive();
  }

  return rows.map((values, index) => ({
    index,
    isPractice: practice,
    values,
    seed: Math.floor(Math.random() * 2 ** 30) + index,
  }));
}

// ─── Planning the blocks of a run ─────────────────────────────────────────────

/** Tells a group from a plain block. Here rather than in schema.ts, which stays types-only. */
export function isStageGroup(entry: Stage | StageGroup): entry is StageGroup {
  return (entry as StageGroup).forEach !== undefined;
}

/** One block of a run, in the order it will happen. */
export interface PlannedBlock {
  design: TrialDesign;
  /**
   * The entry in the definition this block came from — the definition itself, or one of the
   * stages as written.
   *
   * `design` is not always that object: a block inside a group is handed a copy with the
   * experiment's pools merged in. Anything wanting to match a running block back to the
   * definition it was authored in must compare against THIS, not against `design`. The
   * design editor compared identities and silently counted every later block as zero trials
   * the moment `design` started being a copy.
   */
  source: TrialDesign;
  /** Stored on every row of this block, so a chart can say which block it is about. */
  stage: string;
  title?: { en: string; he: string };
  instructions?: { en: string; he: string };
  /** The intro screen moves on by itself after this long, rather than waiting for a press. */
  autoAdvanceMs?: number;
  /** The item this pass of a group drew. Empty for a block outside any group. */
  context: Record<string, unknown>;
  /** Which pass through the group this is, from 1. Absent outside a group. */
  repetition?: number;
}

/**
 * The blocks a participant will actually run, groups expanded.
 *
 * Done ONCE per participant rather than looked up as the run goes along, because a group
 * draws its order at random: asking twice would give two different orders, and DRM would
 * study one list and then test another. The plan is the record of what this participant got.
 *
 * The definition's own design is always the first block, so an experiment with no stages
 * gets a one-element plan and runs exactly as it always did.
 */
export function planStages(
  def: ExperimentDefinition,
  rng: () => number = Math.random,
  /**
   * The assignment this participant already has, for an experiment taken in two sittings.
   *
   * Given, the draw is skipped and the item whose `assign.remember` field matches is used —
   * so the second visit tests the pairs the first one studied. The page looks it up before
   * planning, because a plan drawn first would already have chosen the wrong condition.
   */
  remembered?: string,
): PlannedBlock[] {
  // Drawn once, before anything else, and merged into every block's context — including the
  // first. A between-subject condition that differed between blocks would not be one.
  const assigned: Record<string, unknown> = {};
  if (def.assign) {
    const pool = def.pools?.[def.assign.pool] ?? [];
    const field = def.assign.remember;
    const recovered = remembered !== undefined && field
      ? pool.find(item => String(lookup(field.split('.').slice(1).join('.') || field, item)) === remembered)
      : undefined;
    if (recovered) assigned[def.assign.as] = recovered;
    else if (pool.length) assigned[def.assign.as] = shuffle(pool, rng)[0];
  }

  const blocks: PlannedBlock[] = [
    { design: def, source: def, stage: def.stageName ?? 'main', context: { ...assigned } },
  ];

  /**
   * A later block, with the experiment's pools in scope.
   *
   * Stimulus pools are declared once at the top of a definition, and a block that named one
   * used to find nothing — `buildTrials` looked only at that block's own `pools`. The factor
   * then contributed no levels, the cross collapsed to a single empty trial, and the block
   * ran once and moved on. Silent, and it looked like a design that simply had little in it.
   * A block may still declare pools of its own, which win.
   */
  const withPools = (stage: Stage): TrialDesign =>
    ({ ...stage, pools: { ...def.pools, ...stage.pools } });

  for (const entry of def.stages ?? []) {
    // A group whose "forEach" is missing is not a block either: it has no trial of its own,
    // and planning it as one threw. Skipped here; the validator names the slip.
    if (!isStageGroup(entry) && Array.isArray((entry as { stages?: unknown }).stages)) continue;
    if (!isStageGroup(entry)) {
      blocks.push({
        design: withPools(entry),
        source: entry,
        stage: entry.name,
        title: entry.title,
        instructions: entry.instructions,
        autoAdvanceMs: entry.autoAdvanceMs,
        context: { ...assigned },
      });
      continue;
    }

    const pool = def.pools?.[entry.forEach] ?? [];
    // Shuffled unless told otherwise: a fresh order per participant is the reason a group
    // exists at all, so that which list you studied is not confounded with when you studied it.
    const ordered = entry.shuffle === false ? [...pool] : shuffle(pool, rng);
    const drawn = entry.take ? ordered.slice(0, entry.take) : ordered;

    drawn.forEach((item, i) => {
      for (const stage of entry.stages) {
        blocks.push({
          design: withPools(stage),
          source: stage,
          stage: stage.name,
          title: stage.title,
          instructions: stage.instructions,
          autoAdvanceMs: stage.autoAdvanceMs,
          context: { ...assigned, [entry.as]: item },
          repetition: i + 1,
        });
      }
    });
  }

  return blocks;
}

// ─── Timeouts, early responses and feedback ───────────────────────────────────

/**
 * The response recorded when a response phase with `timeoutMs` runs out.
 *
 * A real value rather than a blank, because in a go/no-go or catch trial it IS the right
 * answer: the correctness mapping says `"catch": "none"`, and scoring needs nothing else.
 */
export const NO_RESPONSE = 'none';

/** The response recorded when the participant answers before the response phase began. */
export const EARLY_RESPONSE = 'early';

/**
 * The response recorded for a trial that asks nothing — a study-list presentation.
 *
 * Its own value rather than NO_RESPONSE, which means a response phase that ran out: on a
 * catch trial that is the participant's answer and may be the correct one, whereas nothing
 * was ever asked here. Collapsing the two would make a study row indistinguishable from a
 * miss in the exported CSV.
 */
export const SHOWN = 'shown';

/**
 * Where the runner puts a custom display's verdict (`exp.done(x, { correct })`) for the
 * `reported` correctness rule to read. Prefixed so no factor can be named it.
 */
export const REPORTED_CORRECT_KEY = '__reportedCorrect';

/** A studied item that came back in free recall, and one that did not. */
export const RECALLED = 'recalled';
export const MISSED = 'missed';

/** One row produced by expanding a recall answer. */
export interface RecallRow {
  response: string;
  payload: Record<string, unknown>;
}

/**
 * Compares a typed word with a studied one.
 *
 * Case and surrounding space only — no stemming and no near-miss matching. A participant
 * who writes "pillows" for "pillow" is scored as an intrusion, which is what the hand-built
 * experiments do and what a marker would have to decide anyway; guessing at intent here
 * would silently inflate recall rates and nobody would see it happen.
 */
function normalise(word: string): string {
  return word.trim().toLowerCase();
}

/**
 * Turns one typed recall list into a row per studied item.
 *
 * Returns null when the block is not a recall block, so the caller keeps its single-row
 * path. See RecallScoring for why the expansion happens here rather than in the dashboard.
 */
export function expandRecall(def: TrialDesign, trial: Trial, typedAnswer: string): RecallRow[] | null {
  const spec = def.trial.recall;
  if (!spec) return null;

  // A FREE list with nothing to match against: "name as many uses for a brick as you can".
  // One row per thing they said, in the order they said it. Split on commas and newlines
  // only — never on spaces, because an answer here is a phrase ("door stop") and splitting
  // it would turn one idea into two and inflate the only measure the task has.
  if (!spec.against) {
    const context = payloadOf(def, trial);
    return typedAnswer
      .split(/[,\n]+/)
      .map(entry => entry.trim())
      .filter(Boolean)
      .map((entry, i) => ({
        response: entry,
        payload: { ...context, outputPosition: i + 1 },
      }));
  }

  // Commas, semicolons or spaces: participants use all three, and the hand-built DRM
  // already accepted any of them. Kept as a LIST, not a set: the order words come out in is
  // itself data — lag analyses of free recall are entirely about which word followed which —
  // and a set would throw it away before anyone could ask.
  const order = typedAnswer.split(/[\s,;]+/).map(normalise).filter(Boolean);
  const firstAt = new Map<string, number>();
  order.forEach((word, i) => { if (!firstAt.has(word)) firstAt.set(word, i + 1); });
  const typed = new Set(order);
  // `against` names a pool, or — inside a stage group — points at the list drawn for this
  // repetition, so DRM's recall is scored against whichever themed list was just studied.
  const studied = spec.against.startsWith('{')
    ? (resolve<unknown>(spec.against, trial.values) as PoolItem[] | undefined) ?? []
    : def.pools?.[spec.against] ?? [];
  // The trial's own stored fields travel too — which list was studied, which block — so a
  // chart can ask about one list without the pool having to repeat it on every item.
  const context = payloadOf(def, trial);

  // Past the free-list branch above, a scored recall always names the field it matches on;
  // the validator requires it alongside `against`.
  const match = spec.match ?? 'word';

  const rows: RecallRow[] = [];
  const matched = new Set<string>();

  for (const item of studied) {
    const word = normalise(String(item[match] ?? ''));
    const came = word !== '' && typed.has(word);
    if (came) matched.add(word);
    rows.push({
      response: came ? RECALLED : MISSED,
      // `outputPosition` is where this word came in the answer — first, second, third. Null
      // for one that never came, which a chart must skip rather than read as position zero.
      payload: { ...context, ...item, outputPosition: came ? firstAt.get(word)! : null },
    });
  }

  if (spec.intrusions) {
    for (const word of typed) {
      if (matched.has(word)) continue;
      rows.push({
        response: RECALLED,
        payload: { ...context, [match]: word, intrusion: true, outputPosition: firstAt.get(word)! },
      });
    }
  }

  return rows;
}

export interface Outcome {
  correct: boolean | null;
  timedOut: boolean;
  early: boolean;
}

/**
 * The message a trial's outcome earns under `trial.feedback`, or null for none.
 *
 * Checked in order — too early, correct, timed out, incorrect — so a catch trial correctly
 * left alone counts as correct rather than as a miss, and a miss can say "respond faster"
 * rather than the generic "incorrect" when the definition gives it that message.
 */
export function feedbackMessage(
  def: TrialDesign,
  outcome: Outcome,
  practice: boolean,
): { en: string; he: string } | null {
  const fb = def.trial.feedback;
  if (!fb) return null;
  const applies = practice ? def.practice?.feedback === true : fb.inMain === true;
  if (!applies) return null;

  if (outcome.early) return fb.early ?? fb.incorrect ?? null;
  if (outcome.correct === true) return fb.correct ?? null;
  if (outcome.timedOut) return fb.timeout ?? fb.incorrect ?? null;
  if (outcome.correct === false) return fb.incorrect ?? null;
  return null;
}

/**
 * How long a timed phase lasts on this trial.
 *
 * With `jitterMs`, a whole number of milliseconds is added at random, seeded by the trial
 * and the phase — so it is fixed for the life of that phase (a re-render cannot redraw it)
 * and still differs from one trial to the next.
 */
export function phaseDuration(
  phase: ExperimentDefinition['trial']['phases'][number],
  trial: Pick<Trial, 'values' | 'seed'>,
  phaseIndex: number,
): number {
  const base = Number(resolve(phase.durationMs, trial.values) ?? 0);
  const jitter = Number(resolve(phase.jitterMs, trial.values) ?? 0);
  if (!(jitter > 0)) return base;
  const draw = seededRandom(trial.seed * 31 + phaseIndex + 1)();
  return base + Math.floor(draw * (jitter + 1));
}

// ─── Scoring ──────────────────────────────────────────────────────────────────

/**
 * Single-character edits between two words — insertions, deletions, substitutions.
 *
 * Used to accept a misspelling as the word it obviously is. Plain Levenshtein, iterative,
 * because the words here are short and the clarity is worth more than the micro-optimisation.
 */
function editDistance(a: string, b: string): number {
  const rows = a.length;
  const cols = b.length;
  if (rows === 0) return cols;
  if (cols === 0) return rows;

  let previous = Array.from({ length: cols + 1 }, (_, i) => i);
  for (let i = 1; i <= rows; i++) {
    const current = [i, ...Array<number>(cols).fill(0)];
    for (let j = 1; j <= cols; j++) {
      current[j] = a[i - 1] === b[j - 1]
        ? previous[j - 1]
        : 1 + Math.min(previous[j], current[j - 1], previous[j - 1]);
    }
    previous = current;
  }
  return previous[cols];
}

/**
 * The rule that judges THIS trial.
 *
 * A block interleaving two tasks carries one rule per kind, keyed by the same factor its
 * responses are keyed on. A value with no entry falls back to the first rather than throwing
 * mid-run — the validator reports it before anyone runs the experiment.
 */
export function correctRuleFor(
  correct: TrialDesign['trial']['correct'],
  trial: Trial,
): CorrectRule {
  if (!('sets' in correct)) return correct;
  const chosen = String(lookup(correct.by, trial.values));
  return correct.sets[chosen] ?? Object.values(correct.sets)[0] ?? { kind: 'none' };
}

/**
 * Partial credit for a typed answer, where the rule asks for it: how many of the target's
 * letters (or words) were given IN THEIR PLACE. Sperling's measure is letters reported, not
 * rows reported perfectly — "KLBX" for "KLBT" is three of four, and all-or-nothing scoring
 * charts a different, harsher measure. Stored as text_matched / text_total so a "mean"
 * chart can average it; the trial's correctness is still whether ALL of it matched.
 */
export function typedCredit(
  def: TrialDesign,
  trial: Trial,
  response: string,
): { text_matched: number; text_total: number } | null {
  const rule = correctRuleFor(def.trial.correct, trial);
  if (rule.kind !== 'textMatch' || !rule.count) return null;
  const want = typedParts(String(lookup(rule.factor, trial.values) ?? ''), rule.count);
  const got = typedParts(response, rule.count);
  const matched = want.reduce((n, part, i) => n + (got[i] === part ? 1 : 0), 0);
  return { text_matched: matched, text_total: want.length };
}

/**
 * A tapped place as numbers a chart can average. The answer is stored as "x,y", which no
 * chart can read; line bisection's whole finding is WHICH WAY people miss the middle, and
 * spatial memory's is how far. So a `location` answer also stores `location_x` and
 * `location_y` (0–1), and where the rule names the target (`near`), `location_dx` and
 * `location_dy` (signed: right and down are positive) and `location_error` (the distance).
 */
export function locationParts(
  def: TrialDesign,
  trial: Trial,
  response: string,
): Record<string, number> | null {
  const steps = Array.isArray(def.trial.response) ? def.trial.response
    : 'sets' in def.trial.response ? [] : [def.trial.response];
  if (!steps.some(s => s.kind === 'location')) return null;
  const point = (v: unknown): [number, number] | null => {
    if (Array.isArray(v) && v.length >= 2) return [Number(v[0]), Number(v[1])];
    if (v && typeof v === 'object') return [Number((v as { x?: unknown }).x), Number((v as { y?: unknown }).y)];
    if (typeof v === 'string' && v.includes(',')) { const [x, y] = v.split(','); return [Number(x), Number(y)]; }
    return null;
  };
  const given = point(response);
  if (!given || !given.every(Number.isFinite)) return null;
  const round = (n: number) => Math.round(n * 10000) / 10000;
  const out: Record<string, number> = { location_x: round(given[0]), location_y: round(given[1]) };
  const rule = correctRuleFor(def.trial.correct, trial);
  if (rule.kind === 'near') {
    const target = point(lookup(rule.factor, trial.values));
    if (target && target.every(Number.isFinite)) {
      out.location_dx = round(given[0] - target[0]);
      out.location_dy = round(given[1] - target[1]);
      out.location_error = round(Math.hypot(given[0] - target[0], given[1] - target[1]));
    }
  }
  return out;
}

/** The columns `locationParts` adds, for the validator and the demo. */
export const LOCATION_FIELDS = ['location_x', 'location_y', 'location_dx', 'location_dy', 'location_error'];

/**
 * A typed answer as the parts it is scored by: its words, or its letters and digits.
 *
 * PUNCTUATION IS NOT PART OF AN ANSWER. People type a list as "stoat, harm, worst", and with
 * the comma kept on each word "stoat," never matched "stoat" — a list typed perfectly scored
 * one of five. Commas, semicolons, full stops, dashes and quotes separate or decorate; they
 * are dropped, and words are whatever is left between them.
 */
export function typedParts(text: string, count: 'characters' | 'words'): string[] {
  const clean = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!clean) return [];
  return count === 'words' ? clean.split(' ') : [...clean.replace(/ /g, '')];
}

/**
 * Whether a response was correct, or null when the task has no correct answer.
 *
 * Null is a real answer, not a missing one: preference tasks like bouba-kiki measure which
 * way people go, and scoring them would be meaningless.
 */
export function isCorrect(def: TrialDesign, trial: Trial, response: string): boolean | null {
  const rule = correctRuleFor(def.trial.correct, trial);
  if (rule.kind === 'none') return null;

  // The custom display's own verdict, placed in the trial's values by the runner. Nothing
  // reported is not correct: a script that crashed or skipped the call did not get it right.
  if (rule.kind === 'reported') return trial.values[REPORTED_CORRECT_KEY] === true;

  if (rule.kind === 'matchesFactor') {
    return String(lookup(rule.factor, trial.values)) === response;
  }

  // An estimate on a scale is never exactly right, so "correct" means "close enough". A
  // response that is not a number at all — an unanswered trial, a timeout — is not correct
  // rather than accidentally within tolerance of zero.
  // Typed, so case and stray spaces are not part of the answer.
  if (rule.kind === 'textMatch') {
    // Scored by count: right when every part is right, in its place — whatever separated them.
    if (rule.count) {
      const credit = typedCredit(def, trial, response);
      return !!credit && credit.text_total > 0 && credit.text_matched === credit.text_total;
    }
    const given = response.trim().toLowerCase();
    const target = String(lookup(rule.factor, trial.values) ?? '').trim().toLowerCase();
    if (!target) return false;
    if (given === target) return true;
    // A trailing s or es either way: the answer is a noun and the number was never the point.
    const singular = (word: string) =>
      word.endsWith('ies') ? `${word.slice(0, -3)}y`
        : word.endsWith('es') ? word.slice(0, -2)
          : word.endsWith('s') ? word.slice(0, -1)
            : word;
    if (rule.plural) {
      // Both forms of the comparison. Stripping a root alone fails where the SINGULAR ends
      // in -es: "cheese" reduces to "chee" and "cheeses" to "chees", which do not match even
      // though one is plainly the plural of the other.
      if (given === `${target}s` || `${given}s` === target) return true;
      if (given === `${target}es` || `${given}es` === target) return true;
      if (singular(given) === singular(target)) return true;
    }

    // A word typed from memory a week later: a spelling slip is still the word.
    const slack = rule.editDistance ?? 0;
    if (slack > 0) {
      if (editDistance(given, target) <= slack) return true;
      if (rule.plural && editDistance(singular(given), singular(target)) <= slack) return true;
    }
    return false;
  }

  if (rule.kind === 'within') {
    const given = Number(response);
    const target = Number(lookup(rule.factor, trial.values));
    const tolerance = Number(resolve(rule.tolerance, trial.values));
    if (!Number.isFinite(given) || !Number.isFinite(target) || !Number.isFinite(tolerance)) return false;
    return Math.abs(given - target) <= tolerance;
  }

  if (rule.kind === 'near') {
    const point = (v: unknown): [number, number] | null => {
      if (Array.isArray(v) && v.length >= 2) return [Number(v[0]), Number(v[1])];
      if (v && typeof v === 'object') return [Number((v as { x?: unknown }).x), Number((v as { y?: unknown }).y)];
      if (typeof v === 'string' && v.includes(',')) { const [x, y] = v.split(','); return [Number(x), Number(y)]; }
      return null;
    };
    const given = point(response);
    const target = point(lookup(rule.factor, trial.values));
    const within = Number(resolve(rule.within, trial.values));
    if (!given || !target || !given.concat(target).every(Number.isFinite) || !Number.isFinite(within)) return false;
    return Math.hypot(given[0] - target[0], given[1] - target[1]) <= within;
  }

  // A rule this code does not know scores nothing rather than throwing: a throw here ends
  // the trial in the middle of an answer and the participant is left on a frozen screen.
  // The validator names an unknown rule before anyone runs it.
  if (rule.kind !== 'mapping' || !rule.expect || typeof rule.expect !== 'object') return null;
  const value = String(lookup(rule.factor, trial.values));
  const expected = rule.expect[value];
  // A list means several answers are right — a recognition button says "yes" and how sure
  // at the same time, so a studied word is answered correctly by either of two of them.
  return Array.isArray(expected) ? expected.includes(response) : expected === response;
}

/** The payload written alongside the fixed spine, from the definition's `store` list. */
export function payloadOf(def: TrialDesign, trial: Trial): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of def.store) {
    // Dotted keys are flattened, so `item.target` is stored as `item_target` — JSONB reads
    // better without nesting, and the CSV export gets one column per field.
    out[key.replace(/\./g, '_')] = lookup(key, trial.values);
  }
  return out;
}

/** Where an adaptive staircase is: its level, and the run of right or wrong answers so far. */
export interface StairState { level: number; right: number; wrong: number }

/**
 * Moves a staircase after one trial. `down` right answers in a row make it one step harder,
 * `up` wrong answers one step easier, clamped to its range. An answer that is neither (no
 * correct answer exists) leaves it, and so does a trial its `when` does not cover — the
 * stop-signal delay moves after stop trials only. Returns the new state; the old is untouched.
 */
export function stepStaircase(
  rule: NonNullable<Factor['staircase']>,
  state: StairState,
  correct: boolean | null,
  values: Record<string, unknown>,
): StairState {
  if (correct === null) return state;
  if (rule.when && String(values[rule.when.factor]) !== String(rule.when.is)) return state;
  const harder = rule.harder === 'higher' ? 1 : -1;
  const clamp = (v: number) => Math.min(rule.max ?? Infinity, Math.max(rule.min ?? -Infinity, v));
  // Rounded to the step's own precision, so 0.1 + 0.2 does not drift into 0.30000000000000004.
  const tidy = (v: number) => Number(v.toFixed(6));
  const next = { ...state };
  if (correct) {
    next.right += 1;
    next.wrong = 0;
    if (next.right >= (rule.down ?? 2)) { next.level = tidy(clamp(next.level + harder * rule.step)); next.right = 0; }
  } else {
    next.wrong += 1;
    next.right = 0;
    if (next.wrong >= (rule.up ?? 1)) { next.level = tidy(clamp(next.level - harder * rule.step)); next.wrong = 0; }
  }
  return next;
}

/** Sent by a video when it finishes, so a phase waiting for it can move on. */
export const MEDIA_ENDED = 'cognitives-media-ended';
/** The longest a phase waits for a video to end — a stalled file must not hold a class for ever. */
export const MEDIA_MAX_MS = 15 * 60_000;

/** Whether a display shows a video anywhere inside it (in a stack, an overlay, a switch case). */
export function showsVideo(display: unknown): boolean {
  if (!display || typeof display !== 'object') return false;
  if (Array.isArray(display)) return display.some(showsVideo);
  const node = display as Record<string, unknown>;
  if (node.kind === 'video') return true;
  return Object.values(node).some(v => v && typeof v === 'object' && showsVideo(v));
}

/**
 * Whether a phase ends when its video does: it shows one, is not looped, has no duration of
 * its own, and does not wait for an answer.
 */
export function endsWithVideo(phase: { durationMs?: unknown; awaitsResponse?: boolean; display?: unknown }): boolean {
  if (phase.durationMs !== undefined || phase.awaitsResponse) return false;
  if (!showsVideo(phase.display)) return false;
  const looped = JSON.stringify(phase.display ?? null).includes('"loop":true');
  return !looped;
}
