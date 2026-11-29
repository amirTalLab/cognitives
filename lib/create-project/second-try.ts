// One more go for a reading step whose answer came back unusable.
//
// The analyze and spec steps make one model call each. When the answer is cut off by its
// token limit, or is not valid JSON, the step used to fail — and the lecturer pressed "Try
// again" to make exactly the same request. The fix the model needs is known (be briefer;
// return only the JSON), so the step asks once more itself, saying so, while there is time.
// The building step already does this; this is the same idea for the two steps before it.

import { ClaudeError, type ClaudeResult, type Usage } from './anthropic';

/** Asked for when an answer ran out of room. */
export const BRIEF_NOTE = '\n\nYOUR PREVIOUS ANSWER WAS TOO LONG AND WAS CUT OFF. Answer again, much more briefly: one short sentence per text value, no repetition. Return only the JSON.';
/** Asked for when an answer could not be read. */
export const JSON_NOTE = '\n\nYOUR PREVIOUS ANSWER COULD NOT BE READ AS JSON. Answer again with only the JSON object — no text before or after it, no code fence, no comments, no trailing commas.';

const addUsage = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input, output: a.output + b.output,
  cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead,
});

/**
 * Calls `ask` (with nothing extra), and if the answer was cut off or could not be parsed,
 * calls it once more with the matching note — unless `deadline` has passed. Returns the
 * parsed answer with the usage of every call; throws `cutOffMessage` or the parse error when
 * the second answer is no better.
 */
export async function withSecondTry<T>(
  ask: (note: string) => Promise<ClaudeResult>,
  parse: (text: string) => T,
  opts: { deadline: number; cutOffMessage: string; briefNote?: string },
): Promise<{ value: T; usage: Usage; stopReason: string | null }> {
  let usage: Usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  let note = '';
  for (let attempt = 1; ; attempt++) {
    const result = await ask(note);
    usage = addUsage(usage, result.usage);
    const last = attempt >= 2 || Date.now() > opts.deadline;
    if (result.stopReason === 'max_tokens') {
      if (last) throw new ClaudeError(opts.cutOffMessage);
      note = opts.briefNote ?? BRIEF_NOTE;
      continue;
    }
    try {
      return { value: parse(result.text), usage, stopReason: result.stopReason };
    } catch (err) {
      if (last) throw err;
      note = JSON_NOTE;
    }
  }
}
