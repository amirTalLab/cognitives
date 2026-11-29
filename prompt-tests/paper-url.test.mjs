// Large papers (lib/create-project/paper.ts): a paper too big for a request body is sent by
// address, and the server downloads it — so the address must be one this site stored, and
// nothing else. The upload itself is covered in a browser by tests/create-large-paper.spec.ts.
//
//   node --test prompt-tests/paper-url.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@/')) {
      const target = join(process.cwd(), specifier.slice(2));
      const withExt = existsSync(target) ? target : `${target}.ts`;
      return next(pathToFileURL(withExt).href, context);
    }
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const SB = 'https://abcdefgh.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_URL = SB;
const { isPaperUrl, paperFrom } = await import('../lib/create-project/paper.ts');

const good = `${SB}/storage/v1/object/public/experiment-assets/_papers/123e4567-e89b-12d3-a456-426614174000.pdf`;

test('a paper in this site’s papers folder is accepted', () => {
  assert.equal(isPaperUrl(good, SB), true);
});

test('anything else is refused, so the server cannot be pointed at another address', () => {
  const bad = [
    'https://evil.example.com/storage/v1/object/public/experiment-assets/_papers/123e4567-e89b-12d3-a456-426614174000.pdf',
    good.replace('https://', 'http://'),
    good.replace('abcdefgh', 'otherproj'),
    `${SB}/storage/v1/object/public/experiment-assets/someSlug/face.png`,
    `${SB}/storage/v1/object/public/experiment-assets/_papers/../secret.pdf`,
    `${SB}/storage/v1/object/public/experiment-assets/_papers/x.pdf`,
    `${good}?download=1`,
    `${good}#x`,
    `https://user:pw@abcdefgh.supabase.co/storage/v1/object/public/experiment-assets/_papers/123e4567-e89b-12d3-a456-426614174000.pdf`,
    `${SB}/rest/v1/experiment_results`,
    'not a url',
    42,
    undefined,
  ];
  for (const url of bad) assert.equal(isPaperUrl(url, SB), false, String(url));
});

test('no Supabase configured means no address is trusted', () => {
  assert.equal(isPaperUrl(good, ''), false);
});

test('a small paper in the body is used as it always was', async () => {
  assert.equal(await paperFrom({ pdfBase64: 'JVBERi0=' }), 'JVBERi0=');
});

test('a request with no paper at all is refused', async () => {
  await assert.rejects(() => paperFrom({}), /No PDF was provided/);
});

test('a stranger address is refused before anything is fetched', async () => {
  await assert.rejects(() => paperFrom({ pdfUrl: 'https://evil.example.com/a.pdf' }), /not one this site stored/);
});

test('in mock mode a stored paper is not fetched', async () => {
  assert.equal(await paperFrom({ pdfUrl: good }, true), 'mock');
});
