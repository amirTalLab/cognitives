import { test, expect, Page } from '@playwright/test';
import { SELF_PACED_READING } from '../lib/experiment-runtime/paradigms';

// Self-paced reading on /run: the space bar reveals one segment at a time in a moving window,
// each segment's time is stored with the critical one picked out, and the comprehension
// question that follows is the scored answer.

const ITEM = SELF_PACED_READING.pools!.sentences[0];
const DEF = { ...SELF_PACED_READING, slug: 'e2eReading', pools: { sentences: [ITEM] } };

type Row = { response: string; is_correct: boolean; payload: Record<string, unknown> };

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

test('the space bar reveals one segment at a time, and every segment is timed', async ({ page }) => {
  test.setTimeout(60_000);
  const saved = await open(page);
  const area = page.locator('[data-response="reading"]');
  await expect(area).toBeVisible({ timeout: 10_000 });
  await expect(area).toContainText('Press space or tap to begin');

  await page.keyboard.press('Space');
  await expect(area.locator('[data-current]')).toHaveText('The horse');
  // A moving window: the rest of the sentence is dashes, not words.
  await expect(area).not.toContainText('raced');

  // Each pause is the time on the segment showing; slow on segment 3, "fell", the critical one.
  const pauses = [80, 80, 80, 600];
  for (const ms of pauses) {
    await page.waitForTimeout(ms);
    await page.keyboard.press('Space');
  }
  await expect(area.locator('[data-current]')).toHaveText('to the ground.');
  await page.waitForTimeout(80);
  await page.keyboard.press('Space');

  // Then the question — the scored answer.
  await expect(page.getByText('Did the horse fall?')).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: /^Yes/ }).click();
  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 10_000 });

  await expect.poll(() => saved.length, { timeout: 15_000 }).toBe(1);
  const row = saved[0];
  expect(row.response).toBe('yes');
  expect(row.is_correct).toBe(true);
  const times = row.payload.reading_times as number[];
  expect(times).toHaveLength(5);
  expect(row.payload.reading_segments).toBe(5);
  expect(row.payload.reading_critical_ms).toBe(times[3]);
  expect(times[3]).toBeGreaterThan(times[1] + 300);
  expect(row.payload.reading_total_ms).toBe(times.reduce((a, b) => a + b, 0));
});

test('a held space bar does not race through the sentence', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page);
  const area = page.locator('[data-response="reading"]');
  await expect(area).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Space');
  await page.keyboard.down('Space');
  await page.waitForTimeout(400);       // auto-repeat fires here
  await page.keyboard.up('Space');
  await expect(area.locator('[data-current]')).toHaveText('raced');
});
