// The playthrough check: a definition taken by a robot participant before anyone sees it.
//
// /create opens /run/<slug>?check=1 in a hidden frame after every build and every change.
// The run page then takes the experiment itself — a practice trial and two real trials of
// every block, answering the way a participant would — and reports what went wrong. That is
// what turns "it validated" into "it runs": a question with no way to answer it, "undefined"
// on screen, a block that crashes or never ends, are all invisible to a validator and all
// obvious to anyone who actually takes the experiment.
//
// Nothing is saved during a check, and long phases are shortened so the whole thing takes
// seconds. The timings being shortened does not hide anything the check looks for: it is
// about whether each screen works, not how long it stays up.

import type { ResponseStep, TrialDesign } from './schema';
import type { Trial } from './trials';
import { isCorrect, resolve } from './trials';

/** The message the check frame sends /create when it has finished. */
export const PLAYTHROUGH_REPORT = 'cognitives-playthrough';

export interface PlaythroughReport {
  type: typeof PLAYTHROUGH_REPORT;
  slug: string;
  ok: boolean;
  problems: string[];
  blocks: number;
  trials: number;
}

/** Trials taken per block during a check — enough to meet every phase, few enough to be quick. */
export const CHECK_TRIALS = 2;
export const CHECK_PRACTICE_TRIALS = 1;
/** The longest any one phase, gap or timed block is allowed to run during a check. */
export const CHECK_MAX_PHASE_MS = 1500;
export const CHECK_MAX_BLOCK_MS = 3000;
/** How long the robot waits on a response screen before answering — long enough to look at it. */
export const CHECK_ANSWER_AFTER_MS = 250;

const problems: string[] = [];
let trialsTaken = 0;

/** True when this run is the check, not a participant. */
export function isCheckRun(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('check') === '1';
  } catch {
    return false;
  }
}

export function noteProblem(message: string) {
  const line = message.slice(0, 600);
  if (!problems.includes(line)) problems.push(line);
}

export function noteTrial() {
  trialsTaken++;
}

export function checkSummary() {
  return { problems: [...problems], trials: trialsTaken };
}

/**
 * Text that means a value never arrived. Checked on what is actually on screen, so it
 * catches the cases a dry run cannot see — a label built from an outcome, a feedback line.
 */
export function brokenText(text: string): string | null {
  // Not literal braces: a logic task may well show "{A, B}", and a false alarm here would
  // send a working experiment back to be "fixed".
  const m = text.match(/\bundefined\b|\bNaN\b|\[object Object\]/);
  return m ? m[0] : null;
}

/**
 * What the robot answers on a response screen: the right answer where the definition can
 * say what it is (so a practice that waits for a correct answer moves on), and otherwise
 * something any participant could have given.
 */
export function autopilotAnswer(design: TrialDesign, trial: Trial, step: ResponseStep): string {
  const values = trial.values;
  switch (step.kind) {
    case 'choice': {
      const options = step.options.map(o => String(resolve(o.value, values) ?? o.value));
      return options.find(v => isCorrect(design, trial, v) === true) ?? options[0] ?? 'none';
    }
    case 'multiSelect': {
      const first = step.options[0];
      return first ? String(resolve(first.value, values) ?? first.value) : '';
    }
    case 'rating': {
      const s = step as { min?: number; max?: number };
      return String(Math.round(((s.min ?? 1) + (s.max ?? 7)) / 2));
    }
    case 'slider': {
      const s = step as { min?: unknown; max?: unknown };
      const min = Number(resolve(s.min as number, values) ?? 0);
      const max = Number(resolve(s.max as number, values) ?? 100);
      return String(Math.round((min + max) / 2));
    }
    case 'number':
      return '1';
    case 'text': {
      const rule = design.trial.correct as { kind?: string; factor?: string };
      if (rule?.kind === 'textMatch' && rule.factor) {
        const target = resolve(`{${rule.factor}}` as `{${string}}`, values);
        if (target !== undefined && target !== null && String(target).trim()) return String(target);
      }
      return 'test';
    }
    case 'wordList':
      return 'test,check';
    case 'reading':
      return 'read';
    case 'towers':
      // A puzzle is the participant's to solve; the robot only moves past it.
      return 'unsolved';
    case 'drawing':
      return 'data:image/png;base64,';
    case 'location': {
      const rule = design.trial.correct as { kind?: string; factor?: string };
      if (rule?.kind === 'near' && rule.factor) {
        const t = resolve(`{${rule.factor}}` as `{${string}}`, values) as unknown;
        if (t && typeof t === 'object' && 'x' in (t as object)) return `${(t as { x: number }).x},${(t as { y: number }).y}`;
        if (typeof t === 'string') return t;
      }
      return '0.5,0.5';
    }
    case 'ordered': {
      const rule = design.trial.correct as { kind?: string; factor?: string };
      if (rule?.kind === 'matchesFactor' && rule.factor) {
        const t = resolve(`{${rule.factor}}` as `{${string}}`, values);
        if (t !== undefined && t !== null) return String(t);
      }
      const n = Number(resolve(step.length, values) ?? 1) || 1;
      return step.options.slice(0, n).map(o => String(o.value)).join(',');
    }
    default:
      return 'none';
  }
}
