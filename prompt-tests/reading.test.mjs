// Self-paced reading (lib/experiment-runtime/reading.ts and the "reading" answer): how a
// passage is split into segments, and the checks on it. Reading one in a browser is covered
// by tests/run-reading.spec.ts.
//
//   node --test prompt-tests/reading.test.mjs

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

const { readingSegments } = await import('../lib/experiment-runtime/reading.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { SELF_PACED_READING } = await import('../lib/experiment-runtime/paradigms.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const clone = o => JSON.parse(JSON.stringify(o));

test('a passage with slashes is read phrase by phrase', () => {
  assert.deepEqual(readingSegments('The horse / raced / past the barn / fell.'), ['The horse', 'raced', 'past the barn', 'fell.']);
});

test('a passage without slashes is read word by word, ignoring extra spaces', () => {
  assert.deepEqual(readingSegments('  The   old man the boats. '), ['The', 'old', 'man', 'the', 'boats.']);
});

test('every critical segment in the example is the word where the sentence turns', () => {
  for (const s of SELF_PACED_READING.pools.sentences) {
    const word = readingSegments(s.text)[s.critical];
    assert.ok(['fell', 'sank', 'smiled', 'burned'].includes(word), `${s.text} → ${word}`);
  }
});

test('the example is valid, with the question scored and the reading times chartable', () => {
  assert.deepEqual(validate(SELF_PACED_READING).filter(i => i.severity !== 'info'), []);
});

test('a reading answer needs text, a known mode, and a critical segment that exists', () => {
  const def = clone(SELF_PACED_READING);
  def.trial.response[1] = { phase: 'read', kind: 'reading', text: 'One / two / three', critical: 5 };
  assert.ok(errors(def).some(m => /"critical" is segment 5, but the text has 3 segments/.test(m)));
  def.trial.response[1] = { phase: 'read', kind: 'reading', text: 'One two', mode: 'scroll' };
  assert.ok(errors(def).some(m => /"window" or "center"/.test(m)));
  def.trial.response[1] = { phase: 'read', kind: 'reading', text: '  ' };
  assert.ok(errors(def).some(m => /the sentence to read/.test(m)));
});
