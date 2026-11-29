// Mouse tracking: what the pointer did on its way to an answer.
//
// A choice answered with `track: true` records the pointer from the moment the question
// appears until the click. The path itself says how strongly the other answer pulled — a
// curve toward the option not chosen is the measure of mouse-tracking studies (Freeman &
// Ambady's MouseTracker): competition between categories, response conflict, attitudes.
//
// Positions are fractions of the response area (x 0 at its left, y 0 at its top), so a phone
// and a laptop give paths on the same scale. Pure, so the offline tests can use it.

export interface PointerSample { t: number; x: number; y: number }

/** Points in the time-normalised path, as MouseTracker uses (it uses 101; 21 keeps rows small). */
export const PATH_POINTS = 21;

/** What is stored, with these names, on a tracked trial's row. */
export interface TrackMeasures {
  /** "mouse", "touch" or "pen" — a finger only moves the pointer while touching, so touch paths are not comparable. */
  track_pointer: string;
  /** Milliseconds from the question to the first real movement. */
  track_initiation_ms: number | null;
  /** The furthest the path strays from the straight line start→end, as a fraction of that line's length. */
  track_max_deviation: number | null;
  /** How often the horizontal direction reverses — indecision. */
  track_x_flips: number | null;
  /** The path at PATH_POINTS evenly spaced moments: [[x, y], …], rounded. */
  track_path: [number, number][] | null;
}

export const TRACK_FIELDS: (keyof TrackMeasures)[] =
  ['track_pointer', 'track_initiation_ms', 'track_max_deviation', 'track_x_flips', 'track_path'];

const round = (v: number) => Math.round(v * 1000) / 1000;

/** Movement smaller than this (a fraction of the area) is a hand resting on the mouse, not a decision. */
const STILL = 0.015;
const JITTER = 0.005;

export function trackMeasures(samples: PointerSample[], pointer: string): TrackMeasures {
  const none: TrackMeasures = {
    track_pointer: pointer || 'none',
    track_initiation_ms: null, track_max_deviation: null, track_x_flips: null, track_path: null,
  };
  const s = samples.filter(p => Number.isFinite(p.t) && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (s.length < 2) return none;

  const start = s[0];
  const end = s[s.length - 1];

  const moved = s.find(p => Math.hypot(p.x - start.x, p.y - start.y) > STILL);
  const initiation = moved ? Math.max(0, Math.round(moved.t - start.t)) : null;

  // Perpendicular distance from the straight line start→end, over that line's length.
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  let maxDev: number | null = null;
  if (length > STILL) {
    maxDev = 0;
    for (const p of s) {
      const d = Math.abs(dx * (p.y - start.y) - dy * (p.x - start.x)) / length;
      if (d > maxDev) maxDev = d;
    }
    maxDev = round(maxDev / length);
  }

  // Direction reversals on x, ignoring jitter.
  let flips = 0;
  let direction = 0;
  let anchor = start.x;
  for (const p of s) {
    const step = p.x - anchor;
    if (Math.abs(step) < JITTER) continue;
    const now = Math.sign(step);
    if (direction !== 0 && now !== direction) flips++;
    direction = now;
    anchor = p.x;
  }

  // Resampled at evenly spaced moments, by linear interpolation.
  const t0 = start.t;
  const span = end.t - t0;
  const path: [number, number][] = [];
  let j = 0;
  for (let k = 0; k < PATH_POINTS; k++) {
    const t = span > 0 ? t0 + (span * k) / (PATH_POINTS - 1) : t0;
    while (j < s.length - 2 && s[j + 1].t < t) j++;
    const a = s[j];
    const b = s[Math.min(j + 1, s.length - 1)];
    const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
    path.push([round(a.x + (b.x - a.x) * f), round(a.y + (b.y - a.y) * f)]);
  }

  return {
    track_pointer: pointer || 'none',
    track_initiation_ms: initiation,
    track_max_deviation: maxDev,
    track_x_flips: flips,
    track_path: path,
  };
}
