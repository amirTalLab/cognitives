'use client';

// The last line of defence on /run: whatever goes wrong inside a block, the participant is
// never left looking at a red error or a white page.
//
// Everything before this tries to make a crash impossible — the validator, the dry run, the
// playthrough check in /create. This is for the crash that got past all of them anyway: an
// old definition saved before a check existed, a browser quirk on one student's phone. A
// React error inside a block would otherwise take the whole page down, and with it every
// trial the participant had still to do.
//
// What happens instead: the block's trials already answered are kept (they were saved one
// by one as they happened), the participant sees a calm screen with a button that goes on
// to the next part, and the failure is reported — to the console, and to /create when the
// run is its preview, so the automatic check can send it back to be fixed.

import { Component, type ReactNode } from 'react';
import { SANDBOX_REPORT } from './sandbox';
import { isCheckRun, noteProblem } from './playthrough';

/** Sends a problem up to /create when this run is inside its preview or its check frame. */
export function reportProblem(problem: { slug: string; where: string; message: string; kind?: string }) {
  if (typeof window === 'undefined') return;
  // The playthrough check gathers its findings into one report at the end.
  if (isCheckRun()) { noteProblem(`${problem.where}: ${problem.message}`); return; }
  if (window.parent === window) return;
  try {
    window.parent.postMessage({
      type: SANDBOX_REPORT,
      problem: problem.kind ?? 'crash',
      slug: problem.slug,
      phase: problem.where,
      practice: false,
      message: problem.message.slice(0, 500),
    }, window.location.origin);
  } catch {
    // A parent on another origin, or none: nothing to tell.
  }
}

interface Props {
  slug: string;
  /** Names the block in the report: "main", "postTest (practice)". */
  where: string;
  rtl: boolean;
  /** Moves on as though the block had finished. */
  onSkip: () => void;
  /** Move on without waiting for a press — the playthrough check has nobody to press it. */
  autoSkip?: boolean;
  children: ReactNode;
}

interface State {
  failed: string | null;
}

export class RunGuard extends Component<Props, State> {
  state: State = { failed: null };

  static getDerivedStateFromError(error: unknown): State {
    return { failed: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Block "${this.props.where}" stopped with an error:`, error);
    reportProblem({ slug: this.props.slug, where: this.props.where, message: `The block crashed: ${message}` });
    if (this.props.autoSkip) setTimeout(() => this.props.onSkip(), 50);
  }

  render() {
    if (this.state.failed === null) return this.props.children;
    const { rtl, onSkip } = this.props;
    return (
      <main style={{ height: '100dvh' }} data-run-guard="tripped"
        className="bg-[#0f172a] flex flex-col items-center justify-center gap-8 px-6">
        <div className="text-center max-w-md" dir={rtl ? 'rtl' : 'ltr'}>
          <h2 className="text-2xl font-bold text-gray-100 mb-3">
            {rtl ? 'החלק הזה הסתיים מוקדם' : 'This part ended early'}
          </h2>
          <p className="text-gray-400">
            {rtl
              ? 'התשובות שכבר נתתם נשמרו. אפשר להמשיך לחלק הבא.'
              : 'The answers you already gave are saved. You can go on to the next part.'}
          </p>
        </div>
        <button onClick={onSkip}
          className="px-10 py-4 bg-purple-500 hover:bg-purple-400 text-white font-bold text-xl rounded-xl touch-manipulation">
          {rtl ? 'המשך' : 'Continue'}
        </button>
      </main>
    );
  }
}
