// What the analyze and spec steps return, made whole.
//
// The model returns JSON of the right general shape nearly always, but "nearly" is the
// problem: a list of experiments without `candidates`, a spec whose `fields` is missing or
// whose value is a number, and the /create page — which maps over these directly — crashed
// as a whole, losing the session, rather than showing a step that needs another go. Each
// step's answer is therefore normalised on the server before it is sent, and a draft read
// back from the browser is normalised again, since it may have been saved by an older
// version of the page.
//
// Never invents content: a missing piece becomes empty (for the lecturer to fill) or a
// plain label, never a guess at the design. Pure, so the offline tests can use it.

import type { AnalyzeResponse, Candidate, Feasibility, Spec, SpecField } from './types';

const text = (v: unknown, fallback = ''): string => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(x => text(x)).filter(Boolean).join('\n');
  if (v && typeof v === 'object') {
    try { return JSON.stringify(v); } catch { return fallback; }
  }
  return fallback;
};

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

const FEASIBILITY: Feasibility[] = ['recreatable', 'caveats', 'not-recreatable'];

export function normalizeAnalysis(raw: unknown): AnalyzeResponse {
  const r = record(raw);
  const list = Array.isArray(r.candidates) ? r.candidates : [];
  const ids = new Set<string>();
  const candidates: Candidate[] = [];
  list.forEach((item, i) => {
    const c = record(item);
    if (Object.keys(c).length === 0) return;
    let id = text(c.id).trim() || `exp${i + 1}`;
    while (ids.has(id)) id = `${id}-${i + 1}`;
    ids.add(id);
    const feasibility = FEASIBILITY.includes(c.feasibility as Feasibility) ? c.feasibility as Feasibility : 'caveats';
    candidates.push({
      id,
      name: text(c.name).trim() || `Experiment ${i + 1}`,
      paradigm: text(c.paradigm),
      manipulation: text(c.manipulation),
      measure: text(c.measure),
      expectedEffect: text(c.expectedEffect),
      feasibility,
      feasibilityReason: text(c.feasibilityReason),
    });
  });

  // The model's own verdict stands; only an empty list is forced to "none", so the reason
  // below is shown instead of an empty page.
  const noneReason = text(r.noneReason).trim()
    || (candidates.length === 0
      ? 'The paper was read, but no experiment came back from it. Try again — or, if the paper does describe an experiment, write the design by hand.'
      : '');
  return {
    paperTitle: text(r.paperTitle).trim(),
    noneRecreatable: r.noneRecreatable === true || candidates.length === 0,
    ...(noneReason ? { noneReason } : {}),
    candidates,
  };
}

/** A slug the runtime accepts: a letter first, then letters, digits and hyphens. */
export function usableSlug(slug: unknown, title: unknown): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9-]/g, '').replace(/^[^a-zA-Z]+/, '');
  const given = clean(text(slug).trim());
  if (given) return given.slice(0, 60);
  // camelCase from the title, the way the existing experiments are named.
  const words = text(title).match(/[a-zA-Z0-9]+/g) ?? [];
  const camel = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join('');
  return clean(camel).slice(0, 60);
}

export function normalizeSpec(raw: unknown): Spec {
  const r = record(raw);
  const seen = new Set<string>();
  const fields: SpecField[] = [];
  for (const item of Array.isArray(r.fields) ? r.fields : []) {
    const f = record(item);
    const key = text(f.key).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    fields.push({
      key,
      label: text(f.label).trim() || key,
      value: text(f.value),
      source: f.source === 'paper' ? 'paper' : 'inferred',
    });
  }
  // The build cannot start without a design description, and the form has nowhere to type
  // one if the field is absent — so an empty one is offered rather than a dead end.
  if (!seen.has('design')) fields.unshift({ key: 'design', label: 'Design description', value: '', source: 'inferred' });

  const title = text(r.title).trim();
  const simplifications = (Array.isArray(r.simplifications) ? r.simplifications : [])
    .map(s => record(s))
    .map(s => ({ what: text(s.what).trim(), why: text(s.why).trim() }))
    .filter(s => s.what);

  return {
    ...r,
    slug: usableSlug(r.slug, title),
    title,
    titleHe: text(r.titleHe).trim(),
    category: text(r.category).trim() || 'PERCEPTION',
    fields,
    ...(r.buildTarget === 'code' || r.buildTarget === 'definition' ? { buildTarget: r.buildTarget } : {}),
    ...(r.buildTargetReason !== undefined ? { buildTargetReason: text(r.buildTargetReason) } : {}),
    ...(Array.isArray(r.simplifications) ? { simplifications } : {}),
  } as Spec;
}
