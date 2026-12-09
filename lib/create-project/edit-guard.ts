// Keeping a change request from going round in circles.
//
// A refine sends the lecturer's request to the model and gets back a reply and a whole new
// definition. The reply says what the model believes it did; nothing checked that against
// what it actually did. So a request could "succeed" four times, cost four model calls, and
// change nothing the lecturer wanted — each new attempt the same request, so the model made
// the same mistake.
//
// This module is what breaks that: what ACTUALLY changed, read off the two definitions
// rather than off the reply (free); whether a new request repeats an earlier one; and the
// note that tells the model, when it does, what its last attempt really changed. Pure, so
// the offline tests can use it.

import type { ChatMessage } from './types';

/** After this many earlier attempts at the same thing, another is not sent without asking. */
export const STUCK_AFTER = 2;

/** How alike two requests must be (shared content words) to count as the same request. */
export const SIMILAR = 0.5;

const MAX_LINES = 15;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A short, readable form of a value for a "before → after" line. */
function show(v: unknown): string {
  if (v === undefined) return '(none)';
  if (typeof v === 'string') return v.length > 40 ? `"${v.slice(0, 37)}…"` : `"${v}"`;
  const s = JSON.stringify(v);
  return s.length > 40 ? `${s.slice(0, 37)}…` : s;
}

/** A path segment for an array element: its name when it has one, else its position. */
function label(item: unknown, index: number): string {
  if (isRecord(item)) {
    for (const k of ['name', 'title', 'value', 'slug']) if (typeof item[k] === 'string') return String(item[k]);
  }
  return `#${index + 1}`;
}

/**
 * What changed between two versions of a definition, as lines a lecturer can read:
 * "trial › phases › fix › durationMs: 500 → 800". Empty when nothing changed. Scripts and
 * long texts are reported as rewritten rather than quoted; the revision number is ignored.
 */
export function describeChanges(before: unknown, after: unknown): string[] {
  const lines: string[] = [];
  const walk = (a: unknown, b: unknown, path: string[]) => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    const where = path.join(' › ');
    const leaf = path[path.length - 1] ?? '';
    if (leaf === 'script' && typeof a === 'string' && typeof b === 'string') {
      lines.push(`${where}: the custom display's code was rewritten`);
      return;
    }
    if (isRecord(a) && isRecord(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (path.length === 0 && key === 'revision') continue;
        if (!(key in a)) lines.push(`Added ${[...path, key].join(' › ')}: ${show(b[key])}`);
        else if (!(key in b)) lines.push(`Removed ${[...path, key].join(' › ')}`);
        else walk(a[key], b[key], [...path, key]);
      }
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const objects = [...a, ...b].some(isRecord);
      if (!objects) {
        lines.push(`${where}: ${show(a)} → ${show(b)}`);
        return;
      }
      // Lists of named things (phases, factors, charts) are matched by name, so inserting one
      // reads as "added", not as every later one changing.
      const named = (list: unknown[]) => list.map((item, i) => [label(item, i), item] as const);
      const left = new Map(named(a));
      const right = new Map(named(b));
      for (const [name, item] of right) {
        if (!left.has(name)) lines.push(`Added ${[...path, name].join(' › ')}`);
        else walk(left.get(name), item, [...path, name]);
      }
      for (const name of left.keys()) if (!right.has(name)) lines.push(`Removed ${[...path, name].join(' › ')}`);
      return;
    }
    if (typeof a === 'string' && typeof b === 'string' && (a.length > 60 || b.length > 60)) {
      lines.push(`${where}: rewritten`);
      return;
    }
    lines.push(`${where}: ${show(a)} → ${show(b)}`);
  };
  const strip = (d: unknown) => (isRecord(d) ? { ...d, revision: undefined } : d);
  walk(strip(before), strip(after), []);
  if (lines.length > MAX_LINES) return [...lines.slice(0, MAX_LINES), `…and ${lines.length - MAX_LINES} more changes`];
  return lines;
}

/** The lecturer's own words in a message, without the automatic notes appended to it. */
export function ownWords(content: string): string {
  return content.split('\n\n[Automatic note')[0].trim();
}

/** Whether a message is one the page wrote, not the lecturer. */
export function isAutomatic(message: ChatMessage): boolean {
  return message.role === 'user' && message.content.startsWith('[Automatic');
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'it', 'is', 'be', 'make', 'please', 'can', 'you',
  'that', 'this', 'with', 'for', 'so', 'i', 'want', 'should', 'would', 'more', 'less', 'not', 'are', 'at', 'as', 'by']);

function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length > 1 && !STOP.has(w)));
}

/** How alike two requests are: the share of content words they have in common (0 to 1). */
export function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.min(x.size, y.size);
}

/** An earlier attempt at a request: what was asked, what the model said, what really changed. */
export interface Attempt { request: string; reply: string; changes: string[] | null; kept: boolean }

/**
 * Earlier attempts at the same thing as `request`: the lecturer's earlier messages that are
 * alike, each with the answer that followed. Automatic repair rounds are not attempts.
 */
export function earlierAttempts(messages: ChatMessage[], request: string): Attempt[] {
  const out: Attempt[] = [];
  messages.forEach((m, i) => {
    if (m.role !== 'user' || isAutomatic(m)) return;
    const asked = ownWords(m.content);
    if (similarity(asked, request) < SIMILAR) return;
    const answer = messages[i + 1];
    out.push({
      request: asked,
      reply: answer?.role === 'assistant' ? answer.content : '',
      changes: answer?.role === 'assistant' ? answer.changes ?? null : null,
      kept: answer?.role === 'assistant' && answer.kept === true,
    });
  });
  return out;
}

/** What the model is told when a request repeats earlier ones. */
export function repeatNote(attempts: Attempt[]): string {
  if (attempts.length === 0) return '';
  const lines = attempts.map((a, i) => {
    const did = a.kept
      ? 'the change was rejected and nothing changed'
      : a.changes === null ? 'not recorded'
        : a.changes.length === 0 ? 'NOTHING in the definition changed'
          : `what actually changed: ${a.changes.slice(0, 8).join('; ')}`;
    return `- Attempt ${i + 1}: "${a.request.slice(0, 200)}" — ${did}.`;
  });
  return '\n\n[Automatic note: the lecturer has asked for this before, and it did not give them what they wanted:\n'
    + lines.join('\n')
    + '\nDo NOT repeat the same approach. Work out why the earlier attempt missed, change what actually produces the effect they '
    + 'describe, and in "reply" say plainly what you changed differently this time. If it cannot be done as asked, say so first '
    + 'and offer the nearest thing that can.]';
}
