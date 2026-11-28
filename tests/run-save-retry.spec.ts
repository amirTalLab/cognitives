import { test, expect, Page } from '@playwright/test';

// Saving through a classroom's Wi‑Fi. A trial whose write fails is tried again while the page
// is open, so a few seconds without a network lose nothing; and the thank-you screen says
// plainly when answers did not arrive, instead of a class losing data in silence.

const DEF = {
  version: 1, slug: 'e2eSaveRetry', title: 'Save retry', titleHe: 'שמירה חוזרת', category: 'ATTENTION',
  instructions: { en: 'Press the side.', he: 'לחצו על הצד.' },
  factors: [{ name: 'side', levels: ['left', 'right'] }],
  repetitions: 1,
  order: 'fixed',
  trial: {
    phases: [{ name: 'go', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true }],
    response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
    correct: { kind: 'matchesFactor', factor: 'side' },
  },
  store: ['side'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy', groupBy: 'side', measure: 'accuracy' }] },
};

/** Inserts fail `failures` times in all (a dropped network), then land. */
async function open(page: Page, failures: number) {
  const landed: string[] = [];
  let failed = 0;
  await page.route('**/rest/v1/**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    if (failed < failures) { failed++; return route.abort('internetdisconnected'); }
    landed.push(route.request().postData() ?? '');
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });
  await page.addInitScript(d => {
    try { sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug]: d })); } catch { /* opaque frame */ }
  }, DEF);
  await page.goto(`/run/${DEF.slug}`);
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: /התחלה|Begin/ }).click();
  return landed;
}

async function answerBoth(page: Page) {
  for (let i = 0; i < 2; i++) {
    await page.locator('main button', { hasText: /^(Left|שמאל)/ }).click({ timeout: 10_000 });
  }
  await expect(page.getByRole('heading', { name: /thank you|תודה/i })).toBeVisible({ timeout: 10_000 });
}

test('a few failed writes are tried again, and every trial arrives', async ({ page }) => {
  test.setTimeout(60_000);
  const landed = await open(page, 2);
  await answerBoth(page);
  await expect.poll(() => landed.length, { timeout: 20_000 }).toBe(2);
  expect(landed.join('\n')).toMatch(/"trial_index":0/);
  expect(landed.join('\n')).toMatch(/"trial_index":1/);
  // Everything arrived, so the screen says nothing about saving.
  await expect(page.getByTestId('save-notice')).toHaveCount(0, { timeout: 20_000 });
});

test('while writes are still being retried, the student is asked to keep the page open', async ({ page }) => {
  test.setTimeout(60_000);
  const landed = await open(page, 4);
  await answerBoth(page);
  await expect(page.getByTestId('save-notice')).toHaveAttribute('data-state', 'saving');
  await expect.poll(() => landed.length, { timeout: 30_000 }).toBe(2);
  await expect(page.getByTestId('save-notice')).toHaveCount(0, { timeout: 20_000 });
});

test('answers that never arrive are named on the thank-you screen', async ({ page }) => {
  test.setTimeout(90_000);
  await open(page, 1_000);
  await answerBoth(page);
  const notice = page.getByTestId('save-notice');
  await expect(notice).toHaveAttribute('data-state', 'failed', { timeout: 40_000 });
  await expect(notice).toContainText(/2/);
  // The participant's own result is still shown beside it.
  await expect(page.getByRole('heading', { name: /thank you|תודה/i })).toBeVisible();
});
