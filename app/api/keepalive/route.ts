import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Keeps the Supabase project awake.
 *
 * A free Supabase project pauses itself after a week with no requests — between semesters,
 * over a holiday. While paused, nothing saves, published experiments read as missing, and an
 * edited built-in quietly falls back to its original. It happened to this site once. A Vercel
 * cron job (vercel.json) calls this once a day, and one small read is enough activity.
 *
 * Reads one public row with the public key — the same read any participant's browser makes —
 * so it needs no secret and exposes nothing.
 */
export async function GET() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return NextResponse.json({ ok: false, reason: 'Supabase is not configured.' });

  try {
    const res = await fetch(`${url}/rest/v1/experiment_definitions?select=slug&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      cache: 'no-store',
    });
    return NextResponse.json({ ok: res.ok, status: res.status });
  } catch (err) {
    return NextResponse.json({ ok: false, reason: err instanceof Error ? err.message : 'unreachable' });
  }
}
