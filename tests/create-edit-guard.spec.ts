import { test, expect, Page, Route } from '@playwright/test';

// Keeping a change request from going round in circles (/create's Refine). The model is the
// route below — nothing is metered — and answers each request the way the test says:
//   - every answer shows what ACTUALLY changed, read off the two versions, or says plainly
//     that nothing did;
//   - asking for the same thing again tells the model what its earlier attempts really did;
//   - a third attempt at the same thing is held back with choices instead of being sent;
//   - any change can be undone, for free.

test.describe.configure({ mode: 'serial' });

const DRAFT_KEY = 'cognitives_create_draft';
const SLUG = 'e2eEditGuard';

const DEF = {
  version: 1, slug: SLUG, title: 'Edit guard', titleHe: 'שמירה על עריכה', category: 'ATTENTION',
  instructions: { en: 'Test.', he: 'בדיקה.' },
  factors: [{ name: 'side', levels: ['left', 'right'] }],
  repetitions: 4,
  trial: {
    phases: [
      { name: 'fix', display: { kind: 'fixation' }, durationMs: 500 },
      { name: 'go', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true },
    ],
    response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
    correct: { kind: 'matchesFactor', factor: 'side' },
  },
  store: ['side'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy', groupBy: 'side', measure: 'accuracy' }] },
};

type Phase = { name: string; durationMs?: number } & Record<string, unknown>;
type Def = Omit<typeof DEF, 'trial'> & { trial: Omit<typeof DEF['trial'], 'phases'> & { phases: Phase[] } };
type Reply = (def: Def, request: string) => { definition: Def; reply: string; kept?: boolean };

function draft() {
  return JSON.stringify({
    version: 1, savedAt: Date.now() - 60_000, stage: 'refine', pdfName: 'paper.pdf',
    analysis: null, candidate: null,
    spec: { slug: SLUG, title: 'Edit guard', titleHe: 'שמירה על עריכה', category: 'ATTENTION', buildTarget: 'definition',
      fields: [{ key: 'design', label: 'Design description', value: 'Left or right.', source: 'inferred' }] },
    assets: null, definition: DEF, files: [], notes: '', problems: [], messages: [], usage: [],
    staged: true, compileState: { ok: true, message: 'Valid and ready to run.' }, finishResult: null, editing: null,
  });
}

/** Opens Refine on DEF; `reply` decides what the "model" does with each request. */
async function open(page: Page, reply: Reply) {
  const sent: string[] = [];
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/api/create/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, canWriteFiles: false, canCreateTables: false, skills: [], mock: false }),
  }));
  await page.route('**/api/create/refine', async (route: Route) => {
    const body = route.request().postDataJSON() as { definition: Def; messages: { content: string }[] };
    const request = body.messages[body.messages.length - 1].content;
    sent.push(request);
    const out = reply(body.definition, request);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ issues: [], ...out }) });
  });
  await page.addInitScript(([seed, key]) => {
    sessionStorage.setItem('ss_home_authed', '1');
    sessionStorage.setItem('ss_create_key', 'placeholder');
    if (sessionStorage.getItem('__seeded')) return;
    sessionStorage.setItem('__seeded', '1');
    localStorage.setItem(key, seed);
  }, [draft(), DRAFT_KEY] as const);
  await page.goto('/create');
  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByPlaceholder('What should change?')).toBeVisible();
  return sent;
}

async function ask(page: Page, text: string) {
  const box = page.getByPlaceholder('What should change?');
  await expect(box).toBeEnabled({ timeout: 20_000 });
  await box.fill(text);
  await box.press('Enter');
}

/** The "model" makes the fixation longer, whatever was asked. */
const lengthen: Reply = def => ({
  definition: { ...def, trial: { ...def.trial, phases: def.trial.phases.map(p => (p.name === 'fix' ? { ...p, durationMs: (p.durationMs ?? 0) + 300 } : p)) } },
  reply: 'Done — the fixation is longer.',
});
/** The "model" says it did it, and returns the definition untouched. */
const pretend: Reply = def => ({ definition: def, reply: 'Done — the text is bigger now.' });

const previewOf = (page: Page) => page.evaluate(slug =>
  JSON.parse(sessionStorage.getItem('cognitives_preview_definitions') ?? '{}')[slug], SLUG);

test('a real change is listed from the definitions themselves', async ({ page }) => {
  await open(page, lengthen);
  await ask(page, 'make the fixation longer');
  const list = page.getByTestId('edit-changes');
  await expect(list).toBeVisible({ timeout: 20_000 });
  await expect(list).toContainText('trial › phases › fix › durationMs: 500 → 800');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(0);
});

test('"done" when nothing changed is caught and said plainly', async ({ page }) => {
  await open(page, pretend);
  await ask(page, 'make the text bigger');
  await expect(page.getByText('Done — the text is bigger now.')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('edit-nochange')).toHaveText('Nothing in the experiment changed.');
  await expect(page.getByTestId('edit-undo')).toHaveCount(0);   // nothing to undo
});

test('asking again tells the model what its earlier attempt really did', async ({ page }) => {
  const sent = await open(page, pretend);
  await ask(page, 'make the text bigger');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(1, { timeout: 20_000 });
  await ask(page, 'the text should be bigger');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(2, { timeout: 20_000 });

  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toContain('has asked for this before');
  expect(sent[1]).toContain('the lecturer has asked for this before');
  expect(sent[1]).toContain('Attempt 1: "make the text bigger" — NOTHING in the definition changed');
  expect(sent[1]).toContain('Do NOT repeat the same approach');
});

test('a third try at the same thing is held back, with choices — and each choice works', async ({ page }) => {
  test.setTimeout(90_000);
  const sent = await open(page, pretend);
  await ask(page, 'make the text bigger');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(1, { timeout: 20_000 });
  await ask(page, 'bigger text please');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(2, { timeout: 20_000 });

  // Third time: not sent.
  await ask(page, 'text bigger!!');
  const stuck = page.getByTestId('edit-stuck');
  await expect(stuck).toBeVisible();
  await expect(stuck).toContainText('This has been asked 2 times already');
  await page.waitForTimeout(500);
  expect(sent).toHaveLength(2);

  // Cancel: nothing sent, panel gone, the words still there to rephrase.
  await stuck.getByRole('button', { name: 'Cancel' }).click();
  await expect(stuck).toHaveCount(0);
  expect(sent).toHaveLength(2);
  await expect(page.getByPlaceholder('What should change?')).toHaveValue('text bigger!!');

  // Try it as a custom display: sent, saying so.
  await page.getByPlaceholder('What should change?').press('Enter');
  await stuck.getByRole('button', { name: 'Try it as a custom display' }).click();
  await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(3);
  expect(sent[2]).toContain('Build the part that is not working as a custom display');
  expect(sent[2]).toContain('Attempt 2');

  // Send it anyway: sent as it is.
  await ask(page, 'make the text bigger');
  await expect(stuck).toBeVisible();
  await stuck.getByRole('button', { name: 'Send it anyway' }).click();
  await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(4);
  expect(sent[3]).not.toContain('custom display');
});

test('a different request after two misses goes straight through', async ({ page }) => {
  const sent = await open(page, pretend);
  await ask(page, 'make the text bigger');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(1, { timeout: 20_000 });
  await ask(page, 'bigger text');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(2, { timeout: 20_000 });
  await ask(page, 'add a chart of reaction time by side');
  await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(3);
  await expect(page.getByTestId('edit-stuck')).toHaveCount(0);
  expect(sent[2]).not.toContain('asked for this before');
});

test('undo puts back the version before the change, and says what that changed', async ({ page }) => {
  await open(page, lengthen);
  await ask(page, 'make the fixation longer');
  await expect(page.getByTestId('edit-changes')).toBeVisible({ timeout: 20_000 });
  await ask(page, 'make the fixation even longer');
  await expect(page.getByTestId('edit-changes')).toHaveCount(2, { timeout: 20_000 });
  expect((await previewOf(page)).trial.phases[0].durationMs).toBe(1100);

  await page.getByTestId('edit-undo').click();
  await expect(page.getByText('Undone — back to the version before "make the fixation even longer".')).toBeVisible();
  await expect(page.getByTestId('edit-changes').last()).toContainText('durationMs: 1100 → 800');
  expect((await previewOf(page)).trial.phases[0].durationMs).toBe(800);

  await page.getByTestId('edit-undo').click();
  expect((await previewOf(page)).trial.phases[0].durationMs).toBe(500);
  await expect(page.getByTestId('edit-undo')).toHaveCount(0);   // back at the start
});

test('a rejected change is not shown as "nothing changed", and counts as a miss', async ({ page }) => {
  const sent = await open(page, def => ({ definition: def, reply: 'I could not make that change without breaking the experiment.', kept: true }));
  await ask(page, 'use three buttons');
  await expect(page.getByText('I could not make that change without breaking the experiment.')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('edit-nochange')).toHaveCount(0);
  await ask(page, 'three buttons please');
  await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(2);
  expect(sent[1]).toContain('the change was rejected and nothing changed');
});

test('a history the model can see: its earlier answer and what really changed', async ({ page }) => {
  // Checked through the request body: the route receives the conversation, and the server
  // builds the prompt from it (prompt-tests/refine-history.test.mjs checks that step).
  const bodies: { messages: { role: string; content: string; changes?: string[] }[] }[] = [];
  await open(page, pretend);
  // Registered after open()'s route, so it sees each request first and then hands it on.
  await page.route('**/api/create/refine', async route => {
    bodies.push(route.request().postDataJSON());
    await route.fallback();
  });
  await ask(page, 'make the text bigger');
  await expect(page.getByTestId('edit-nochange')).toHaveCount(1, { timeout: 20_000 });
  await ask(page, 'rename it to Sides');
  await expect.poll(() => bodies.length, { timeout: 20_000 }).toBe(2);
  const answer = bodies[1].messages[1];
  expect(answer.role).toBe('assistant');
  expect(answer.changes).toEqual([]);
});
