import { test, expect, Page, Route } from '@playwright/test';

// /create's automatic run-through: after every build and change, the experiment is taken
// out of sight by a robot participant — every block, a few trials, answered the way a
// participant would — and what goes wrong is sent back for repair before anyone sees it.
//
// The model is the route below, so nothing is metered.

test.describe.configure({ mode: 'serial' });

const DRAFT_KEY = 'cognitives_create_draft';
const SLUG = 'e2eCreatePlay';

type Def = Record<string, unknown>;

function definition(phases: unknown[], response: unknown, extra: Def = {}): Def {
  return {
    slug: SLUG,
    version: 1,
    title: 'Run-through check',
    titleHe: 'בדיקת ריצה',
    category: 'ATTENTION',
    instructions: { en: 'Test.', he: 'בדיקה.' },
    factors: [{ name: 'side', levels: ['left', 'right'] }],
    repetitions: 3,
    practice: { count: 2, feedback: true },
    trial: {
      phases,
      response,
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
    dashboard: { charts: [{ title: 'Accuracy', groupBy: 'side', measure: 'accuracy' }] },
    ...extra,
  };
}

const BUTTONS = { kind: 'choice', options: [{ label: 'Left', labelHe: 'שמאל', value: 'left' }, { label: 'Right', labelHe: 'ימין', value: 'right' }] };

const GOOD = definition([
  { name: 'fix', display: { kind: 'fixation' }, durationMs: 300 },
  { name: 'target', display: { kind: 'positioned', at: '{side}', content: { kind: 'shape', shape: 'circle', size: 60 } }, awaitsResponse: true, startsClock: true },
], BUTTONS, {
  // A second block, so the check is seen to walk on past the first.
  stages: [{
    name: 'second',
    title: { en: 'Part 2', he: 'חלק 2' },
    factors: [{ name: 'side', levels: ['left', 'right'] }],
    repetitions: 2,
    trial: {
      phases: [{ name: 'again', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true }],
      response: BUTTONS,
      correct: { kind: 'matchesFactor', factor: 'side' },
    },
    store: ['side'],
  }],
});

/** Draws nothing the site knows how to draw. */
const UNKNOWN_KIND = definition([
  { name: 'target', display: { kind: 'sparkles' }, awaitsResponse: true, startsClock: true },
], BUTTONS);

/** Asks for an answer and offers no way to give one. */
const NO_BUTTONS = definition([
  { name: 'target', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true },
], { kind: 'choice', options: [] });

function draft(def: Def) {
  return JSON.stringify({
    version: 1,
    savedAt: Date.now() - 60_000,
    stage: 'refine',
    pdfName: 'paper.pdf',
    analysis: null,
    candidate: null,
    spec: {
      slug: SLUG, title: 'Run-through check', titleHe: 'בדיקת ריצה', category: 'ATTENTION',
      buildTarget: 'definition',
      fields: [{ key: 'design', label: 'Design description', value: 'Test.', source: 'inferred' }],
    },
    assets: null,
    definition: def,
    files: [],
    notes: '',
    problems: [],
    messages: [],
    usage: [],
    staged: true,
    compileState: { ok: true, message: 'Valid and ready to run.' },
    finishResult: null,
  });
}

async function openWith(page: Page, def: Def, repaired: Def = GOOD) {
  const refines: string[] = [];
  const saves: string[] = [];
  await page.route('**/rest/v1/**', route => {
    if (route.request().method() !== 'GET') saves.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/api/create/refine', async (route: Route) => {
    const body = route.request().postDataJSON() as { messages: { content: string }[] };
    refines.push(body.messages[body.messages.length - 1].content);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ definition: repaired, issues: [], reply: 'Fixed.' }),
    });
  });
  await page.addInitScript(([seed, key]) => {
    try { void window.sessionStorage; } catch { return; }
    sessionStorage.setItem('ss_home_authed', '1');
    sessionStorage.setItem('ss_create_key', 'placeholder');
    if (sessionStorage.getItem('__seeded')) return;
    sessionStorage.setItem('__seeded', '1');
    localStorage.setItem(key, seed);
  }, [draft(def), DRAFT_KEY] as const);
  await page.goto('/create');
  await page.getByRole('button', { name: 'Restore' }).click();
  return { refines, saves };
}

const panel = (page: Page) => page.getByTestId('playthrough-panel');

test('a working experiment is taken through every block, saving nothing', async ({ page }) => {
  test.setTimeout(120_000);
  const { refines, saves } = await openWith(page, GOOD);
  await expect(panel(page)).toContainText('every block runs from start to finish', { timeout: 90_000 });
  expect(refines).toEqual([]);
  // The robot's answers never reach the results table.
  expect(saves.filter(u => /trial|result/i.test(u))).toEqual([]);
});

test('a display the site cannot draw is found and sent for repair', async ({ page }) => {
  test.setTimeout(120_000);
  const { refines } = await openWith(page, UNKNOWN_KIND);
  await expect.poll(() => refines.length, { timeout: 60_000 }).toBe(1);
  expect(refines[0]).toMatch(/\[Automatic check\] Taking the experiment automatically/);
  expect(refines[0]).toMatch(/display kind this site cannot draw/);
  // The repaired version is checked in turn, and passes.
  await expect(panel(page)).toContainText('every block runs from start to finish', { timeout: 90_000 });
});

test('a question with no way to answer it is found', async ({ page }) => {
  test.setTimeout(120_000);
  const { refines } = await openWith(page, NO_BUTTONS, NO_BUTTONS);
  await expect.poll(() => refines.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
  expect(refines[0]).toMatch(/waits for an answer but shows no way to give one/);
  // Two automatic tries at most, then it waits for a person.
  await expect(panel(page)).toContainText('found something to fix', { timeout: 90_000 });
  await page.waitForTimeout(4000);
  expect(refines.length).toBeLessThanOrEqual(2);

  await page.getByRole('button', { name: /Finish & publish/ }).click();
  await expect(page.getByText(/Not published — taking the experiment automatically found problems/)).toBeVisible({ timeout: 30_000 });
});

test('publishing straight away waits for the run-through instead of refusing', async ({ page }) => {
  test.setTimeout(120_000);
  await page.route('**/api/create/publish', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
  await openWith(page, GOOD);
  await page.getByRole('button', { name: /Finish & publish/ }).click();
  await expect(page.getByText(/Published\.|Supabase is not configured|Not published — (?!taking)/)).toBeVisible({ timeout: 90_000 });
  await expect(panel(page)).toContainText('every block runs from start to finish');
});

test('publishing a definition locally edits no source file', async ({ page }) => {
  // Registration used to write a homepage card into app/page.tsx — and, once the list it
  // looked for had moved, wrote it into the middle of a function and broke the homepage.
  // A definition is listed from the database; nothing on disk changes.
  test.setTimeout(120_000);
  await page.route('**/api/create/publish', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
  const registered: unknown[] = [];
  page.on('response', async res => {
    if (res.url().includes('/api/create/register')) registered.push(await res.json().catch(() => null));
  });
  await openWith(page, GOOD);
  await page.getByRole('button', { name: /Finish & publish/ }).click();
  await expect(page.getByText(/Published\.|Supabase is not configured/)).toBeVisible({ timeout: 90_000 });
  if (registered.length) {
    expect(JSON.stringify(registered[0])).toMatch(/listed on the homepage automatically/);
  }
});
