// The arithmetic behind the displays that move: dots, streams and gliding objects.
//
// Kept apart from the React views so it can be tested without a browser — a dot field whose
// signal share is off by a factor of ten looks exactly like a working one on screen, and the
// only way to catch that is to count. The views do nothing but draw what these return.

/** What a `dots` display resolves to, with every default filled in. */
export interface DotParams {
  /** Share of signal dots, 0–1. */
  coherence: number;
  /** Signal direction in degrees: 0 right, 90 up. */
  direction: number;
  count: number;
  /** Pixels per second at the asked size. */
  speed: number;
  /** Aperture diameter in pixels at the asked size. */
  size: number;
  dotSize: number;
  /** Replot a dot after this long; 0 means it lives until it leaves the aperture. */
  lifetimeMs: number;
  /** Step at this interval; 0 means on every animation frame. */
  frameMs: number;
  noise: 'position' | 'direction' | 'walk';
  signal: 'same' | 'fresh';
  aperture: 'circle' | 'square';
}

/** The most dots a display will draw. More is a slide show on a phone, not an experiment. */
export const MAX_DOTS = 1000;

const num = (v: unknown, fallback: number) => {
  const n = Number(v);
  return v === undefined || v === null || v === '' || !Number.isFinite(n) ? fallback : n;
};
const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  (allowed as readonly unknown[]).includes(v) ? (v as T) : fallback;

/**
 * Fills in defaults and clamps everything to something drawable.
 *
 * `coherence` is a percent. Clamped rather than rejected: the validator reports a literal
 * out of range, and a value that arrives out of range from data should still draw something
 * sensible rather than nothing.
 */
export function dotParams(raw: Record<string, unknown>): DotParams {
  return {
    coherence: Math.min(1, Math.max(0, num(raw.coherence, 0) / 100)),
    direction: num(raw.direction, 0),
    count: Math.round(Math.min(MAX_DOTS, Math.max(1, num(raw.count, 100)))),
    speed: Math.max(0, num(raw.speed, 120)),
    size: Math.max(40, num(raw.size, 360)),
    dotSize: Math.max(1, num(raw.dotSize, 4)),
    lifetimeMs: Math.max(0, num(raw.lifetimeMs, 0)),
    frameMs: Math.max(0, num(raw.frameMs, 0)),
    noise: pick(raw.noise, ['position', 'direction', 'walk'] as const, 'position'),
    signal: pick(raw.signal, ['same', 'fresh'] as const, 'same'),
    aperture: pick(raw.aperture, ['circle', 'square'] as const, 'circle'),
  };
}

export interface Dot {
  /** Position relative to the aperture centre, in asked-size pixels; y grows DOWN. */
  x: number;
  y: number;
  age: number;
  signal: boolean;
  /** A noise dot's own heading, in radians, for `noise: "direction"`. */
  heading: number;
}

export interface DotField {
  dots: Dot[];
  /** Advance by this many milliseconds. */
  step(ms: number): void;
}

/**
 * A field of dots, advanced in steps.
 *
 * The number of signal dots is EXACT — round(coherence × count) — never a coin flip per dot.
 * At 5% of 100 dots a per-dot flip gives anywhere from 1 to 10 signal dots from one trial to
 * the next, which is a different coherence on every trial and noise in exactly the measure
 * the experiment is about.
 */
export function dotField(p: DotParams, random: () => number): DotField {
  const R = p.size / 2;
  const signalCount = Math.round(p.coherence * p.count);

  const inside = (x: number, y: number) =>
    p.aperture === 'square' ? Math.abs(x) <= R && Math.abs(y) <= R : x * x + y * y <= R * R;

  const place = (): { x: number; y: number } => {
    if (p.aperture === 'square') return { x: (random() * 2 - 1) * R, y: (random() * 2 - 1) * R };
    // sqrt for an even density: uniform radii crowd the centre.
    const a = random() * 2 * Math.PI, d = Math.sqrt(random()) * R;
    return { x: Math.cos(a) * d, y: Math.sin(a) * d };
  };

  const dots: Dot[] = Array.from({ length: p.count }, (_, i) => ({
    ...place(),
    // Ages staggered, so a limited lifetime does not replot every dot on the same frame.
    age: p.lifetimeMs ? random() * p.lifetimeMs : 0,
    signal: i < signalCount,
    heading: random() * 2 * Math.PI,
  }));

  /** A fresh random set of exactly `signalCount` dots. */
  const reassign = () => {
    const order = dots.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    dots.forEach(d => { d.signal = false; });
    for (let k = 0; k < signalCount; k++) dots[order[k]].signal = true;
  };

  const angle = (p.direction * Math.PI) / 180;
  // Screen y grows downward, so "up" (90°) is a NEGATIVE y step.
  const sx = Math.cos(angle), sy = -Math.sin(angle);

  return {
    dots,
    step(ms: number) {
      if (p.signal === 'fresh') reassign();
      const travel = (p.speed * ms) / 1000;
      for (const d of dots) {
        d.age += ms;
        if (p.lifetimeMs && d.age >= p.lifetimeMs) {
          Object.assign(d, place());
          d.age = 0;
          continue;
        }
        if (d.signal) {
          d.x += sx * travel;
          d.y += sy * travel;
        } else if (p.noise === 'position') {
          Object.assign(d, place());
        } else {
          const h = p.noise === 'walk' ? random() * 2 * Math.PI : d.heading;
          d.x += Math.cos(h) * travel;
          d.y -= Math.sin(h) * travel;
        }
        if (!inside(d.x, d.y)) {
          Object.assign(d, place());
          d.age = 0;
        }
      }
    },
  };
}

/**
 * Which item of a stream is on screen `elapsed` ms in, or -1 for a gap or after the end.
 *
 * Computed from the elapsed time every frame rather than counted frame by frame, so a frame
 * the browser drops does not push every later item late.
 */
export function sequenceIndex(elapsed: number, count: number, itemMs: number, gapMs: number, repeat: boolean, hold = false): number {
  if (count <= 0 || !(itemMs > 0)) return -1;
  const period = itemMs + Math.max(0, gapMs);
  let slot = Math.floor(Math.max(0, elapsed) / period);
  // Held: the last item, once reached, stays until the phase ends — no gap, no clearing.
  if (hold && !repeat && slot >= count - 1) return count - 1;
  if (slot >= count) {
    if (!repeat) return -1;
    slot %= count;
  }
  return Math.max(0, elapsed) % period < itemMs ? slot : -1;
}

/** How long a stream takes once through. */
export function sequenceLength(count: number, itemMs: number, gapMs: number): number {
  return Math.max(0, count) * (Math.max(0, itemMs) + Math.max(0, gapMs));
}

/** Where a `moving` display is `elapsed` ms in. */
export function movingAt(
  elapsed: number,
  o: {
    from: { x: number; y: number };
    to: { x: number; y: number };
    durationMs: number;
    delayMs: number;
    repeat: 'none' | 'loop' | 'bounce';
    spin: number;
    hideAtEnd: boolean;
  },
): { x: number; y: number; angle: number; visible: boolean } {
  const t = Math.max(0, elapsed - o.delayMs);
  const d = o.durationMs > 0 ? o.durationMs : 1;
  let f: number;
  let arrived = false;
  if (o.repeat === 'loop') f = (t % d) / d;
  else if (o.repeat === 'bounce') {
    const u = (t % (2 * d)) / d;
    f = u <= 1 ? u : 2 - u;
  } else {
    f = Math.min(1, t / d);
    arrived = t >= d;
  }
  return {
    x: o.from.x + (o.to.x - o.from.x) * f,
    y: o.from.y + (o.to.y - o.from.y) * f,
    angle: (o.spin * t) / 1000,
    visible: !(o.hideAtEnd && arrived),
  };
}
