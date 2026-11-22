import { test, expect, Page } from '@playwright/test';

// The built-in displays that move — dots, sequence, moving, overlay — in a real browser.
//
// The arithmetic (how many dots carry the signal, which letter is up at 120ms) is checked
// offline in prompt-tests/motion.test.mjs. This checks what only a browser shows: that the
// dots are really drawn and really move, that a stream really shows its items in order,
// that practice-only values reach the screen, and that none of it needs a sandboxed script.
//
// Definitions are handed to /run through the preview store, as /create does, so no
// database and no API key are involved. Saves are intercepted and kept for inspection.

type Def = Record<string, unknown>;

const DIRECTIONS = {
  kind: 'choice',
  options: [
    { label: 'Right', labelHe: 'ימין', value: '0' },
    { label: 'Left', labelHe: 'שמאל', value: '180' },
  ],
};

function base(slug: string, extra: Def): Def {
  return {
    slug,
    version: 1,
    title: 'Motion display test',
    titleHe: 'בדיקת תנועה',
    category: 'PERCEPTION',
    instructions: { en: 'Test.', he: 'בדיקה.' },
    factors: [{ name: 'direction', levels: [0, 180] }],
    repetitions: 2,
    store: ['direction'],
    dashboard: { charts: [{ title: 'Accuracy', groupBy: 'direction', measure: 'accuracy' }] },
    ...extra,
  };
}

const dotsTask = base('e2eDots', {
  factors: [{ name: 'direction', levels: [0, 180] }, { name: 'coherence', levels: [10] }],
  repetitions: 1,
  practice: { count: 1, feedback: false, record: false, set: { coherence: 60 } },
  trial: {
    phases: [
      { name: 'fixation', display: { kind: 'fixation' }, durationMs: 200 },
      {
        name: 'dots', durationMs: 1500,
        display: { kind: 'dots', coherence: '{coherence}', direction: '{direction}', count: 150, speed: 200 },
      },
      { name: 'response', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true },
    ],
    response: DIRECTIONS,
    correct: { kind: 'matchesFactor', factor: 'direction' },
  },
  store: ['direction', 'coherence'],
});

const LETTERS = ['K', 'B', 'R', 'T', 'X', 'M'];
const streamTask = base('e2eStream', {
  factors: [{ name: 'stream', from: 'streams' }],
  pools: {
    streams: [{
      id: 'one',
      letters: LETTERS.map((ch, i) => ({ ch, color: i === 1 || i === 4 ? '#e5e5e5' : '#94a3b8' })),
      answer: 'BX',
    }],
  },
  repetitions: 1,
  trial: {
    phases: [
      // Long enough for the test to start watching before the stream begins.
      { name: 'fixation', display: { kind: 'fixation' }, durationMs: 1500 },
      {
        name: 'stream', durationMs: 1200,
        display: {
          kind: 'overlay',
          items: [
            { kind: 'dots', coherence: 5, direction: 90, count: 80 },
            { kind: 'shape', shape: 'circle', size: 100, color: '#5b5b5b' },
            {
              kind: 'sequence', from: '{stream.letters}', as: 'letter', itemMs: 120, gapMs: 60,
              item: { kind: 'text', text: '{letter.ch}', color: '{letter.color}', size: 44 },
            },
          ],
        },
      },
      { name: 'answer', display: { kind: 'text', text: 'Type the grey letters' }, awaitsResponse: true, startsClock: true },
    ],
    response: { kind: 'text', placeholder: 'e.g. KR' },
    correct: { kind: 'textMatch', factor: 'stream.answer' },
  },
  store: ['stream.answer'],
});

const movingTask = base('e2eMoving', {
  repetitions: 1,
  factors: [{ name: 'direction', levels: [0] }],
  trial: {
    phases: [
      {
        name: 'glide', durationMs: 1500,
        display: {
          kind: 'moving', content: { kind: 'shape', shape: 'circle', size: 40, color: '#f8fafc' },
          from: { x: -150, y: 0 }, to: { x: 150, y: 0 }, durationMs: 1200,
        },
      },
      { name: 'response', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true },
    ],
    response: DIRECTIONS,
    correct: { kind: 'matchesFactor', factor: 'direction' },
  },
});

async function captureSaves(page: Page): Promise<unknown[]> {
  const saved: unknown[] = [];
  await page.route('**/rest/v1/**', async route => {
    const request = route.request();
    if (request.method() === 'GET' || request.method() === 'HEAD') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    }
    try { saved.push(request.postDataJSON()); } catch { /* not JSON */ }
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });
  return saved;
}

async function start(page: Page, def: Def | null, slug = def?.slug as string) {
  if (def) {
    await page.addInitScript(d => {
      sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug as string]: d }));
    }, def);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto(`/run/${slug}`);
    const notFound = await page.getByRole('heading', { name: '404' }).isVisible().catch(() => false);
    if (!notFound) break;
    await page.waitForTimeout(1500);
  }
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: /התחלה|Begin/ }).click();
}

const thanks = (page: Page) => page.getByRole('heading', { name: /thank you|תודה/i });

/** How many pixels of the dots canvas differ from its aperture background, and a hash of them. */
async function dotPixels(page: Page) {
  return page.locator('[data-display="dots"] canvas').first().evaluate((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext('2d')!;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let lit = 0, hash = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200) { lit++; hash = (hash * 31 + i) | 0; }
    }
    return { lit, hash, width: canvas.width };
  });
}

/** Clicks through practice-complete and between-block screens. */
async function continueIfAsked(page: Page) {
  const next = page.locator('main button').filter({ hasText: /המשך|התחל|Continue|Start|Begin|התחלה/ }).first();
  if (await next.isVisible().catch(() => false)) await next.click().catch(() => {});
}

test.describe('built-in motion displays', () => {
  test('dots are drawn, move, use practice-only coherence, and need no sandbox', async ({ page }) => {
    test.setTimeout(90_000);
    const saved = await captureSaves(page);
    await start(page, dotsTask);

    const dots = page.locator('[data-display="dots"]');
    await expect(dots).toBeVisible({ timeout: 10_000 });
    // The practice trial shows the practice value, not the drawn one.
    await expect(dots).toHaveAttribute('data-coherence', '60');
    const first = await dotPixels(page);
    expect(first.width).toBeGreaterThan(100);
    expect(first.lit, 'white dots are on the canvas').toBeGreaterThan(50);
    await page.waitForTimeout(150);
    const later = await dotPixels(page);
    expect(later.hash, 'the dots moved between two looks').not.toBe(first.hash);
    // Drawn by the site itself: no sandboxed frame anywhere.
    expect(await page.locator('iframe[title="stimulus"]').count()).toBe(0);

    const seen: string[] = [];
    for (let i = 0; i < 60 && !(await thanks(page).isVisible().catch(() => false)); i++) {
      const c = await dots.getAttribute('data-coherence', { timeout: 50 }).catch(() => null);
      if (c && !seen.includes(c)) seen.push(c);
      const right = page.locator('main button', { hasText: /^(Right|ימין)$/ });
      if (await right.isVisible().catch(() => false)) await right.click().catch(() => {});
      else await continueIfAsked(page);
      await page.waitForTimeout(100);
    }
    await expect(thanks(page)).toBeVisible();
    // The test trials ran at the design's own 10%.
    expect(seen).toContain('10');
    await expect.poll(() => JSON.stringify(saved), { timeout: 10_000 }).toMatch(/"coherence":\s*10/);
    expect(JSON.stringify(saved)).not.toMatch(/display_error|display_blank/);
  });

  test('a letter stream over dots shows every letter in order, and a typed answer is scored', async ({ page }) => {
    test.setTimeout(90_000);
    const saved = await captureSaves(page);
    await start(page, streamTask);

    // Watched from inside the page on every animation frame, starting during the fixation
    // BEFORE the stream appears — a 120ms letter is gone long before a test could notice the
    // stream and start looking.
    await expect(page.getByText('+', { exact: true })).toBeVisible({ timeout: 10_000 });
    const order = await page.evaluate(() => new Promise<string[]>(resolve => {
      const out: string[] = [];
      let t0 = 0;
      const look = () => {
        const el = document.querySelector('[data-display="sequence"]');
        if (el) {
          if (!t0) t0 = performance.now();
          const visible = [...el.children].find(c => (c as HTMLElement).style.visibility === 'visible');
          const text = visible?.textContent?.trim() ?? '';
          if (text && out[out.length - 1] !== text) out.push(text);
        }
        if (!t0 || performance.now() - t0 < 1150) requestAnimationFrame(look);
        else resolve(out);
      };
      look();
    }));
    expect(order).toEqual(LETTERS);
    // The dots behind the stream are drawn too.
    expect((await dotPixels(page)).lit).toBeGreaterThan(20);

    const input = page.getByPlaceholder('e.g. KR');
    await expect(input).toBeVisible({ timeout: 10_000 });
    await input.fill('bx');
    await input.press('Enter');
    await expect(thanks(page)).toBeVisible({ timeout: 10_000 });
    // Matched against the pool item's answer, ignoring case.
    await expect.poll(() => JSON.stringify(saved), { timeout: 10_000 }).toMatch(/"is_correct":\s*true/);
  });

  test('a moving object glides from one side to the other', async ({ page }) => {
    test.setTimeout(60_000);
    await captureSaves(page);
    await start(page, movingTask);

    const area = page.locator('[data-display="moving"]');
    await expect(area).toBeVisible({ timeout: 10_000 });
    const mover = area.locator('svg').first();
    const a = await mover.boundingBox();
    await page.waitForTimeout(500);
    const b = await mover.boundingBox();
    expect(a && b).toBeTruthy();
    expect(b!.x - a!.x, 'it moved right').toBeGreaterThan(40);
    expect(Math.abs(b!.y - a!.y), 'and only sideways').toBeLessThan(2);
  });

  test('an unknown display kind says so on screen instead of showing nothing', async ({ page }) => {
    test.setTimeout(60_000);
    await captureSaves(page);
    const bad = base('e2eUnknownKind', {
      repetitions: 1,
      factors: [{ name: 'direction', levels: [0] }],
      trial: {
        phases: [{ name: 'show', display: { kind: 'sparkles' }, awaitsResponse: true, startsClock: true }],
        response: DIRECTIONS,
        correct: { kind: 'matchesFactor', factor: 'direction' },
      },
    });
    await start(page, bad);
    await expect(page.locator('[data-display="unknown"]')).toContainText('sparkles', { timeout: 10_000 });
  });

  test('the invisible-motion experiment runs start to finish with no script at all', async ({ page }) => {
    // The experiment file itself, served from experiments/ by the dev-only route.
    test.setTimeout(8 * 60_000);
    const saved = await captureSaves(page);
    await start(page, null, 'invisibleMotionLearning');

    const arrows = ['→', '↗', '↑', '↖', '←', '↙', '↓', '↘'];
    let sawStream = false, sawPracticeDots = false, sawTestDots = false;
    const deadline = Date.now() + 7 * 60_000;
    while (Date.now() < deadline && !(await thanks(page).isVisible().catch(() => false))) {
      expect(await page.locator('iframe[title="stimulus"]').count(), 'no sandboxed script').toBe(0);
      const c = await page.locator('[data-display="dots"]').first().getAttribute('data-coherence', { timeout: 30 }).catch(() => null);
      if (c === '60') sawPracticeDots = true;
      if (c === '5' || c === '10') sawTestDots = true;
      if (await page.locator('[data-display="sequence"]').isVisible().catch(() => false)) sawStream = true;

      const input = page.getByPlaceholder('e.g. KR');
      if (await input.isVisible().catch(() => false)) {
        await input.fill('AB');
        await input.press('Enter');
        continue;
      }
      const arrow = page.locator('main button', { hasText: arrows[Math.floor(Math.random() * 8)] });
      if (await arrow.isVisible().catch(() => false)) { await arrow.click().catch(() => {}); continue; }
      await continueIfAsked(page);
      await page.waitForTimeout(80);
    }
    await expect(thanks(page)).toBeVisible();
    expect(sawPracticeDots, 'practice showed 60% coherence').toBe(true);
    expect(sawTestDots, 'test trials showed 5% or 10%').toBe(true);
    expect(sawStream, 'the exposure letter stream was shown').toBe(true);

    await page.waitForTimeout(2000);
    const rows = (saved.flat() as Record<string, unknown>[]).filter(r => r && typeof r === 'object' && 'trial_index' in r);
    const stages: Record<string, number> = {};
    for (const r of rows) {
      const s = String((r.payload as Record<string, unknown>)?.stage ?? 'main');
      stages[s] = (stages[s] ?? 0) + 1;
    }
    expect(stages).toEqual({ preTest: 32, exposure: 40, postTest: 32 });
    const text = JSON.stringify(rows);
    expect(text).not.toMatch(/display_error|display_blank|display_stuck/);
    // Exposure rows carry the stream's right answer, so the letter task can be scored.
    expect(text).toMatch(/"stream_answer":\s*"[A-Z]{2}"/);
  });
});
