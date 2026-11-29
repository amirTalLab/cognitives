import { test, expect, Page } from '@playwright/test';
import { PARADIGM_EXAMPLES, MOTION_THRESHOLD, AUDITORY_ODDBALL, GABOR_ORIENTATION, CORSI, SPATIAL_MEMORY, STOP_SIGNAL } from '../lib/experiment-runtime/paradigms';

// The paradigms opened by sequence factors, staircases, tallies, sound, Gabor patches and
// the location and ordered answers — in a real browser.
//
// Every worked example is taken through the automatic run-through (the same robot
// participant /create uses), and then the parts only a browser can show are checked one by
// one: the staircase really gets harder, the tone really starts, the patch really has stripes.

type Def = { slug: string } & Record<string, unknown>;

async function seed(page: Page, defs: Def[]) {
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.addInitScript(list => {
    try { void window.sessionStorage; } catch { return; }
    const store: Record<string, unknown> = {};
    for (const d of list) store[(d as { slug: string }).slug] = d;
    sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify(store));
  }, defs);
}

async function start(page: Page, slug: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto(`/run/${slug}`);
    if (!(await page.getByRole('heading', { name: '404' }).isVisible().catch(() => false))) break;
    await page.waitForTimeout(1500);
  }
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: /התחלה|Begin/ }).click();
}

/** Opens the run-through for one definition inside a parent page and waits for its report. */
async function runThrough(page: Page, slug: string): Promise<{ ok: boolean; problems: string[]; trials: number }> {
  // A plain page on the site's own origin hosts the frame, the way /create does. Emptying a
  // React page instead does not last: React draws the page back and the frame goes with it.
  await page.route('**/__host', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
  await page.goto('/__host');
  return page.evaluate(s => new Promise(resolve => {
    window.addEventListener('message', e => {
      const d = e.data as { type?: string; slug?: string };
      if (d?.type === 'cognitives-playthrough' && d.slug === s) resolve(e.data);
    });
    const frame = document.createElement('iframe');
    frame.src = `/run/${s}?check=1`;
    frame.style.width = '420px';
    frame.style.height = '760px';
    document.body.appendChild(frame);
  }), slug);
}

test.describe('new paradigms', () => {
  for (const def of PARADIGM_EXAMPLES) {
    test(`${def.slug} runs from start to finish`, async ({ page }) => {
      test.setTimeout(120_000);
      await seed(page, [def as unknown as Def]);
      const report = await runThrough(page, def.slug);
      expect(report.problems).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.trials).toBeGreaterThan(0);
    });
  }

  test('the staircase gets harder as answers come in right', async ({ page }) => {
    test.setTimeout(120_000);
    const def = { ...MOTION_THRESHOLD, practice: undefined } as unknown as Def;
    await seed(page, [def]);
    await start(page, def.slug);
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) {
      const dots = page.locator('[data-display="dots"]');
      await expect(dots).toBeVisible({ timeout: 10_000 });
      seen.push(Number(await dots.getAttribute('data-coherence')));
      const direction = Number(await dots.getAttribute('data-direction'));
      // Always right: 0° is rightward.
      const button = page.locator('main button', { hasText: direction === 0 ? /^(Right|ימין)/ : /^(Left|שמאל)/ });
      await button.click({ timeout: 10_000 });
    }
    // 2-down-1-up from 60 in steps of 6: two right answers per step down.
    expect(seen[0]).toBe(60);
    expect(seen[2]).toBe(54);
    expect(seen[4]).toBe(48);
    expect(seen[seen.length - 1]).toBeLessThan(seen[0]);
  });

  test('a tone starts once the participant has tapped Begin', async ({ page }) => {
    test.setTimeout(60_000);
    await seed(page, [AUDITORY_ODDBALL as unknown as Def]);
    await start(page, AUDITORY_ODDBALL.slug);
    await expect(page.locator('[data-display="tone"]')).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => page.evaluate(() => window.__cognitivesSounds ?? 0), { timeout: 5000 }).toBeGreaterThan(0);
  });

  test('a Gabor patch has stripes on mid-grey', async ({ page }) => {
    test.setTimeout(60_000);
    // The patch is up for 200ms in the real design — on a slow run it was gone before the
    // test looked. Held for 2s here; what is drawn is the same.
    const trial = GABOR_ORIENTATION.trial as unknown as { phases: { name: string; durationMs?: unknown }[] };
    const def = {
      ...GABOR_ORIENTATION, practice: undefined,
      trial: { ...trial, phases: trial.phases.map(p => (p.name === 'patch' ? { ...p, durationMs: 2000 } : p)) },
    } as unknown as Def;
    await seed(page, [def]);
    await start(page, def.slug);
    const patch = page.locator('[data-display="gabor"]');
    await expect(patch).toBeVisible({ timeout: 10_000 });
    const range = await patch.evaluate((canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      let min = 255, max = 0;
      for (let i = 0; i < data.length; i += 4) { min = Math.min(min, data[i]); max = Math.max(max, data[i]); }
      const corner = data[0];
      return { min, max, corner };
    });
    expect(range.max - range.min, 'light and dark stripes').toBeGreaterThan(60);
    expect(Math.abs(range.corner - 128), 'mid-grey at the edge').toBeLessThan(6);
  });

  test('Corsi taps in order are scored right, out of order wrong', async ({ page }) => {
    test.setTimeout(90_000);
    const def = { ...CORSI, pools: { sequences: [(CORSI.pools as { sequences: unknown[] }).sequences[0]] }, repetitions: 2 } as unknown as Def;
    const saved: string[] = [];
    await seed(page, [def]);
    await page.route('**/rest/v1/**', async route => {
      if (route.request().method() !== 'GET') saved.push(route.request().postData() ?? '');
      return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
    });
    await start(page, def.slug);
    const tapAll = async (order: string[]) => {
      for (const at of order) {
        const button = page.locator('[data-response="ordered"] button').nth(
          ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'].indexOf(at));
        await button.dispatchEvent('pointerdown');
      }
    };
    await expect(page.locator('[data-response="ordered"]')).toBeVisible({ timeout: 15_000 });
    await tapAll(['top-left', 'center', 'bottom-right']);
    // The first answer is in before the second trial is answered — otherwise the taps land on
    // the first trial's buttons while they are still on screen.
    await expect.poll(() => saved.length, { timeout: 15_000 }).toBe(1);
    await expect(page.locator('[data-response="ordered"]')).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('[data-response="ordered"]')).toBeVisible({ timeout: 15_000 });
    await tapAll(['center', 'top-left', 'bottom-right']);
    await expect(page.getByRole('heading', { name: /thank you|תודה/i })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => saved.join('\n'), { timeout: 10_000 }).toMatch(/"is_correct":\s*true/);
    // The last row is sent as the thank-you screen appears, so it may land a moment after it.
    await expect.poll(() => saved.join('\n'), { timeout: 10_000 }).toMatch(/"is_correct":\s*false/);
  });

  test('a tap where the dot was is scored right', async ({ page }) => {
    test.setTimeout(90_000);
    const def = { ...SPATIAL_MEMORY, pools: { spots: [{ x: 0.2, y: 0.8 }] }, repetitions: 1 } as unknown as Def;
    const saved: string[] = [];
    await seed(page, [def]);
    await page.route('**/rest/v1/**', async route => {
      if (route.request().method() !== 'GET') saved.push(route.request().postData() ?? '');
      return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
    });
    await start(page, def.slug);
    // The dot is shown in its square first.
    await expect(page.locator('[data-display="spot"]')).toBeVisible({ timeout: 10_000 });
    const area = page.locator('[data-response="location"]');
    await expect(area).toBeVisible({ timeout: 10_000 });
    const box = (await area.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.22, box.y + box.height * 0.78);
    await expect(page.getByRole('heading', { name: /thank you|תודה/i })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => saved.join('\n'), { timeout: 10_000 }).toMatch(/"is_correct":\s*true/);
  });

  test('the stop signal comes up while the answer is open, and the delay follows the stops', async ({ page }) => {
    test.setTimeout(90_000);
    // Stop trials only, so every trial shows the signal.
    const def = {
      ...STOP_SIGNAL, practice: undefined, repetitions: 2,
      factors: STOP_SIGNAL.factors.map(f => (f.name === 'type' ? { ...f, levels: ['stop'] } : f)),
    } as unknown as Def;
    const saved: { trial_index: number; is_correct: boolean; response: string; payload: { ssd: number } }[] = [];
    await seed(page, [def]);
    await page.route('**/rest/v1/**', async route => {
      if (route.request().method() !== 'GET') saved.push(JSON.parse(route.request().postData() ?? '{}'));
      return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
    });
    await start(page, def.slug);

    /** Waits for the red arrow, and says whether the answer buttons were still there with it. */
    const signal = async () => {
      await page.waitForFunction(() => [...document.querySelectorAll('main *')].some(el => {
        const cs = getComputedStyle(el);
        return cs.color === 'rgb(239, 68, 68)' && cs.visibility === 'visible' && /[←→]/.test(el.textContent ?? '');
      }), null, { timeout: 10_000 });
      return page.locator('main button', { hasText: /^(Left|שמאל)/ }).isVisible();
    };

    expect(await signal(), 'the buttons stay while the signal is up').toBe(true); // trial 1: withhold
    await expect.poll(() => saved.length, { timeout: 5000 }).toBe(1);
    expect(await signal()).toBe(true);                                            // trial 2: withhold
    await expect.poll(() => saved.length, { timeout: 5000 }).toBe(2);
    await signal();                                                               // trial 3: press anyway
    await page.locator('main button', { hasText: /^(Left|שמאל)/ }).click();
    await expect.poll(() => saved.length, { timeout: 5000 }).toBe(3);
    await signal();                                                               // trial 4: withhold
    await expect.poll(() => saved.length, { timeout: 5000 }).toBe(4);

    const rows = [...saved].sort((a, b) => a.trial_index - b.trial_index);
    expect(rows.map(r => r.payload.ssd), 'longer after each stop, shorter after the failed one').toEqual([250, 300, 350, 300]);
    expect(rows.map(r => r.is_correct)).toEqual([true, true, false, true]);
    expect(rows[0].response).toBe('none');
  });
});

declare global {
  interface Window { __cognitivesSounds?: number }
}
