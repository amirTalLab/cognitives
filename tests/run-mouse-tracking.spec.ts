import { test, expect, Page } from '@playwright/test';
import { MOUSE_TRACKING } from '../lib/experiment-runtime/paradigms';

// Mouse tracking on /run: a tracked question opens with only a Start button at the bottom;
// pressing it shows the word and the two corner answers and starts the clock; the path to the
// click is saved with its measures. A real mouse, moved straight on one trial and bowed toward
// the other answer on the next.

const DEF = {
  ...MOUSE_TRACKING, slug: 'e2eMouseTracking', practice: undefined, repetitions: 1,
  pools: { animals: [
    { word: 'dog', wordHe: 'כלב', category: 'mammal', typicality: 'typical' },
    { word: 'whale', wordHe: 'לווייתן', category: 'mammal', typicality: 'atypical' },
  ] },
  order: 'fixed',
};

type Row = { trial_index: number; response: string; is_correct: boolean; reaction_time_ms: number; payload: Record<string, unknown> };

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

/** Presses Start, then moves to MAMMAL in `steps` moves, bowed sideways by `bow` pixels at the middle. */
async function trial(page: Page, bow: number) {
  const start = page.locator('[data-track-start]');
  await expect(start).toBeVisible({ timeout: 10_000 });
  // Before Start: no word, no answers.
  await expect(page.getByRole('button', { name: 'MAMMAL' })).toHaveCount(0);
  const s = (await start.boundingBox())!;
  const from = { x: s.x + s.width / 2, y: s.y + s.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.up();

  const target = page.getByRole('button', { name: 'MAMMAL' });
  await expect(target).toBeVisible();
  const t = (await target.boundingBox())!;
  const to = { x: t.x + t.width / 2, y: t.y + t.height / 2 };
  const steps = 25;
  for (let i = 1; i <= steps; i++) {
    const f = i / steps;
    await page.mouse.move(from.x + (to.x - from.x) * f + bow * Math.sin(Math.PI * f), from.y + (to.y - from.y) * f);
    await page.waitForTimeout(8);
  }
  await page.mouse.down();
  await page.mouse.up();
}

test('a tracked question starts from a Start button and saves the path to the answer', async ({ page }) => {
  test.setTimeout(60_000);
  const saved = await open(page);
  await trial(page, 0);      // dog: straight
  await trial(page, 260);    // whale: bowed toward FISH
  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => saved.length, { timeout: 15_000 }).toBe(2);

  const rows = [...saved].sort((a, b) => a.trial_index - b.trial_index);
  const [straight, bowed] = rows.map(r => r.payload);
  expect(rows.every(r => r.response === 'mammal' && r.is_correct)).toBe(true);
  expect(straight.track_pointer).toBe('mouse');
  expect((straight.track_path as unknown[]).length).toBe(21);
  expect(straight.track_max_deviation as number).toBeLessThan(0.08);
  expect(bowed.track_max_deviation as number).toBeGreaterThan(0.2);
  expect(bowed.track_x_flips as number).toBeGreaterThanOrEqual(1);
  // The clock starts at Start, so the time is the movement, not the wait before it.
  expect(rows[0].reaction_time_ms).toBeGreaterThan(100);
  expect(rows[0].reaction_time_ms).toBeLessThan(5000);
});
