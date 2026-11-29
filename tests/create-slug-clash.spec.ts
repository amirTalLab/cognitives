import { test, expect, Page } from '@playwright/test';

// A new experiment must not take the address of a live one. Its slug comes from the model
// reading the paper, and publishing a new DRM paper as "drm" would silently replace the
// DRM students already use. Publishing over a live slug is right only for the experiment
// opened from the live list to be edited.

test.describe.configure({ mode: 'serial' });

const DEF = {
  version: 1, slug: 'drm', title: 'A new DRM study', titleHe: 'מחקר חדש', category: 'MEMORY',
  instructions: { en: 'Test.', he: 'בדיקה.' },
  factors: [{ name: 'side', levels: ['left', 'right'] }],
  repetitions: 2,
  trial: {
    phases: [{ name: 'go', display: { kind: 'text', text: '{side}' }, awaitsResponse: true, startsClock: true }],
    response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
    correct: { kind: 'matchesFactor', factor: 'side' },
  },
  store: ['side'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy', groupBy: 'side', measure: 'accuracy' }] },
};

function draft(extra: Record<string, unknown>) {
  return JSON.stringify({
    version: 1, savedAt: Date.now() - 60_000, pdfName: 'paper.pdf', analysis: null, candidate: null,
    spec: { slug: 'drm', title: 'A new DRM study', titleHe: 'מחקר חדש', category: 'MEMORY', buildTarget: 'definition',
      fields: [{ key: 'design', label: 'Design description', value: 'Lists then recall.', source: 'paper' }] },
    assets: null, definition: null, files: [], notes: '', problems: [], messages: [], usage: [],
    staged: false, compileState: null, finishResult: null, ...extra,
  });
}

async function open(page: Page, seed: string) {
  const writes: string[] = [];
  await page.route('**/rest/v1/**', route => {
    if (route.request().method() !== 'GET') writes.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/api/create/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, canWriteFiles: false, canCreateTables: false, skills: [], mock: false }),
  }));
  await page.addInitScript(s => {
    sessionStorage.setItem('ss_home_authed', '1');
    sessionStorage.setItem('ss_create_key', 'placeholder');
    if (sessionStorage.getItem('__seeded')) return;
    sessionStorage.setItem('__seeded', '1');
    localStorage.setItem('cognitives_create_draft', s);
  }, seed);
  await page.goto('/create');
  await page.getByRole('button', { name: 'Restore' }).click();
  return writes;
}

test('a new spec on a live slug is flagged, and one press moves it to a free one', async ({ page }) => {
  await open(page, draft({ stage: 'spec', editing: null }));
  const warning = page.getByTestId('slug-clash');
  await expect(warning).toBeVisible();
  await expect(warning).toContainText('/run/drm is already live');
  await warning.getByRole('button', { name: /Use .drm2. instead/ }).click();
  await expect(warning).toHaveCount(0);
  await expect(page.locator('input').first()).toHaveValue('drm2');
});

test('a new experiment built on a live slug is not published there, and can be moved', async ({ page }) => {
  test.setTimeout(120_000);
  const writes = await open(page, draft({ stage: 'refine', definition: DEF, staged: true, editing: null,
    compileState: { ok: true, message: 'Valid and ready to run.' } }));
  await page.getByRole('button', { name: 'Finish & publish' }).click();
  await expect(page.getByText(/is already a live experiment/)).toBeVisible({ timeout: 60_000 });
  expect(writes.filter(u => /publish_definition/.test(u))).toHaveLength(0);

  await page.getByTestId('publish-elsewhere').click();
  await expect(page.getByText('Moved to /run/drm2')).toBeVisible();
  await expect(page.getByTestId('publish-elsewhere')).toHaveCount(0);
  await page.getByRole('button', { name: 'Finish & publish' }).click();
  await expect(page.getByText(/now runs at \/run\/drm2/)).toBeVisible({ timeout: 60_000 });
  expect(writes.filter(u => /publish_definition/.test(u))).toHaveLength(1);
});

test('editing the live experiment publishes over it, as editing should', async ({ page }) => {
  test.setTimeout(120_000);
  const writes = await open(page, draft({ stage: 'refine', definition: DEF, staged: true, editing: 'drm',
    compileState: { ok: true, message: 'Valid and ready to run.' } }));
  await expect(page.getByTestId('publish-elsewhere')).toHaveCount(0);
  await page.getByRole('button', { name: 'Finish & publish' }).click();
  await expect(page.getByText(/now runs at \/run\/drm\b/)).toBeVisible({ timeout: 60_000 });
  expect(writes.filter(u => /publish_definition/.test(u))).toHaveLength(1);
});
