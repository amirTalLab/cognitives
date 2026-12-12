// A dry run: every block of a definition built for several simulated participants, and every
// trial looked at the way a participant would meet it.
//
// The validator reads the definition as written. That catches a reference to a factor that
// does not exist, but not one that exists and comes out EMPTY on some trials — a pool item
// without the field, a derived factor whose mapping misses a combination, a between-subject
// item that lacks what the display reads. Those trials run, show "" or "undefined", and the
// data looks like a participant who did badly. The same goes for an answer that can never be
// scored right: a choice whose correct value is 135 while the buttons say "135°".
//
// None of this needs a browser or a model call, so it runs inside validate(), and every path
// that validates — the website's build and repair loop, a refine, exp:check, publish — gets it
// for free. Each finding names one trial so the cause can be seen, and is reported once.

import type { CorrectRule, Display, ExperimentDefinition, ResponseSpec, ResponseStep, TrialDesign } from './schema';
import type { Trial } from './trials';
import { buildTrials, correctRuleFor, lookup, planStages, resolve, seededRandom } from './trials';
import { towerProblem } from './towers';

export interface DryRunIssue {
  severity: 'error' | 'warning';
  message: string;
}

/** Names that exist only while a trial runs or something is drawn, so cannot be checked here. */
const INTERNAL = new Set(['__seed', '__assetBase', '__language', '__reportedCorrect']);

const WHOLE = /^\{([^}]+)\}$/;
const EMBEDDED = /\{([^}]+)\}/g;

/** How many simulated participants. Enough to meet every between-subject item of a small pool. */
const PARTICIPANTS = 6;

export function dryRun(def: ExperimentDefinition): DryRunIssue[] {
  const found = new Map<string, DryRunIssue>();
  const add = (severity: 'error' | 'warning', key: string, message: string) => {
    if (!found.has(key)) found.set(key, { severity, message });
  };

  // A definition the shape checks already refused cannot be planned meaningfully.
  if (!def || !Array.isArray(def.factors) || !def.trial || !Array.isArray(def.trial.phases)) return [];

  const participants = Math.min(24, Math.max(PARTICIPANTS, (def.assign ? (def.pools?.[def.assign.pool]?.length ?? 0) : 0) * 3));
  for (let p = 0; p < participants; p++) {
    let plan;
    try {
      plan = planStages(def, seededRandom(1000 + p));
    } catch (error) {
      add('error', 'plan', `The run could not be planned: ${message(error)}`);
      break;
    }
    for (const block of plan) {
      for (const practice of [false, true]) {
        if (practice && !block.design.practice) continue;
        let trials: Trial[];
        try {
          trials = buildTrials(block.design, { practice, context: block.context, rng: seededRandom(2000 + p) });
        } catch (error) {
          add('error', `build:${block.stage}`, `Block "${block.stage}" cannot build its trials: ${message(error)}`);
          continue;
        }
        if (trials.length === 0 && !practice) {
          add('error', `empty:${block.stage}`, `Block "${block.stage}" builds no trials at all, so it would be skipped. Check its factors and pools.`);
        }
        for (const trial of trials) checkTrial(block.design, block.stage, trial, practice, add);
      }
    }
  }
  return [...found.values()];
}

type Add = (severity: 'error' | 'warning', key: string, message: string) => void;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A short, readable description of one trial, for a message that points at it. */
function describe(trial: Trial): string {
  // A value that is a pool item (an object) is described by its first few plain fields —
  // left out, a trial made only of items came out as "e.g. ." and the lecturer could not
  // tell which item was at fault.
  const short = (v: unknown): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.slice(0, 4).map(short).join(', ')}${v.length > 4 ? ', …' : ''}]`;
    const fields = Object.entries(v as Record<string, unknown>)
      .filter(([, f]) => f === null || typeof f !== 'object')
      .slice(0, 3)
      .map(([k, f]) => `${k}: ${JSON.stringify(f)}`);
    return `{${fields.join(', ')}${fields.length ? '' : '…'}}`;
  };
  const parts = Object.entries(trial.values)
    .filter(([k]) => !k.startsWith('__'))
    .slice(0, 4)
    .map(([k, v]) => `${k}=${short(v)}`);
  return parts.length ? `(${parts.join(', ')})` : `(trial ${trial.index + 1})`;
}

function checkTrial(design: TrialDesign, stage: string, trial: Trial, practice: boolean, add: Add) {
  const where = `Block "${stage}"${practice ? ' (practice)' : ''}`;
  const values = trial.values;

  // Names that are filled in as the trial runs: answers, outcomes, and the run's own keys.
  const later = new Set<string>([
    'answer',
    ...((design.trial.outcomes ?? []).map(o => o.name)),
    ...(design.trial.tally?.name ? [design.trial.tally.name] : []),
  ]);
  const pending = (ref: string) => {
    const head = ref.split('.')[0];
    return later.has(head) || INTERNAL.has(head);
  };

  const checkRef = (ref: string, scope: Record<string, unknown>, at: string, embedded: boolean) => {
    if (pending(ref)) return;
    const head = ref.split('.')[0];
    const source = head in scope ? scope : values;
    if (!(head in source) && !(head in values)) return; // the validator reports unknown names
    const value = lookup(ref, { ...values, ...scope });
    if (value === undefined || value === null) {
      add('error', `ref:${where}:${ref}`,
        `${where}: "{${ref}}" ${at} comes out EMPTY on some trials, e.g. ${describe(trial)}. `
        + 'Every pool item and every mapping entry must provide it, or the participant sees a blank.');
    } else if (embedded && typeof value === 'object') {
      add('error', `obj:${where}:${ref}`,
        `${where}: "{${ref}}" ${at} is a whole item, not a value, so it would show as "[object Object]". Name the field to show, e.g. "{${ref}.label}".`);
    }
  };

  /** Every reference inside a value, in the scope given. */
  const refsIn = (value: unknown, scope: Record<string, unknown>, at: string) => {
    if (typeof value !== 'string') return;
    const whole = value.match(WHOLE);
    if (whole) { checkRef(whole[1], scope, at, false); return; }
    for (const m of value.matchAll(EMBEDDED)) checkRef(m[1], scope, at, true);
  };

  const scopeOf = (from: unknown, as: unknown, scope: Record<string, unknown>, at: string, allowString: boolean) => {
    if (typeof from !== 'string') return null;
    const list = lookup(from.replace(/^\{|\}$/g, ''), { ...values, ...scope });
    if (Array.isArray(list) || (allowString && typeof list === 'string')) {
      const first = Array.isArray(list) ? list[0] : list[0];
      return first === undefined ? null : { ...scope, [String(as ?? 'each')]: first };
    }
    if (!pending(from.replace(/^\{|\}$/g, ''))) {
      add('error', `list:${where}:${from}`,
        `${where}: ${at} draws its items from "${from}", which is not a list on some trials, e.g. ${describe(trial)}, so nothing would be shown.`);
    }
    return null;
  };

  const walkDisplay = (node: unknown, scope: Record<string, unknown>, at: string) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const d = node as Record<string, unknown> & { kind?: string };
    switch (d.kind) {
      case 'switch': {
        const chosen = String(lookup(String(d.by), { ...values, ...scope }));
        const cases = (d.cases ?? {}) as Record<string, unknown>;
        walkDisplay(cases[chosen] ?? Object.values(cases)[0], scope, at);
        return;
      }
      case 'array': {
        if (d.from) {
          const inner = scopeOf(d.from, d.as, scope, `${at}'s array`, false);
          if (inner) walkDisplay(d.item, inner, at);
          for (const key of ['area']) refsIn(d[key], scope, at);
          return;
        }
        break;
      }
      case 'sequence': {
        if (d.from) {
          const inner = scopeOf(d.from, d.as, scope, `${at}'s stream`, true);
          if (inner) walkDisplay(d.item, inner, at);
          refsIn(d.itemMs, scope, at);
          refsIn(d.gapMs, scope, at);
          return;
        }
        break;
      }
    }
    for (const [key, value] of Object.entries(d)) {
      if (key === 'kind') continue;
      if (typeof value === 'string') refsIn(value, scope, at);
      else if (Array.isArray(value)) value.forEach(v => (typeof v === 'string' ? refsIn(v, scope, at) : walkDisplay(v, scope, at)));
      else if (value && typeof value === 'object') {
        // A point { x, y } or a nested display.
        if ('kind' in (value as object)) walkDisplay(value, scope, at);
        else for (const v of Object.values(value as object)) if (typeof v === 'string') refsIn(v, scope, at); else walkDisplay(v, scope, at);
      }
    }
    // Numbers that must be numbers once resolved.
    for (const key of ['coherence', 'direction', 'itemMs', 'durationMs', 'size', 'count', 'speed']) {
      if (d[key] === undefined || typeof d[key] !== 'string' || !WHOLE.test(d[key] as string)) continue;
      const ref = (d[key] as string).slice(1, -1);
      if (pending(ref)) continue;
      const v = resolve(d[key] as string, { ...values, ...scope });
      if (v !== undefined && v !== null && !Number.isFinite(Number(v))) {
        add('error', `num:${where}:${at}:${key}`,
          `${where}: ${at}'s "${key}" comes out as ${JSON.stringify(v)} on some trials, which is not a number.`);
      }
    }
  };

  for (const phase of design.trial.phases) {
    if (!phase || typeof phase !== 'object') continue;
    const at = `phase "${phase.name}"`;
    if (!phase.custom) walkDisplay(phase.display, {}, `${at}'s display`);
    for (const key of ['durationMs', 'timeoutMs', 'jitterMs'] as const) {
      const raw = phase[key];
      if (raw === undefined) continue;
      if (typeof raw === 'string' && WHOLE.test(raw) && pending(raw.slice(1, -1))) continue;
      const v = Number(resolve(raw as number | `{${string}}`, values));
      if (!Number.isFinite(v) || v < 0) {
        add('error', `dur:${where}:${phase.name}:${key}`,
          `${where}: ${at}'s "${key}" comes out as ${JSON.stringify(resolve(raw as number, values))} on some trials, e.g. ${describe(trial)}, which is not a time in milliseconds.`);
      }
    }
  }

  // The response the participant will see on this trial.
  const steps = stepsFor(design, trial);
  for (const step of steps) {
    // A tower puzzle drawn from a pool is a different problem on every trial; each one must
    // be playable and solvable, or that trial can never end.
    if (step.kind === 'towers') {
      const start = typeof step.start === 'string' ? resolve(step.start, values) : step.start;
      const goal = typeof step.goal === 'string' ? resolve(step.goal, values) : step.goal;
      const problem = towerProblem(start, goal, step.capacity, step.rule === 'any' ? 'any' : 'hanoi');
      if (problem) add('error', `towers:${where}:${problem}`, `${where}: the tower puzzle on some trials, e.g. ${describe(trial)}: ${problem}`);
    }
    if (step.kind === 'choice' || step.kind === 'multiSelect') {
      if ((step as { optionsFrom?: unknown }).optionsFrom) continue;
      for (const option of step.options ?? []) {
        refsIn(option.value, {}, 'in a button\'s value');
        refsIn(option.label, {}, 'in a button\'s label');
        if (option.display) walkDisplay(option.display, {}, `button "${option.value}"'s picture`);
      }
    }
  }

  // An answer that can never be right. Only for the plain case — one choice step — where
  // the buttons on screen ARE every possible answer.
  const rule = correctRuleFor(design.trial.correct, trial) as CorrectRule;
  const choice = steps.length === 1 && steps[0].kind === 'choice'
    ? steps[0] as Extract<ResponseSpec, { kind: 'choice' | 'multiSelect' }>
    : null;
  // Options from the item are THIS trial's buttons. Skipped before, so a line-length trial
  // whose right answer was "either" — on no button — was never flagged and always scored wrong.
  const fromItem = choice?.optionsFrom ? lookup(choice.optionsFrom.replace(/^\{|\}$/g, ''), values) : undefined;
  const buttons = Array.isArray(fromItem) && fromItem.length
    ? (fromItem as { value?: unknown }[]).map(o => ({ value: o?.value as string }))
    : choice?.options ?? [];
  const timesOut = design.trial.phases.some(p => p.awaitsResponse && p.timeoutMs !== undefined);
  if (choice && buttons.length) {
    const offered = new Set(buttons.map(o => String(resolve(o.value, values))));
    if (timesOut) offered.add('none');
    if (rule.kind === 'matchesFactor' && !pending(rule.factor)) {
      const right = lookup(rule.factor, values);
      if (right !== undefined && !offered.has(String(right))) {
        add('error', `unreachable:${where}:${String(right)}`,
          `${where}: on some trials the right answer is "${String(right)}" (from "${rule.factor}"), but no button has that value `
          + `(the buttons are ${[...offered].map(v => `"${v}"`).join(', ')}), so those trials can never be answered correctly. `
          + 'Make each button\'s "value" exactly the factor\'s value — or, if those trials have no right answer (two equal lines), '
          + 'score them with a "by"/"sets" rule whose set for them is { "kind": "none" }.');
      }
    }
    if (rule.kind === 'mapping') {
      const key = String(lookup(rule.factor, values));
      const expected = rule.expect[key];
      const list = Array.isArray(expected) ? expected : expected === undefined ? [] : [expected];
      if (expected === undefined) {
        add('error', `mapnone:${where}:${key}`,
          `${where}: the correctness mapping has no entry for "${rule.factor}" = "${key}", so those trials can never be scored right.`);
      } else if (!list.some(v => offered.has(String(v)))) {
        add('error', `mapunreach:${where}:${key}`,
          `${where}: when "${rule.factor}" is "${key}" the right answer is ${list.map(v => `"${v}"`).join(' or ')}, but no button gives it.`);
      }
    }
  }
  if (rule.kind === 'near' && !pending(rule.factor)) {
    const target = lookup(rule.factor, values);
    if (target === undefined || target === null || target === '') {
      add('error', `near:${where}:${rule.factor}`,
        `${where}: the tapped point is checked against "${rule.factor}", which is empty on some trials, e.g. ${describe(trial)}, so no tap could be right.`);
    }
  }
  if (rule.kind === 'textMatch' && !pending(rule.factor)) {
    const target = lookup(rule.factor, values);
    if (target === undefined || target === null || String(target).trim() === '') {
      add('error', `text:${where}:${rule.factor}`,
        `${where}: the typed answer is checked against "${rule.factor}", which is empty on some trials, e.g. ${describe(trial)}, so no answer could be right.`);
    }
  }
}

/** The response steps of one trial — the same choice the runner makes. */
function stepsFor(design: TrialDesign, trial: Trial): ResponseStep[] {
  let spec = design.trial.response as unknown;
  if (spec && typeof spec === 'object' && !Array.isArray(spec) && 'sets' in (spec as object)) {
    const s = spec as { by: string; sets: Record<string, unknown> };
    const chosen = String(lookup(s.by, trial.values) ?? '');
    spec = s.sets[chosen] ?? Object.values(s.sets ?? {})[0];
  }
  if (Array.isArray(spec)) return spec as ResponseStep[];
  if (!spec || typeof spec !== 'object' || (spec as { kind?: string }).kind === 'none') return [];
  return [{ ...(spec as ResponseSpec), phase: 'response' } as ResponseStep];
}

// Exported for tests: a display walk needs the Display type to be referenced somewhere.
export type { Display };
