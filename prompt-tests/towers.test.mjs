// Tower puzzles (lib/experiment-runtime/towers.ts): Hanoi and London rules, the exact fewest
// moves, and the checks that keep an unplayable or unsolvable puzzle from reaching a class.
// Playing one in a browser is covered by tests/run-towers.spec.ts.
//
//   node --test prompt-tests/towers.test.mjs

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

const { canMove, move, minMoves, towerProblem, sameState } = await import('../lib/experiment-runtime/towers.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { TOWER_OF_HANOI, TOWER_OF_LONDON } = await import('../lib/experiment-runtime/paradigms.ts');

const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const clone = o => JSON.parse(JSON.stringify(o));

test('Hanoi needs 2^n - 1 moves', () => {
  for (const n of [1, 2, 3, 4]) {
    const tower = Array.from({ length: n }, (_, i) => n - i);
    assert.equal(minMoves([tower, [], []], [[], [], tower], [n, n, n], 'hanoi'), 2 ** n - 1);
  }
});

test('Hanoi never lets a larger disk onto a smaller one', () => {
  const pegs = [[3, 2], [1], []];
  assert.equal(canMove(pegs, 0, 1, [3, 3, 3], 'hanoi'), false, '2 onto 1');
  assert.equal(canMove(pegs, 1, 0, [3, 3, 3], 'hanoi'), true, '1 onto 2');
  assert.equal(canMove(pegs, 0, 2, [3, 3, 3], 'hanoi'), true, 'onto an empty peg');
  assert.equal(canMove(pegs, 2, 0, [3, 3, 3], 'hanoi'), false, 'nothing to lift');
});

test('London takes any order but respects each peg’s height', () => {
  const pegs = [[1, 2], [3], []];
  const cap = [3, 2, 1];
  assert.equal(canMove(pegs, 0, 1, cap, 'any'), true, 'the middle peg holds two');
  const full = move(pegs, 0, 2);
  assert.deepEqual(full, [[1], [3], [2]]);
  assert.equal(canMove(full, 0, 2, cap, 'any'), false, 'the short peg holds one');
});

test('every London problem in the example takes the moves it is labelled with', () => {
  for (const p of TOWER_OF_LONDON.pools.problems) {
    assert.equal(minMoves(p.start, p.goal, [3, 2, 1], 'any'), p.moves, JSON.stringify(p.goal));
  }
});

test('moving does not change the pegs it was given', () => {
  const pegs = [[2, 1], [], []];
  move(pegs, 0, 1);
  assert.deepEqual(pegs, [[2, 1], [], []]);
  assert.equal(sameState(move(pegs, 0, 1), [[2], [1], []]), true);
});

test('a broken puzzle is named before it reaches a class', () => {
  assert.match(towerProblem([[1, 2, 3], [], []], [[], [], [1, 2, 3]], undefined, 'hanoi'), /larger disk on a smaller/);
  assert.match(towerProblem([[1, 2], [3], []], [[1], [2], []], [3, 2, 1], 'any'), /same pieces/);
  assert.match(towerProblem([[1, 2, 3], [], []], [[1, 2, 3], [], []], [2, 2, 2], 'any'), /more on a peg than its "capacity"/);
  assert.match(towerProblem('nope', [[1]], undefined, 'any'), /list of pegs/);
  assert.match(towerProblem([[1, 2], []], [[1, 2], [], []], undefined, 'any'), /2 pegs but "goal" has 3/);
  assert.equal(towerProblem([[3, 2, 1], [], []], [[], [], [3, 2, 1]], undefined, 'hanoi'), null);
});

test('both worked examples are valid', () => {
  assert.deepEqual(errors(TOWER_OF_HANOI), []);
  assert.deepEqual(errors(TOWER_OF_LONDON), []);
});

test('a puzzle drawn from a pool is checked on every trial', () => {
  const def = clone(TOWER_OF_LONDON);
  def.pools.problems[3].goal = [[1, 2, 3], [], [4]];
  assert.ok(errors(def).some(m => /tower puzzle on some trials.*same pieces/.test(m)));
});

test('a literal puzzle is checked as written, and needs both start and goal', () => {
  const def = clone(TOWER_OF_HANOI);
  def.trial.response = { kind: 'towers', start: [[1, 2, 3], [], []], goal: [[], [], [1, 2, 3]] };
  assert.ok(errors(def).some(m => /larger disk on a smaller/.test(m)));
  def.trial.response = { kind: 'towers', start: [[3, 2, 1], [], []] };
  assert.ok(errors(def).some(m => /needs "start" and "goal"/.test(m)));
});

test('a tower puzzle scored any other way than "reported" is warned', () => {
  const def = clone(TOWER_OF_HANOI);
  def.trial.correct = { kind: 'matchesFactor', factor: 'problem.disks' };
  assert.ok(validate(def).some(i => i.severity === 'warning' && /score it with \{"kind": "reported"\}/.test(i.message)));
});
