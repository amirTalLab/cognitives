import { test, expect, Page, Route } from '@playwright/test';

// The build step in /create never ends in a red error. A definition that still has problems
// is repaired further, automatically, in fresh requests; a request that fails as a request
// (the server ran out of time) is tried again by itself, compactly; and anything that still
// fails is an amber notice with "Try again", keeping the work done so far.
//
// The model is the routes below, so nothing is metered.

test.describe.configure({ mode: 'serial' });

const DRAFT_KEY = 'cognitives_create_draft';
const SLUG = 'e2eCreateBuild';

const GOOD = {
  version: 1, slug: SLUG, title: 'Build check', titleHe: 'בדיקת בנייה', category: 'ATTENTION',
  instructions: { en: 'Test.', he: 'בדיקה.' },
  factors: [{ name: 'side', levels: ['left', 'right'] }],
  repetitions: 4,
  trial: {
    phases: [{ name: 'go', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true }],
    response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
    correct: { kind: 'matchesFactor', factor: 'side' },
  },
  store: ['side'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy', groupBy: 'side', measure: 'accuracy' }] },
};

/** Valid in shape, but one button can never be right — the dry run's kind of problem. */
const BROKEN = { ...GOOD, trial: { ...GOOD.trial, response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'up', label: 'Up' }] } } };

function draft() {
  return JSON.stringify({
    version: 1, savedAt: Date.now() - 60_000, stage: 'spec', pdfName: 'paper.pdf',
    analysis: null, candidate: null,
    spec: {
      slug: SLUG, title: 'Build check', titleHe: 'בדיקת בנייה', category: 'ATTENTION', buildTarget: 'definition',
      fields: [{ key: 'design', label: 'Design description', value: 'Left or right.', source: 'inferred' }],
    },
    assets: null, definition: null, files: [], notes: '', problems: [], messages: [], usage: [],
    staged: false, compileState: null, finishResult: null,
  });
}

async function open(page: Page) {
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/api/create/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, canWriteFiles: false, canCreateTables: false, skills: [], mock: false }),
  }));
  await page.addInitScript(([seed, key]) => {
    try { void window.sessionStorage; } catch { return; }
    sessionStorage.setItem('ss_home_authed', '1');
    sessionStorage.setItem('ss_create_key', 'placeholder');
    if (sessionStorage.getItem('__seeded')) return;
    sessionStorage.setItem('__seeded', '1');
    localStorage.setItem(key, seed);
  }, [draft(), DRAFT_KEY] as const);
  await page.goto('/create');
  await page.getByRole('button', { name: 'Restore' }).click();
}

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const redBoxes = (page: Page) => page.locator('.border-red-500\\/40, .text-red-300');

test('problems left after the build are repaired automatically before anyone sees them', async ({ page }) => {
  test.setTimeout(90_000);
  const refines: string[] = [];
  await page.route('**/api/create/definition', route => json(route, {
    definition: BROKEN, repairs: 2,
    issues: [{ severity: 'error', message: 'Block "main": on some trials the right answer is "right", but no button has that value.' }],
  }));
  await page.route('**/api/create/refine', route => {
    const body = route.request().postDataJSON() as { messages: { content: string }[] };
    refines.push(body.messages[body.messages.length - 1].content);
    return json(route, { definition: GOOD, issues: [], reply: 'Fixed.' });
  });
  await open(page);
  await page.getByRole('button', { name: 'Generate the experiment' }).click();

  await expect(page.getByText('Valid, after automatic corrections.')).toBeVisible({ timeout: 30_000 });
  expect(refines).toHaveLength(1);
  expect(refines[0]).toMatch(/\[Automatic check\] The definition does not run yet[\s\S]*no button has that value/);
  await expect(redBoxes(page)).toHaveCount(0);
});

test('a build that timed out is tried again by itself, asked to be compact', async ({ page }) => {
  test.setTimeout(90_000);
  const calls: { compact?: boolean }[] = [];
  await page.route('**/api/create/definition', route => {
    calls.push(route.request().postDataJSON() as { compact?: boolean });
    if (calls.length === 1) return route.fulfill({ status: 504, contentType: 'text/plain', body: 'FUNCTION_INVOCATION_TIMEOUT' });
    return json(route, { definition: GOOD, issues: [], repairs: 0 });
  });
  await open(page);
  await page.getByRole('button', { name: 'Generate the experiment' }).click();

  await expect(page.getByText('Valid and ready to run.')).toBeVisible({ timeout: 30_000 });
  expect(calls).toHaveLength(2);
  expect(calls[0].compact).toBeFalsy();
  expect(calls[1].compact).toBe(true);
  await expect(redBoxes(page)).toHaveCount(0);
});

test('a step that still fails is an amber notice with "Try again", and trying again works', async ({ page }) => {
  test.setTimeout(90_000);
  let calls = 0;
  let healthy = false;
  await page.route('**/api/create/definition', route => {
    calls++;
    if (!healthy) return route.fulfill({ status: 504, contentType: 'text/plain', body: 'FUNCTION_INVOCATION_TIMEOUT' });
    return json(route, { definition: GOOD, issues: [], repairs: 0 });
  });
  await open(page);
  await page.getByRole('button', { name: 'Generate the experiment' }).click();

  const notice = page.getByTestId('step-error');
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(notice).toContainText('That step did not finish.');
  await expect(redBoxes(page)).toHaveCount(0);
  expect(calls).toBe(2); // the first attempt and its automatic retry

  healthy = true;
  await notice.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Valid and ready to run.')).toBeVisible({ timeout: 30_000 });
  await expect(notice).toBeHidden();
});

test('problems that survive every automatic round are amber, with a fix button', async ({ page }) => {
  test.setTimeout(90_000);
  const stuck = { severity: 'error', message: 'Something the model keeps getting wrong.' };
  await page.route('**/api/create/definition', route => json(route, { definition: BROKEN, repairs: 2, issues: [stuck] }));
  await page.route('**/api/create/refine', route =>
    json(route, { definition: BROKEN, issues: [stuck], reply: 'Kept.', kept: true }));
  await open(page);
  await page.getByRole('button', { name: 'Generate the experiment' }).click();

  await expect(page.getByText(/Almost there — a few things still need fixing/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Fix it automatically' }).first()).toBeVisible();
  await expect(redBoxes(page)).toHaveCount(0);
});
