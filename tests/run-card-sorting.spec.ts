import { test, expect, Page } from '@playwright/test';
import { CARD_SORTING } from '../lib/experiment-runtime/paradigms';

// The Wisconsin Card Sorting Test on /run: the rule changes after enough right answers in a
// row (here two), and a wrong sort that follows the OLD rule is stored as perseverative.

const cards = (CARD_SORTING.pools!.cards as Record<string, unknown>[]).slice(0, 4);
const DEF = {
  ...CARD_SORTING, slug: 'e2eCardSorting', practice: undefined, repetitions: 1, order: 'fixed',
  pools: { cards },
  factors: [{ name: 'card', from: 'cards' }, { name: 'rule', levels: ['color', 'shape', 'number'], switchAfter: 2 }],
};

type Row = { trial_index: number; response: string; is_correct: boolean; payload: Record<string, unknown> };

async function open(page: Page) {
  const saved: Row[] = [];
  await page.route('**/rest/v1/**', route => {
    if (route.request().method() !== 'GET') saved.push(JSON.parse(route.request().postData() ?? '{}'));
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });
  await page.addInitScript(d => {
    try { sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug as string]: d })); } catch { /* opaque */ }
  }, DEF);
  await page.goto(`/run/${DEF.slug}`);
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: 'Begin' }).click();
  return saved;
}

/** Sorts the card on screen onto key card k1..k4, and waits for the next trial. */
async function sort(page: Page, key: string, saved: Row[], expectSaved: number) {
  const index = Number(key.slice(1)) - 1;
  await page.locator('main button').nth(index).click({ timeout: 10_000 });
  await expect.poll(() => saved.length, { timeout: 10_000 }).toBe(expectSaved);
}

test('the rule changes after two right in a row, and sorting by the old one is perseverative', async ({ page }) => {
  test.setTimeout(60_000);
  const saved = await open(page);
  const by = (i: number, dim: 'byColor' | 'byShape' | 'byNumber') => String(cards[i][dim]);

  await sort(page, by(0, 'byColor'), saved, 1);   // right (colour)
  await sort(page, by(1, 'byColor'), saved, 2);   // right — two in a row: the rule becomes shape
  await sort(page, by(2, 'byColor'), saved, 3);   // colour again: wrong, and the old rule
  await sort(page, by(3, 'byShape'), saved, 4);   // shape: right
  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 10_000 });

  const rows = [...saved].sort((a, b) => a.trial_index - b.trial_index);
  expect(rows.map(r => r.payload.rule)).toEqual(['color', 'color', 'shape', 'shape']);
  expect(rows.map(r => r.is_correct)).toEqual([true, true, false, true]);
  expect(rows.map(r => r.payload.perseverative)).toEqual([false, false, true, false]);
  expect(rows.map(r => r.payload.categories_completed)).toEqual([0, 0, 1, 1]);
});
