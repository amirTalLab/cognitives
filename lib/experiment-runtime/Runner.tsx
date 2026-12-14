'use client';

// Runs an experiment definition.
//
// Drives the phase machine, renders each phase's display, collects responses, scores them
// and emits one row per trial. This is the component that makes "an experiment is data"
// true — everything a generated experiment needs to behave correctly lives here, once,
// rather than being rewritten (and re-broken) per experiment.
//
// CRITICAL: timed phases are driven by plain setTimeout and are never wrapped in an exit
// animation. A ~300ms AnimatePresence exit silently swallows a 150ms stimulus, and that
// bug cost this project real debugging time in the hand-written experiments.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import type { Display, ExperimentDefinition, ResponseSpec, ResponseStep, TrialDesign } from './schema';
import {
  buildTrials, EARLY_RESPONSE, expandRecall, feedbackMessage, isCorrect, NO_RESPONSE, payloadOf,
  endsWithVideo, lookup, MEDIA_ENDED, MEDIA_MAX_MS, phaseDuration, locationParts, REPORTED_CORRECT_KEY, resolve, SHOWN, stepStaircase, Trial, typedCredit,
} from './trials';
import { DisplayView, SEED_KEY, ASSET_BASE_KEY, LANGUAGE_KEY, positionedPlace, squareSide } from './DisplayView';
import { PHASE_COMPONENT_MAP } from './components';
import { CustomFrame } from './CustomFrame';
import { SANDBOX_REPORT, phaseBlankAfter, type SandboxMessage } from './sandbox';
import {
  autopilotAnswer, brokenText, noteProblem, noteTrial,
  CHECK_ANSWER_AFTER_MS, CHECK_MAX_BLOCK_MS, CHECK_MAX_PHASE_MS, CHECK_PRACTICE_TRIALS, CHECK_TRIALS,
} from './playthrough';
import { saveTrial } from './store';
import { trackMeasures, type PointerSample } from './mouse';
import { TowersInput, type AnswerExtra } from './TowersInput';
import { ReadingInput } from './ReadingInput';

/** One completed trial, ready to be stored. */
export interface TrialRow {
  trial_index: number;
  is_practice: boolean;
  response: string;
  is_correct: boolean | null;
  /** Null when nothing was timed: the response phase ran out, or the press came too early. */
  reaction_time_ms: number | null;
  payload: Record<string, unknown>;
  /** Extra responses beyond the first, e.g. a confidence rating. */
  extra?: Record<string, string>;
}

interface RunnerProps {
  /** Where the slug, assets and published revision come from — never the trials. */
  definition: ExperimentDefinition;
  /**
   * The block to run. Defaults to the definition's own design, which is the first block.
   * A later stage passes its own, so one runner covers study, distractor and recall alike.
   */
  design?: TrialDesign;
  /** Stored on every row, so a chart can tell the blocks apart. Omitted when there is one. */
  stage?: string;
  /**
   * Values in scope for every trial of this block — the item a stage group drew for this
   * pass. DRM's study block gets the themed list it is about to present.
   */
  context?: Record<string, unknown>;
  /** Which pass through a stage group this is, stored so the passes can be told apart. */
  repetition?: number;
  language: 'he' | 'en';
  practice?: boolean;
  onComplete: (rows: TrialRow[]) => void;
  /**
   * The playthrough check rather than a participant: a few trials, answered automatically,
   * shortened, and saved nowhere. See playthrough.ts.
   */
  autopilot?: boolean;
  /** Raised when a save fails, so the page can warn rather than lose data silently. */
  onSaveFailure?: () => void;
}

/**
 * Normalises every response form into a single list for this trial.
 *
 * Three forms: one response, several bound to named phases, or a set chosen per trial by a
 * factor. The last is why this takes the trial — bouba-kiki's control trials offer two
 * words where its main trials offer two shapes.
 */
/** The question whose pointer path is recorded, if any (`track: true` on a choice). */
function trackedStep(steps: ResponseStep[]): ResponseStep | undefined {
  return steps.find(s => s.kind === 'choice' && (s as { track?: boolean }).track === true);
}

function responseSteps(def: TrialDesign, trial?: Trial): ResponseStep[] {
  let spec = def.trial.response;

  if (!Array.isArray(spec) && 'sets' in spec) {
    const chosen = String(resolve(`{${spec.by}}`, trial?.values ?? {}) ?? '');
    // Falling back to the first set keeps a mislabelled trial running rather than leaving a
    // participant with no buttons at all; the validator names the mismatch up front.
    spec = spec.sets[chosen] ?? Object.values(spec.sets)[0];
  }

  if (Array.isArray(spec)) return spec;
  // A study presentation asks nothing, so there is no step to bind to a phase. Everything
  // downstream reads this as "no response expected" rather than needing its own flag.
  if ((spec as ResponseSpec).kind === 'none') return [];
  const phase = def.trial.phases.find(p => p.awaitsResponse)?.name ?? 'response';
  return [{ ...(spec as ResponseSpec), phase }];
}

/**
 * Whether a response is typed rather than pressed.
 *
 * These hold what the participant has entered in their own state, so a deadline has to be
 * handed to them to submit — it cannot be answered on their behalf from outside.
 */
function typedStep(step: ResponseStep | undefined): boolean {
  return step?.kind === 'text' || step?.kind === 'number' || step?.kind === 'wordList';
}

/**
 * One end of a scale, or a unit, in the language of the run.
 *
 * The `He` form is optional: a scale labelled with numbers or a unit like "%" needs one
 * form, and a questionnaire's "Not at all willing" needs two.
 */
function scaleLabel(
  label: unknown, labelHe: unknown, rtl: boolean, values: Record<string, unknown>,
): string {
  const chosen = rtl && labelHe !== undefined ? labelHe : label;
  return String(resolve(chosen as never, values) ?? '');
}

/** A keyboard event's key, in the spelling definitions use for `key`. */
function keyName(e: KeyboardEvent): string {
  return e.key === ' ' ? 'space' : e.key.toLowerCase();
}

type Feedback = { correct: boolean | null; message?: { en: string; he: string } };

export function Runner({
  definition, design: stageDesign, stage, context, repetition, language,
  practice = false, onComplete, onSaveFailure, autopilot = false,
}: RunnerProps) {
  // One block: the definition's own design unless a stage supplies its own.
  const design: TrialDesign = stageDesign ?? definition;
  const [trials] = useState<Trial[]>(() => {
    const built = buildTrials(design, { practice, context });
    return autopilot ? built.slice(0, practice ? CHECK_PRACTICE_TRIALS : CHECK_TRIALS) : built;
  });
  const [trialIdx, setTrialIdx] = useState(0);
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [feedback, setFeedback] = useState<null | Feedback>(null);
  // True during the inter-trial gap: the screen is blank and the phase machine is idle.
  const [iti, setIti] = useState(false);

  const rows = useRef<TrialRow[]>([]);
  // Adaptive staircases: each one's current level and how many right or wrong answers in a
  // row have been given since it last moved. Per block, so practice and every block start
  // again from `start`.
  // Rules that change after enough right answers in a row (`switchAfter`): where each is,
  // the run so far, the rule before it (for perseverative errors) and how many have changed.
  const switches = useRef<Record<string, { index: number; run: number; previous?: string | number | boolean; completed: number }>>(
    Object.fromEntries(design.factors
      .filter(fac => fac.switchAfter && fac.levels?.length)
      .map(fac => [fac.name, { index: 0, run: 0, completed: 0 }])),
  );
  const stairs = useRef<Record<string, { level: number; right: number; wrong: number }>>(
    Object.fromEntries(design.factors
      .filter(fac => fac.staircase && typeof fac.staircase.start === 'number')
      .map(fac => [fac.name, { level: fac.staircase!.start, right: 0, wrong: 0 }])),
  );
  const clock = useRef(0);
  const answers = useRef<Record<string, string>>({});
  // Extra columns a component phase observed — the triples a participant tested, whether the
  // frame timing held. Cleared per trial, with the answers, so nothing leaks into the next.
  const componentPayload = useRef<Record<string, unknown>>({});
  // Mouse tracking: the pointer's path during a tracked question, and where it last was, so
  // a path starts from the pointer's position when the question appears (the Start button).
  const trackSamples = useRef<PointerSample[]>([]);
  const trackPointer = useRef('');
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  // A tracked question opens with a Start button at the bottom, as MouseTracker does, so
  // every path begins in the same place; the stimulus, the answers and the clock start on it.
  const [trackReady, setTrackReady] = useState(false);
  // The same for a custom display (a sandboxed script), kept apart because it is untrusted:
  // it is merged UNDER the definition's own columns, so a script can never overwrite a
  // stored factor or the stage name. Its verdict for the `reported` rule travels separately.
  const sandboxPayload = useRef<Record<string, unknown>>({});
  const reportedCorrect = useRef<boolean | null>(null);
  // What a script handed to exp.keep(), carried from trial to trial within this block — a
  // staircase level, the letters an n-back stream has shown. A new block starts fresh.
  const sandboxMemory = useRef<unknown>(null);
  // What followed from what the participant did — which world a choice led to, whether it
  // paid. In state because the phases after it have to re-render, AND in a ref because the
  // row is written from a callback: reading the state there captures the value from the
  // render the callback was created in, which is the empty one it started as.
  const [outcomes, setOutcomes] = useState<Record<string, unknown>>({});
  // The running total, when the trial keeps one: what earlier trials of this block added.
  const tallied = useRef<number>(Number(design.trial.tally?.start ?? 0) || 0);
  const outcomeValues = useRef<Record<string, unknown>>({});
  // Set when the first response phase ran out, so the row records no reaction time.
  const timedOut = useRef(false);
  // The correct option, marked while practice waits for a retry. Null at every other moment,
  // so a main-block trial can never reveal its own answer.
  const [retryHint, setRetryHint] = useState<string | null>(null);
  // Counts practice retries, so a custom display is remounted for each attempt.
  const [attempt, setAttempt] = useState(0);

  // One row and one advance per trial, however it ends. A click landing in the same instant
  // as a timeout, or a key pressed while a feedback message is up, would otherwise record
  // the trial twice or skip the next one entirely.
  const settled = useRef(false);
  const advancing = useRef(false);
  // One handoff per BLOCK. A timed block can run out in the same instant as its last trial
  // finishes, and completing twice would append this block's rows to the run twice.
  const ended = useRef(false);

  // A block with no trials at all — a pool that came out empty, a practice of zero — hands
  // over at once. It used to render nothing and wait for ever: a dark screen with no way on,
  // which is exactly the failure a participant cannot report.
  useEffect(() => {
    if (trials.length === 0 && !ended.current) {
      ended.current = true;
      if (autopilot) noteProblem(`A block${stage ? ` ("${stage}")` : ''}${practice ? ' (practice)' : ''} has no trials, so it was skipped.`);
      onComplete([]);
    }
    // Once, for the block as built.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trial = trials[trialIdx];
  // Displays that draw something random (array layouts) read the seed from here, so a
  // layout is stable within a trial and different between trials.
  const values = trial
    ? {
        ...trial.values,
        // What has been answered so far in THIS trial, and what followed from it. A phase
        // whose display depends on the choice made two phases ago reads them here, and both
        // are cleared with the trial so nothing leaks into the next one.
        answer: { ...answers.current },
        ...outcomes,
        // The total so far, plus this trial's amount once the answer deciding it is in.
        ...(design.trial.tally ? { [design.trial.tally.name]: tallyNow(trial.values, outcomes) } : {}),
        [SEED_KEY]: trial.seed,
        [ASSET_BASE_KEY]: definition.assets?.base ?? '',
        [LANGUAGE_KEY]: language,
      }
    : {};
  const phases = design.trial.phases;
  const phase = phases[phaseIdx];
  // Recomputed per trial: a definition may offer a different set of options on different
  // trials, so this cannot be hoisted out of the trial loop.
  const steps = responseSteps(design, trial);
  const rtl = language === 'he';

  // The stretch before the response phase in which the response controls are already shown,
  // when the definition asks for one. A press in it is an anticipation.
  const earlyIdx = design.trial.earlyFrom
    ? phases.findIndex(p => p.name === design.trial.earlyFrom)
    : -1;
  const firstResponseIdx = phases.findIndex(p => p.name === steps[0]?.phase);
  const inEarlyWindow = earlyIdx >= 0 && phaseIdx >= earlyIdx && phaseIdx < firstResponseIdx;

  const advance = useCallback(() => {
    if (advancing.current) return;
    advancing.current = true;
    setFeedback(null);
    if (trialIdx + 1 >= trials.length) {
      if (!ended.current) { ended.current = true; onComplete(rows.current); }
      return;
    }
    // The inter-trial interval is a gap, not a phase — nothing is on screen during it. Blank
    // the screen and idle the phase machine for the whole ITI, THEN move to the next trial at
    // phase 0. Resetting the phase here without blanking replays the old trial's phases during
    // the gap, flashing its stimulus back before the next trial loads — a real bug once.
    setIti(true);
    setTimeout(() => {
      // Cleared as the NEXT trial begins rather than as this one ends, so feedback can still
      // name what was answered — "you said this, it was that" is the honest thing to show
      // for a judgement on a scale, and it needs the judgement to still be there.
      answers.current = {};
      componentPayload.current = {};
      sandboxPayload.current = {};
      reportedCorrect.current = null;
      outcomeValues.current = {};
      setOutcomes({});
      // The next trial runs at wherever each staircase has got to. Written into the trial
      // itself, so its display, its scoring and its stored row all see the same level.
      const upcoming = trials[trialIdx + 1];
      if (upcoming && (Object.keys(stairs.current).length || Object.keys(switches.current).length)) {
        const levels = Object.fromEntries(Object.entries(stairs.current).map(([name, st]) => [name, st.level]));
        const rules = Object.fromEntries(Object.entries(switches.current).map(([name, sw]) => {
          const fac = design.factors.find(f => f.name === name);
          return [name, fac?.levels?.[sw.index] ?? upcoming.values[name]];
        }));
        trials[trialIdx + 1] = { ...upcoming, values: { ...upcoming.values, ...levels, ...rules } };
      }
      setTrialIdx(i => i + 1);
      setPhaseIdx(0);
      setIti(false);
      settled.current = false;
      advancing.current = false;
    }, autopilot ? Math.min(design.trial.itiMs ?? 300, 200) : design.trial.itiMs ?? 300);
  }, [trialIdx, trials.length, onComplete, design.trial.itiMs, autopilot]);

  /** The running total including this trial's amount, where that is already known. */
  function tallyNow(trialValues: Record<string, unknown>, known: Record<string, unknown>): number {
    const tally = design.trial.tally;
    if (!tally) return 0;
    const amount = Number(resolve(tally.add, { ...trialValues, answer: { ...answers.current }, ...known }));
    return tallied.current + (Number.isFinite(amount) ? amount : 0);
  }

  const finishTrial = useCallback((early = false) => {
    // `ended` as well as `settled`: once a timed block has handed its rows over, a press
    // still landing from the abandoned trial must not write another one.
    if (settled.current || ended.current) return;

    const given = answers.current;
    const first = steps[0];
    // No step at all is a trial that asks nothing: it ends when its phases run out, with
    // "shown" recorded and no answer to score.
    const passive = first === undefined;
    const primary = early ? EARLY_RESPONSE : passive ? SHOWN : (given[first.phase] ?? '');
    const correct = passive ? null : early ? false : isCorrect(
      design,
      { ...trial, values: { ...trial.values, [REPORTED_CORRECT_KEY]: reportedCorrect.current } },
      primary,
    );

    // Practice that teaches the response mapping rather than sampling the design: a wrong
    // answer keeps this same trial on screen with the right option marked, and the clock
    // restarts so the time recorded is of the attempt that succeeded. Nothing is settled,
    // saved or advanced — deliberately before `settled`, which is what ends a trial.
    //
    // Practice only, and never on a timeout or an early press: a main block that refused to
    // advance would trap a participant who cannot find the answer.
    if (
      practice
      && design.practice?.retryUntilCorrect
      && correct === false
      && !early
      && !timedOut.current
    ) {
      answers.current = {};
      sandboxPayload.current = {};
      reportedCorrect.current = null;
      setRetryHint(correctOption(design, trial, steps[0]));
      // A custom display that answered has finished; a fresh frame lets it answer again.
      setAttempt(a => a + 1);
      clock.current = performance.now();
      return;
    }

    settled.current = true;
    setRetryHint(null);

    // The staircase rule (trials.ts): `down` right answers in a row make it one step harder,
    // `up` wrong answers one step easier — on the trials its `when` covers, if it has one.
    for (const fac of design.factors) {
      const rule = fac.staircase;
      const st = stairs.current[fac.name];
      if (!rule || !st) continue;
      stairs.current[fac.name] = stepStaircase(rule, st, correct, trial.values);
    }

    // A rule that changes after enough right answers in a row. Before moving it, this trial
    // is checked against the PREVIOUS rule: a wrong answer that would have been right there
    // is a perseverative error, the measure of card sorting.
    const switchPayload: Record<string, unknown> = {};
    for (const fac of design.factors) {
      const sw = switches.current[fac.name];
      if (!fac.switchAfter || !fac.levels?.length || !sw) continue;
      const perseverative = correct === false && sw.previous !== undefined && !early
        && isCorrect(design, { ...trial, values: { ...trial.values, [fac.name]: sw.previous } }, primary) === true;
      switchPayload.perseverative = perseverative || switchPayload.perseverative === true;
      switchPayload.categories_completed = sw.completed;
      if (correct === true) sw.run += 1;
      else if (correct === false) sw.run = 0;
      if (sw.run >= fac.switchAfter) {
        sw.previous = fac.levels[sw.index];
        sw.index = (sw.index + 1) % fac.levels.length;
        sw.run = 0;
        sw.completed += 1;
      }
    }
    const wasTimedOut = !early && timedOut.current;

    const extra: Record<string, string> = {};
    if (!early) {
      for (const step of steps.slice(1)) {
        if (given[step.phase] !== undefined) extra[step.phase] = given[step.phase];
      }
    }

    // No reaction time when nothing was timed: a timeout has none, a press during the cue
    // measured from a clock that has not started yet would be a negative or stale number,
    // and a passive trial never started a clock at all — reading it there would record the
    // milliseconds since the block began as though it were a response time.
    const rt = early || wasTimedOut || passive ? null : Math.round(performance.now() - clock.current);
    // The stage name travels with every row, so one results table can hold a study block
    // and a recall block and a chart can still ask about one of them. The repetition comes
    // too where a group ran the same block more than once, so the passes can be told apart.
    // Outcomes are ordinary values by the time a trial ends, so `store` can name them and
    // the row carries what actually happened — which world the choice led to, whether it paid.
    const payload = {
      // First, so everything the definition itself stores wins over a script's column.
      ...sandboxPayload.current,
      // Letters or words right in their place, where a typed answer is scored by how many.
      ...(passive || early ? {} : typedCredit(design, trial, primary) ?? {}),
      // Where a tapped place is: numbers a chart can average (line bisection's leftward miss).
      ...(passive || early ? {} : locationParts(design, trial, primary) ?? {}),
      ...payloadOf(design, { ...trial, values: {
        ...trial.values,
        ...outcomeValues.current,
        ...(design.trial.tally ? { [design.trial.tally.name]: tallyNow(trial.values, outcomeValues.current) } : {}),
      } }),
      ...(stage ? { stage } : {}),
      ...(repetition !== undefined ? { repetition } : {}),
      ...switchPayload,
      // The path to this answer, on a tracked question (mouse.ts).
      ...(trackedStep(steps) && !early ? trackMeasures(trackSamples.current, trackPointer.current) : {}),
      // A component phase can add columns of its own. Last, so it cannot quietly overwrite
      // the stage name or a stored factor — a component decides what it observed, not what
      // block it was in.
      ...componentPayload.current,
    };

    // An early press the definition does not record is not a trial at all: it shows "too
    // early" and moves on, keeping nothing — as the hand-built experiments do.
    const kept = !(early && design.trial.recordEarly === false);

    // Free recall is one answer about many items, so it writes a row per studied word rather
    // than one row holding the typed list. Every other block emits its single row, which is
    // the one-element case of the same loop.
    const recalled = early ? null : expandRecall(design, trial, primary);
    const emitted: TrialRow[] = (recalled ?? [{ response: primary, payload: {} }]).map(part => ({
      trial_index: trial.index,
      is_practice: practice,
      // Recall rows are not right or wrong — "recalled" is the measure, and scoring the
      // critical lure as an error would invert what DRM is about.
      is_correct: recalled ? null : correct,
      // Nor is there a reaction time per word: one answer covered all of them.
      reaction_time_ms: recalled ? null : rt,
      response: part.response,
      payload: { ...payload, ...part.payload },
      ...(!recalled && Object.keys(extra).length ? { extra } : {}),
    }));

    if (kept) rows.current.push(...emitted);

    // Saved per trial rather than in a batch at the end, so a participant who closes the
    // tab halfway still contributes the trials they finished. Practice is written too,
    // flagged, because a dropout pattern during practice is worth being able to see —
    // unless the definition says practice is not recorded.
    if (autopilot) noteTrial();
    // A check saves nothing: it is a robot, and its rows would sit among the class's.
    if (!autopilot && kept && !(practice && design.practice?.record === false)) {
      for (const row of emitted) {
        void saveTrial({
          slug: definition.slug,
          sessionId: sessionStorage.getItem(`${definition.slug}_session_id`) ?? 'unknown',
          participantName: sessionStorage.getItem(`${definition.slug}_name`) ?? 'anonymous',
          trialIndex: row.trial_index,
          isPractice: practice,
          response: row.response,
          isCorrect: row.is_correct,
          reactionTimeMs: row.reaction_time_ms,
          payload: { ...row.payload, ...(row.extra ?? {}) },
          // Which published version this run used, so a later refine cannot quietly mix its
          // results with these. Undefined for a built-in or a preview.
          definitionRevision: definition.revision ?? null,
        }).then(ok => { if (!ok) onSaveFailure?.(); });
      }
    }

    timedOut.current = false;
    // This trial's amount joins the total for the trials after it.
    if (design.trial.tally) tallied.current = tallyNow(trial.values, outcomeValues.current);

    // Per-outcome messages, when the definition has them. They time out by themselves, so a
    // speeded task keeps its pace instead of waiting on a Next button after every miss.
    if (design.trial.feedback) {
      const message = feedbackMessage(design, { correct, timedOut: wasTimedOut, early }, practice);
      if (message) { setFeedback({ correct, message }); return; }
      advance();
      return;
    }

    const showFeedback = practice && design.practice?.feedback && correct !== null;
    if (showFeedback) {
      setFeedback({ correct });
      return;
    }
    advance();
  }, [definition, design, stage, repetition, trial, practice, steps, advance, onSaveFailure, autopilot]);

  // A block measured in time: it ends when the clock runs out, mid-trial if need be. The
  // trial in flight is abandoned rather than recorded — nobody answered it, and a filled
  // delay is not measured in trials anyway.
  //
  // Practice is never time-boxed: a filled delay exists to occupy a fixed stretch of the
  // real session, and rehearsing it would only make the session longer.
  const timed = !practice && !!design.endsAfterMs;
  const [remainingMs, setRemainingMs] = useState(design.endsAfterMs ?? 0);

  useEffect(() => {
    const total = autopilot && design.endsAfterMs ? Math.min(design.endsAfterMs, CHECK_MAX_BLOCK_MS) : design.endsAfterMs;
    if (!total || practice) return;
    const startedAt = performance.now();
    const tick = setInterval(() => {
      const left = total - (performance.now() - startedAt);
      setRemainingMs(Math.max(0, left));
      if (left <= 0 && !ended.current) {
        ended.current = true;
        clearInterval(tick);
        onComplete(rows.current);
      }
    }, 200);
    return () => clearInterval(tick);
  }, [design.endsAfterMs, practice, onComplete, autopilot]);

  // A trial ends when its last phase has played. Without this the phase index walks past the
  // end of the list, `phase` becomes undefined, and the runner renders nothing for ever — a
  // silent deadlock rather than a visible error.
  //
  // Reaching the end implies every response phase was answered or timed out, because a phase
  // awaiting a response does not advance on its own.
  useEffect(() => {
    if (phase || !trial || feedback || iti) return;
    finishTrial();
  }, [phase, trial, feedback, iti, finishTrial]);

  // Timed phases advance themselves; response phases wait for input. Idle during the ITI so
  // the old trial's phases do not keep running while the screen is blank.
  useEffect(() => {
    if (!phase || feedback || iti) return;
    // A response phase with nothing bound to it on THIS trial passes by like a timed one.
    // A block can mix trials that ask something with trials that do not — the testing effect
    // interleaves pairs to restudy, which are only shown, with pairs to recall, which are
    // typed — and without this the shown ones would wait for an answer that never comes.
    const bound = steps.some(s => s.phase === phase.name);
    if (phase.awaitsResponse && bound) {
      if (phase.startsClock) clock.current = performance.now();
      return;
    }
    // A custom display with no duration ends itself, by calling exp.done().
    if (phase.custom && phase.durationMs === undefined) {
      if (phase.startsClock) clock.current = performance.now();
      return;
    }
    // A video with no duration ends its phase when it ends — capped, so a stalled file cannot
    // hold the class. The check robot does not watch it: it moves on as from any timed phase.
    if (endsWithVideo(phase) && !autopilot) {
      if (phase.startsClock) clock.current = performance.now();
      let moved = false;
      const next = () => { if (!moved) { moved = true; setPhaseIdx(i => i + 1); } };
      window.addEventListener(MEDIA_ENDED, next);
      const cap = setTimeout(next, MEDIA_MAX_MS);
      return () => { window.removeEventListener(MEDIA_ENDED, next); clearTimeout(cap); };
    }
    const full = trial ? phaseDuration(phase, trial, phaseIdx) : 0;
    const ms = autopilot ? Math.min(full, CHECK_MAX_PHASE_MS) : full;
    const timer = setTimeout(() => setPhaseIdx(i => i + 1), ms);
    return () => clearTimeout(timer);
  }, [phaseIdx, trialIdx, phase, feedback, iti, trial, steps, autopilot]);

  // A response phase with a time limit ends on its own, answered "none" — which is a miss on
  // a go trial and the correct answer on a catch or no-go trial.
  useEffect(() => {
    if (!phase?.awaitsResponse || feedback || iti) return;
    const ms = Number(resolve(phase.timeoutMs, trial?.values ?? {}) ?? 0);
    if (!(ms > 0)) return;
    // A typed answer submits ITSELF at the deadline, because what the participant has
    // written lives in the input's own state: answering "none" from out here would throw
    // away ninety seconds of recall and record the trial as if nothing had been typed.
    // Not so for a script that answers: the "text" response it declares is only the shape of
    // its answer, and nothing on screen would submit it at the deadline.
    if (!phase.custom?.responds && typedStep(steps.find(s => s.phase === phase.name))) return;
    const timer = setTimeout(() => {
      if (phase.name === steps[0]?.phase) timedOut.current = true;
      answer(NO_RESPONSE);
    }, ms);
    return () => clearTimeout(timer);
    // `answer` is re-created every render; what it acts on — this phase of this trial — is
    // exactly what the dependencies below track.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseIdx, trialIdx, phase, feedback, iti, trial]);

  // Messages from `trial.feedback` clear themselves.
  useEffect(() => {
    if (!feedback?.message) return;
    const shown = design.trial.feedback?.durationMs ?? 800;
    const timer = setTimeout(advance, autopilot ? Math.min(shown, 300) : shown);
    return () => clearTimeout(timer);
  }, [feedback, advance, design.trial.feedback, autopilot]);

  function answer(value: string) {
    if (inEarlyWindow) { finishTrial(true); return; }
    if (!phase?.awaitsResponse) return;
    answers.current[phase.name] = value;

    // What follows from it. Resolved in order, so one outcome can read another — a choice
    // leads to a world, and the world decides whether the next choice paid. Only outcomes
    // whose `by` can now be read resolve; the rest wait for the answer they depend on.
    const declared = design.trial.outcomes;
    if (declared?.length) {
      setOutcomes(previous => {
        const next = { ...previous };
        for (const outcome of declared) {
          if (next[outcome.name] !== undefined) continue;
          const scope = { ...trial?.values, answer: { ...answers.current }, ...next };
          const key = String(lookup(outcome.by, scope) ?? '');
          if (!(key in outcome.cases)) continue;
          next[outcome.name] = resolve(outcome.cases[key], scope);
        }
        outcomeValues.current = next;
        return next;
      });
    }

    // On to whatever comes next — another question, or a screen that shows what the answer
    // led to. A trial used to end the moment its last response landed, which silently
    // skipped any phase after it: the two-step task's reward screen never appeared, so a
    // participant learned nothing from a trial whose entire purpose is the feedback.
    if (phaseIdx + 1 < phases.length) setPhaseIdx(i => i + 1);
    else finishTrial();
  }

  // ── The playthrough check ────────────────────────────────────────────────────
  //
  // What is on screen is read shortly after each screen appears, and a response screen is
  // answered the way a participant would. Only in a check: a participant's run never
  // reaches any of this.
  const stageArea = useRef<HTMLDivElement>(null);
  /** The height the answer controls last took, for a feedback message shown in their place. */
  const responseHeight = useRef(0);

  // Where the pointer is, always — so a tracked path can begin where the pointer rested when
  // the question appeared, not where it first happened to move.
  useEffect(() => {
    const note = (e: PointerEvent) => { lastPointer.current = { x: e.clientX, y: e.clientY }; };
    window.addEventListener('pointermove', note, { passive: true });
    window.addEventListener('pointerdown', note, { passive: true, capture: true });
    return () => {
      window.removeEventListener('pointermove', note);
      window.removeEventListener('pointerdown', note, { capture: true });
    };
  }, []);

  // A tracked question records the pointer from its first moment to the click. Started
  // afresh for every trial; the click itself (pointerdown, captured before the button's own
  // handler) is the path's last point.
  useEffect(() => { setTrackReady(false); }, [phaseIdx, trialIdx]);

  useEffect(() => {
    trackSamples.current = [];
    trackPointer.current = '';
    const tracked = trackedStep(steps);
    if (!phase || !tracked || phase.name !== tracked.phase || feedback || iti || autopilot || !trackReady) return;
    const area = stageArea.current;
    if (!area) return;
    const t0 = performance.now();
    const at = (x: number, y: number, t: number) => {
      const r = area.getBoundingClientRect();
      if (!r.width || !r.height) return;
      trackSamples.current.push({ t, x: (x - r.left) / r.width, y: (y - r.top) / r.height });
    };
    if (lastPointer.current) at(lastPointer.current.x, lastPointer.current.y, 0);
    const record = (e: PointerEvent) => {
      trackPointer.current = e.pointerType || trackPointer.current;
      at(e.clientX, e.clientY, performance.now() - t0);
    };
    window.addEventListener('pointermove', record, { passive: true });
    window.addEventListener('pointerdown', record, { passive: true, capture: true });
    return () => {
      window.removeEventListener('pointermove', record);
      window.removeEventListener('pointerdown', record, { capture: true });
    };
    // Per phase of each trial; `steps` follows the trial.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseIdx, trialIdx, feedback, iti, autopilot, trackReady]);
  useEffect(() => {
    if (!autopilot || !trial || !phase || iti) return;
    const where = `${stage ? `Block "${stage}"` : 'The first block'}${practice ? ' (practice)' : ''}, phase "${phase.name}"`;
    const look = setTimeout(() => {
      const el = stageArea.current;
      if (!el) return;
      const bad = brokenText(el.innerText ?? '');
      if (bad) noteProblem(`${where} shows "${bad}" on screen — a value that never arrived. Check the references it displays.`);
      if (el.querySelector('[data-display="unknown"]')) {
        noteProblem(`${where} uses a display kind this site cannot draw, so it shows a notice instead of the stimulus.`);
      }
    }, 120);
    return () => clearTimeout(look);
  }, [autopilot, trialIdx, phaseIdx, feedback, iti, trial, phase, stage, practice]);

  useEffect(() => {
    if (!autopilot || !trial || !phase || iti) return;
    // Practice feedback waits for "Next".
    if (feedback && !feedback.message) {
      const next = setTimeout(advance, 150);
      return () => clearTimeout(next);
    }
    if (feedback) return;
    const bound = steps.find(s => s.phase === phase.name);
    if (!phase.awaitsResponse || !bound) return;
    // A script or component answers for itself; the sandbox check tests those. Here they are
    // only moved past, so the rest of the experiment gets checked too.
    const self = !!phase.custom?.responds || !!phase.component;
    const timer = setTimeout(() => {
      const el = stageArea.current;
      if (!self && el && !el.querySelector('button, input, textarea, select, canvas, [role="slider"], [role="button"], [data-response]')) {
        noteProblem(`${stage ? `Block "${stage}"` : 'The first block'}${practice ? ' (practice)' : ''}, phase "${phase.name}" `
          + 'waits for an answer but shows no way to give one — no button, no box to type in.');
      }
      answer(self ? NO_RESPONSE : autopilotAnswer(design, trial, bound));
    }, self ? CHECK_MAX_PHASE_MS : CHECK_ANSWER_AFTER_MS);
    return () => clearTimeout(timer);
    // `answer` is re-created every render; this phase of this trial is what it acts on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autopilot, trialIdx, phaseIdx, feedback, iti]);

  // Keyboard shortcuts, where the definition supplies them. Buttons remain the primary
  // route — students take these on phones, so keys can only ever be an accelerator.
  useEffect(() => {
    const step = steps.find(s => s.phase === phase?.name) ?? (inEarlyWindow ? steps[0] : undefined);
    if (!step || step.kind !== 'choice' || feedback || iti) return;
    const handler = (e: KeyboardEvent) => {
      const pressed = keyName(e);
      const hit = step.options.find(o => o.key && o.key.toLowerCase() === pressed);
      if (!hit) return;
      // Space would otherwise also scroll the page, or "click" whichever button has focus.
      e.preventDefault();
      answer(String(resolve(hit.value, trial?.values ?? {}) ?? hit.value));
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  if (!trial || !phase) return null;

  const step = steps.find(s => s.phase === phase.name) ?? (inEarlyWindow ? steps[0] : undefined);
  // Looked up by name from a fixed map — never a path, never evaluated. A published
  // definition is data from a database, so the worst a wrong value can do is match nothing.
  const PhaseComponent = phase.component ? PHASE_COMPONENT_MAP[phase.component] : undefined;
  // A component collects its own answer, so the declarative controls would be a second way
  // to end the same trial.
  const showResponse = (phase.awaitsResponse || inEarlyWindow) && !feedback && !iti && !phase.component
    && !phase.custom?.responds;
  // Buttons this trial will ask for in a LATER phase, whose space is held now (see the stage
  // below). Only plain buttons: they have no keys or timers of their own, so an invisible copy
  // does nothing. A phase that draws its own screen (a script, a component) is left alone.
  const ghostStep = !showResponse && !feedback && !iti && !phase.component && !phase.custom
    ? (() => {
        const later = steps.find(s => phases.findIndex(p => p.name === s.phase) > phaseIdx);
        return later && later.kind === 'choice' && !later.track ? later : undefined;
      })()
    : undefined;

  // What a custom display (a sandboxed script) says, applied to the trial it belongs to.
  // Everything in `message` has already been type-checked and capped by readSandboxMessage.
  const custom = phase.custom;
  const onSandbox = (message: SandboxMessage) => {
    if (!custom) return;
    // A display-only phase with no duration of its own moves on when the script says so.
    const endsItself = !phase.awaitsResponse && phase.durationMs === undefined;
    switch (message.type) {
      case 'keep':
        sandboxMemory.current = message.memory;
        return;
      case 'record':
        sandboxPayload.current = { ...sandboxPayload.current, ...message.data };
        return;
      case 'error': {
        // Recorded with the trial, so a lecturer reading the results can see it happened,
        // and passed up to /create when this runs inside its preview, which repairs it.
        sandboxPayload.current = { ...sandboxPayload.current, display_error: message.message };
        console.error(`Custom display "${phase.name}" failed:`, message.message);
        // Not from the playthrough check: custom displays are the custom-display check's to
        // report, and a second report of the same crash would start a second repair.
        if (!autopilot && window.parent !== window) {
          window.parent.postMessage(
            { type: SANDBOX_REPORT, problem: 'error', slug: definition.slug, phase: phase.name, practice, message: message.message },
            window.location.origin,
          );
        }
        // A participant must never be stranded on a frame that will not answer: a script
        // that was to answer the trial records no response; one that was to end itself ends.
        if (custom.responds) answer(NO_RESPONSE);
        else if (endsItself) setPhaseIdx(i => i + 1);
        return;
      }
      case 'blank':
        // Ran without an error but put nothing on screen. The phase goes on as designed (a
        // participant cannot tell the difference anyway); the row and the preview record it,
        // because otherwise this failure leaves no trace at all.
        sandboxPayload.current = { ...sandboxPayload.current, display_blank: true };
        console.warn(`Custom display "${phase.name}" showed nothing:`, message.message);
        // Not from the playthrough check: custom displays are the custom-display check's to
        // report, and a second report of the same crash would start a second repair.
        if (!autopilot && window.parent !== window) {
          window.parent.postMessage(
            { type: SANDBOX_REPORT, problem: 'blank', slug: definition.slug, phase: phase.name, practice, message: message.message },
            window.location.origin,
          );
        }
        return;
      case 'done':
        sandboxPayload.current = { ...sandboxPayload.current, ...message.data };
        if (message.correct !== null) reportedCorrect.current = message.correct;
        if (custom.responds) answer(message.response ?? SHOWN);
        else if (!phase.awaitsResponse) setPhaseIdx(i => i + 1);
        return;
      default:
        return;
    }
  };
  // Offered only where the phase is waiting on the script, after a long silence.
  const waitsOnScript = !!custom && (custom.responds || (!phase.awaitsResponse && phase.durationMs === undefined));
  const onStuck = waitsOnScript
    ? () => {
        sandboxPayload.current = { ...sandboxPayload.current, display_stuck: true };
        if (custom?.responds) answer(NO_RESPONSE);
        else setPhaseIdx(i => i + 1);
      }
    : undefined;
  // Between trials: blank, or whatever the definition keeps up. Under a feedback message:
  // the feedback display when there is one, so a stimulus need not linger behind "Missed".
  const shown = iti
    ? design.trial.itiDisplay
    : (feedback?.message && design.trial.feedback?.display) || phase.display;
  const trackedNow = trackedStep(steps);
  const awaitingStart = !!trackedNow && trackedNow.phase === phase.name && !trackReady && !autopilot && !feedback && !iti;
  // A light shown `positioned` and answered with `positioned` buttons is drawn ON the
  // buttons' box: two 400px boxes one above the other put the light at the top of the screen
  // and its button below it, and "press where the light is" became "find the matching
  // button" (Hick's law). Same geometry, so each place lands on its own button.
  const onButtons = !awaitingStart && drawnOnButtons(shown, showResponse ? step : ghostStep);
  const shownLayer = onButtons && shown ? (
    <div data-on-buttons style={{ position: 'absolute', left: 0, right: 0, top: 0, height: '100%', pointerEvents: 'none', zIndex: 1 }}>
      <DisplayView key={`${trialIdx}-${phaseIdx}-${iti ? 'iti' : feedback?.message ? 'feedback' : 'phase'}`}
        node={shown} values={values} />
    </div>
  ) : null;

  return (
    <main style={{ height: '100dvh' }} className="bg-[#0f172a] flex flex-col">
      <div className="flex-shrink-0 h-6">
        <div className="h-1.5 bg-gray-800">
          {/* initial={false}: between two trials that ask nothing the screen is empty for a
              moment, and the bar came back sliding in from FULL width — 70% of the way along
              on trial 2 of 48, in every study list. It now starts where it is. */}
          <motion.div className="h-full bg-purple-500" initial={false}
            animate={{ width: `${timed
              ? (1 - remainingMs / (design.endsAfterMs || 1)) * 100
              : (trialIdx / trials.length) * 100}%` }}
            transition={{ duration: 0.4 }} />
        </div>
      </div>

      {/* min-h-0, or a stimulus taller than the space left grows the column instead of
          being fitted into it — and a centred column that overflows is cut at BOTH ends,
          with the scrollbar the only way to reach either. */}
      <div ref={stageArea} data-stage className="flex-1 min-h-0 flex flex-col items-center justify-center gap-10 px-6">
        {/* A phase the runtime cannot declare — the participant authors the stimulus, or the
            display is a matter of frame timing. It answers the trial itself, so the ordinary
            response controls stay off. An unknown name renders a message rather than nothing:
            a blank screen mid-experiment is the failure a participant cannot report. */}
        {PhaseComponent ? (
          !iti && !feedback && (
            <PhaseComponent
              key={`${trialIdx}-${phase.name}`}
              values={values} language={language} practice={practice}
              onDone={({ response, payload }) => {
                if (payload) componentPayload.current = { ...componentPayload.current, ...payload };
                answer(response ?? SHOWN);
              }} />
          )
        ) : custom && !iti && !feedback?.message ? (
          // Keyed by trial, phase and attempt: every one starts a fresh frame, so no script
          // state leaks between trials except through exp.keep().
          <CustomFrame
            key={`${trialIdx}-${phaseIdx}-${attempt}`}
            script={custom.script}
            interactive={!!custom.responds}
            init={{
              values,
              language,
              practice,
              trialIndex: trial.index,
              seed: trial.seed,
              assetBase: definition.assets?.base ?? '',
              memory: sandboxMemory.current,
              responds: !!custom.responds,
              // A short phase is checked before it ends, or a blank one would never be noticed.
              blankAfterMs: phaseBlankAfter(Number(resolve(phase.durationMs, values))),
            }}
            onMessage={onSandbox}
            onStuck={onStuck} />
        ) : (
          // Keyed by trial and phase: a display that moves starts from its first frame in each
          // phase, and nothing of one trial's dots or stream carries into the next.
          shown && !awaitingStart && !onButtons && <DisplayView key={`${trialIdx}-${phaseIdx}-${iti ? 'iti' : feedback?.message ? 'feedback' : 'phase'}`}
            node={shown} values={values} />
        )}
        {phase.component && !PhaseComponent && (
          <p className="text-amber-400 text-sm">
            This experiment needs a component named &ldquo;{phase.component}&rdquo;, which this
            site does not have.
          </p>
        )}

        {awaitingStart && (
          <div style={{ position: 'relative', width: '100%', height: 400 }}>
            <button data-track-start
              onPointerDown={e => { e.preventDefault(); clock.current = performance.now(); setTrackReady(true); }}
              onClick={e => { if (e.detail === 0) { clock.current = performance.now(); setTrackReady(true); } }}
              style={{ position: 'absolute', ...positionedPlace('bottom'), transform: 'translate(-50%, -50%)' }}
              className="px-8 py-3 rounded-xl bg-purple-500 hover:bg-purple-400 text-white font-bold text-lg touch-manipulation">
              {rtl ? 'התחלה' : 'Start'}
            </button>
          </div>
        )}

        {/* The buttons' place, kept while they are not yet shown. The stage centres what is
            on it, so a sample array, a cue or a fixation cross shown alone sat lower than the
            same thing once the buttons came — change detection compares two arrays that must
            be in the SAME place, and a cue must be where the target will be. An invisible,
            inert copy of the buttons to come keeps every phase of a trial laid out alike. */}
        {ghostStep && (onButtons ? (
          <div className="relative w-full flex flex-col items-center">
            <ResponseSpace key={`${trialIdx}-${ghostStep.phase}`} step={ghostStep} values={values} rtl={rtl} />
            {shownLayer}
          </div>
        ) : (
          <ResponseSpace key={`${trialIdx}-${ghostStep.phase}`} step={ghostStep} values={values} rtl={rtl} />
        ))}

        {showResponse && step && !awaitingStart && (
          // Measured, so a feedback message that takes the controls' place can take their
          // height too — a short "Too early" in their stead moved the boxes above it.
          <div className="relative w-full flex flex-col items-center"
            ref={el => { if (el && el.offsetHeight > 0) responseHeight.current = el.offsetHeight; }}>
          {shownLayer}
          <ResponseView step={step} values={values} rtl={rtl} highlight={retryHint}
            onAnswer={(value, extra) => {
              // An answer control that measures more than its answer — a tower puzzle's moves
              // — adds columns, and may say whether it was right, as a custom display does.
              if (extra?.data) sandboxPayload.current = { ...sandboxPayload.current, ...extra.data };
              if (extra && typeof extra.correct === 'boolean') reportedCorrect.current = extra.correct;
              answer(value);
            }}
            deadlineMs={typedStep(step)
              ? Number(resolve(phase.timeoutMs, values) ?? 0) || undefined
              : undefined} />
          </div>
        )}

        {feedback && feedback.message && (
          <p dir={rtl ? 'rtl' : 'ltr'} style={{ minHeight: responseHeight.current || undefined }}
            className={`flex items-center text-lg font-semibold ${feedback.correct ? 'text-emerald-400' : 'text-red-400'}`}>
            {/* Resolved against the trial, so a message can name what the answer WAS rather
                than only whether it was right. An estimate on a scale has no obvious verdict
                — "correct" for a number within a tolerance tells a participant their guess
                was right when it may have been well off — so the honest feedback there is
                the true value beside their own. */}
            {resolve(rtl ? feedback.message.he : feedback.message.en, values) ?? ''}
          </p>
        )}

        {feedback && !feedback.message && (
          <div className="flex flex-col items-center justify-center gap-4" dir={rtl ? 'rtl' : 'ltr'}
            style={{ minHeight: responseHeight.current || undefined }}>
            <p className={`text-lg font-semibold ${feedback.correct ? 'text-emerald-400' : 'text-red-400'}`}>
              {feedback.correct ? (rtl ? 'נכון' : 'Correct') : (rtl ? 'לא נכון' : 'Incorrect')}
            </p>
            <button onClick={advance}
              className="px-6 py-3 bg-purple-500 hover:bg-purple-400 text-white font-semibold rounded-lg touch-manipulation">
              {rtl ? 'המשך' : 'Next'}
            </button>
          </div>
        )}
      </div>

      <p className="flex-shrink-0 text-center text-xs text-gray-600 pb-4">
        {practice ? (rtl ? 'תרגול · ' : 'Practice · ') : ''}
        {/* A timed block counts down: "trial 7 of 90" would imply a list to get through,
            when the only thing being asked is to keep going until the time is up. */}
        {timed ? `${Math.ceil(remainingMs / 1000)}s` : `${trialIdx + 1} / ${trials.length}`}
      </p>
    </main>
  );
}

// ─── Responses ────────────────────────────────────────────────────────────────

/**
 * The option that would answer this trial correctly, or null when none does.
 *
 * Found by asking the definition's own rule about each option rather than re-deriving the
 * expected value here, so a mapping rule and a matchesFactor rule are both handled by the
 * one piece of code that already knows how they differ.
 */
function correctOption(
  design: TrialDesign,
  trial: Trial,
  step: ResponseStep | undefined,
): string | null {
  if (!step || step.kind !== 'choice') return null;
  for (const opt of step.options) {
    const value = String(resolve(opt.value, trial.values) ?? opt.value);
    if (isCorrect(design, trial, value) === true) return value;
  }
  return null;
}

/**
 * Whether this display is drawn on the answer buttons' box rather than above it: a display
 * placed by `positioned` (alone, or every layer of an overlay) answered with `positioned`
 * buttons. Both use the same 400px box and the same offsets, so a light `at` "top-left"
 * lands on the button `at` "top-left". A 2×2 grid uses closer offsets and keeps its own box.
 */
export function drawnOnButtons(display: Display | undefined, step: ResponseStep | undefined): boolean {
  if (!display || !step || step.kind !== 'choice' || step.layout !== 'positioned') return false;
  const placed = (d: Display) => d.kind === 'positioned' && d.grid !== true;
  if (placed(display)) return true;
  return display.kind === 'overlay' && (display.items ?? []).length > 0 && display.items.every(placed);
}

/**
 * The space the buttons of a later phase will take, held empty.
 *
 * The buttons are drawn once, invisibly, measured before the screen is painted, and swapped
 * for an empty box of the same size — so the layout is the one the response phase will have,
 * and no button exists that a participant (or a script reading the page) could find before
 * it is asked for. Measured again when the screen changes size.
 */
function ResponseSpace({ step, values, rtl }: {
  step: ResponseStep;
  values: Record<string, unknown>;
  rtl: boolean;
}) {
  const probe = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    if (size) return;
    const el = probe.current;
    if (el) setSize({ width: el.offsetWidth, height: el.offsetHeight });
  }, [size]);
  useEffect(() => {
    const again = () => setSize(null);
    window.addEventListener('resize', again);
    return () => window.removeEventListener('resize', again);
  }, []);
  if (size) return <div aria-hidden data-response-space style={{ width: size.width, height: size.height, flexShrink: 0 }} />;
  return (
    <div ref={probe} aria-hidden inert style={{ visibility: 'hidden', pointerEvents: 'none' }}>
      <ResponseView step={step} values={values} rtl={rtl} onAnswer={() => {}} />
    </div>
  );
}

function ResponseView({ step, values, rtl, onAnswer, highlight, deadlineMs }: {
  step: ResponseStep;
  values: Record<string, unknown>;
  rtl: boolean;
  onAnswer: (value: string, extra?: AnswerExtra) => void;
  /** Marks the correct option while practice waits for it to be pressed. */
  highlight?: string | null;
  /** For a typed answer: submit whatever has been entered after this long. */
  deadlineMs?: number;
}) {
  // Never row-reverse: an ancestor dir="rtl" cancels it and you get the opposite order.
  const dir = { flexDirection: 'row' as const, direction: rtl ? ('rtl' as const) : ('ltr' as const) };

  // Answered on pointer DOWN, as every hand-built experiment on this site is: a click fires on
  // release, which adds the length of the tap to every reaction time taken on a phone. A
  // keyboard "click" (Enter on a focused button, detail 0) still answers; the click that
  // follows a pointer press does not, so one tap can never count twice — even when the next
  // response step reuses the same button element.
  const press = (act: () => void) => ({
    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); act(); },
    onClick: (e: React.MouseEvent) => { if (e.detail === 0) act(); },
  });

  // A questionnaire's alternatives belong to the question, not to the task, so they can come
  // from the trial's own data. Falls back to the declared list, which is what every
  // experiment before this used.
  const options = (() => {
    if (step.kind !== 'choice' && step.kind !== 'multiSelect') return [];
    if (step.optionsFrom) {
      const list = lookup(step.optionsFrom.replace(/^\{|\}$/g, ''), values);
      if (Array.isArray(list) && list.length) return list as typeof step.options;
    }
    return step.options ?? [];
  })();

  if (step.kind === 'towers') {
    return <TowersInput step={step} values={values} rtl={rtl} onAnswer={onAnswer} />;
  }

  if (step.kind === 'reading') {
    return <ReadingInput step={step} values={values} rtl={rtl} onAnswer={onAnswer} />;
  }

  if (step.kind === 'multiSelect') {
    return <MultiSelectInput options={options} rtl={rtl} values={values} onAnswer={onAnswer} />;
  }

  if (step.kind === 'choice' && step.layout === 'positioned') {
    // The button's PLACE is the answer. Laid out with the same geometry as a `positioned`
    // display (400px tall, ±180px from centre) so a button sits exactly where the stimulus
    // it answers for appeared — if the two drifted apart the task would quietly become
    // harder for every participant.
    return (
      <div style={{ position: 'relative', width: '100%', height: 400 }}>
        {options.map((opt, i) => {
          const style: React.CSSProperties = {
            position: 'absolute',
            ...positionedPlace(resolve(opt.at, values)),
            transform: 'translate(-50%, -50%)',
          };
          const value = String(resolve(opt.value, values) ?? opt.value);
          const marked = highlight != null && highlight === value;
          const label = String(resolve(rtl && opt.labelHe ? opt.labelHe : opt.label, values) ?? '');
          return (
            <button key={i} {...press(() => onAnswer(value))} style={style}
              aria-label={label}
              // Centred as a FLEX box: the dot inside is an SVG with display:block, and a
              // block element sits at the left of its container however the text around it
              // is aligned. In serial reaction time that put every dot off-centre in its
              // square, which is the one thing a participant is aiming at.
              className={`w-20 h-20 rounded-lg border-2 touch-manipulation transition-colors
                          flex items-center justify-center
                          active:scale-95 ${marked
                            ? 'border-emerald-400 bg-emerald-400/20'
                            : 'border-gray-500 bg-gray-100 hover:border-purple-400'}`}>
              {/* With no picture the label is the button's face. Showing only `display` left
                  arrow buttons as blank white squares, nothing to tell one from another. */}
              {opt.display
                ? <DisplayView node={opt.display} values={values} />
                : <span className="text-3xl font-semibold text-gray-900 leading-none select-none"
                    // A symbol font first, and text presentation: otherwise Windows draws the
                    // diagonal arrows as blue emoji beside plain straight ones.
                    style={{ fontFamily: '"Segoe UI Symbol", "DejaVu Sans", "Noto Sans Symbols 2", system-ui, sans-serif', fontVariantEmoji: 'text' } as React.CSSProperties}>
                    {label}
                  </span>}
            </button>
          );
        })}
      </div>
    );
  }

  if (step.kind === 'choice') {
    const wide = step.layout === 'column';
    // BUTTONS THAT MEAN A SIDE ARE ON THAT SIDE. In reading order a Hebrew run put "Left"
    // on the right and "Right" on the left — wrong for every task answered by side (task
    // switching, SNARC, Simon, flanker). A pair valued left/right, or the "sides" layout,
    // is laid out left to right in every language, "left" first; "sides" also pushes the
    // two to the screen's edges, as two hands on two keys would be.
    const valueOf = (o: typeof options[number]) => String(resolve(o.value, values) ?? o.value).toLowerCase();
    const sided = options.length === 2 && options.some(o => valueOf(o) === 'left') && options.some(o => valueOf(o) === 'right');
    const spatial = step.layout === 'sides' || sided;
    const ordered = sided ? [...options].sort((a, b) => (valueOf(a) === 'left' ? -1 : valueOf(b) === 'left' ? 1 : 0)) : options;
    return (
      <div className={wide ? 'flex flex-col gap-3 w-full max-w-md'
        : step.layout === 'sides' ? 'flex gap-6 justify-between w-full max-w-md' : 'flex gap-6 flex-wrap justify-center'}
        style={wide ? undefined : spatial ? { flexDirection: 'row', direction: 'ltr' } : dir}>
        {ordered.map((opt, i) => {
          const label = String(resolve(rtl && opt.labelHe ? opt.labelHe : opt.label, values) ?? '');
          const value = String(resolve(opt.value, values) ?? opt.value);
          // Marked, not disabled: the participant still has to press it themselves, which is
          // the point of practice that teaches the mapping.
          const marked = highlight != null && highlight === value;
          return (
            <button key={i} {...press(() => onAnswer(value))}
              // Same reason as the positioned buttons: a shape inside one is a block-level
              // SVG, which does not centre itself just because the text would.
              className={`min-w-20 min-h-20 px-6 py-4 rounded-2xl border-2 text-gray-200 text-lg
                         flex flex-col items-center justify-center
                         transition-colors touch-manipulation ${marked
                           ? 'border-emerald-400 bg-emerald-400/10'
                           : 'border-gray-700 hover:border-purple-400'}`}>
              {opt.display ? <DisplayView node={opt.display} values={values} /> : label}
              {opt.key && <span className="block text-xs text-gray-600 mt-1">{opt.key.toUpperCase()}</span>}
            </button>
          );
        })}
      </div>
    );
  }

  if (step.kind === 'rating') {
    const scale = Array.from({ length: step.max - step.min + 1 }, (_, i) => step.min + i);
    return (
      <div className="flex flex-col items-center gap-3">
        <div className="flex gap-3" style={dir}>
          {scale.map(n => (
            <button key={n} onClick={() => onAnswer(String(n))}
              className="w-14 h-14 rounded-xl border-2 border-gray-700 hover:border-purple-400 text-gray-200 touch-manipulation">
              {n}
            </button>
          ))}
        </div>
        {(step.minLabel || step.maxLabel) && (
          <div className="flex justify-between w-full text-xs text-gray-500" style={dir}>
            <span>{scaleLabel(step.minLabel, step.minLabelHe, rtl, values)}</span>
            <span>{scaleLabel(step.maxLabel, step.maxLabelHe, rtl, values)}</span>
          </div>
        )}
      </div>
    );
  }

  if (step.kind === 'drawing') {
    return <DrawingInput step={step} rtl={rtl} onAnswer={onAnswer} />;
  }

  if (step.kind === 'slider') {
    return <SliderInput step={step} rtl={rtl} values={values} onAnswer={onAnswer} />;
  }

  if (step.kind === 'number' || step.kind === 'text') {
    return <FreeInput step={step} rtl={rtl} values={values} onAnswer={onAnswer} deadlineMs={deadlineMs} />;
  }

  // Named rather than left as a fall-through: "none" now shares this union, and a
  // fall-through would have shown a word-list box to a trial that asks nothing.
  if (step.kind === 'wordList') {
    return <WordListInput rtl={rtl} onAnswer={onAnswer} max={step.maxWords} deadlineMs={deadlineMs} />;
  }

  if (step.kind === 'location') {
    return <LocationInput step={step} values={values} rtl={rtl} onAnswer={onAnswer} />;
  }

  if (step.kind === 'ordered') {
    return <OrderedInput step={step} values={values} rtl={rtl} onAnswer={onAnswer} />;
  }

  return null;
}

/**
 * A square to tap WHERE. The answer is the point, "x,y" from 0 to 1, top-left at 0,0 —
 * measured on the square itself, so a phone and a laptop give the same numbers for the same
 * place. Answered on pointer down, like every other control here.
 */
function LocationInput({ step, values, rtl, onAnswer }: {
  step: Extract<ResponseStep, { kind: 'location' }>;
  values: Record<string, unknown>;
  rtl: boolean;
  onAnswer: (value: string) => void;
}) {
  const [mark, setMark] = useState<{ x: number; y: number } | null>(null);
  const size = step.size ?? 320;
  return (
    <div className="flex flex-col items-center gap-2">
      <div data-response="location" role="button" aria-label={rtl ? 'הקישו במקום' : 'Tap the place'}
        onPointerDown={e => {
          e.preventDefault();
          const box = e.currentTarget.getBoundingClientRect();
          const x = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
          const y = Math.min(1, Math.max(0, (e.clientY - box.top) / box.height));
          setMark({ x, y });
          onAnswer(`${x.toFixed(3)},${y.toFixed(3)}`);
        }}
        style={{
          position: 'relative', width: squareSide(size), aspectRatio: '1 / 1', boxSizing: 'border-box',
          // frame: false keeps the same box (so the same 0–1 scale) with no edge to measure against —
          // a frame round a line to bisect is a ruler for its middle.
          border: step.frame === false ? '2px solid transparent' : '2px solid #64748b', borderRadius: 8, touchAction: 'none', cursor: 'crosshair',
          display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
        }}>
        {step.display && <DisplayView node={step.display} values={values} />}
        {mark && (
          <div aria-hidden style={{
            position: 'absolute', left: `${mark.x * 100}%`, top: `${mark.y * 100}%`,
            width: 18, height: 18, marginLeft: -9, marginTop: -9, borderRadius: '50%',
            border: '3px solid #a78bfa',
          }} />
        )}
      </div>
      <p className="text-xs text-gray-500" dir={rtl ? 'rtl' : 'ltr'}>{rtl ? 'הקישו במקום' : 'Tap the place'}</p>
    </div>
  );
}

/**
 * Buttons tapped in order. Each tap is shown — the button lights and the count goes up —
 * and the answer goes in by itself after the last one. Clear starts again, because one
 * slip on a phone should not cost a whole Corsi trial.
 */
function OrderedInput({ step, values, rtl, onAnswer }: {
  step: Extract<ResponseStep, { kind: 'ordered' }>;
  values: Record<string, unknown>;
  rtl: boolean;
  onAnswer: (value: string) => void;
}) {
  const [taps, setTaps] = useState<string[]>([]);
  const [lit, setLit] = useState<number | null>(null);
  const length = Math.max(1, Number(resolve(step.length, values) ?? 1) || 1);
  const tap = (value: string, i: number) => {
    const next = [...taps, value];
    setLit(i);
    setTimeout(() => setLit(current => (current === i ? null : current)), 180);
    if (next.length >= length) { setTaps([]); onAnswer(next.join(',')); return; }
    setTaps(next);
  };
  const face = (opt: Extract<ResponseStep, { kind: 'ordered' }>['options'][number]) => {
    const label = String(resolve(rtl && opt.labelHe ? opt.labelHe : opt.label, values) ?? '');
    return opt.display ? <DisplayView node={opt.display} values={values} /> : label;
  };
  const buttonClass = (i: number) => `w-20 h-20 rounded-lg border-2 touch-manipulation flex items-center justify-center text-2xl font-semibold transition-colors ${
    lit === i ? 'border-purple-400 bg-purple-400 text-white' : 'border-gray-500 bg-gray-100 text-gray-900'}`;
  const press = (value: string, i: number) => ({
    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); tap(value, i); },
    onClick: (e: React.MouseEvent) => { if (e.detail === 0) tap(value, i); },
  });

  return (
    <div className="flex flex-col items-center gap-3 w-full" data-response="ordered">
      {step.layout === 'positioned' ? (
        <div style={{ position: 'relative', width: '100%', height: 400 }}>
          {step.options.map((opt, i) => (
            <button key={i} {...press(String(opt.value), i)} className={buttonClass(i)} aria-label={String(opt.label)}
              style={{ position: 'absolute', ...positionedPlace(resolve(opt.at, values)), transform: 'translate(-50%, -50%)' }}>
              {face(opt)}
            </button>
          ))}
        </div>
      ) : (
        <div className="flex gap-3 flex-wrap justify-center" style={{ direction: 'ltr', maxWidth: 'min(92vw, 520px)' }}>
          {step.options.map((opt, i) => (
            <button key={i} {...press(String(opt.value), i)} className={buttonClass(i)} aria-label={String(opt.label)}>
              {face(opt)}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center gap-4 text-sm text-gray-400" dir={rtl ? 'rtl' : 'ltr'}>
        <span>{taps.length} / {length}</span>
        {taps.length > 0 && (
          <button onClick={() => setTaps([])} className="px-3 py-1 rounded-lg border border-gray-600 text-gray-300">
            {rtl ? 'ניקוי' : 'Clear'}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Counts down to a deadline, and fires once when it arrives.
 *
 * Returns the seconds left so a timed answer can show them, as every hand-built experiment
 * with a deadline does — a recall box with a silent ninety-second limit would cut people off
 * with no warning.
 */
function useDeadline(deadlineMs: number | undefined, onElapsed: () => void): number | null {
  // Through a ref: the callback closes over what has been typed, so it changes on every
  // keystroke, and depending on it would restart the countdown with each letter.
  const fire = useRef(onElapsed);
  fire.current = onElapsed;
  const [left, setLeft] = useState<number | null>(deadlineMs ?? null);

  useEffect(() => {
    if (!deadlineMs) return;
    const startedAt = performance.now();
    let done = false;
    const tick = setInterval(() => {
      const remaining = deadlineMs - (performance.now() - startedAt);
      setLeft(Math.max(0, remaining));
      if (remaining <= 0 && !done) {
        done = true;
        clearInterval(tick);
        fire.current();
      }
    }, 200);
    return () => clearInterval(tick);
  }, [deadlineMs]);

  return deadlineMs ? left : null;
}

/** The seconds remaining, shown above a timed answer. */
function Countdown({ ms }: { ms: number | null }) {
  if (ms === null) return null;
  return <p className="text-2xl font-bold text-purple-400 text-center">{Math.ceil(ms / 1000)}s</p>;
}

/**
 * A drawing, captured as an image.
 *
 * Ported from app/creativity/experiment/page.tsx. The guide is drawn INTO the canvas rather
 * than behind it, so what is stored is what the participant saw — a rated drawing that is
 * missing the circle it was drawn on is not the same drawing.
 *
 * Pointer events rather than mouse and touch separately: one code path, and it works with a
 * stylus, which is what a tablet user will reach for.
 */
function DrawingInput({ step, rtl, onAnswer }: {
  step: Extract<ResponseSpec, { kind: 'drawing' }>;
  rtl: boolean;
  onAnswer: (v: string) => void;
}) {
  const width = step.width ?? 300;
  const height = step.height ?? 300;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  const [touched, setTouched] = useState(false);

  const reset = useCallback(() => {
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(0, 0, width, height);
    if ((step.guide ?? 'none') === 'circle') {
      ctx.beginPath();
      ctx.arc(width / 2, height / 2, Math.min(width, height) / 2 - 4, 0, Math.PI * 2);
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    setTouched(false);
  }, [width, height, step.guide]);

  useEffect(() => { reset(); }, [reset]);

  const at = (e: React.PointerEvent) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (canvas.width / rect.width),
      y: (e.clientY - rect.top) * (canvas.height / rect.height),
    };
  };

  return (
    <div className="flex flex-col items-center gap-3" dir={rtl ? 'rtl' : 'ltr'}>
      <canvas
        ref={canvasRef} width={width} height={height}
        className="rounded-xl border border-gray-700 touch-none cursor-crosshair"
        onPointerDown={e => { e.preventDefault(); drawing.current = true; last.current = at(e); }}
        onPointerMove={e => {
          if (!drawing.current || !last.current) return;
          const ctx = canvasRef.current?.getContext('2d');
          if (!ctx) return;
          const now = at(e);
          ctx.beginPath();
          ctx.moveTo(last.current.x, last.current.y);
          ctx.lineTo(now.x, now.y);
          ctx.strokeStyle = '#e2e8f0';
          ctx.lineWidth = 3;
          ctx.lineCap = 'round';
          ctx.stroke();
          last.current = now;
          setTouched(true);
        }}
        onPointerUp={() => { drawing.current = false; last.current = null; }}
        onPointerLeave={() => { drawing.current = false; last.current = null; }}
      />
      <div className="flex gap-3">
        <button onClick={reset}
          className="px-4 py-2 rounded-lg border border-gray-700 text-gray-400 text-sm touch-manipulation">
          {rtl ? 'ניקוי' : 'Clear'}
        </button>
        <button
          onClick={() => onAnswer(canvasRef.current?.toDataURL('image/png') ?? '')}
          disabled={!touched}
          className={`px-6 py-2 rounded-lg font-semibold touch-manipulation ${touched
            ? 'bg-purple-500 hover:bg-purple-400 text-white'
            : 'bg-gray-700 text-gray-500 cursor-not-allowed'}`}>
          {rtl ? 'סיום' : 'Done'}
        </button>
      </div>
    </div>
  );
}

/**
 * A dragged scale whose preview is drawn from the current position.
 *
 * Keyed to the trial by the caller, so the slider resets between trials — a slider left
 * where the last answer put it is a starting point that carries information about the
 * previous stimulus, which is exactly the kind of leak that turns into a serial dependency
 * in the data.
 */
function SliderInput({ step, rtl, values, onAnswer }: {
  step: Extract<ResponseSpec, { kind: 'slider' }>;
  rtl: boolean;
  values: Record<string, unknown>;
  onAnswer: (v: string) => void;
}) {
  const num = (bound: unknown, fallback: number) => {
    const resolved = Number(resolve(bound as never, values));
    return Number.isFinite(resolved) ? resolved : fallback;
  };
  const min = num(step.min, 0);
  const max = num(step.max, 100);
  const start = step.startAt === undefined ? Math.round((min + max) / 2) : num(step.startAt, min);
  const [value, setValue] = useState(start);

  return (
    <div className="flex flex-col items-center gap-5 w-full max-w-md" dir={rtl ? 'rtl' : 'ltr'}>
      {/* Drawn from where the slider is now, so the answer is a match rather than a
          translation of a remembered size into a number. */}
      {step.preview && (
        <div className="flex items-center justify-center" style={{ minHeight: 190 }}>
          <DisplayView node={step.preview} values={{ ...values, value }} />
        </div>
      )}
      {/* A slider that draws something runs the way the drawing does: left to right, like a
          line growing from its left end. Inherited from a Hebrew run, the track ran right to
          left, so dragging right made the matched line SHORTER. A plain rating scale keeps
          the run's direction. */}
      <div className="w-full flex flex-col gap-1" dir={step.preview ? 'ltr' : undefined}>
        <input
          type="range"
          min={min} max={max} step={num(step.step, 1)} value={value}
          onChange={e => setValue(Number(e.target.value))}
          className="w-full h-3 rounded-full appearance-none bg-gray-700 accent-purple-400 cursor-pointer touch-manipulation"
        />
        {(step.minLabel || step.maxLabel) && (
          <div className="flex justify-between w-full text-xs text-gray-500">
            <span>{step.minLabel}</span><span>{step.maxLabel}</span>
          </div>
        )}
      </div>
      <button onClick={() => onAnswer(String(value))}
        className="px-10 py-4 bg-purple-500 hover:bg-purple-400 text-white font-bold rounded-xl text-lg touch-manipulation">
        {step.submitLabel ? (rtl ? step.submitLabel.he : step.submitLabel.en) : (rtl ? 'אישור' : 'Confirm')}
      </button>
    </div>
  );
}

/**
 * More than one answer allowed, confirmed with a button.
 *
 * Wason's card task is why: "which cards must you turn over" has a set as its answer, and
 * offering it one card at a time would turn a reasoning problem into four separate ones.
 * Recorded as the chosen values joined by commas IN THE ORDER THE OPTIONS WERE OFFERED, so
 * two people who picked the same cards produce the same string and a chart can group them.
 */
function MultiSelectInput({ options, rtl, values, onAnswer }: {
  options: { value: string; label: string; labelHe?: string }[];
  rtl: boolean;
  values: Record<string, unknown>;
  onAnswer: (v: string) => void;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const valueOf = (opt: { value: string }) => String(resolve(opt.value, values) ?? opt.value);
  const labelOf = (opt: { label: string; labelHe?: string }) =>
    String(resolve(rtl && opt.labelHe ? opt.labelHe : opt.label, values) ?? '');
  // Short labels are CARDS, side by side: Wason's E, K, 4, 7 are four cards on a table, and
  // as four full-width rows they read as a list of statements. Long ones stay rows.
  const cards = options.length >= 2 && options.length <= 8 && options.every(opt => labelOf(opt).length <= 12);
  const toggle = (value: string) => setChosen(prev =>
    prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value]);

  return (
    <div className="flex flex-col gap-3 w-full max-w-md" dir={rtl ? 'rtl' : 'ltr'}>
      {cards ? (
        <div data-cards className="grid gap-3"
          style={{ gridTemplateColumns: `repeat(${Math.min(options.length, 4)}, minmax(0, 1fr))` }}>
          {options.map((opt, i) => {
            const value = valueOf(opt);
            const picked = chosen.includes(value);
            return (
              <button key={i} onClick={() => toggle(value)} aria-pressed={picked}
                className={`relative min-h-24 px-2 py-4 rounded-xl border-2 flex items-center justify-center text-center
                            text-xl font-semibold touch-manipulation transition-colors break-words ${picked
                  ? 'border-purple-400 bg-purple-400/15 text-gray-100'
                  : 'border-gray-600 bg-gray-800/60 text-gray-200 hover:border-purple-400'}`}>
                <span className="absolute top-1 end-2 text-base text-purple-300">{picked ? '✓' : ''}</span>
                {labelOf(opt)}
              </button>
            );
          })}
        </div>
      ) : options.map((opt, i) => {
        const value = valueOf(opt);
        const picked = chosen.includes(value);
        return (
          <button key={i} onClick={() => toggle(value)} aria-pressed={picked}
            className={`px-5 py-3 rounded-xl border-2 text-start text-lg touch-manipulation transition-colors ${picked
              ? 'border-purple-400 bg-purple-400/10 text-gray-100'
              : 'border-gray-700 text-gray-300 hover:border-purple-400'}`}>
            <span className="inline-block w-5">{picked ? '✓' : ''}</span>
            {labelOf(opt)}
          </button>
        );
      })}
      <button
        onClick={() => onAnswer(options.map(valueOf).filter(v => chosen.includes(v)).join(','))}
        disabled={chosen.length === 0}
        className={`mt-2 py-3 rounded-xl font-bold touch-manipulation ${chosen.length
          ? 'bg-purple-500 hover:bg-purple-400 text-white'
          : 'bg-gray-700 text-gray-500 cursor-not-allowed'}`}>
        {rtl ? 'אישור' : 'Confirm'}
      </button>
    </div>
  );
}

function FreeInput({ step, rtl, values, onAnswer, deadlineMs }: {
  step: Extract<ResponseSpec, { kind: 'number' } | { kind: 'text' }>;
  rtl: boolean;
  values: Record<string, unknown>;
  onAnswer: (v: string) => void;
  deadlineMs?: number;
}) {
  const [value, setValue] = useState('');
  // Whatever has been typed when the time runs out is the answer — an empty one if nothing
  // was typed, which is still a real observation.
  const left = useDeadline(deadlineMs, () => onAnswer(value.trim()));
  if (deadlineMs) {
    return (
      <div className="w-full max-w-md flex flex-col gap-3">
        <Countdown ms={left} />
        <FreeInputForm step={step} rtl={rtl} values={values} value={value} setValue={setValue} onAnswer={onAnswer} />
      </div>
    );
  }
  return <FreeInputForm step={step} rtl={rtl} values={values} value={value} setValue={setValue} onAnswer={onAnswer} />;
}

function FreeInputForm({ step, rtl, values, value, setValue, onAnswer }: {
  step: Extract<ResponseSpec, { kind: 'number' } | { kind: 'text' }>;
  rtl: boolean;
  values: Record<string, unknown>;
  value: string;
  setValue: (v: string) => void;
  onAnswer: (v: string) => void;
}) {
  return (
    <form onSubmit={e => { e.preventDefault(); if (value.trim()) onAnswer(value.trim()); }}
      className="flex gap-3 w-full max-w-md" dir={rtl ? 'rtl' : 'ltr'}>
      <input
        type={step.kind === 'number' ? 'number' : 'text'}
        // Typed text runs the way it is written: English recall on a Hebrew run sat in a
        // right-to-left box. A number keeps the form's direction.
        dir={step.kind === 'number' ? undefined : 'auto'}
        value={value} autoFocus
        onChange={e => setValue(e.target.value)}
        placeholder={step.kind === 'text' ? (rtl && step.placeholderHe ? step.placeholderHe : step.placeholder) : undefined}
        className="flex-1 px-4 py-3 bg-gray-800 border border-gray-600 rounded-lg text-gray-200 outline-none focus:border-purple-400"
      />
      {/* The unit belongs to the question — millions, %, agorot — and without it an
          estimate is ambiguous by exactly the factor the question is about. */}
      {step.kind === 'number' && (step.unit || step.unitHe) && (
        <span className="self-center text-gray-400 text-sm whitespace-nowrap">
          {scaleLabel(step.unit, step.unitHe, rtl, values)}
        </span>
      )}
      <button type="submit" className="px-6 py-3 bg-purple-500 hover:bg-purple-400 text-white font-semibold rounded-lg touch-manipulation">
        {rtl ? 'שלח' : 'Submit'}
      </button>
    </form>
  );
}

function WordListInput({ rtl, onAnswer, max, deadlineMs }: {
  rtl: boolean;
  onAnswer: (v: string) => void;
  max?: number;
  deadlineMs?: number;
}) {
  const [words, setWords] = useState<string[]>([]);
  const [current, setCurrent] = useState('');

  // The half-typed word counts too. The hand-built experiments take a whole textarea at the
  // deadline, so a word someone was in the middle of writing is part of their recall; losing
  // it here would score them as having forgotten it.
  const submit = () => onAnswer([...words, current.trim()].filter(Boolean).join(','));
  const left = useDeadline(deadlineMs, submit);

  return (
    <div className="w-full max-w-md flex flex-col gap-3" dir={rtl ? 'rtl' : 'ltr'}>
      <Countdown ms={left} />
      <form onSubmit={e => {
        e.preventDefault();
        if (!current.trim()) return;
        setWords(w => [...w, current.trim()]);
        setCurrent('');
      }} className="flex gap-3">
        <input value={current} dir="auto" autoFocus onChange={e => setCurrent(e.target.value)}
          className="flex-1 px-4 py-3 bg-gray-800 border border-gray-600 rounded-lg text-gray-200 outline-none focus:border-purple-400" />
        <button type="submit" className="px-4 py-3 bg-gray-800 border border-gray-600 text-gray-300 rounded-lg touch-manipulation">+</button>
      </form>
      <div className="flex flex-wrap gap-2">
        {words.map((w, i) => <span key={i} className="px-3 py-1 rounded-full bg-gray-800 text-gray-300 text-sm">{w}</span>)}
      </div>
      <button onClick={submit} disabled={max !== undefined && words.length > max}
        className="px-6 py-3 bg-purple-500 hover:bg-purple-400 text-white font-semibold rounded-lg touch-manipulation">
        {rtl ? 'סיימתי' : 'Done'}
      </button>
    </div>
  );
}
