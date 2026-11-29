import { test, expect, Page } from '@playwright/test';
import { TOWER_OF_HANOI, TOWER_OF_LONDON } from '../lib/experiment-runtime/paradigms';

// Tower puzzles on /run, played by tapping pegs: Hanoi solved in the fewest moves (correct),
// a forbidden move refused and counted, and London solved the long way round (not correct,
// with the excess stored).

type Row = { trial_index: number; response: string; is_correct: boolean; payload: Record<string, unknown> };

async function open(page: Page, def: Record<string, unknown>) {
  const saved: Row[] = [];
  await page.route('**/rest/v1/**', route => {
    if (route.request().method() !== 'GET') saved.push(JSON.parse(route.request().postData() ?? '{}'));
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });
  await page.addInitScript(d => {
    try { sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug as string]: d })); } catch { /* opaque */ }
  }, def);
  await page.goto(`/run/${def.slug}`);
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: 'Begin' }).click();
  await expect(page.locator('[data-response="towers"]')).toBeVisible({ timeout: 10_000 });
  return saved;
}

const peg = (page: Page, i: number) => page.locator(`[data-response="towers"] [data-peg="${i}"]`);

async function moveTop(page: Page, from: number, to: number) {
  await peg(page, from).dispatchEvent('pointerdown');
  await peg(page, to).dispatchEvent('pointerdown');
}

test('Hanoi solved in 7 moves is correct; a forbidden move is refused and counted', async ({ page }) => {
  test.setTimeout(60_000);
  const def = { ...TOWER_OF_HANOI, slug: 'e2eHanoi', pools: { problems: [TOWER_OF_HANOI.pools!.problems[0]] } };
  const saved = await open(page, def);
  await expect(page.locator('[data-towers-goal]')).toBeVisible();

  await moveTop(page, 0, 2);   // 1 → C
  await moveTop(page, 0, 2);   // 2 onto 1: refused
  await expect(page.locator('[data-response="towers"]')).toContainText('Moves: 1');
  // The optimal solution for three disks, A → C.
  for (const [from, to] of [[0, 1], [2, 1], [0, 2], [1, 0], [1, 2], [0, 2]] as const) await moveTop(page, from, to);

  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => saved.length, { timeout: 15_000 }).toBe(1);
  const row = saved[0];
  expect(row.response).toBe('7');
  expect(row.is_correct).toBe(true);
  expect(row.payload).toMatchObject({ towers_moves: 7, towers_minimum: 7, towers_excess: 0, towers_illegal: 1, towers_solved: true });
  expect(typeof row.payload.towers_first_move_ms).toBe('number');
});

test('London solved the long way round is stored, and not counted as correct', async ({ page }) => {
  test.setTimeout(60_000);
  // Start [[1,2],[3],[]], goal [[1],[2],[3]]: two moves at best (3 to the right, 2 to the middle).
  const def = { ...TOWER_OF_LONDON, slug: 'e2eLondon', pools: { problems: [TOWER_OF_LONDON.pools!.problems[1]] } };
  const saved = await open(page, def);
  // Four instead: a detour with ball 2 first.
  await moveTop(page, 0, 2); // [[1],[3],[2]]
  await moveTop(page, 2, 0); // [[1,2],[3],[]]
  await moveTop(page, 1, 2); // [[1,2],[],[3]]
  await moveTop(page, 0, 1); // [[1],[2],[3]] — the goal
  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => saved.length, { timeout: 15_000 }).toBe(1);
  expect(saved[0].is_correct).toBe(false);
  expect(saved[0].payload).toMatchObject({ towers_moves: 4, towers_minimum: 2, towers_excess: 2, towers_solved: true });
});
