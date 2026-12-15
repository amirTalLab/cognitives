import type { ExperimentDefinition } from '@/lib/experiment-runtime/schema';

// Shared types for the "Create New Project" pipeline (paper PDF -> experiment code).
//
// These mirror the two Claude Code skills that this feature ports into the app:
//   .claude/skills/experiment-from-paper/SKILL.md   -> analyze + spec stages
//   .claude/skills/new-cognitive-experiment/SKILL.md -> generate + chat stages
// The skills stay the source of truth for a human-driven Claude Code session; the
// prompts in lib/create-project/prompts.ts are the in-app translation of them.

/** Feasibility verdict from the paper-analysis stage. */
export type Feasibility = 'recreatable' | 'caveats' | 'not-recreatable';

/** One candidate experiment found in an uploaded paper. */
export interface Candidate {
  id: string;
  name: string;
  /** One-line description of the paradigm. */
  paradigm: string;
  /** The manipulation / independent variable. */
  manipulation: string;
  /** The measured behavioural dependent variable. */
  measure: string;
  /** The result reported in the paper (ideally with a number). */
  expectedEffect: string;
  feasibility: Feasibility;
  /** One-line justification for the feasibility verdict. */
  feasibilityReason: string;
}

export interface AnalyzeResponse {
  paperTitle: string;
  /** Set when the paper contains nothing recreatable; candidates may still list the rejects. */
  noneRecreatable: boolean;
  /** Present when noneRecreatable is true — why the paper yields no usable experiment. */
  noneReason?: string;
  candidates: Candidate[];
}

/** A single spec field, tagged with where its value came from. */
export interface SpecField {
  key: string;
  label: string;
  value: string;
  /** 'paper' = stated in the source; 'inferred' = filled in by Claude, needs confirming. */
  source: 'paper' | 'inferred';
}

/**
 * How an experiment gets built.
 *
 * Two paths on purpose. Most paradigms are a definition: validated data run by a fixed
 * renderer, so they preview instantly, cost little, and cannot execute code from an
 * uploaded paper. The rest fall back to generating real Next.js pages, which reaches
 * anything but is slower, dearer, and has to be reviewed and deployed before it runs.
 *
 * The point of choosing at the SPEC stage is that the lecturer is told which path they
 * are on, and why, before anything is generated.
 */
export type BuildTarget = 'definition' | 'code';

/** The design spec handed to the build stage. */
export interface Spec {
  slug: string;
  title: string;
  titleHe: string;
  category: string;
  fields: SpecField[];
  /** Which path this experiment takes. Defaults to 'definition' when absent. */
  buildTarget?: BuildTarget;
  /** Why that path was chosen — shown to the lecturer, so the trade-off is visible. */
  buildTargetReason?: string;
  /**
   * Where the definition path would knowingly depart from the paper.
   *
   * A near-miss is usually still a valid demonstration — three fixed difficulty levels
   * instead of an adaptive staircase — but only a psychologist can judge that, so it is
   * surfaced rather than silently applied.
   */
  simplifications?: { what: string; why: string }[];
}

/** One file produced by the code-generation stage. */
export interface GeneratedFile {
  /** Repo-relative POSIX path, e.g. "app/boubaKiki/experiment/page.tsx". */
  path: string;
  contents: string;
}

export interface GenerateResponse {
  files: GeneratedFile[];
  /** Free-text notes from Claude (setup steps, assumptions, follow-ups). */
  notes: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /**
   * On an answer to a change request: what ACTUALLY changed in the definition, read off the
   * two versions (edit-guard.ts) — empty when nothing did. Absent where it was not measured.
   */
  changes?: string[];
  /** On an answer: the server kept the old definition because the change would break it. */
  kept?: boolean;
}

export interface ChatResponse {
  reply: string;
  /** Only the files Claude rewrote this turn; merged over the existing set client-side. */
  files: GeneratedFile[];
}

/**
 * Wizard stages, in order. All of them live inside the one "Create New Project" section.
 *
 * Generating and refining are a single stage: the lecturer judges the experiment by using
 * it, so the moment code exists they should be looking at the running preview, not at a
 * file list they have to click past.
 *
 * The first two stages are skippable — see blankSpec below.
 */
export type Stage = 'upload' | 'select' | 'spec' | 'refine';

/**
 * An empty spec, for building an experiment without a paper.
 *
 * The paper stages exist to fill this form in. When a lecturer already knows the design —
 * their own study, or a paradigm they can describe from memory — reading a PDF to
 * reconstruct what they already know costs two API calls and a couple of minutes to arrive
 * at a form they could have typed. This goes straight to the form, for free.
 *
 * Same nine fields as the extracted version, so everything downstream is unchanged. All
 * marked 'inferred', because nothing here came from a source document.
 */
export function blankSpec(): Spec {
  const field = (key: string, label: string): SpecField =>
    ({ key, label, value: '', source: 'inferred' });

  return {
    slug: '',
    title: '',
    titleHe: '',
    category: 'PERCEPTION',
    buildTarget: 'definition',
    buildTargetReason: 'Written by hand, so no feasibility check was run — change the fields below if the design needs generated code instead.',
    fields: [
      field('design', 'Design description'),
      field('conditions', 'Conditions'),
      field('trialStructure', 'Trial structure & timing'),
      field('trialCounts', 'Trial counts & ordering'),
      field('response', 'Response modality'),
      field('dv', 'Dependent variable'),
      field('expectedEffect', 'Expected effect'),
      field('charts', 'Teacher dashboard charts'),
      field('stimuli', 'Stimuli & assets'),
      field('originalResults', 'Reported results'),
    ],
  };
}

/**
 * A spec describing an experiment that already exists.
 *
 * Refining works on the definition, but the wizard still carries a spec alongside it — it
 * names the experiment, and "Start over from spec" reads it. Loading a published experiment
 * back in therefore needs one, and the only honest source is the definition itself. Every
 * field is marked 'inferred': it was read back off the built experiment, not taken from a
 * paper.
 */
export function specFromDefinition(def: ExperimentDefinition): Spec {
  const phases = def.trial.phases
    .map(p => `${p.name}${p.awaitsResponse ? ' (response)' : typeof p.durationMs === 'number' ? ` ${p.durationMs}ms` : ''}`)
    .join(' → ');

  const factors = def.factors
    .map(f => `${f.name}: ${f.levels ? f.levels.join(', ') : f.from ? `from ${f.from}` : 'derived'}`)
    .join('; ');

  // Three forms: one response, several bound to phases, or a set chosen per trial. The
  // last is flattened so the summary names every kind of question the block can ask.
  const responseSpec = def.trial.response;
  const responses = Array.isArray(responseSpec)
    ? responseSpec
    : 'sets' in responseSpec
      ? Object.values(responseSpec.sets).flatMap(s => (Array.isArray(s) ? s : [s]))
      : [responseSpec];

  const spec = blankSpec();
  const set = (key: string, value: string) => {
    const field = spec.fields.find(f => f.key === key);
    if (field) field.value = value;
  };

  set('design', `Loaded from the published experiment "${def.title}". ${factors ? `Factors — ${factors}.` : ''}`.trim());
  set('conditions', factors);
  set('trialStructure', phases);
  set('trialCounts', `${def.repetitions} repetition(s) of the full cross${def.practice ? `, ${def.practice.count} practice trials` : ''}`);
  set('response', responses.map(r => r.kind).join(', '));
  // A block interleaving two tasks has a rule per kind, and at least one of them scores.
  const scored = 'sets' in def.trial.correct
    ? Object.values(def.trial.correct.sets).some(r => r.kind !== 'none')
    : def.trial.correct.kind !== 'none';
  set('dv', scored ? 'Accuracy and reaction time' : 'Choice proportion (no correct answer)');
  set('charts', def.dashboard.charts.map(c => c.title).join('; '));

  // Read back off the charts that carry them, so the paper's numbers survive the round trip.
  // Without this, loading a published experiment and rebuilding it from its spec silently
  // drops every comparison overlay — the charts still draw, so nobody notices until a class
  // is looking at a dashboard that no longer says what the study found.
  const reported = def.dashboard.charts
    .filter(c => c.original)
    .map(c => {
      const pairs = Object.entries(c.original!.values).map(([group, n]) => `${group}: ${n}`).join(', ');
      return `${c.title} — ${pairs} (${c.original!.source})`;
    });
  // A stat card's single number too ("original": { source, value }), or a rebuild drops it.
  for (const s of def.dashboard.stats ?? []) {
    if (s.original) reported.push(`${s.label} — ${s.original.value}${s.unit ?? ''} (${s.original.source})`);
  }
  if (reported.length) set('originalResults', reported.join('\n'));

  return {
    ...spec,
    slug: def.slug,
    title: def.title,
    titleHe: def.titleHe,
    category: def.category,
    buildTarget: 'definition',
    buildTargetReason: 'Loaded from a published experiment, which is already a definition.',
    simplifications: def.simplifications,
  };
}

/** Shown in the empty form, so the expected level of detail is obvious. */
export const SPEC_PLACEHOLDERS: Record<string, string> = {
  design: 'What the experiment measures, and the effect it demonstrates.',
  conditions: 'Levels of the independent variable — e.g. congruent / incongruent / neutral.',
  trialStructure: 'Phases with durations — e.g. fixation 500ms → stimulus 150ms → mask 500ms → response.',
  trialCounts: 'Trials per condition, blocked or randomised, and how much practice.',
  response: 'Keyboard keys, on-screen buttons, rating scale, typed answer.',
  dv: 'Accuracy, reaction time, choice proportion, rating.',
  expectedEffect: 'What should happen, with numbers if you know them.',
  charts: 'What the dashboard should plot — e.g. bar of RT by condition with error bars.',
  stimuli: 'Exactly what appears on screen. Text and simple shapes work; image files cannot be created.',
  // The one field whose absence is invisible: leave it blank and the dashboard still draws
  // every chart, just with nothing to compare the class against.
  originalResults: 'The numbers the paper reports, one line per measure, in chart units — '
    + 'e.g. "Recall accuracy — low load: 96%, high load: 78%". Percent for proportions, ms '
    + 'for reaction times. Figures the paper states; a value read off a graph only when none '
    + 'is stated, marked ≈ with its figure ("≈340ms (Fig. 2)"). "not reported" is a fine answer.',
};

/** Token counts returned alongside every real API response. */
export interface Usage {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** One metered call, accumulated across a session so spend is visible as it happens. */
export interface UsageEntry extends Usage {
  stage: string;
  model: 'fast' | 'strong';
}

// Published list prices per million tokens. Kept here rather than hardcoded into the
// display so a price change is a one-line edit — and so it is obvious that the figure
// shown is an estimate derived from real token counts, not a billed amount.
const PRICES: Record<'fast' | 'strong', { in: number; out: number }> = {
  fast:   { in: 3,  out: 15 },
  strong: { in: 15, out: 75 },
};

/** Estimated USD for one call. Cache writes bill at 1.25x input, reads at 0.1x. */
export function estimateCost(entry: UsageEntry): number {
  const p = PRICES[entry.model];
  return (
    (entry.input * p.in) +
    (entry.cacheWrite * p.in * 1.25) +
    (entry.cacheRead * p.in * 0.1) +
    (entry.output * p.out)
  ) / 1_000_000;
}
