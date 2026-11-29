// The model call (lib/create-project/anthropic.ts) gets another go at the failures that are
// over in a moment: a dropped connection, an overload reported inside the stream, a stream
// cut mid-answer. A request that is wrong is not retried, and no retry starts after the
// route's deadline. Nothing here reaches the network — fetch is replaced.
//
//   node --test prompt-tests/claude-retry.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { callClaude, readTextStream } = await import('../lib/create-project/anthropic.ts');

function sseStream(frames, { breakAfter } = {}) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      frames.forEach((f, i) => {
        controller.enqueue(encoder.encode(f));
        if (breakAfter === i) controller.error(new TypeError('terminated'));
      });
      if (breakAfter === undefined) controller.close();
    },
  });
}
const delta = t => `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } })}\n\n`;
const start = () => `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`;
const stop = reason => `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 4 } })}\n\n`;
const streamError = type => `data: ${JSON.stringify({ type: 'error', error: { type, message: 'boom' } })}\n\n`;
const good = () => new Response(sseStream([start(), delta('{"ok":true}'), stop('end_turn')]), { status: 200 });

/** Runs callClaude against a sequence of fake replies; returns the result or error and the call count. */
async function withReplies(replies, opts = {}) {
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  let calls = 0;
  globalThis.fetch = async () => {
    const next = replies[Math.min(calls, replies.length - 1)];
    calls++;
    return next();
  };
  try {
    const result = await callClaude({ model: 'm', system: 's', maxTokens: 100, messages: [], ...opts });
    return { result, calls };
  } catch (error) {
    return { error, calls };
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  }
}

test('a dropped connection is tried again', async () => {
  const { result, calls } = await withReplies([() => { throw new TypeError('fetch failed'); }, good]);
  assert.equal(result.text, '{"ok":true}');
  assert.equal(calls, 2);
});

test('an overload reported inside the stream is tried again', async () => {
  const { result, calls } = await withReplies([
    () => new Response(sseStream([start(), delta('{"o'), streamError('overloaded_error')]), { status: 200 }),
    good,
  ]);
  assert.equal(result.text, '{"ok":true}');
  assert.equal(calls, 2);
});

test('a stream cut off mid-answer is tried again', async () => {
  const { result, calls } = await withReplies([
    () => new Response(sseStream([start(), delta('{"o')], { breakAfter: 1 }), { status: 200 }),
    good,
  ]);
  assert.equal(result.text, '{"ok":true}');
  assert.equal(calls, 2);
});

test('a malformed request is not tried again', async () => {
  const { error, calls } = await withReplies([
    () => new Response(sseStream([start(), streamError('invalid_request_error')]), { status: 200 }),
    good,
  ]);
  assert.match(error.message, /invalid_request_error/);
  assert.equal(calls, 1);
});

test('three failures in a row give up with the reason', async () => {
  const { error, calls } = await withReplies([() => { throw new TypeError('fetch failed'); }]);
  assert.match(error.message, /Could not reach the Anthropic API/);
  assert.equal(calls, 3);
});

test('no retry starts once the route’s deadline has passed', async () => {
  const { error, calls } = await withReplies(
    [() => new Response('overloaded', { status: 529 }), good],
    { retryUntil: Date.now() - 1 },
  );
  assert.match(error.message, /529/);
  assert.equal(calls, 1);
});

test('stream errors carry a status that says whether another go is worth it', async () => {
  const statusOf = async type => {
    try { await readTextStream(sseStream([start(), streamError(type)])); } catch (e) { return e.status; }
    return null;
  };
  assert.equal(await statusOf('overloaded_error'), 529);
  assert.equal(await statusOf('api_error'), 500);
  assert.equal(await statusOf('rate_limit_error'), 429);
  assert.equal(await statusOf('invalid_request_error'), 400);
});
