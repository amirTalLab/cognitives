import { test, expect, Page } from '@playwright/test';

// Pieces missing from what a step returned. The page maps over the list of experiments and
// the spec's fields directly, so a draft holding an answer without them — saved by an older
// version, or from a reply the model got half right — used to crash the whole page. Now
// they are made whole on the way in, and the page carries on.

async function open(page: Page, draft: Record<string, unknown>) {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/api/create/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, canWriteFiles: false, canCreateTables: false, skills: [], mock: false }),
  }));
  const seed = JSON.stringify({
    version: 1, savedAt: Date.now() - 60_000, pdfName: 'paper.pdf', analysis: null, candidate: null, spec: null,
    assets: null, definition: null, files: [], notes: '', problems: [], messages: [], usage: [],
    staged: false, compileState: null, finishResult: null, ...draft,
  });
  await page.addInitScript(s => {
    sessionStorage.setItem('ss_home_authed', '1');
    sessionStorage.setItem('ss_create_key', 'placeholder');
    if (sessionStorage.getItem('__seeded')) return;
    sessionStorage.setItem('__seeded', '1');
    localStorage.setItem('cognitives_create_draft', s);
  }, seed);
  await page.goto('/create');
  await page.getByRole('button', { name: 'Restore' }).click();
  return errors;
}

test('a list of experiments with no list in it shows the reason, not a crash', async ({ page }) => {
  const errors = await open(page, { stage: 'select', analysis: { paperTitle: 'Odd paper' } });
  await expect(page.getByText(/no experiment came back/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('a spec with no fields offers a design field to fill in, and the build waits for it', async ({ page }) => {
  const errors = await open(page, { stage: 'spec', spec: { slug: 'odd task', title: 'Odd Task', fields: null } });
  await expect(page.getByText('Design description', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate the experiment' })).toBeDisabled();
  expect(errors).toEqual([]);
});

test('field values that are not text are shown as text', async ({ page }) => {
  const errors = await open(page, { stage: 'spec', spec: {
    slug: 'oddTask', title: 'Odd Task', titleHe: 'משימה', category: 'MEMORY',
    fields: [{ key: 'design', label: 'Design description', value: ['study list', 'recall test'], source: 'paper' }, { key: 'trials', label: 'Trials', value: 48 }],
  } });
  const values = () => page.locator('textarea, input').evaluateAll(els => els.map(e => (e as HTMLInputElement).value));
  await expect.poll(values).toContain('study list\nrecall test');
  await expect.poll(values).toContain('48');
  await expect(page.getByRole('button', { name: 'Generate the experiment' })).toBeEnabled();
  expect(errors).toEqual([]);
});
