'use client';

// Renders one Display against the current trial's values.
//
// Every variant here corresponds to something the sixteen hand-written experiments
// actually put on screen. Shapes are inline SVG rather than image files so a generated
// experiment never needs an asset sourced, shipped or pathed.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Display } from './schema';
import { lookup, MEDIA_ENDED, resolve, seededRandom } from './trials';
import { dotField, dotParams, movingAt, sequenceIndex } from './motion';
import { playSound, playTone, unlockAudioOnGesture } from './audio';

// Sound needs one tap on the page first; Begin is always that tap.
unlockAudioOnGesture();

type Values = Record<string, unknown>;

/** Seed for anything drawn during render. Injected by the runner, one per trial. */
export const SEED_KEY = '__seed';

/**
 * Where image files are served from. Injected by the runner from the definition's manifest.
 *
 * Carried in `values` rather than threaded as a prop because displays nest — pair, stack,
 * array and positioned all recurse — and `values` is already the channel the runner uses
 * for exactly this (see SEED_KEY above).
 */
export const ASSET_BASE_KEY = '__assetBase';

/**
 * Which language the run is in, for a display that carries both.
 *
 * Instructions, buttons and feedback have taken `{ en, he }` from the start, because a
 * participant reads those. A display did not, on the assumption that what it shows is a
 * stimulus — and a stimulus should not be translated. But a task whose QUESTION is on screen
 * breaks that: ensemble perception asks "what was the average circle size?" beside the
 * scale, and a Hebrew run that asks it in English is not the same experiment.
 */
export const LANGUAGE_KEY = '__language';

/**
 * How far a `positioned` item sits from the centre.
 *
 * Capped in viewport units as well as pixels, because a flat 180px runs off a phone: at
 * 375px wide the centre is 187px, so a box at +180 spans past the right edge and part of it
 * is simply not there. In serial reaction time the box IS the answer, so a participant
 * cannot press what they cannot see.
 *
 * Exported because the RESPONSE buttons are laid out to the same geometry — if the two
 * drifted apart, a button would sit somewhere other than the stimulus it answers for, and
 * the task would quietly get harder for everyone.
 */
export const POSITIONED_OFFSET = 'min(180px, 32vw)';
/** The corners' offset in a 2×2 grid: four cells of twice this fit a phone (4 × 21vw). */
export const GRID_OFFSET = 'min(90px, 21vw)';

/**
 * Every place a `positioned` item or button can sit: the four sides, the four corners and
 * the centre. The corners exist for eight-way answers (which way did the dots move?) —
 * without them a definition put the four diagonals all on `center`, one on top of another,
 * and only one of the four could ever be pressed.
 */
export const POSITIONS = [
  'center', 'left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right',
] as const;
export type Position = typeof POSITIONS[number];

/** Where a position sits, as the centre point of the item (pair it with translate(-50%,-50%)). */
export function positionedPlace(at: unknown, offset: string = POSITIONED_OFFSET): { left: string; top: string } {
  const where = String(at ?? 'center');
  const x = where.endsWith('left') ? -1 : where.endsWith('right') ? 1 : 0;
  const y = where.startsWith('top') ? -1 : where.startsWith('bottom') ? 1 : 0;
  const along = (d: number) => (d === 0 ? '50%' : `calc(50% ${d < 0 ? '-' : '+'} ${offset})`);
  return { left: along(x), top: along(y) };
}

/**
 * Turns a manifest filename into a URL.
 *
 * Anything already addressable is left alone, so a definition can point straight at
 * "/faces/c2_1_1.jpg" — the images this site has served for years — without an upload.
 */
function assetUrl(src: string, base: unknown): string {
  if (!src || /^(https?:|data:|blob:|\/)/.test(src)) return src;
  return `${String(base ?? '')}${src}`;
}

const COLORS: Record<string, string> = {
  red: '#ef4444', green: '#22c55e', blue: '#3b82f6', yellow: '#eab308',
  purple: '#a78bfa', white: '#f8fafc', black: '#0f172a',
};

function color(value: string | undefined): string {
  if (!value) return '#f8fafc';
  return COLORS[value] ?? value;
}

/** Spiky "kiki" outline — alternating outer and inner radii. */
function starPoints(cx: number, cy: number, outer: number, inner: number, spikes: number): string {
  const pts: string[] = [];
  for (let i = 0; i < spikes * 2; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (Math.PI / spikes) * i - Math.PI / 2;
    pts.push(`${cx + r * Math.cos(a)},${cy + r * Math.sin(a)}`);
  }
  return pts.join(' ');
}

/** Rounded "bouba" outline — hand-tuned so it reads as organic, not as a circle. */
const BLOB_PATH =
  'M100,18 C137,18 158,42 166,72 C174,102 186,128 166,152 C146,176 118,182 96,180 ' +
  'C68,178 40,168 26,142 C12,116 20,86 32,62 C44,38 68,18 100,18 Z';

function ShapeView({ node, values }: { node: Extract<Display, { kind: 'shape' }>; values: Values }) {
  const shape = resolve(node.shape, values) ?? 'circle';
  const size = Number(resolve(node.size, values) ?? 120);
  const fill = color(resolve(node.color, values) as string | undefined);
  const rotation = Number(resolve(node.rotation, values) ?? 0);
  const points = Number(resolve(node.points, values) ?? 7);

  return (
    <svg viewBox="0 0 200 200" width={size} height={size}
      style={{ transform: `rotate(${rotation}deg)`, display: 'block' }} aria-hidden>
      {shape === 'blob' && <path d={BLOB_PATH} fill={fill} />}
      {shape === 'star' && <polygon points={starPoints(100, 100, 92, 38, points)} fill={fill} />}
      {shape === 'circle' && <circle cx={100} cy={100} r={80} fill={fill} />}
      {shape === 'square' && <rect x={30} y={30} width={140} height={140} fill={fill} />}
      {shape === 'arrow' && <polygon points="20,100 120,30 120,75 180,75 180,125 120,125 120,170" fill={fill} />}
      {shape === 'line' && <rect x={20} y={92} width={160} height={16} fill={fill} />}
    </svg>
  );
}

/**
 * Lays items out at non-overlapping random positions.
 *
 * Memoised on the trial's values so a re-render (a state change elsewhere) does not
 * reshuffle the array mid-trial — which would be a visible glitch during a timed display.
 */
/** How much of the trial stage's height an array may take; the rest is for the answers. */
const ARRAY_SHARE_OF_STAGE = 0.55;

function ArrayView({ node, values }: { node: Extract<Display, { kind: 'array' }>; values: Values }) {
  const area = node.area ?? { width: 600, height: 400 };
  const seed = Number(values[SEED_KEY] ?? 1);

  // How much room there is to draw in. The array's own size is in pixels chosen for a laptop
  // — 600 by 500 for a search — and a phone has neither the width nor the height, so it has
  // to be measured. Measured from the CONTAINER the array sits in, minus its padding and
  // minus whatever else that container is already holding: on a trial screen that is the
  // answer buttons, and a guess at how much of the screen they need is a guess that is wrong
  // on the next phone. Nothing here depends on the array's own size, so measuring cannot
  // chase its own tail.
  const slot = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = slot.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;

    // ON A TRIAL SCREEN, THE STAGE — the same box in every phase. Measured from the nearest
    // parent, an array inside a stack (with a question under it) measured the stack, and
    // an array beside the buttons measured what the buttons left: the sample and the test
    // array of a change-detection trial came out at different scales, so every square
    // moved. Against the stage, with a fixed share of its height left for the answers,
    // every phase of a trial draws the array identically.
    const stage = el.closest('[data-stage]') as HTMLElement | null;
    if (stage) {
      const measureStage = () => {
        const style = getComputedStyle(stage);
        const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
        setRoom({
          width: Math.max(160, stage.clientWidth - padX),
          height: Math.max(160, stage.clientHeight * ARRAY_SHARE_OF_STAGE),
        });
      };
      measureStage();
      const observer = new ResizeObserver(measureStage);
      observer.observe(stage);
      return () => observer.disconnect();
    }

    const measure = () => {
      const style = getComputedStyle(parent);
      const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const gap = parseFloat(style.rowGap) || 0;
      const siblings = [...parent.children].filter(child => child !== el);
      const used = siblings.reduce((total, child) => total + child.getBoundingClientRect().height, 0)
        + gap * parent.children.length - gap;

      setRoom({
        width: Math.max(160, parent.clientWidth - padX),
        height: Math.max(160, parent.clientHeight - padY - used),
      });
    };

    measure();
    // The container resizes when the phone turns; the buttons below can change height when
    // their labels wrap at that new width.
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    for (const child of parent.children) if (child !== el) observer.observe(child);
    return () => observer.disconnect();
  }, []);

  // One flat list of what to draw. `groups` is the general form — a conjunction search holds
  // three kinds at once — and the older target-and-distractor pair is the two-group case of
  // the same thing, kept working so no existing experiment changes.
  const drawn = useMemo(() => {
    // An array whose members differ from one another in a way the TRIAL specifies: one item
    // per element of a list, each carrying its own values. Ensemble perception is the case —
    // the question is what the average of these particular sizes was, so the sizes cannot be
    // a repeated constant.
    if (node.from) {
      const list = lookup(node.from.replace(/^\{|\}$/g, ''), values);
      if (Array.isArray(list)) {
        const as = node.as ?? 'each';
        return list.map(element => ({
          item: node.item,
          rotation: 0,
          values: { ...values, [as]: element },
        }));
      }
    }

    const spec = node.groups
      ?? [
        { count: node.count, item: node.item },
        { count: node.distractorCount ?? 0, item: node.distractor ?? node.item },
      ];
    // Seeded apart from the layout, so adding an item cannot reshuffle every rotation.
    const spin = seededRandom(seed * 7 + 13);
    const out: { item: Display; rotation: number }[] = [];
    for (const group of spec) {
      const n = Math.max(0, Math.round(Number(resolve(group.count, values) ?? 0)));
      const turns = 'rotate' in group ? group.rotate : undefined;
      for (let i = 0; i < n; i++) {
        out.push({
          item: group.item,
          rotation: turns?.length ? turns[Math.floor(spin() * turns.length)] : 0,
        });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the node is a constant of the definition
  }, [node, values, seed]);

  const targets = drawn.length;
  const distractors = 0;

  const positions = useMemo(() => {
    const rng = seededRandom(seed);
    const total = targets + distractors;
    const placed: { x: number; y: number }[] = [];
    const minGap = 44;
    let guard = 0;
    while (placed.length < total && guard < total * 200) {
      guard++;
      const p = { x: rng() * (area.width - 40) + 20, y: rng() * (area.height - 40) + 20 };
      if (placed.every(q => Math.hypot(q.x - p.x, q.y - p.y) >= minGap)) placed.push(p);
    }
    // If the box is too crowded to keep them apart, fall back to a grid rather than loop.
    while (placed.length < total) {
      const i = placed.length;
      placed.push({ x: 20 + (i % 10) * 56, y: 20 + Math.floor(i / 10) * 56 });
    }
    return placed;
  }, [targets, distractors, area.width, area.height, seed]);

  // Scaled to whatever room there is, as ONE piece. The area is designed in pixels — 600 by
  // 500 for a search array — which is wider than a phone, so items fell off the side and the
  // page scrolled to reach them. A participant who has to scroll to see the array is not
  // doing a visual search.
  //
  // Scaling the whole thing rather than repositioning keeps the layout exactly as designed:
  // the gaps between items stay proportional, so nothing crowds or overlaps that did not
  // before. Never above 1 — a small array is not blown up to fill a desktop.
  const scale = room ? Math.min(1, room.width / area.width, room.height / area.height) : 1;

  return (
    // The slot is what gets measured, and it is measured against its container rather than
    // its contents, so it must not be sized by them: width 100%, and a height that follows
    // the scaled footprint.
    <div ref={slot} style={{ width: '100%', display: 'flex', justifyContent: 'center' }}>
      <div style={{
        // The footprint AFTER scaling, so the layout around it reserves the right space.
        // A transform does not change what an element takes up.
        width: area.width * scale,
        height: area.height * scale,
      }}>
        <div style={{
          position: 'relative',
          width: area.width,
          height: area.height,
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
        }}>
          {positions.map((p, i) => (
            <div key={i} style={{
              position: 'absolute', left: p.x, top: p.y,
              // The rotation rides on the wrapper, so any item kind can be turned — a letter
              // as easily as a shape — without every display variant growing its own.
              transform: `translate(-50%, -50%) rotate(${drawn[i]?.rotation ?? 0}deg)`,
            }}>
              {/* An element-driven array gives each item its own values; every other array
                  shares the trial's. */}
              <DisplayView node={drawn[i]?.item ?? node.item}
                values={(drawn[i] as { values?: Values })?.values ?? values} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Displays that move ───────────────────────────────────────────────────────
//
// All three read their settings ONCE, when they appear. The runner rebuilds `values` on every
// render, and a display that restarted whenever it did would jump back to its first frame each
// time anything else on the page changed. The runner keys the stage display by trial and
// phase, so each phase gets a fresh one and nothing carries over between trials.
//
// Timing is taken from the clock on every frame, never counted in frames: a phone that drops
// a frame must still show the stream's fifth letter at 200ms, not at 217.

/** Calls `tick(elapsedMs, sinceLastMs)` on every animation frame until unmounted. */
function useFrames(tick: (elapsed: number, dt: number) => void) {
  const latest = useRef(tick);
  useEffect(() => { latest.current = tick; });
  useEffect(() => {
    let raf = 0;
    const start = performance.now();
    let last = start;
    const loop = (now: number) => {
      // Capped, so a backgrounded tab does not come back and jump every dot at once.
      const dt = Math.min(100, Math.max(0, now - last));
      last = now;
      latest.current(now - start, dt);
      raf = requestAnimationFrame(loop);
    };
    latest.current(0, 0);
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
}

/** A random-dot kinematogram. The arithmetic is in motion.ts; this only draws it. */
function DotsView({ node, values }: { node: Extract<Display, { kind: 'dots' }>; values: Values }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [setup] = useState(() => {
    const params = dotParams({
      coherence: resolve(node.coherence, values),
      direction: resolve(node.direction, values),
      count: resolve(node.count, values),
      speed: resolve(node.speed, values),
      dotSize: resolve(node.dotSize, values),
      size: resolve(node.size, values),
      lifetimeMs: resolve(node.lifetimeMs, values),
      frameMs: resolve(node.frameMs, values),
      noise: resolve(node.noise, values),
      signal: resolve(node.signal, values),
      aperture: resolve(node.aperture, values),
    });
    return {
      params,
      // Seeded from the trial, so a recorded trial can be replayed dot for dot.
      field: dotField(params, seededRandom(Number(values[SEED_KEY] ?? 1) * 31 + 7)),
      dot: color(resolve(node.color, values) as string | undefined),
      background: resolve(node.background, values) === undefined
        ? '#000000'
        : color(resolve(node.background, values) as string),
    };
  });
  // Time owed to the next fixed step, when the dots step at frameMs rather than every frame.
  const pending = useRef(0);

  useFrames((_elapsed, dt) => {
    const { params: p, field } = setup;
    if (dt > 0) {
      if (p.frameMs > 0) {
        // Fixed steps, like the old monitors the papers used. At most a few per frame, so a
        // stall does not turn into a burst.
        pending.current += dt;
        let steps = 0;
        while (pending.current >= p.frameMs && steps < 4) { field.step(p.frameMs); pending.current -= p.frameMs; steps++; }
        if (steps === 4) pending.current = 0;
      } else {
        field.step(dt);
      }
    }

    const el = canvas.current, holder = box.current;
    const ctx = el?.getContext('2d');
    if (!el || !holder || !ctx) return;
    const width = holder.clientWidth;
    if (!width) return;
    const dpr = window.devicePixelRatio || 1;
    const px = Math.round(width * dpr);
    if (el.width !== px) { el.width = px; el.height = px; }
    // Everything below is in the asked size's pixels with the origin at the centre, scaled to
    // whatever room there is — the display looks the same on a phone, only smaller.
    const scale = (width * dpr) / p.size;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, px, px);
    ctx.setTransform(scale, 0, 0, scale, px / 2, px / 2);
    const R = p.size / 2;
    ctx.fillStyle = setup.background;
    ctx.beginPath();
    if (p.aperture === 'square') ctx.rect(-R, -R, p.size, p.size);
    else ctx.arc(0, 0, R, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = setup.dot;
    const r = p.dotSize / 2;
    ctx.beginPath();
    for (const d of field.dots) { ctx.moveTo(d.x + r, d.y); ctx.arc(d.x, d.y, r, 0, 2 * Math.PI); }
    ctx.fill();
  });

  return (
    // The resolved settings are on the element, so what a participant was shown can be read
    // off the page — by a test, or by a lecturer wondering why practice looks so easy.
    <div ref={box} data-display="dots"
      data-coherence={Math.round(setup.params.coherence * 1000) / 10} data-direction={setup.params.direction}
      style={{
      // Never wider than the screen, nor so tall the answer buttons fall off a phone.
      width: `min(${setup.params.size}px, 86vw, 55vh)`, aspectRatio: '1 / 1', flexShrink: 0,
    }}>
      <canvas ref={canvas} style={{ width: '100%', height: '100%', display: 'block' }} aria-hidden />
    </div>
  );
}

/** Items one after another on a fixed clock: RSVP, flicker, apparent motion. */
/** Whether a display plays something as it mounts — a tone, a sound file or a video. */
export function holdsSound(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(holdsSound);
  if (!node || typeof node !== 'object') return false;
  const kind = (node as { kind?: unknown }).kind;
  if (kind === 'tone' || kind === 'sound' || kind === 'video') return true;
  return Object.values(node).some(v => v !== null && typeof v === 'object' && holdsSound(v));
}

function SequenceView({ node, values }: { node: Extract<Display, { kind: 'sequence' }>; values: Values }) {
  const [setup] = useState(() => {
    let entries: { node: Display; values: Values }[] = (node.items ?? []).map(n => ({ node: n, values }));
    if (node.from && node.item) {
      const list = lookup(node.from.replace(/^\{|\}$/g, ''), values);
      const as = node.as ?? 'each';
      // A plain string is a list of its characters — "KBRTX" streams five letters.
      const elements = Array.isArray(list) ? list : typeof list === 'string' ? [...list] : [];
      entries = elements.map(element => ({ node: node.item as Display, values: { ...values, [as]: element } }));
    }
    return {
      entries,
      itemMs: Number(resolve(node.itemMs, values) ?? 0),
      gapMs: Number(resolve(node.gapMs, values) ?? 0),
    };
  });
  const layers = useRef<(HTMLDivElement | null)[]>([]);
  const shown = useRef(-2);
  // A SOUND PLAYS WHEN ITS SLOT COMES, not when the stream starts. Every item is mounted up
  // front so a picture lands on its exact frame — but a tone or sound starts as it mounts,
  // so an auditory stop signal at a 250 ms delay sounded with the letter instead. Items that
  // hold a sound are mounted only when they are reached, and again each time a repeating
  // stream comes back to them.
  const [audible] = useState(() => setup.entries.map(e => holdsSound(e.node)));
  const [entered, setEntered] = useState<number[]>(() => setup.entries.map(() => 0));

  useFrames(elapsed => {
    const i = sequenceIndex(elapsed, setup.entries.length, setup.itemMs, setup.gapMs, !!node.repeat, !!node.hold);
    if (i === shown.current) return;
    shown.current = i;
    if (i >= 0 && audible[i]) setEntered(prev => prev.map((n, k) => (k === i ? n + 1 : n)));
    // Straight onto the elements rather than through React state: every item is already
    // rendered, so changing which one shows costs nothing and lands on this very frame.
    layers.current.forEach((el, k) => { if (el) el.style.visibility = k === i ? 'visible' : 'hidden'; });
  });

  // Every item stacked in one cell, so the stream's footprint is its largest item and the
  // page does not jump as items of different widths come and go.
  return (
    <div data-display="sequence" style={{ display: 'grid', placeItems: 'center', width: '100%' }}>
      {setup.entries.map((entry, k) => (
        <div key={k} ref={el => { layers.current[k] = el; }}
          style={{ gridArea: '1 / 1', width: '100%', display: 'flex', justifyContent: 'center',
            visibility: k === sequenceIndex(0, setup.entries.length, setup.itemMs, setup.gapMs, !!node.repeat, !!node.hold) ? 'visible' : 'hidden' }}>
          {audible[k]
            ? entered[k] > 0 && <DisplayView key={entered[k]} node={entry.node} values={entry.values} />
            : <DisplayView node={entry.node} values={entry.values} />}
        </div>
      ))}
    </div>
  );
}

/** Something gliding (and spinning) from one point to another. */
function MovingView({ node, values }: { node: Extract<Display, { kind: 'moving' }>; values: Values }) {
  const [setup] = useState(() => {
    const n = (v: unknown, fallback: number) => {
      const x = Number(v);
      return v === undefined || !Number.isFinite(x) ? fallback : x;
    };
    const point = (p?: { x: unknown; y: unknown }) => ({
      x: n(resolve(p?.x as number | undefined, values), 0),
      y: n(resolve(p?.y as number | undefined, values), 0),
    });
    const repeat = resolve(node.repeat, values);
    return {
      from: point(node.from),
      to: point(node.to),
      durationMs: Math.max(1, n(resolve(node.durationMs, values), 1000)),
      delayMs: Math.max(0, n(resolve(node.delayMs, values), 0)),
      repeat: (repeat === 'loop' || repeat === 'bounce' ? repeat : 'none') as 'none' | 'loop' | 'bounce',
      spin: n(resolve(node.spin, values), 0),
      hideAtEnd: !!node.hideAtEnd,
    };
  });
  const area = useRef<HTMLDivElement>(null);
  const mover = useRef<HTMLDivElement>(null);

  useFrames(elapsed => {
    const el = mover.current, box = area.current;
    if (!el || !box) return;
    const at = movingAt(elapsed, setup);
    // Offsets are pixels on a laptop; a narrower screen shrinks the whole path, so the
    // object never leaves the screen and the motion keeps its shape.
    const reachX = Math.max(1, Math.abs(setup.from.x), Math.abs(setup.to.x));
    const reachY = Math.max(1, Math.abs(setup.from.y), Math.abs(setup.to.y));
    const s = Math.min(1, (box.clientWidth / 2 - 24) / reachX, (box.clientHeight / 2 - 24) / reachY);
    el.style.transform = `translate(-50%, -50%) translate(${at.x * s}px, ${at.y * s}px) rotate(${at.angle}deg)`;
    el.style.visibility = at.visible ? 'visible' : 'hidden';
  });

  return (
    <div ref={area} data-display="moving" style={{ position: 'relative', width: '100%', height: 'min(400px, 50vh)' }}>
      <div ref={mover} style={{
        position: 'absolute', left: '50%', top: '50%',
        transform: `translate(-50%, -50%) translate(${setup.from.x}px, ${setup.from.y}px)`,
      }}>
        <DisplayView node={node.content} values={values} />
      </div>
    </div>
  );
}

/** What is on screen while a sound plays: the definition's own, or a note. Never nothing. */
function SoundVisual({ visual, values }: { visual?: Display; values: Values }) {
  return visual
    ? <DisplayView node={visual} values={values} />
    : <div className="text-5xl text-gray-500 select-none" aria-hidden>♪</div>;
}

const earOf = (v: unknown): 'both' | 'left' | 'right' => (v === 'left' || v === 'right' ? v : 'both');

/** Plays once, when the phase starts. Stopped if the phase ends first. */
function ToneView({ node, values }: { node: Extract<Display, { kind: 'tone' }>; values: Values }) {
  const [opts] = useState(() => {
    const wave = resolve(node.wave, values);
    const volume = Number(resolve(node.volume, values) ?? 0.3);
    return {
      frequency: Number(resolve(node.frequency, values) ?? 440),
      durationMs: Number(resolve(node.durationMs, values) ?? 300),
      volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.3,
      ear: earOf(resolve(node.ear, values)),
      wave: (['sine', 'square', 'triangle', 'sawtooth'].includes(String(wave)) ? wave : 'sine') as OscillatorType,
    };
  });
  useEffect(() => playTone(opts), [opts]);
  return <div data-display="tone"><SoundVisual visual={node.visual} values={values} /></div>;
}

function SoundView({ node, values }: { node: Extract<Display, { kind: 'sound' }>; values: Values }) {
  const [opts] = useState(() => {
    const volume = Number(resolve(node.volume, values) ?? 1);
    return {
      url: assetUrl(String(resolve(node.src, values) ?? ''), values[ASSET_BASE_KEY]),
      volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1,
      ear: earOf(resolve(node.ear, values)),
    };
  });
  useEffect(() => playSound(opts.url, opts), [opts]);
  return <div data-display="sound"><SoundVisual visual={node.visual} values={values} /></div>;
}

/**
 * A video, from its start, as the phase begins. Ends its phase when it ends (the runner waits
 * for MEDIA_ENDED when the phase has no duration). A browser that will not start it by itself
 * gets a play button; a file that cannot load says so and lets the experiment go on, rather
 * than holding a blank phase until the cap.
 */
function VideoView({ node, values }: { node: Extract<Display, { kind: 'video' }>; values: Values }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<'playing' | 'blocked' | 'failed'>('playing');
  const [opts] = useState(() => {
    const volume = Number(resolve(node.volume, values) ?? 1);
    const width = Number(resolve(node.width, values) ?? 640);
    return {
      url: assetUrl(String(resolve(node.src, values) ?? ''), values[ASSET_BASE_KEY]),
      muted: resolve(node.muted, values) === true,
      volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1,
      width: Number.isFinite(width) && width > 0 ? width : 640,
    };
  });
  const ended = () => window.dispatchEvent(new Event(MEDIA_ENDED));

  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.volume = opts.volume;
    // Started here rather than with autoplay, so a refusal (sound before any tap, a low-power
    // mode) is caught and turned into a button instead of a frozen first frame.
    v.play().catch(() => setState(s => (s === 'failed' ? s : 'blocked')));
  }, [opts]);

  useEffect(() => {
    if (state !== 'failed') return;
    const t = setTimeout(ended, 2500);
    return () => clearTimeout(t);
  }, [state]);

  return (
    <div data-display="video" data-state={state} style={{ position: 'relative', width: '100%', display: 'flex', justifyContent: 'center' }}>
      <video
        ref={ref}
        src={opts.url}
        muted={opts.muted}
        loop={!!node.loop}
        playsInline
        preload="auto"
        onEnded={ended}
        onError={() => setState('failed')}
        style={{ width: opts.width, maxWidth: '100%', maxHeight: '60vh', display: state === 'failed' ? 'none' : 'block', background: '#000' }}
      />
      {state === 'blocked' && (
        <button
          onClick={() => { ref.current?.play().then(() => setState('playing')).catch(() => undefined); }}
          style={{ position: 'absolute', inset: 0, margin: 'auto', width: 96, height: 96, borderRadius: '50%', border: 0,
            background: 'rgba(167,139,250,0.9)', color: '#fff', fontSize: 40, cursor: 'pointer' }}
          aria-label="Play">▶</button>
      )}
      {state === 'failed' && <p style={{ color: '#9ca3af', fontSize: 14 }}>The video could not be loaded.</p>}
    </div>
  );
}

/** A Gabor patch, drawn once into a canvas: a sine grating under a Gaussian window, on grey. */
function GaborView({ node, values }: { node: Extract<Display, { kind: 'gabor' }>; values: Values }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const size = Number(resolve(node.size, values) ?? 200) || 200;
  const orientation = Number(resolve(node.orientation, values) ?? 0) || 0;
  const contrast = Math.min(100, Math.max(0, Number(resolve(node.contrast, values) ?? 100))) / 100;
  const cycles = Number(resolve(node.cycles, values) ?? 5) || 5;
  const phase = (Number(resolve(node.phase, values) ?? 0) || 0) * Math.PI / 180;

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    // Drawn at a fixed resolution and scaled by CSS: the stripes are smooth, so nothing is
    // lost, and a phone never computes more pixels than a laptop.
    const n = 256;
    el.width = n; el.height = n;
    const img = ctx.createImageData(n, n);
    const theta = orientation * Math.PI / 180;
    const sigma = 0.18;
    for (let py = 0; py < n; py++) {
      for (let px = 0; px < n; px++) {
        // Centred, in units of the patch width.
        const x = px / n - 0.5, y = py / n - 0.5;
        // 0° gives vertical stripes; positive angles tilt them clockwise on screen.
        const along = x * Math.cos(theta) + y * Math.sin(theta);
        const envelope = Math.exp(-(x * x + y * y) / (2 * sigma * sigma));
        const lum = 0.5 + 0.5 * contrast * envelope * Math.sin(2 * Math.PI * cycles * along + phase);
        const v = Math.round(Math.min(1, Math.max(0, lum)) * 255);
        const i = (py * n + px) * 4;
        img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v; img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, [orientation, contrast, cycles, phase]);

  return (
    <canvas ref={canvas} data-display="gabor" data-orientation={orientation} aria-hidden
      style={{ width: `min(${size}px, 60vw, 40vh)`, aspectRatio: '1 / 1', display: 'block', borderRadius: 4 }} />
  );
}

/**
 * The square a `spot` sits in and a `location` answer is tapped in — one formula, so the two
 * are always the same size on the same screen.
 */
/**
 * The longest run of text that will not wrap, in characters: each line for monospace (laid
 * out exactly as written), otherwise the longest word — a sentence wraps between words.
 */
export function longestUnbroken(text: string, mono: boolean): number {
  const parts = mono ? text.split('\n') : text.split(/\s+/);
  return parts.reduce((n, part) => Math.max(n, part.length), 0);
}

/** The viewBox a path is drawn in, and its shape. Anything unreadable falls back to 200×200. */
export function svgBox(viewBox: string | undefined): { viewBox: string; w: number; h: number } {
  const n = String(viewBox ?? '').trim().split(/[\s,]+/).map(Number);
  if (n.length === 4 && n.every(Number.isFinite) && n[2] > 0 && n[3] > 0) {
    return { viewBox: n.join(' '), w: n[2], h: n[3] };
  }
  return { viewBox: '0 0 200 200', w: 200, h: 200 };
}

export function squareSide(size: number | undefined): string {
  return `min(${size ?? 320}px, 86vw, 50vh)`;
}

export function DisplayView({ node, values }: { node: Display; values: Values }) {
  // A missing child — a `positioned` with no content — used to throw here and take the whole
  // trial screen with it. The validator reports it; this keeps an old definition running.
  if (!node || typeof node !== 'object') return null;
  switch (node.kind) {
    case 'dots':
      return <DotsView node={node} values={values} />;

    case 'sequence':
      return <SequenceView node={node} values={values} />;

    case 'moving':
      return <MovingView node={node} values={values} />;

    case 'tone':
      return <ToneView node={node} values={values} />;

    case 'sound':
      return <SoundView node={node} values={values} />;

    case 'video':
      return <VideoView node={node} values={values} />;

    case 'gabor':
      return <GaborView node={node} values={values} />;

    case 'spot': {
      const x = Math.min(1, Math.max(0, Number(resolve(node.x, values) ?? 0.5) || 0));
      const y = Math.min(1, Math.max(0, Number(resolve(node.y, values) ?? 0.5) || 0));
      const dot = Number(resolve(node.dotSize, values) ?? 22) || 22;
      return (
        <div data-display="spot" style={{
          position: 'relative', width: squareSide(node.size), aspectRatio: '1 / 1',
          border: '2px solid #64748b', borderRadius: 8, boxSizing: 'border-box',
        }}>
          <div aria-hidden style={{
            position: 'absolute', left: `${x * 100}%`, top: `${y * 100}%`,
            width: dot, height: dot, marginLeft: -dot / 2, marginTop: -dot / 2, borderRadius: '50%',
            background: color(resolve(node.color, values) as string | undefined),
          }} />
        </div>
      );
    }

    // Everything in the same place, the first at the back: a letter stream over moving dots.
    case 'overlay':
      return (
        <div data-display="overlay" style={{ display: 'grid', placeItems: 'center', width: '100%' }}>
          {(node.items ?? []).map((item, i) => (
            <div key={i} style={{ gridArea: '1 / 1', zIndex: i, width: '100%', display: 'flex', justifyContent: 'center' }}>
              <DisplayView node={item} values={values} />
            </div>
          ))}
        </div>
      );

    // A different display depending on the trial, for a block interleaving two tasks. The
    // fallback is deliberate: a case that does not exist would otherwise be a blank screen
    // mid-experiment, and the validator catches the missing case before anyone runs it.
    case 'switch': {
      const chosen = String(lookup(node.by, values));
      const branch = node.cases[chosen] ?? Object.values(node.cases)[0];
      return branch ? <DisplayView node={branch} values={values} /> : <div />;
    }

    case 'blank':
      return <div />;

    case 'fixation':
      return <div className="text-4xl text-gray-500 select-none">{node.symbol ?? '+'}</div>;

    case 'mask':
      return (
        <div className="text-4xl text-gray-400 select-none" style={{ fontFamily: 'monospace' }}>
          {node.pattern ?? '####'}
        </div>
      );

    case 'text': {
      // `textHe` only where the text is something the participant READS — a question, an
      // instruction beside the scale. A stimulus word is not translated, which is why this
      // is opt-in rather than a required pair.
      const rtl = values[LANGUAGE_KEY] === 'he';
      const source = rtl && node.textHe !== undefined ? node.textHe : node.text;
      const text = resolve(source, values) ?? '';
      // A stimulus must never run off the screen. The size a definition asks for is what it
      // gets on a laptop; on a phone the longest Hebrew colour word at 96px is wider than
      // the display, and half of it would simply be missing — which a participant reads as
      // part of the task rather than as a fault.
      //
      // Scaled by the number of characters, taking a character as roughly 0.6em, against 92%
      // of the viewport. `min` means this only ever makes text smaller.
      const asked = Number(resolve(node.size, values) ?? 40);
      // What has to fit on one line is the longest thing that cannot wrap: the whole string
      // for a single word, each line for monospace (kept as written), and the longest WORD
      // for a sentence — a sentence wraps, so measuring all of it as one line shrank every
      // question and scenario to an unreadable size on a phone.
      const chars = Math.max(1, longestUnbroken(String(text), node.font === 'mono'));
      // 86vw, not 100: the runner pads the stage by 24px a side, so the space a stimulus
      // actually has is narrower than the window. 0.68em per character rather than 0.6,
      // because these are capitals — AMARILLO at 8 characters was the one that overflowed.
      const fitted = `min(${asked}px, ${(86 / (chars * 0.68)).toFixed(2)}vw)`;
      // ONE WORD STAYS ON ONE LINE. A stimulus broken across two lines is not the stimulus:
      // the eye reads it in two fixations instead of one, which is the thing being timed.
      // Only text with a space in it may wrap, which is instructions rather than stimuli.
      const oneWord = !/\s/.test(String(text));
      // Direction follows the CONTENT, not the run's language. A string of neutral
      // characters — "_ _ ? _", marking which position is being asked about — has no
      // direction of its own, so it takes the surrounding one and silently mirrors on a
      // Hebrew run: the marker would point at the second letter while the question is about
      // the third, and nothing on screen would say so.
      // An explicit direction wins, for text whose content cannot decide — a marker made of
      // underscores and a question mark has no direction of its own and would otherwise take
      // the one around it, pointing at the letter from the wrong end.
      const hebrew = /[֐-׿]/.test(String(text));
      return (
        <div
          className="select-none"
          dir={node.dir ?? (hebrew ? 'rtl' : 'ltr')}
          style={{
            fontSize: fitted,
            maxWidth: '86vw',
            // Only text with a space in it may wrap.
            overflowWrap: oneWord ? undefined : 'break-word',
            textAlign: 'center',
            color: color(resolve(node.color, values) as string | undefined),
            fontFamily: node.font === 'mono' ? 'monospace' : undefined,
            // HTML collapses runs of spaces, so "H   H" renders as "H H" and any stimulus
            // built from alignment — a compound letter, a grid, a matrix — comes out
            // silently wrong. Asking for mono IS the request for alignment to be kept.
            //
            // `nowrap` for a single word, so a stimulus is never split across two lines: the
            // size above is what keeps it on the screen, not wrapping.
            whiteSpace: node.font === 'mono' ? 'pre' : oneWord ? 'nowrap' : undefined,
          }}
        >
          {String(text)}
        </div>
      );
    }

    case 'shape':
      return <ShapeView node={node} values={values} />;

    case 'svgPath': {
      const size = Number(resolve(node.size, values) ?? 200);
      const d = String(resolve(node.d, values) ?? '');
      // Only the path data is used. Nothing here is markup, so a definition — which may
      // have come from the /create page — cannot put anything of its own into the page.
      // Light by default: these sit on the runtime's dark surface, where the original's
      // near-black fill on a white card would be invisible.
      const paint = color(resolve(node.color, values) as string | undefined) || '#e5e7eb';
      // A LINE DRAWING HAS NO AREA. Filled, a Müller-Lyer figure, a bisection line or any
      // outline draws nothing at all — so `stroke` asks for the path to be drawn as a line,
      // in the same colour, with no fill.
      const stroked = node.stroke === true || node.strokeWidth !== undefined;
      const strokeWidth = Number(resolve(node.strokeWidth, values) ?? 3);
      // The box takes the viewBox's shape: `size` is the WIDTH, and the height follows. A
      // wide figure in a fixed square was shrunk to fit and left as a thin strip in the
      // middle. Never wider than the screen.
      const box = svgBox(node.viewBox);
      return (
        <svg width={size} height={(size * box.h) / box.w} viewBox={box.viewBox}
          xmlns="http://www.w3.org/2000/svg" aria-hidden
          style={{ display: 'block', maxWidth: '100%', height: 'auto' }}>
          {stroked
            ? <path d={d} fill="none" stroke={paint} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
            : <path d={d} fill={paint} />}
        </svg>
      );
    }

    case 'image': {
      const size = Number(resolve(node.size, values) ?? 180);
      const rotation = Number(resolve(node.rotation, values) ?? 0);
      return (
        // eslint-disable-next-line @next/next/no-img-element -- src is data-driven, so next/image cannot optimise it
        <img
          src={assetUrl(String(resolve(node.src, values) ?? ''), values[ASSET_BASE_KEY])}
          alt=""
          width={size}
          height={size}
          // The asked-for size on a laptop, and no more than the screen allows on a phone.
          // Two 200px figures side by side are 448px with their gap, which is wider than a
          // phone — half of the right-hand one was simply not there. Height is capped too,
          // or a tall stimulus is cut off at the bottom with the buttons below it.
          style={{
            transform: `rotate(${rotation}deg)`,
            display: 'block',
            objectFit: 'contain',
            maxWidth: '100%',
            maxHeight: '55vh',
            height: 'auto',
          }}
        />
      );
    }

    // Two pictures cut at the same height and joined flush. Both halves are absolutely
    // placed inside a fixed square, so the composite occupies exactly the space a whole
    // image would — a container that grew with the offset would move the face on screen and
    // give the misalignment away before anyone looked at it.
    case 'composite': {
      const size = Number(resolve(node.size, values) ?? 240);
      const cut = Number(resolve(node.cut, values) ?? 0.55);
      const offset = Math.round(size * Number(resolve(node.offset, values) ?? 0));
      const topH = Math.round(size * cut);
      const src = (v: unknown) => assetUrl(String(resolve(v as string, values) ?? ''), values[ASSET_BASE_KEY]);
      const whole: React.CSSProperties = {
        width: size, height: size, objectFit: 'cover', display: 'block',
      };
      return (
        <div style={{ position: 'relative', width: size, height: size, flexShrink: 0, userSelect: 'none' }}>
          <div style={{ position: 'absolute', top: 0, left: 0, width: size, height: topH, overflow: 'hidden' }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- src is data-driven */}
            <img src={src(node.top)} alt="" draggable={false} style={whole} />
          </div>
          {/* The lower half is what slides; pulled up by the cut so its own image lines up. */}
          <div style={{
            position: 'absolute', top: topH, left: offset,
            width: size, height: size - topH, overflow: 'hidden',
          }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- src is data-driven */}
            <img src={src(node.bottom)} alt="" draggable={false} style={{ ...whole, marginTop: -topH }} />
          </div>
        </div>
      );
    }

    case 'pair':
      return (
        // Bounded to the screen, and the gap shrinks with it: a pair of figures at their
        // full size is wider than a phone, and the right-hand one went off the edge.
        // Two pieces of TEXT are narrow, so they keep the asked gap up to a quarter of the
        // screen: capped at 6vw, size congruity's two digits sat 20px apart for an asked 120.
        <div className="flex items-center justify-center"
          style={{ gap: `min(${node.gap ?? 40}px, ${node.left?.kind === 'text' && node.right?.kind === 'text' ? 25 : 6}vw)`, maxWidth: '100%', width: '100%' }}>
          {/* Each half in a box that is allowed to shrink. A flex item defaults to
              `min-width: auto`, which is its intrinsic width — so two 200px figures simply
              refuse to fit a 375px screen and the right-hand one goes over the edge. */}
          {[node.left, node.right].map((half, i) => (
            <div key={i} style={{ minWidth: 0, flex: '0 1 auto', display: 'flex', justifyContent: 'center' }}>
              <DisplayView node={half} values={values} />
            </div>
          ))}
        </div>
      );

    case 'stack':
      return (
        <div className="flex flex-col items-center gap-4">
          {node.items.map((item, i) => <DisplayView key={i} node={item} values={values} />)}
        </div>
      );

    case 'row':
      return (
        // Explicitly left-to-right: "left box" must mean the left of the screen even when an
        // ancestor sets dir="rtl" for a Hebrew run.
        <div className="flex items-center justify-center"
          style={{ gap: `min(${node.gap ?? 40}px, 6vw)`, direction: 'ltr' }}>
          {node.items.map((item, i) => <DisplayView key={i} node={item} values={values} />)}
        </div>
      );

    case 'frame': {
      const size = Number(resolve(node.size, values) ?? 120);
      const border = resolve(node.color, values) as string | undefined;
      const thickness = Number(resolve(node.thickness, values) ?? 2);
      return (
        // Capped by viewport width so two boxes and a cue still fit side by side on a phone.
        <div style={{
          width: `min(${size}px, 22vw)`, height: `min(${size}px, 22vw)`, flexShrink: 0,
          border: `${thickness}px solid ${border ? color(border) : '#71717a'}`, borderRadius: 8,
          display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box',
        }}>
          {node.content && <DisplayView node={node.content} values={values} />}
        </div>
      );
    }

    case 'array':
      return <ArrayView node={node} values={values} />;

    case 'positioned': {
      // A 2×2 grid (Rogers & Monsell's task switching: the quadrant says which task) puts the
      // corners closer, so four touching cells fit a phone: each cell is twice the offset.
      const grid = node.grid === true;
      const offset = grid ? GRID_OFFSET : POSITIONED_OFFSET;
      const where = String(resolve(node.at, values) ?? 'center');
      const sideways = where.endsWith('left') || where.endsWith('right');
      const style: React.CSSProperties = {
        position: 'absolute',
        ...positionedPlace(where, offset),
        transform: 'translate(-50%, -50%)',
        // Centred on a point near the edge, something wide ran off the screen: the IAT's
        // "Flower or Pleasant" at top-left touched the edge. Twice the distance to the edge
        // is all the room there is, so it wraps inside it. Measured from the SCREEN, not the
        // box: inside a stack the box can measure 0 wide (its places are offsets, so they
        // still land right), and a share of that broke a label into one letter per line.
        ...(sideways ? { maxWidth: `calc(2 * (50vw - ${offset}) - 16px)`, textAlign: 'center' as const } : {}),
      };

      return (
        <div style={{ position: 'relative', width: '100%', height: 400 }}>
          {grid ? (
            <div data-grid aria-hidden style={{
              position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
              width: `calc(4 * ${GRID_OFFSET})`, height: `calc(4 * ${GRID_OFFSET})`,
              border: '2px solid #4b5563',
              backgroundImage: 'linear-gradient(#4b5563, #4b5563), linear-gradient(#4b5563, #4b5563)',
              backgroundSize: '2px 100%, 100% 2px',
              backgroundPosition: 'center, center',
              backgroundRepeat: 'no-repeat',
            }} />
          ) : (
            /* Fixation stays visible so the eyes have somewhere to be during cueing. */
            <div style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }}>
              <div className="text-3xl text-gray-600 select-none">+</div>
            </div>
          )}
          <div style={style}>
            <DisplayView node={node.content} values={values} />
          </div>
        </div>
      );
    }

    // A kind this site does not draw. The validator refuses one before anyone runs it, but a
    // definition saved before that check existed still reaches here — and a blank screen
    // mid-experiment is the one failure a participant cannot report, so say what is missing.
    default:
      return (
        <p className="text-amber-400 text-sm" data-display="unknown">
          This display (&ldquo;{String((node as { kind?: unknown })?.kind)}&rdquo;) is not one this site can draw.
        </p>
      );
  }
}
