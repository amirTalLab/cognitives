// Self-paced reading, the parts without React (ReadingInput.tsx draws it): how a passage is
// split, and what each row stores. Pure, so the validator and the offline tests can use it.

/** Segments of a passage: split on "/" when it has any (phrases), otherwise on spaces (words). */
export function readingSegments(text: string): string[] {
  const parts = text.includes('/') ? text.split('/') : text.split(/\s+/);
  return parts.map(p => p.trim()).filter(Boolean);
}

/** What is stored, with these names, on a self-paced reading row. */
export const READING_FIELDS = ['reading_times', 'reading_total_ms', 'reading_critical_ms', 'reading_segments'] as const;
