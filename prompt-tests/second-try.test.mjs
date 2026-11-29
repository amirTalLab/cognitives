// One more go for a reading step whose answer came back unusable
// (lib/create-project/second-try.ts): cut off, or not JSON. The second request says what
// to fix; a good first answer is used as it is; no second call starts after the deadline.
//
//   node --test prompt-tests/second-try.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const { withSecondTry, BRIEF_NOTE, JSON_NOTE } = await import('../lib/create-project/second-try.ts');
const { parseJson } = await import('../lib/create-project/anthropic.ts');

const usage = { input: 10, output: 5, cacheWrite: 0, cacheRead: 2 };
const reply = (text, stopReason = 'end_turn') => ({ text, usage, stopReason });
const opts = { deadline: Date.now() + 60_000, cutOffMessage: 'cut off twice' };

function scripted(replies) {
  const notes = [];
  return { notes, ask: async note => { notes.push(note); return replies[notes.length - 1]; } };
}

test('a good first answer is used, with one call', async () => {
  const s = scripted([reply('{"a":1}')]);
  const r = await withSecondTry(s.ask, t => parseJson(t), opts);
  assert.deepEqual(r.value, { a: 1 });
  assert.deepEqual(s.notes, ['']);
  assert.equal(r.usage.input, 10);
});

test('a cut-off answer is asked for again, briefly — and both calls are counted', async () => {
  const s = scripted([reply('{"a":', 'max_tokens'), reply('{"a":2}')]);
  const r = await withSecondTry(s.ask, t => parseJson(t), opts);
  assert.deepEqual(r.value, { a: 2 });
  assert.deepEqual(s.notes, ['', BRIEF_NOTE]);
  assert.equal(r.usage.input, 20);
  assert.equal(r.usage.output, 10);
});

test('a step can say what "briefer" means for it', async () => {
  const s = scripted([reply('{', 'max_tokens'), reply('{"a":3}')]);
  await withSecondTry(s.ask, t => parseJson(t), { ...opts, briefNote: 'KEEP THE NUMBERS' });
  assert.deepEqual(s.notes, ['', 'KEEP THE NUMBERS']);
});

test('an unreadable answer is asked for again as plain JSON', async () => {
  const s = scripted([reply('I think the experiments are...'), reply('{"ok":true}')]);
  const r = await withSecondTry(s.ask, t => parseJson(t), opts);
  assert.deepEqual(r.value, { ok: true });
  assert.deepEqual(s.notes, ['', JSON_NOTE]);
});

test('two cut-off answers end with the step’s own message', async () => {
  const s = scripted([reply('{', 'max_tokens'), reply('{', 'max_tokens')]);
  await assert.rejects(() => withSecondTry(s.ask, t => parseJson(t), opts), /cut off twice/);
  assert.equal(s.notes.length, 2);
});

test('no second call once the deadline has passed', async () => {
  const s = scripted([reply('not json'), reply('{"ok":true}')]);
  await assert.rejects(() => withSecondTry(s.ask, t => parseJson(t), { ...opts, deadline: Date.now() - 1 }), /JSON/);
  assert.equal(s.notes.length, 1);
});
