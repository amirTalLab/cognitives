// The conversation sent with each change (lib/create-project/prompts.ts, refineUserText).
// The definition is sent whole and is the real state; the history is context, so a long
// session is capped instead of growing every request without end.
//
//   node --test prompt-tests/refine-history.test.mjs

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

const { refineUserText, REFINE_HISTORY_MESSAGES, REFINE_HISTORY_CHARS } = await import('../lib/create-project/prompts.ts');

test('a long conversation is capped; the request and the definition are always whole', () => {
  const def = { slug: 'x', title: 'X' };
  const long = 'p'.repeat(REFINE_HISTORY_CHARS * 3);
  const messages = [];
  for (let i = 0; i < 40; i++) messages.push({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${long}` });
  const request = 'please make the fixation 800ms ' + 'q'.repeat(5000);
  messages.push({ role: 'user', content: request });

  const text = refineUserText(def, messages);
  assert.ok(text.includes(request), 'the request itself is never shortened');
  assert.ok(text.includes('"slug": "x"'));
  assert.ok(text.includes(`[${40 - REFINE_HISTORY_MESSAGES} earlier message(s) left out`));
  assert.ok(!text.includes('turn 27 '), 'older turns are left out');
  assert.ok(text.includes('turn 28 ') && text.includes('turn 39 '), 'the most recent turns are kept');
  assert.ok(text.includes('… [shortened]'));
  assert.ok(text.length < 60_000, `capped (was ${text.length} chars)`);
});

test('a short conversation goes exactly as it always did', () => {
  const text = refineUserText({ slug: 'x' }, [
    { role: 'user', content: 'make it red' }, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'now blue' },
  ]);
  assert.ok(text.includes('Earlier in this conversation:\nLecturer: make it red\nYou: Done.\n'));
  assert.ok(!text.includes('left out'));
  assert.ok(!text.includes('[shortened]'));
});

test('the first change has no history at all', () => {
  const text = refineUserText({ slug: 'x' }, [{ role: 'user', content: 'go' }]);
  assert.ok(!text.includes('Earlier in this conversation'));
});

test('the model sees what each earlier answer ACTUALLY changed, beside what it said', () => {
  const text = refineUserText({ slug: 'x' }, [
    { role: 'user', content: 'make the dots faster' },
    { role: 'assistant', content: 'Done, they are faster.', changes: [] },
    { role: 'user', content: 'add a chart' },
    { role: 'assistant', content: 'Added.', changes: ['Added dashboard › charts › Accuracy'] },
    { role: 'user', content: 'make it red' },
    { role: 'assistant', content: 'I could not make that change…', changes: [], kept: true },
    { role: 'user', content: 'dots faster!' },
  ]);
  assert.ok(text.includes('You: Done, they are faster. [what actually changed: NOTHING]'));
  assert.ok(text.includes('You: Added. [what actually changed: Added dashboard › charts › Accuracy]'));
  assert.ok(text.includes('[the change was rejected; the definition stayed as it was]'));
});

test('the model is told its changes are compared with its reply, and to say "I could not"', () => {
  const text = refineUserText({ slug: 'x' }, [{ role: 'user', content: 'go' }]);
  assert.ok(text.includes('a change you describe but do not make is seen at once'));
  assert.ok(text.includes('("I could not …")'));
});
