// Tower puzzles: Tower of Hanoi and Tower of London — planning, executive function.
//
// A puzzle is pegs holding pieces, bottom first: [[3, 2, 1], [], []] is three disks on the
// first peg, largest at the bottom. A move takes the top piece of one peg to the top of
// another. Hanoi forbids a larger disk on a smaller one; London has coloured balls, any order,
// and pegs of different heights (`capacity`, e.g. [3, 2, 1]).
//
// The minimum number of moves is computed exactly by breadth-first search, so excess moves —
// the measure these tasks report — never depends on a number someone typed in. The state
// spaces are tiny (81 states for four Hanoi disks, 36 for London). Pure, for the offline tests.

export type Pegs = number[][];
export type TowerRule = 'hanoi' | 'any';

/** Above this many states the search gives up — a puzzle that large is not a classroom task. */
const MAX_STATES = 200_000;

const key = (pegs: Pegs) => pegs.map(p => p.join(',')).join('|');

export function sameState(a: Pegs, b: Pegs): boolean {
  return key(a) === key(b);
}

/** Whether the top piece of `from` may go onto `to`. */
export function canMove(pegs: Pegs, from: number, to: number, capacity: number[], rule: TowerRule): boolean {
  if (from === to || !pegs[from] || !pegs[to]) return false;
  const piece = pegs[from][pegs[from].length - 1];
  if (piece === undefined) return false;
  if (pegs[to].length >= (capacity[to] ?? Infinity)) return false;
  if (rule === 'hanoi') {
    const top = pegs[to][pegs[to].length - 1];
    if (top !== undefined && top < piece) return false;
  }
  return true;
}

/** The pegs after moving the top piece of `from` onto `to` (assumed legal). */
export function move(pegs: Pegs, from: number, to: number): Pegs {
  const next = pegs.map(p => [...p]);
  const piece = next[from].pop();
  if (piece !== undefined) next[to].push(piece);
  return next;
}

/** The fewest moves from `start` to `goal`, or null if it cannot be done. */
export function minMoves(start: Pegs, goal: Pegs, capacity: number[], rule: TowerRule): number | null {
  const target = key(goal);
  if (key(start) === target) return 0;
  const seen = new Set([key(start)]);
  let frontier: Pegs[] = [start];
  for (let depth = 1; frontier.length > 0; depth++) {
    const next: Pegs[] = [];
    for (const state of frontier) {
      for (let from = 0; from < state.length; from++) {
        for (let to = 0; to < state.length; to++) {
          if (!canMove(state, from, to, capacity, rule)) continue;
          const after = move(state, from, to);
          const k = key(after);
          if (k === target) return depth;
          if (seen.has(k)) continue;
          seen.add(k);
          if (seen.size > MAX_STATES) return null;
          next.push(after);
        }
      }
    }
    frontier = next;
  }
  return null;
}

/** The capacity of each peg: as given, or room for every piece. */
export function capacities(pegs: Pegs, capacity?: number[]): number[] {
  const total = pegs.reduce((n, p) => n + p.length, 0);
  return pegs.map((_, i) => capacity?.[i] ?? total);
}

/** Whether a value is a list of pegs, each a list of numbers. */
export function isPegs(v: unknown): v is Pegs {
  return Array.isArray(v) && v.length >= 2 && v.every(p => Array.isArray(p) && p.every(x => typeof x === 'number' && Number.isFinite(x)));
}

/**
 * What is wrong with a puzzle, in words — or null when it can be played and solved.
 * Checks the shapes, that start and goal hold the same pieces, that each respects the pegs'
 * heights and (for Hanoi) the size order, and that the goal can be reached at all.
 */
export function towerProblem(start: unknown, goal: unknown, capacity: number[] | undefined, rule: TowerRule): string | null {
  if (!isPegs(start)) return '"start" must be a list of pegs, each a list of numbers (bottom first), e.g. [[3,2,1],[],[]].';
  if (!isPegs(goal)) return '"goal" must be a list of pegs, each a list of numbers (bottom first).';
  if (start.length !== goal.length) return `"start" has ${start.length} pegs but "goal" has ${goal.length}.`;
  const pieces = (p: Pegs) => p.flat().sort((a, b) => a - b).join(',');
  if (pieces(start) !== pieces(goal)) return '"start" and "goal" do not hold the same pieces.';
  if (capacity && capacity.length !== start.length) return `"capacity" gives ${capacity.length} heights for ${start.length} pegs.`;
  const caps = capacities(start, capacity);
  for (const [name, pegs] of [['start', start], ['goal', goal]] as const) {
    if (pegs.some((p, i) => p.length > caps[i])) return `"${name}" puts more on a peg than its "capacity" allows.`;
    if (rule === 'hanoi' && pegs.some(p => p.some((x, i) => i > 0 && x > p[i - 1]))) {
      return `"${name}" has a larger disk on a smaller one, which Hanoi forbids (list each peg bottom first, largest first).`;
    }
  }
  if (minMoves(start, goal, caps, rule) === null) return 'The goal cannot be reached from the start under these rules.';
  return null;
}

/** What is stored, with these names, on a tower puzzle's row. */
export const TOWER_FIELDS = ['towers_moves', 'towers_minimum', 'towers_excess', 'towers_first_move_ms', 'towers_illegal', 'towers_solved'] as const;
