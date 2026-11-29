// The paper a step of /create reads: sent in the request body, or — when it is too large for
// one — uploaded to storage first and sent by address. Pure apart from fetch, so the offline
// tests can load it (app/api/create/_shared.ts re-exports it for the routes).

import { ClaudeError } from './anthropic';

/** Rejects a base64 PDF that is missing or too large to send to the API. */
export function validatePdf(pdfBase64: unknown): string {
  if (typeof pdfBase64 !== 'string' || pdfBase64.length === 0) {
    throw new ClaudeError('No PDF was provided.', 400);
  }
  // base64 inflates by ~4/3; the Messages API caps documents at 32MB.
  const bytes = (pdfBase64.length * 3) / 4;
  if (bytes > 30 * 1024 * 1024) {
    throw new ClaudeError('That PDF is too large (over 30MB). Try a smaller file.', 413);
  }
  return pdfBase64;
}

/** Where a paper too large to send in a request body is put first (see lib/create-project/paper-upload.ts). */
export const PAPER_FOLDER = 'experiment-assets/_papers/';
const PAPER_NAME = /^[0-9a-f-]{36}\.pdf$/;

/**
 * Whether a URL is a paper in this site's own storage folder — and nothing else.
 *
 * The server downloads what this accepts, so it must not be talked into fetching an
 * arbitrary address: only the public storage of the project the site itself is configured
 * with, only the papers folder, only a random-named PDF.
 */
export function isPaperUrl(url: unknown, supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL): url is string {
  if (typeof url !== 'string' || !supabaseUrl) return false;
  let parsed: URL;
  let base: URL;
  try { parsed = new URL(url); base = new URL(supabaseUrl); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.origin !== base.origin) return false;
  if (parsed.search || parsed.hash || parsed.username || parsed.password) return false;
  const prefix = `/storage/v1/object/public/${PAPER_FOLDER}`;
  if (!parsed.pathname.startsWith(prefix)) return false;
  return PAPER_NAME.test(parsed.pathname.slice(prefix.length));
}

/**
 * The paper a request carries, as base64 for a document block.
 *
 * Small papers come in the body, as they always have. Vercel refuses a request body over
 * 4.5MB before any code runs, so a larger paper is uploaded from the browser to storage and
 * only its address is sent; it is fetched here. In mock mode nothing is fetched.
 */
export async function paperFrom(body: { pdfBase64?: unknown; pdfUrl?: unknown }, mock = false): Promise<string> {
  if (typeof body.pdfBase64 === 'string' && body.pdfBase64.length > 0) return validatePdf(body.pdfBase64);
  if (body.pdfUrl === undefined) return validatePdf(body.pdfBase64);
  if (!isPaperUrl(body.pdfUrl)) throw new ClaudeError('That paper address is not one this site stored.', 400);
  if (mock) return 'mock';

  let res: Response;
  try {
    res = await fetch(body.pdfUrl, { cache: 'no-store' });
  } catch {
    throw new ClaudeError('The uploaded paper could not be fetched from storage. Try again.', 502);
  }
  if (!res.ok) throw new ClaudeError(`The uploaded paper could not be fetched from storage (${res.status}). Upload it again.`, 502);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 30 * 1024 * 1024) throw new ClaudeError('That PDF is too large (over 30MB). Try a smaller file.', 413);
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ClaudeError('The uploaded file is not a PDF.', 400);
  return bytes.toString('base64');
}
