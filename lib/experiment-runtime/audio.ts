// Sound for the `tone` and `sound` displays.
//
// Browsers refuse to play audio until the person has interacted with the page, and an
// AudioContext created before that starts "suspended" — silently. The participant always
// presses Begin before the first trial, so the context is created (or resumed) on the first
// tap or key press anywhere, and every sound after that plays. A sound requested before any
// gesture is skipped rather than queued: playing it late would put it in the wrong phase.

type Ear = 'both' | 'left' | 'right';

let context: AudioContext | null = null;
let unlocked = false;
const buffers = new Map<string, Promise<AudioBuffer | null>>();

/** How many sounds have started, for tests that cannot hear. */
declare global {
  interface Window { __cognitivesSounds?: number; webkitAudioContext?: typeof AudioContext }
}

function get(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!context) {
    const Ctor = window.AudioContext ?? window.webkitAudioContext;
    if (!Ctor) return null;
    try { context = new Ctor(); } catch { return null; }
  }
  if (context.state === 'suspended') void context.resume().catch(() => {});
  return context;
}

/** Installs the one-time unlock on the first gesture. Safe to call any number of times. */
export function unlockAudioOnGesture() {
  if (typeof window === 'undefined' || unlocked) return;
  unlocked = true;
  const wake = () => { get(); };
  window.addEventListener('pointerdown', wake, { passive: true });
  window.addEventListener('keydown', wake);
}

/** Routes a source to one ear, both, or (for older browsers without panning) both. */
function routed(ctx: AudioContext, ear: Ear, gain: GainNode): AudioNode {
  if (ear === 'both' || typeof ctx.createStereoPanner !== 'function') {
    gain.connect(ctx.destination);
    return gain;
  }
  const pan = ctx.createStereoPanner();
  pan.pan.value = ear === 'left' ? -1 : 1;
  gain.connect(pan).connect(ctx.destination);
  return gain;
}

function counted() {
  if (typeof window !== 'undefined') window.__cognitivesSounds = (window.__cognitivesSounds ?? 0) + 1;
}

/**
 * A pure tone. Ramped in and out over 5ms: a tone that starts and stops abruptly clicks,
 * and the click is a second, louder stimulus nobody asked for.
 */
export function playTone(opts: { frequency: number; durationMs: number; volume: number; ear: Ear; wave: OscillatorType }): () => void {
  const ctx = get();
  if (!ctx || ctx.state !== 'running') return () => {};
  const now = ctx.currentTime;
  const seconds = Math.max(0.01, opts.durationMs / 1000);
  const ramp = Math.min(0.005, seconds / 4);
  const osc = ctx.createOscillator();
  osc.type = opts.wave;
  osc.frequency.value = opts.frequency;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, now);
  gain.gain.linearRampToValueAtTime(opts.volume, now + ramp);
  gain.gain.setValueAtTime(opts.volume, now + seconds - ramp);
  gain.gain.linearRampToValueAtTime(0, now + seconds);
  osc.connect(gain);
  routed(ctx, opts.ear, gain);
  osc.start(now);
  osc.stop(now + seconds + 0.01);
  counted();
  return () => { try { osc.stop(); } catch { /* already stopped */ } };
}

/** A sound file, decoded once and cached. */
export function playSound(url: string, opts: { volume: number; ear: Ear }): () => void {
  const ctx = get();
  if (!ctx || ctx.state !== 'running' || !url) return () => {};
  let stopped = false;
  let source: AudioBufferSourceNode | null = null;
  if (!buffers.has(url)) {
    buffers.set(url, fetch(url)
      .then(r => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
      .then(data => ctx.decodeAudioData(data))
      .catch(() => null));
  }
  void buffers.get(url)!.then(buffer => {
    if (!buffer || stopped) return;
    source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = opts.volume;
    source.connect(gain);
    routed(ctx, opts.ear, gain);
    source.start();
    counted();
  });
  return () => { stopped = true; try { source?.stop(); } catch { /* already stopped */ } };
}
