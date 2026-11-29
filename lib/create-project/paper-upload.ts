// Sending a large paper.
//
// A paper is sent to the server inside the request body, as base64. Vercel refuses any body
// over 4.5MB before a line of the route runs, and base64 adds a third — so a paper over about
// 3.2MB, which is any paper with a few figures, could not be read at all. Those go to the
// site's storage first, straight from the browser (the way stimulus images already do), and
// the server is sent only the address; it fetches the paper from there.
//
// The folder is public, like the images: a paper is a published article, not a secret. The
// name is random, so one upload cannot overwrite another.

import { getSupabase } from '@/lib/supabase';
import { ASSET_BUCKET } from '@/lib/experiment-runtime/assets';

/** The most a request body can carry as base64 within Vercel's 4.5MB, with room for the rest of the JSON. */
export const INLINE_PDF_BYTES = 3.2 * 1024 * 1024;
/** The Messages API takes documents up to 32MB. */
export const MAX_PAPER_BYTES = 30 * 1024 * 1024;

export async function uploadPaper(file: File): Promise<{ url: string } | { error: string }> {
  const sb = getSupabase();
  if (!sb) return { error: 'Supabase is not configured, so there is nowhere to put a large paper.' };
  const path = `_papers/${crypto.randomUUID()}.pdf`;
  try {
    const { error } = await sb.storage.from(ASSET_BUCKET).upload(path, file, { contentType: 'application/pdf', upsert: false });
    if (error) {
      return {
        error: /bucket not found/i.test(error.message)
          ? 'The experiment-assets bucket does not exist yet. Run supabase/schemas/experiment-assets.sql in the Supabase SQL editor.'
          : error.message,
      };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'the upload did not go through' };
  }
  return { url: sb.storage.from(ASSET_BUCKET).getPublicUrl(path).data.publicUrl };
}
