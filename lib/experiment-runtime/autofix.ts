// Mechanical repairs for the slips a model makes most often, applied before validation.
//
// Every one of these used to cost a repair round — a second paid call to fix a field name —
// or, worse, got past validation and drew nothing. Each fix here has exactly ONE reasonable
// meaning: `position` on a positioned display can only have meant `at`; a button value of
// the number 135 can only have meant "135". Anything that needs judgement (is 0.05 coherence
// 5% or 0.05%?) is left for the validator to report and the model to decide.
//
// Pure and idempotent: it never throws, never mutates its input, and running it twice
// changes nothing the second time. It also runs where a definition is LOADED, so an older
// saved definition with one of these slips runs correctly without anyone re-publishing it.

import type { ExperimentDefinition } from './schema';

export interface AutofixResult {
  definition: ExperimentDefinition;
  /** One line per change, for the lecturer and the logs. Empty when nothing was touched. */
  fixes: string[];
}

/** Display kinds a model invents, and the real kind each one can only mean. */
const KIND_ALIASES: Record<string, { kind: string; requires?: string[] }> = {
  rdk: { kind: 'dots', requires: ['coherence'] },
  randomDots: { kind: 'dots', requires: ['coherence'] },
  randomDotKinematogram: { kind: 'dots', requires: ['coherence'] },
  movingDots: { kind: 'dots', requires: ['coherence'] },
  dotMotion: { kind: 'dots', requires: ['coherence'] },
  rsvp: { kind: 'sequence', requires: ['itemMs'] },
  stream: { kind: 'sequence', requires: ['itemMs'] },
  fixationCross: { kind: 'fixation' },
  cross: { kind: 'fixation' },
  empty: { kind: 'blank' },
  none: { kind: 'blank' },
  label: { kind: 'text', requires: ['text'] },
  word: { kind: 'text', requires: ['text'] },
  layers: { kind: 'overlay', requires: ['items'] },
  layered: { kind: 'overlay', requires: ['items'] },
  box: { kind: 'frame' },
  beep: { kind: 'tone', requires: ['frequency'] },
  pureTone: { kind: 'tone', requires: ['frequency'] },
  audio: { kind: 'sound', requires: ['src'] },
  soundFile: { kind: 'sound', requires: ['src'] },
  movie: { kind: 'video', requires: ['src'] },
  clip: { kind: 'video', requires: ['src'] },
  videoFile: { kind: 'video', requires: ['src'] },
  grating: { kind: 'gabor', requires: ['orientation'] },
  gaborPatch: { kind: 'gabor', requires: ['orientation'] },
};

/** Response kinds a model invents for "press one of these buttons". */
const CHOICE_ALIASES = new Set(['buttons', 'button', 'keypress', 'keyboard', 'key', 'buttonChoice', 'forcedChoice']);

export function autofix(input: ExperimentDefinition): AutofixResult {
  if (!input || typeof input !== 'object') return { definition: input, fixes: [] };
  let def: ExperimentDefinition;
  try {
    def = structuredClone(input);
  } catch {
    return { definition: input, fixes: [] };
  }
  const fixes: string[] = [];
  const note = (line: string) => { if (!fixes.includes(line)) fixes.push(line); };

  const fixDisplay = (node: unknown, at: string): void => {
    if (Array.isArray(node)) { node.forEach((n, i) => fixDisplay(n, `${at} #${i + 1}`)); return; }
    if (!node || typeof node !== 'object') return;
    const d = node as Record<string, unknown>;
    if (typeof d.kind === 'string') {
      const alias = KIND_ALIASES[d.kind];
      if (alias && (alias.requires ?? []).every(field => d[field] !== undefined)) {
        note(`${at}: display kind "${d.kind}" read as "${alias.kind}".`);
        d.kind = alias.kind;
      }
      if (d.kind === 'positioned') {
        if (d.at === undefined && d.position !== undefined) { d.at = d.position; delete d.position; note(`${at}: "position" read as "at".`); }
        if (d.content === undefined && d.item !== undefined) { d.content = d.item; delete d.item; note(`${at}: "item" read as "content".`); }
        if (d.content === undefined && d.display !== undefined) { d.content = d.display; delete d.display; note(`${at}: "display" read as "content".`); }
      }
      if (d.kind === 'text' && d.text === undefined) {
        for (const alt of ['content', 'value', 'label', 'word']) {
          if (typeof d[alt] === 'string' || typeof d[alt] === 'number') {
            d.text = d[alt]; delete d[alt];
            note(`${at}: "${alt}" read as "text".`);
            break;
          }
        }
      }
      if (d.kind === 'text' && typeof d.text === 'number') { d.text = String(d.text); }
      // A path that is never closed is a line drawing — filled, it draws nothing (a line has
      // no area) or the wrong thing (a V filled is a triangle). Only a literal path can be
      // read; one bound to an item is left as written.
      if (d.kind === 'svgPath' && typeof d.d === 'string' && d.d.trim() !== '' && !d.d.includes('{')
        && !/[zZ]/.test(d.d) && d.stroke === undefined && d.strokeWidth === undefined) {
        d.stroke = true;
        note(`${at}: the path is never closed, so it is drawn as lines ("stroke": true).`);
      }
      if ((d.kind === 'stack' || d.kind === 'row' || d.kind === 'overlay') && d.items === undefined && Array.isArray(d.children)) {
        d.items = d.children; delete d.children;
        note(`${at}: "children" read as "items".`);
      }
    }
    for (const [key, value] of Object.entries(d)) {
      if (value && typeof value === 'object') fixDisplay(value, at);
      void key;
    }
  };

  const fixNumber = (holder: Record<string, unknown>, key: string, at: string) => {
    const v = holder[key];
    if (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*(ms)?\s*$/i.test(v)) {
      holder[key] = Number(v.replace(/ms/i, '').trim());
      note(`${at}: "${key}" "${v}" read as the number ${holder[key]}.`);
    }
  };

  const fixResponse = (response: unknown, at: string): void => {
    if (Array.isArray(response)) { response.forEach(r => fixResponse(r, at)); return; }
    if (!response || typeof response !== 'object') return;
    const r = response as Record<string, unknown>;
    if (r.sets && typeof r.sets === 'object') {
      for (const set of Object.values(r.sets as object)) fixResponse(set, at);
      return;
    }
    if (typeof r.kind === 'string' && CHOICE_ALIASES.has(r.kind) && Array.isArray(r.options)) {
      note(`${at}: response kind "${r.kind}" read as "choice".`);
      r.kind = 'choice';
    }
    if (Array.isArray(r.options)) {
      r.options.forEach((option: unknown, i: number) => {
        if (!option || typeof option !== 'object') return;
        const o = option as Record<string, unknown>;
        // Answers are compared as text, so a number value can never match the response a
        // button gives. "135" is the only thing 135 can have meant.
        if (typeof o.value === 'number' || typeof o.value === 'boolean') {
          o.value = String(o.value);
          note(`${at}: button values written as text, so they can match the answer.`);
        }
        if (o.label === undefined && o.value !== undefined) {
          o.label = String(o.value);
          note(`${at}: button #${i + 1} had no label; it shows its value.`);
        }
        if (o.display) fixDisplay(o.display, `${at} button "${String(o.value)}"`);
      });
    }
    if (r.preview) fixDisplay(r.preview, `${at} preview`);
  };

  const fixTrial = (trial: unknown, where: string) => {
    if (!trial || typeof trial !== 'object') return;
    const t = trial as Record<string, unknown>;
    if (Array.isArray(t.phases)) {
      t.phases.forEach((phase: unknown, i: number) => {
        if (!phase || typeof phase !== 'object') return;
        const p = phase as Record<string, unknown>;
        const name = typeof p.name === 'string' && p.name ? p.name : `phase${i + 1}`;
        if (p.name === undefined) { p.name = name; note(`${where}: an unnamed phase is called "${name}".`); }
        const at = `${where} phase "${name}"`;
        // A scripted or component phase still needs a still display; blank is the documented one.
        if (p.display === undefined && (p.custom !== undefined || p.component !== undefined)) {
          p.display = { kind: 'blank' };
          note(`${at}: given the blank still display a scripted phase needs.`);
        }
        fixDisplay(p.display, `${at}'s display`);
        for (const key of ['durationMs', 'timeoutMs', 'jitterMs']) fixNumber(p, key, at);
      });
    }
    fixResponse(t.response, `${where} response`);
    if (t.itiDisplay) fixDisplay(t.itiDisplay, `${where} inter-trial display`);
    if (t.feedback && typeof t.feedback === 'object' && (t.feedback as { display?: unknown }).display) {
      fixDisplay((t.feedback as { display?: unknown }).display, `${where} feedback display`);
    }
    if (t.itiMs !== undefined) fixNumber(t, 'itiMs', where);
  };

  fixTrial(def.trial, 'Trial');
  for (const entry of Array.isArray(def.stages) ? def.stages : []) {
    if (!entry || typeof entry !== 'object') continue;
    // A group of blocks names the pool it repeats over with "forEach". "pool", "over" or
    // "each" naming a real pool can only have meant that.
    const group = entry as unknown as Record<string, unknown>;
    if (group.forEach === undefined && Array.isArray(group.stages)) {
      for (const alt of ['pool', 'over', 'each', 'repeatOver', 'for']) {
        const name = group[alt];
        if (typeof name === 'string' && def.pools && Object.prototype.hasOwnProperty.call(def.pools, name)) {
          group.forEach = name; delete group[alt];
          note(`A group of blocks: "${alt}" read as "forEach".`);
          break;
        }
      }
    }
    if (group.forEach !== undefined && Array.isArray(group.stages) && group.as === undefined) {
      // Not "name": that is the group's own label, not the item's.
      for (const alt of ['item', 'itemName', 'var']) {
        if (typeof group[alt] === 'string') {
          group.as = group[alt]; delete group[alt];
          note(`A group of blocks: "${alt}" read as "as".`);
          break;
        }
      }
    }
    const inner = (entry as { stages?: unknown }).stages;
    const blocks = Array.isArray(inner) ? inner : [entry];
    for (const block of blocks) {
      if (block && typeof block === 'object') {
        const name = (block as { name?: unknown }).name;
        fixTrial((block as { trial?: unknown }).trial, typeof name === 'string' ? `Block "${name}"` : 'A later block');
      }
    }
  }
  if (def.instructionsDisplay) fixDisplay(def.instructionsDisplay, 'Instructions display');
  if (def.store === undefined) { (def as { store: string[] }).store = []; note('"store" was missing; nothing extra is stored.'); }

  return { definition: def, fixes };
}
