'use client';

// The tower puzzle as an answer: Tower of Hanoi or Tower of London (towers.ts has the rules).
//
// Tap a peg to lift its top piece, tap another to put it down; tap the same peg to put it
// back. A move the rules forbid is refused and counted. The goal is shown above, the whole
// time. When the pegs match the goal the answer goes in by itself, with the moves made, the
// fewest possible, the excess, the planning time before the first move and the refused moves.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ResponseStep } from './schema';
import { resolve } from './trials';
import { canMove, capacities, isPegs, minMoves, move, sameState, type Pegs, type TowerRule } from './towers';

export type AnswerExtra = { data?: Record<string, unknown>; correct?: boolean | null };

type TowersStep = Extract<ResponseStep, { kind: 'towers' }>;

const BALL_COLOURS = ['#ef4444', '#3b82f6', '#22c55e', '#eab308', '#a855f7', '#f97316'];

function pegsOf(value: unknown, values: Record<string, unknown>): Pegs {
  const v = typeof value === 'string' ? resolve(value as `{${string}}`, values) : value;
  return isPegs(v) ? v.map(p => [...p]) : [[], [], []];
}

export function TowersInput({ step, values, rtl, onAnswer }: {
  step: TowersStep;
  values: Record<string, unknown>;
  rtl: boolean;
  onAnswer: (value: string, extra?: AnswerExtra) => void;
}) {
  const rule: TowerRule = step.rule === 'any' ? 'any' : 'hanoi';
  const [setup] = useState(() => {
    const start = pegsOf(step.start, values);
    const goal = pegsOf(step.goal, values);
    const caps = capacities(start, step.capacity);
    return { start, goal, caps, minimum: minMoves(start, goal, caps, rule) };
  });
  const [pegs, setPegs] = useState<Pegs>(setup.start);
  const [held, setHeld] = useState<number | null>(null);
  const [refused, setRefused] = useState<number | null>(null);
  const moves = useRef(0);
  const illegal = useRef(0);
  const firstMove = useRef<number | null>(null);
  // When the puzzle appeared, for the planning time before the first move.
  const shownAt = useRef(0);
  useEffect(() => { shownAt.current = performance.now(); }, []);
  const done = useRef(false);
  const largest = useMemo(() => Math.max(1, ...setup.start.flat()), [setup]);
  const tallest = Math.max(...setup.caps, 1);

  const finish = (solved: boolean) => {
    done.current = true;
    const { minimum } = setup;
    onAnswer(solved ? String(moves.current) : 'unsolved', {
      data: {
        towers_moves: moves.current,
        towers_minimum: minimum,
        towers_excess: solved && minimum !== null ? moves.current - minimum : null,
        towers_first_move_ms: firstMove.current,
        towers_illegal: illegal.current,
        towers_solved: solved,
      },
      correct: solved && minimum !== null && moves.current === minimum,
    });
  };

  const tap = (i: number) => {
    if (done.current) return;
    if (held === null) {
      if (pegs[i].length > 0) setHeld(i);
      return;
    }
    if (held === i) { setHeld(null); return; }
    if (!canMove(pegs, held, i, setup.caps, rule)) {
      illegal.current += 1;
      setRefused(i);
      setTimeout(() => setRefused(r => (r === i ? null : r)), 300);
      setHeld(null);
      return;
    }
    const next = move(pegs, held, i);
    moves.current += 1;
    if (firstMove.current === null) firstMove.current = Math.round(performance.now() - shownAt.current);
    setPegs(next);
    setHeld(null);
    if (sameState(next, setup.goal)) finish(true);
    else if (step.maxMoves && moves.current >= step.maxMoves) finish(false);
  };

  const piece = (n: number, lifted: boolean, small: boolean) => {
    const unit = small ? 0.55 : 1;
    if (rule === 'hanoi') {
      const width = (40 + 110 * (n / largest)) * unit;
      return (
        <div key={`${n}`} data-piece={n}
          style={{ width, height: 22 * unit, borderRadius: 6, background: lifted ? '#c4b5fd' : '#a78bfa',
            border: '2px solid #4c1d95', transform: lifted ? 'translateY(-14px)' : undefined, transition: 'transform 0.1s' }} />
      );
    }
    const colour = step.colors?.[n - 1] ?? BALL_COLOURS[(n - 1) % BALL_COLOURS.length];
    return (
      <div key={`${n}`} data-piece={n}
        style={{ width: 40 * unit, height: 40 * unit, borderRadius: '50%', background: colour,
          border: '2px solid rgba(0,0,0,0.35)', transform: lifted ? 'translateY(-14px)' : undefined, transition: 'transform 0.1s' }} />
    );
  };

  const board = (state: Pegs, small: boolean) => (
    <div style={{ display: 'flex', gap: small ? 10 : 18, justifyContent: 'center', direction: 'ltr' }}>
      {state.map((stack, i) => {
        const height = ((rule === 'hanoi' ? 26 : 44) * setup.caps[i] + 16) * (small ? 0.55 : 1);
        const width = (rule === 'hanoi' ? 170 : 64) * (small ? 0.55 : 1);
        const inner = (
          <div style={{ position: 'relative', width, height, display: 'flex', flexDirection: 'column-reverse', alignItems: 'center', gap: 2 }}>
            <div style={{ position: 'absolute', bottom: 0, left: '50%', width: 6, height: '100%', marginLeft: -3, background: '#4b5563', borderRadius: 3 }} />
            <div style={{ position: 'absolute', bottom: -6, left: 0, right: 0, height: 6, background: '#4b5563', borderRadius: 3 }} />
            {stack.map((n, k) => (
              <div key={k} style={{ position: 'relative', zIndex: 1 }}>{piece(n, !small && held === i && k === stack.length - 1, small)}</div>
            ))}
          </div>
        );
        if (small) return <div key={i}>{inner}</div>;
        return (
          <button key={i} data-peg={i} onPointerDown={e => { e.preventDefault(); tap(i); }}
            onClick={e => { if (e.detail === 0) tap(i); }}
            aria-label={`${rtl ? 'מוט' : 'Peg'} ${i + 1}`}
            className="touch-manipulation rounded-xl p-2"
            style={{ background: refused === i ? 'rgba(239,68,68,0.2)' : held === i ? 'rgba(167,139,250,0.12)' : 'transparent',
              border: '2px solid', borderColor: held === i ? '#a78bfa' : 'transparent', paddingTop: 18 }}>
            {inner}
          </button>
        );
      })}
    </div>
  );

  return (
    <div data-response="towers" data-moves={moves.current} className="flex flex-col items-center gap-4 w-full"
      style={{ maxWidth: 'min(96vw, 640px)', minHeight: tallest * 30 }}>
      {step.showGoal !== false && (
        <div className="flex flex-col items-center gap-1" data-towers-goal>
          <span className="text-xs uppercase tracking-wider text-gray-500">{rtl ? 'מטרה' : 'Goal'}</span>
          {board(setup.goal, true)}
        </div>
      )}
      {board(pegs, false)}
      <p className="text-sm text-gray-400" dir={rtl ? 'rtl' : 'ltr'}>
        {rtl ? `מהלכים: ${moves.current}` : `Moves: ${moves.current}`}
      </p>
    </div>
  );
}
