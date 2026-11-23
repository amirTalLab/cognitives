'use client';

// The playthrough check, as /create runs it: the experiment opened out of sight at
// /run/<slug>?check=1, taken by a robot participant, and its report handed back.
//
// Out of sight rather than display:none — a frame that is not rendered gets no animation
// frames, and a stream or a field of dots would never move. Nearly transparent, behind the
// page and unclickable, the same way the custom-display check hides its frames.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ExperimentDefinition } from './schema';
import { planStages, seededRandom } from './trials';
import {
  CHECK_ANSWER_AFTER_MS, CHECK_MAX_PHASE_MS, CHECK_PRACTICE_TRIALS, CHECK_TRIALS, PLAYTHROUGH_REPORT,
  type PlaythroughReport,
} from './playthrough';

export interface PlaythroughResult {
  ok: boolean;
  problems: string[];
  /** True when the run never reported back: the frame hung, or the check could not load. */
  timedOut?: boolean;
}

/**
 * How long the check should take at most, from the plan: every block, its practice and its
 * sampled trials, each phase at its shortened length. Doubled, plus a margin for loading —
 * a false "it never finished" would block a working experiment.
 */
export function checkBudgetMs(def: ExperimentDefinition): number {
  try {
    const plan = planStages(def, seededRandom(1));
    let total = 15_000;
    for (const block of plan) {
      const phases = block.design.trial?.phases ?? [];
      const perTrial = phases.reduce((sum, p) => sum + (p.awaitsResponse ? CHECK_MAX_PHASE_MS + CHECK_ANSWER_AFTER_MS : CHECK_MAX_PHASE_MS), 0) + 500;
      const trials = CHECK_TRIALS + (block.design.practice ? CHECK_PRACTICE_TRIALS : 0);
      total += perTrial * trials + 1500;
    }
    return Math.min(10 * 60_000, total * 2);
  } catch {
    return 120_000;
  }
}

export function PlaythroughCheck({ definition, onResult }: {
  definition: ExperimentDefinition;
  onResult: (result: PlaythroughResult) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const done = useRef(false);
  const report = useRef(onResult);
  useEffect(() => { report.current = onResult; });
  const budget = useMemo(() => checkBudgetMs(definition), [definition]);
  // A fresh address per check, so the frame never shows a cached earlier run. Each check is
  // its own mount (/create keys it), so this is read once per check.
  const [src] = useState(() => `/run/${definition.slug}?check=1&t=${Date.now()}`);

  useEffect(() => {
    const finish = (result: PlaythroughResult) => {
      if (done.current) return;
      done.current = true;
      report.current(result);
    };
    const listen = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== frame.current?.contentWindow) return;
      const data = event.data as Partial<PlaythroughReport> | null;
      if (!data || data.type !== PLAYTHROUGH_REPORT || data.slug !== definition.slug) return;
      const problems = Array.isArray(data.problems) ? data.problems.map(p => String(p).slice(0, 600)) : [];
      finish({ ok: !!data.ok && problems.length === 0, problems });
    };
    window.addEventListener('message', listen);
    const timer = setTimeout(() => finish({
      ok: false,
      timedOut: true,
      problems: ['The automatic run did not reach the end. Some block waits for something that never happens — '
        + 'a phase with no duration and no answer, or a block that never runs out.'],
    }), budget);
    return () => {
      window.removeEventListener('message', listen);
      clearTimeout(timer);
    };
  }, [definition.slug, budget]);

  return (
    <iframe ref={frame} src={src} title="Automatic check" aria-hidden tabIndex={-1}
      data-playthrough-check={definition.slug}
      style={{ position: 'fixed', right: 0, bottom: 0, width: 420, height: 720, opacity: 0.01, pointerEvents: 'none', zIndex: -1, border: 0 }} />
  );
}
