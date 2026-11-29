import { test, expect, Page } from '@playwright/test';

// A paper too large for a request body. Vercel refuses a body over 4.5MB before the route
// runs, so a paper over 3.2MB (which base64 makes a third larger) used to be turned away.
// It is now put in the site's storage straight from the browser, and the analyze and spec
// steps are sent its address instead. A small paper is sent exactly as before.

const MB = 1024 * 1024;

function pdf(bytes: number): Buffer {
  const buf = Buffer.alloc(bytes, 0x20);
  buf.write('%PDF-1.4\n');
  return buf;
}

async function open(page: Page, upload: 'ok' | 'fail') {
  const uploads: string[] = [];
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/api/create/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, canWriteFiles: false, canCreateTables: false, skills: [], mock: false }),
  }));
  await page.route('**/storage/v1/object/**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ status: 200, body: '' });
    uploads.push(route.request().url());
    return upload === 'ok'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ Key: 'x', Id: 'x' }) })
      : route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ statusCode: '400', error: 'Bad', message: 'storage is full' }) });
  });
  await page.addInitScript(() => {
    sessionStorage.setItem('ss_home_authed', '1');
    sessionStorage.setItem('ss_create_key', 'placeholder');
  });
  await page.goto('/create');
  await expect(page.getByRole('heading', { name: 'Create New Project' })).toBeVisible();
  return uploads;
}

async function captureAnalyze(page: Page) {
  const bodies: Record<string, unknown>[] = [];
  await page.route('**/api/create/analyze', route => {
    bodies.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ candidates: [], noneReason: 'Nothing here.' }) });
  });
  return bodies;
}

test('a paper over 3.2MB goes to storage, and only its address is sent', async ({ page }) => {
  test.setTimeout(60_000);
  const uploads = await open(page, 'ok');
  const bodies = await captureAnalyze(page);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'big.pdf', mimeType: 'application/pdf', buffer: pdf(4 * MB) });
  await page.getByRole('button', { name: 'Find experiments' }).click();
  await expect.poll(() => bodies.length, { timeout: 15_000 }).toBe(1);

  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toMatch(/\/storage\/v1\/object\/experiment-assets\/_papers\/[0-9a-f-]{36}\.pdf$/);
  expect(bodies[0].pdfBase64).toBeUndefined();
  expect(String(bodies[0].pdfUrl)).toMatch(/\/storage\/v1\/object\/public\/experiment-assets\/_papers\/[0-9a-f-]{36}\.pdf$/);
  expect(bodies[0].filename).toBe('big.pdf');
});

test('a small paper is sent in the request, as before, with nothing uploaded', async ({ page }) => {
  test.setTimeout(60_000);
  const uploads = await open(page, 'ok');
  const bodies = await captureAnalyze(page);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'small.pdf', mimeType: 'application/pdf', buffer: pdf(200_000) });
  await page.getByRole('button', { name: 'Find experiments' }).click();
  await expect.poll(() => bodies.length, { timeout: 15_000 }).toBe(1);

  expect(uploads).toHaveLength(0);
  expect(typeof bodies[0].pdfBase64).toBe('string');
  expect(bodies[0].pdfUrl).toBeUndefined();
});

test('a failed upload says why and what to do, and sends nothing', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, 'fail');
  const bodies = await captureAnalyze(page);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'big.pdf', mimeType: 'application/pdf', buffer: pdf(4 * MB) });
  const notice = page.getByTestId('step-error');
  await expect(notice).toBeVisible({ timeout: 15_000 });
  await expect(notice).toContainText('storage is full');
  await expect(notice).toContainText('under 3.2MB');
  await expect(page.getByRole('button', { name: 'Find experiments' })).toBeDisabled();
  expect(bodies).toHaveLength(0);
});

test('a paper over 30MB is refused before anything is uploaded', async ({ page }) => {
  test.setTimeout(60_000);
  const uploads = await open(page, 'ok');
  await page.locator('input[type=file]').first().setInputFiles({ name: 'huge.pdf', mimeType: 'application/pdf', buffer: pdf(31 * MB) });
  await expect(page.getByTestId('step-error')).toContainText('The limit is 30MB');
  expect(uploads).toHaveLength(0);
});

test('a restored draft of a large paper needs nothing re-attached', async ({ page }) => {
  test.setTimeout(60_000);
  const url = 'https://stub.supabase.co/storage/v1/object/public/experiment-assets/_papers/123e4567-e89b-12d3-a456-426614174000.pdf';
  const draft = JSON.stringify({
    version: 1, savedAt: Date.now() - 60_000, stage: 'select', pdfName: 'big.pdf', pdfUrl: url,
    analysis: { candidates: [{ id: 'e1', name: 'Experiment 1', paradigm: 'A test.', manipulation: 'x', measure: 'rt', expectedEffect: 'y', feasibility: 'feasible', feasibilityReason: 'ok' }] },
    candidate: null, spec: null, assets: null, definition: null, files: [], notes: '', problems: [], messages: [], usage: [],
    staged: false, compileState: null, finishResult: null,
  });
  const specs: Record<string, unknown>[] = [];
  await page.route('**/api/create/spec', route => {
    specs.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'stopped here' }) });
  });
  await page.addInitScript(seed => {
    if (sessionStorage.getItem('__seeded')) return;
    sessionStorage.setItem('__seeded', '1');
    localStorage.setItem('cognitives_create_draft', seed);
  }, draft);
  await open(page, 'ok');
  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('Re-attach the paper to continue')).toHaveCount(0);
  await page.getByRole('button', { name: 'Build this one' }).click();
  await expect.poll(() => specs.length, { timeout: 15_000 }).toBe(1);
  expect(specs[0].pdfUrl).toBe(url);
});
