// Keeping a change request from going round in circles (lib/create-project/edit-guard.ts):
// what actually changed, read off the two definitions; whether a new request repeats an
// earlier one; and the note the model gets when it does. The page's use of it — the change
// list, the stop after two attempts, undo — is covered in tests/create-edit-guard.spec.ts.
//
//   node --test prompt-tests/edit-guard.test.mjs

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

const G = await import('../lib/create-project/edit-guard.ts');
const { STOP_SIGNAL, MOUSE_TRACKING } = await import('../lib/experiment-runtime/paradigms.ts');
const clone = o => JSON.parse(JSON.stringify(o));

// ── What actually changed ───────────────────────────────────────────────────────

test('nothing changed is an empty list — the case a reply can hide', () => {
  assert.deepEqual(G.describeChanges(STOP_SIGNAL, clone(STOP_SIGNAL)), []);
});

test('the revision number is not a change', () => {
  assert.deepEqual(G.describeChanges({ ...STOP_SIGNAL, revision: 3 }, { ...STOP_SIGNAL, revision: 4 }), []);
});

test('a duration change is named by the phase it is in, with before and after', () => {
  const after = clone(STOP_SIGNAL);
  after.trial.phases[0].durationMs = 800;
  assert.deepEqual(G.describeChanges(STOP_SIGNAL, after), ['trial › phases › fix › durationMs: 500 → 800']);
});

test('a phase added in the middle reads as one addition, not every later phase changing', () => {
  const after = clone(STOP_SIGNAL);
  after.trial.phases.splice(1, 0, { name: 'cue', display: { kind: 'blank' }, durationMs: 200 });
  assert.deepEqual(G.describeChanges(STOP_SIGNAL, after), ['Added trial › phases › cue']);
});

test('added and removed fields are named', () => {
  const after = clone(STOP_SIGNAL);
  after.practice = undefined;
  delete after.practice;
  after.trial.feedback = { durationMs: 500 };
  const lines = G.describeChanges(STOP_SIGNAL, after);
  assert.ok(lines.includes('Removed practice'));
  assert.ok(lines.some(l => l.startsWith('Added trial › feedback')));
});

test('a rewritten script and a long text are reported, not quoted', () => {
  const before = { trial: { phases: [{ name: 'show', custom: { script: 'a'.repeat(300) } }] }, instructions: { en: 'x'.repeat(100) } };
  const after = { trial: { phases: [{ name: 'show', custom: { script: 'b'.repeat(300) } }] }, instructions: { en: 'y'.repeat(100) } };
  assert.deepEqual(G.describeChanges(before, after).sort(), [
    'instructions › en: rewritten',
    "trial › phases › show › custom › script: the custom display's code was rewritten",
  ]);
});

test('a changed list of plain values shows both lists', () => {
  const after = clone(STOP_SIGNAL);
  after.factors.find(f => f.name === 'direction').levels = ['left', 'right', 'up'];
  assert.deepEqual(G.describeChanges(STOP_SIGNAL, after), ['factors › direction › levels: ["left","right"] → ["left","right","up"]']);
});

test('a flood of changes is capped, saying how many more', () => {
  const before = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, i]));
  const after = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, i + 1]));
  const lines = G.describeChanges(before, after);
  assert.equal(lines.length, 16);
  assert.equal(lines.at(-1), '…and 15 more changes');
});

test('a real-sized definition rewritten in several places lists each', () => {
  const after = clone(MOUSE_TRACKING);
  after.repetitions = 3;
  after.trial.response.options[0].label = 'MAMMALS';
  after.dashboard.charts.pop();
  const lines = G.describeChanges(MOUSE_TRACKING, after);
  assert.ok(lines.includes('repetitions: 2 → 3'));
  assert.ok(lines.includes('trial › response › options › mammal › label: "MAMMAL" → "MAMMALS"'));
  assert.ok(lines.some(l => l.startsWith('Removed dashboard › charts › Reaction time')));
});

// ── Is this the same request again? ────────────────────────────────────────────

test('rephrasings of one request are alike; different requests are not', () => {
  assert.ok(G.similarity('make the dots move faster', 'the dots should move much faster please') >= G.SIMILAR);
  assert.ok(G.similarity('make the dots move faster', 'dots faster!') >= G.SIMILAR);
  assert.ok(G.similarity('make the dots move faster', 'add a chart of accuracy by participant') < G.SIMILAR);
  assert.ok(G.similarity('תגדיל את הנקודות', 'הנקודות צריכות להיות גדולות יותר, תגדיל אותן') >= G.SIMILAR, 'Hebrew too');
  assert.equal(G.similarity('', 'anything'), 0);
});

const conversation = [
  { role: 'user', content: 'make the dots faster' },
  { role: 'assistant', content: 'Done — the dots are faster.', changes: [] },
  { role: 'user', content: '[Automatic check] A custom display failed when it was run: …' },
  { role: 'assistant', content: 'Fixed the script.', changes: ['x: 1 → 2'] },
  { role: 'user', content: 'add a chart of accuracy' },
  { role: 'assistant', content: 'Added.', changes: ['Added dashboard › charts › Accuracy'] },
  { role: 'user', content: 'the dots are still not faster\n\n[Automatic note: what the preview recorded …]' },
  { role: 'assistant', content: 'I could not make that change…', changes: [], kept: true },
];

test('earlier attempts at the same request are found, with what really happened each time', () => {
  const found = G.earlierAttempts(conversation, 'dots faster please');
  assert.equal(found.length, 2);
  assert.deepEqual(found[0], { request: 'make the dots faster', reply: 'Done — the dots are faster.', changes: [], kept: false });
  assert.equal(found[1].request, 'the dots are still not faster', 'the automatic note is not part of what was asked');
  assert.equal(found[1].kept, true);
});

test('automatic repair rounds are never counted as attempts', () => {
  assert.equal(G.earlierAttempts(conversation, 'A custom display failed when it was run').length, 0);
  assert.equal(G.isAutomatic(conversation[2]), true);
  assert.equal(G.isAutomatic(conversation[0]), false);
});

test('a new, different request has no earlier attempts', () => {
  assert.deepEqual(G.earlierAttempts(conversation, 'rename the experiment'), []);
});

test('the repeat note tells the model what really happened, and to change approach', () => {
  const note = G.repeatNote(G.earlierAttempts(conversation, 'dots faster'));
  assert.match(note, /Attempt 1: "make the dots faster" — NOTHING in the definition changed/);
  assert.match(note, /Attempt 2: .* the change was rejected and nothing changed/);
  assert.match(note, /Do NOT repeat the same approach/);
  assert.equal(G.repeatNote([]), '');
});

test('the note names what did change when something did', () => {
  const note = G.repeatNote([{ request: 'x', reply: '', changes: ['a: 1 → 2', 'b: 3 → 4'], kept: false }]);
  assert.match(note, /what actually changed: a: 1 → 2; b: 3 → 4/);
});

test('the stop comes after two earlier attempts, not before', () => {
  assert.equal(G.STUCK_AFTER, 2);
});
