// A new experiment must not take the address of one that is already live.
//
// Publishing writes the definition under its slug, and the slug of a new experiment comes
// from the model reading the paper. A new Stroop paper can come back as "stroop" — and
// publishing it would silently replace the class-tested experiment students already use
// at /run/stroop. Writing over a live slug is right only when the lecturer opened that very
// experiment to edit it, so that is the one case let through.

/** What is known about a live experiment: enough to name it in a warning. */
export interface LiveExperiment { slug: string; title: string }

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The live experiment `slug` would replace, or null. `editing` is the slug the lecturer
 * opened from the live list, if any: publishing over that one is the point of editing it.
 */
export function slugClash(slug: string, live: LiveExperiment[], editing: string | null): LiveExperiment | null {
  if (!slug) return null;
  if (editing && same(slug, editing)) return null;
  return live.find(e => same(e.slug, slug)) ?? null;
}

/** The first of slug2, slug3, … that nothing live uses. */
export function freeSlug(slug: string, live: LiveExperiment[]): string {
  const base = slug.replace(/\d+$/, '') || slug;
  for (let n = 2; ; n++) {
    const candidate = `${base}${n}`;
    if (!live.some(e => same(e.slug, candidate))) return candidate;
  }
}
