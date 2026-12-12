'use client';

// Self-paced reading (Just, Carpenter & Woolley 1982): a sentence revealed one segment at a
// time, each press of the space bar (or a tap) showing the next. The time spent on each
// segment is the measure — slower at the word where a garden-path sentence goes wrong, at an
// agreement error, at an ambiguity resolved the unexpected way.
//
// "window" (default) is the moving window: every segment is a row of dashes except the one
// being read, so the sentence's length and layout are visible but only one part at a time.
// "center" shows each segment alone in the middle.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ResponseStep } from './schema';
import { resolve } from './trials';
import type { AnswerExtra } from './TowersInput';
import { readingSegments } from './reading';

type ReadingStep = Extract<ResponseStep, { kind: 'reading' }>;

export function ReadingInput({ step, values, rtl, onAnswer }: {
  step: ReadingStep;
  values: Record<string, unknown>;
  rtl: boolean;
  onAnswer: (value: string, extra?: AnswerExtra) => void;
}) {
  const text = String(resolve(rtl && step.textHe ? step.textHe : step.text, values) ?? '');
  const segments = useMemo(() => readingSegments(text), [text]);
  const critical = Number(resolve(step.critical as number | `{${string}}` | undefined, values));
  const [shown, setShown] = useState(-1);   // -1: nothing yet, press to begin
  const times = useRef<number[]>([]);
  const last = useRef(0);
  const done = useRef(false);

  const advance = () => {
    if (done.current) return;
    const now = performance.now();
    if (shown >= 0) times.current.push(Math.round(now - last.current));
    last.current = now;
    if (shown + 1 >= segments.length) {
      done.current = true;
      const total = times.current.reduce((a, b) => a + b, 0);
      onAnswer('read', {
        data: {
          reading_times: times.current,
          reading_total_ms: total,
          reading_critical_ms: Number.isInteger(critical) && critical >= 0 ? times.current[critical] ?? null : null,
          reading_segments: segments.length,
        },
      });
      return;
    }
    setShown(s => s + 1);
  };

  // The space bar, as in every self-paced reading study; held keys do not race ahead.
  const advanceRef = useRef(advance);
  useEffect(() => { advanceRef.current = advance; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      e.preventDefault();
      if (!e.repeat) advanceRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const mode = step.mode === 'center' ? 'center' : 'window';
  // The SENTENCE's direction comes from the sentence, not the run's language: an English
  // stimulus on a Hebrew run was laid out right to left, so the moving window walked
  // backwards through it. The prompts and the button follow the run's language.
  const textDir = /[֐-׿؀-ۿ]/.test(text) ? 'rtl' : 'ltr';
  return (
    <div data-response="reading" data-segment={shown} className="flex flex-col items-center gap-8 w-full" dir={rtl ? 'rtl' : 'ltr'}>
      <div dir={shown < 0 ? undefined : textDir} className="min-h-24 flex items-center justify-center px-4 text-2xl text-gray-100"
        style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', letterSpacing: '0.02em', lineHeight: 1.8 }}>
        {shown < 0
          ? <span className="text-gray-500 text-base">{rtl ? 'לחצו רווח או הקישו כדי להתחיל' : 'Press space or tap to begin'}</span>
          : mode === 'center'
            ? <span data-current>{segments[shown]}</span>
            : (
              <span style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6em', justifyContent: 'center' }}>
                {segments.map((seg, i) => (
                  <span key={i} data-current={i === shown || undefined}
                    style={{ color: i === shown ? undefined : '#6b7280' }}>
                    {i === shown ? seg : seg.replace(/\S/g, '-')}
                  </span>
                ))}
              </span>
            )}
      </div>
      <button onPointerDown={e => { e.preventDefault(); advance(); }}
        onClick={e => { if (e.detail === 0) advance(); }}
        className="px-10 py-4 rounded-2xl border-2 border-gray-700 hover:border-purple-400 text-gray-300 touch-manipulation">
        {rtl ? 'הבא (רווח)' : 'Next (space)'}
      </button>
    </div>
  );
}
