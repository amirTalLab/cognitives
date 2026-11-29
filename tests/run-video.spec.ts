import { test, expect, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INATTENTIONAL_BLINDNESS } from '../lib/experiment-runtime/paradigms';

// Video on /run. The phase showing it has no duration, so it ends when the clip does; a file
// that cannot load says so and lets the experiment go on; a browser that will not start the
// clip by itself gets a play button. The clip is a 1.5-second test pattern with a tone.

const CLIP = readFileSync(join(__dirname, 'fixtures', 'clip.webm'));
const BASE = 'http://localhost/__media/';

function definition(file = 'clip.webm') {
  return {
    ...INATTENTIONAL_BLINDNESS,
    slug: 'e2eVideo',
    assets: { base: BASE, files: [file] },
    factors: [{ name: 'clip', levels: [file] }],
  };
}

async function open(page: Page, def: Record<string, unknown>, media: 'ok' | 'missing') {
  const saved: Record<string, unknown>[] = [];
  await page.route('**/rest/v1/**', route => {
    if (route.request().method() !== 'GET') saved.push(JSON.parse(route.request().postData() ?? '{}'));
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/__media/**', route => (media === 'ok'
    ? route.fulfill({ status: 200, contentType: 'video/webm', body: CLIP })
    : route.fulfill({ status: 404, body: 'not here' })));
  await page.addInitScript(d => {
    try { sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug as string]: d })); } catch { /* opaque frame */ }
  }, def);
  await page.goto(`/run/${def.slug}`);
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: 'Begin' }).click();
  return saved;
}

test('the clip plays, its phase ends when it does, and both questions follow', async ({ page }) => {
  test.setTimeout(60_000);
  const saved = await open(page, definition(), 'ok');
  const video = page.locator('[data-display="video"]');
  await expect(video).toBeVisible({ timeout: 10_000 });
  await expect(video).toHaveAttribute('data-state', 'playing');
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 5000 }).toBeGreaterThan(0.2);

  // No duration on the phase: the question appears only once the 1.5s clip has finished.
  await expect(page.getByText('How many passes did the WHITE team make?')).toBeVisible({ timeout: 10_000 });
  await expect(video).toHaveCount(0);
  await page.locator('main input').fill('15');
  await page.locator('main input').press('Enter');
  await page.getByRole('button', { name: 'Yes' }).click();
  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 10_000 });

  await expect.poll(() => saved.length, { timeout: 15_000 }).toBe(1);
  expect(saved[0].response).toBe('15');
  expect((saved[0].payload as Record<string, unknown>).noticed).toBe('yes');
});

test('a clip that cannot load says so, and the experiment goes on', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, definition(), 'missing');
  await expect(page.getByText('The video could not be loaded.')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('How many passes did the WHITE team make?')).toBeVisible({ timeout: 10_000 });
});

test('a browser that will not start the clip gets a play button that does', async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    // The first play() is refused, as a phone in low-power mode refuses it.
    const real = HTMLMediaElement.prototype.play;
    let refused = false;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (!refused) { refused = true; return Promise.reject(new DOMException('not allowed', 'NotAllowedError')); }
      return real.call(this);
    };
  });
  await open(page, definition(), 'ok');
  const play = page.getByRole('button', { name: 'Play' });
  await expect(play).toBeVisible({ timeout: 10_000 });
  await play.click();
  await expect(page.locator('[data-display="video"]')).toHaveAttribute('data-state', 'playing');
  await expect(page.getByText('How many passes did the WHITE team make?')).toBeVisible({ timeout: 10_000 });
});

test('the automatic run-through does not wait for the clip', async ({ page }) => {
  test.setTimeout(60_000);
  const def = definition();
  await page.route('**/__media/**', route => route.fulfill({ status: 200, contentType: 'video/webm', body: CLIP }));
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.addInitScript(d => {
    try { sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug as string]: d })); } catch { /* opaque frame */ }
  }, def);
  await page.route('**/__host', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
  await page.goto('/__host');
  const report = await page.evaluate(slug => new Promise<{ ok: boolean; problems: string[] }>(resolve => {
    window.addEventListener('message', e => { if (e.data?.type === 'cognitives-playthrough') resolve(e.data); });
    const frame = document.createElement('iframe');
    frame.src = `/run/${slug}?check=1`;
    document.body.appendChild(frame);
  }), def.slug);
  expect(report.problems).toEqual([]);
  expect(report.ok).toBe(true);
});
