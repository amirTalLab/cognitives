// Saving through a classroom's Wi‑Fi.
//
// Every trial is written the moment it ends. On forty phones sharing one access point, a
// write that fails because the network dropped for two seconds is ordinary — and it used to
// be final: the trial was gone, and nothing told anyone. So a failed write is tried again a
// few times while the page is open, and the thank-you screen says whether everything
// arrived, so a student whose answers did not can say so instead of leaving.
//
// Deliberately light: retries in memory, not a store in the browser that outlives the page.
// A classroom outage lasts seconds; a student closing the page while offline is rare enough
// to accept. Pure (no React, no Supabase) so the offline tests can use it.

/** Waits before the second, third and fourth attempts: about 14 seconds in all. */
export const RETRY_DELAYS_MS = [1_000, 3_000, 10_000];

/**
 * Runs `attempt` until it succeeds or the delays run out. Never throws — a throw from the
 * attempt (the network itself failing) counts as a failed attempt, like an error answer.
 */
export async function withRetries(
  attempt: () => Promise<boolean>,
  delays: number[] = RETRY_DELAYS_MS,
  wait: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
): Promise<boolean> {
  for (let i = 0; ; i++) {
    let ok = false;
    try { ok = await attempt(); } catch { ok = false; }
    if (ok) return true;
    if (i >= delays.length) return false;
    await wait(delays[i]);
  }
}

/** How the writes of this page are going. */
export interface SaveStatus {
  /** Trials still being written, including ones waiting to be tried again. */
  pending: number;
  /** Trials that could not be written after every retry. */
  failed: number;
}

let status: SaveStatus = { pending: 0, failed: 0 };
const listeners = new Set<() => void>();
const set = (next: SaveStatus) => { status = next; listeners.forEach(l => l()); };

/** For useSyncExternalStore. */
export function subscribeSaveStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function getSaveStatus(): SaveStatus { return status; }
const SERVER_STATUS: SaveStatus = { pending: 0, failed: 0 };
export function getServerSaveStatus(): SaveStatus { return SERVER_STATUS; }

/** Runs one write with retries, counted in the page's status while it is in flight. */
export async function trackedSave(attempt: () => Promise<boolean>): Promise<boolean> {
  set({ ...status, pending: status.pending + 1 });
  const ok = await withRetries(attempt);
  set({ pending: status.pending - 1, failed: status.failed + (ok ? 0 : 1) });
  return ok;
}

/** Back to nothing pending and nothing failed — for tests. */
export function resetSaveStatus(): void { set({ pending: 0, failed: 0 }); }

/** JSON with object keys sorted at every depth, so equal rows give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * Drops rows that are the same trial written twice.
 *
 * A retry can duplicate a trial: the first write arrived, but its answer was lost on the way
 * back, so it looked failed and was sent again. The copy differs only in the columns the
 * database fills in itself (id, created_at), so everything else is compared.
 */
export function dropDuplicateRows<T extends Record<string, unknown>>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const { id: _id, created_at: _created, ...rest } = row;
    void _id; void _created;
    const key = canonical(rest);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}
