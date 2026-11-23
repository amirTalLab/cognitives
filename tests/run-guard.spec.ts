import { test, expect, Page } from '@playwright/test';

// /run never leaves a participant stranded: a block that crashes shows a calm screen and
// goes on, and a block with no trials passes by instead of hanging on a dark screen.
//
// Definitions are handed to /run through the preview store, so no database is involved.

type Def = Record<string, unknown>;

const BUTTONS = { kind: 'choice', options: [{ label: 'Left', labelHe: 'שמאל', value: 'left' }, { label: 'Right', labelHe: 'ימין', value: 'right' }] };

function base(slug: string, extra: Def = {}): Def {
  return {
    slug, version: 1, title: 'Guard test', titleHe: 'בדיקת הגנה', category: 'ATTENTION',
    instructions: { en: 'Test.', he: 'בדיקה.' },
    factors: [{ name: 'side', levels: ['left', 'right'] }],
    repetitions: 1,
    trial: {
      phases: [{ name: 'go', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true }],
      response: BUTTONS,
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
    dashboard: { charts: [{ title: 'A', groupBy: 'side', measure: 'accuracy' }] },
    ...extra,
  };
}

async function start(page: Page, def: Def) {
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.addInitScript(d => {
    try { void window.sessionStorage; } catch { return; }
    sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug as string]: d }));
  }, def);
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto(`/run/${def.slug}`);
    if (!(await page.getByRole('heading', { name: '404' }).isVisible().catch(() => false))) break;
    await page.waitForTimeout(1500);
  }
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: /התחלה|Begin/ }).click();
}

const thanks = (page: Page) => page.getByRole('heading', { name: /thank you|תודה/i });

async function answerAll(page: Page) {
  for (let i = 0; i < 20 && !(await thanks(page).isVisible().catch(() => false)); i++) {
    const button = page.locator('main button', { hasText: /^(Left|שמאל|המשך|Continue|התחל|Start)$/ }).first();
    if (await button.isVisible().catch(() => false)) await button.click().catch(() => {});
    await page.waitForTimeout(150);
  }
}

test('a block that crashes shows a calm screen and the run goes on', async ({ page }) => {
  test.setTimeout(60_000);
  // The second block asks for more trials than can ever be built, so building it throws.
  const def = base('e2eGuardCrash', {
    stages: [{
      name: 'impossible',
      factors: [{ name: 'side', levels: ['left', 'right'] }],
      repetitions: 1e9,
      trial: (base('x').trial as Def),
      store: ['side'],
    }],
  });
  await start(page, def);
  // First block as usual.
  const left = page.locator('main button', { hasText: /^(Left|שמאל)$/ });
  await left.click();
  await left.click();
  // Between blocks.
  await page.locator('main button', { hasText: /המשך|Continue/ }).click();
  // The crash: never a red error, always a way on.
  await expect(page.locator('[data-run-guard="tripped"]')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/החלק הזה הסתיים מוקדם|This part ended early/)).toBeVisible();
  await page.locator('main button', { hasText: /המשך|Continue/ }).click();
  await expect(thanks(page)).toBeVisible();
});

test('a practice block with no trials passes by instead of hanging', async ({ page }) => {
  test.setTimeout(60_000);
  await start(page, base('e2eGuardEmpty', { practice: { count: 0, feedback: true } }));
  // Straight to "practice complete", not a dark screen for ever.
  await expect(page.getByText(/התרגול הסתיים|Practice complete/)).toBeVisible({ timeout: 10_000 });
  await answerAll(page);
  await expect(thanks(page)).toBeVisible();
});
