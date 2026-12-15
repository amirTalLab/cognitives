import { test, expect, Page } from '@playwright/test';

// What a ten-paper trial of the building system found on screen (docs/PAPER-TRIAL-FINDINGS.md),
// each checked in a browser at phone size so it stays fixed: long text wraps instead of
// shrinking, line drawings show, a sound in a sequence plays in its own slot, a block's intro
// names its own values, an English sentence reads left to right on a Hebrew run, a stimulus
// stays in place when the answer buttons arrive, and the thank-you screen shows only what
// was measured.

const PHONE = { width: 390, height: 844 };
type Def = Record<string, unknown> & { slug: string };

const common = {
  version: 1, title: 'Trial', titleHe: 'ניסוי', category: 'ATTENTION',
  instructions: { en: 'Go.', he: 'קדימה.' },
  repetitions: 1,
};
const twoButtons = { kind: 'choice', options: [{ value: 'a', label: 'A', labelHe: 'א' }, { value: 'b', label: 'B', labelHe: 'ב' }] };

async function open(page: Page, def: Def, language: 'en' | 'he' = 'en') {
  const saved: Record<string, unknown>[] = [];
  await page.route('**/rest/v1/**', route => {
    if (route.request().method() !== 'GET') saved.push(JSON.parse(route.request().postData() ?? '{}'));
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });
  await page.addInitScript(d => {
    try { sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug]: d })); } catch { /* opaque */ }
  }, def);
  await page.setViewportSize(PHONE);
  await page.goto(`/run/${def.slug}`);
  if (language === 'en') await page.getByRole('button', { name: 'English' }).click();
  await page.getByPlaceholder(/שם|Name/).fill('E2E Tester');
  await page.getByRole('button', { name: /התחלה|Begin/ }).click();
  return saved;
}

test('a long sentence wraps at a readable size; a single long word still fits the screen', async ({ page }) => {
  test.setTimeout(60_000);
  const sentence = 'Imagine that the country is preparing for the outbreak of an unusual disease, which is expected to kill 600 people.';
  await open(page, {
    ...common, slug: 'e2eWrap',
    factors: [{ name: 'w', levels: ['one'] }],
    trial: {
      phases: [{ name: 'ask', display: { kind: 'stack', items: [
        { kind: 'text', text: sentence, size: 22 },
        { kind: 'text', text: 'Supercalifragilisticexpialidocious', size: 96 },
      ] }, awaitsResponse: true }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  });
  const long = page.getByText(sentence);
  await expect(long).toBeVisible({ timeout: 15_000 });
  const size = await long.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBe(22);
  const box = (await long.boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(PHONE.width);
  expect(box.height).toBeGreaterThan(size * 2);          // it wrapped onto several lines

  const word = page.getByText('Supercalifragilisticexpialidocious');
  const w = (await word.boundingBox())!;
  expect(w.x).toBeGreaterThanOrEqual(0);
  expect(w.x + w.width).toBeLessThanOrEqual(PHONE.width);
  expect(w.height).toBeLessThan(80);                     // one line, shrunk to fit
});

test('a figure made of lines is drawn, in the viewBox\'s shape, no wider than the phone', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eLines',
    factors: [{ name: 'w', levels: ['one'] }],
    trial: {
      phases: [{ name: 'look', display: {
        kind: 'svgPath', viewBox: '0 0 400 120', size: 500,
        // Müller-Lyer, fins out — never closed, so autofix draws it as lines.
        d: 'M 60 60 L 340 60 M 60 60 L 30 30 M 60 60 L 30 90 M 340 60 L 370 30 M 340 60 L 370 90',
      }, awaitsResponse: true }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  });
  const path = page.locator('main svg path').first();
  await expect(path).toBeAttached({ timeout: 15_000 });
  expect(await path.getAttribute('fill')).toBe('none');
  expect(await path.getAttribute('stroke')).toBeTruthy();
  const svg = (await page.locator('main svg').first().boundingBox())!;
  expect(svg.width).toBeLessThanOrEqual(PHONE.width);
  expect(svg.width).toBeGreaterThan(200);
  expect(svg.width / svg.height).toBeCloseTo(400 / 120, 1);
});

test('a tone inside a sequence sounds in its own slot, not when the sequence starts', async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    const w = window as unknown as { __beeps: number[]; AudioContext: { prototype: { createOscillator: () => { start: (t?: number) => void } } } };
    w.__beeps = [];
    const proto = w.AudioContext.prototype;
    const real = proto.createOscillator;
    proto.createOscillator = function (this: unknown) {
      const osc = real.call(this);
      const start = osc.start.bind(osc);
      osc.start = (when?: number) => { w.__beeps.push(performance.now()); return start(when); };
      return osc;
    };
  });
  await open(page, {
    ...common, slug: 'e2eSeqTone',
    factors: [{ name: 'letter', levels: ['X'] }],
    trial: {
      phases: [
        { name: 'fix', display: { kind: 'fixation' }, durationMs: 400 },
        { name: 'go', awaitsResponse: true, startsClock: true, timeoutMs: 1500, display: {
          kind: 'sequence', hold: true, itemMs: 300, items: [
            { kind: 'text', text: '{letter}', size: 60 },
            { kind: 'stack', items: [{ kind: 'text', text: '{letter}', size: 60, color: 'red' }, { kind: 'tone', frequency: 750, durationMs: 100 }] },
          ],
        } },
      ],
      response: { kind: 'choice', options: [{ value: 'X', label: 'X' }, { value: 'O', label: 'O' }] },
      correct: { kind: 'none' },
    },
    store: ['letter'], dashboard: { charts: [{ title: 'n', groupBy: 'letter', measure: 'count' }] },
  });
  const shown = await page.waitForFunction(() => {
    const el = [...document.querySelectorAll('main [data-display="sequence"] > div')][0] as HTMLElement | undefined;
    return el && el.style.visibility === 'visible' && el.textContent === 'X' ? performance.now() : null;
  }, null, { timeout: 15_000, polling: 'raf' }).then(h => h.jsonValue() as Promise<number>);
  await page.waitForTimeout(900);
  const beeps = await page.evaluate(() => (window as unknown as { __beeps: number[] }).__beeps);
  // One beep — started twice at the same instant in development, where React mounts each
  // component twice and stops the first copy at once. Every start must be in the slot.
  expect(beeps.length).toBeGreaterThanOrEqual(1);
  for (const at of beeps) {
    expect(at - shown).toBeGreaterThan(200);
    expect(at - shown).toBeLessThan(450);
  }
});

test('a block in a group names its own values in its intro, after a one-button information screen', async ({ page }) => {
  test.setTimeout(90_000);
  const block = {
    name: 'parity',
    title: { en: 'Block: even on {map.even}', he: 'זוגי: {map.even}' },
    instructions: { en: 'EVEN numbers: press {map.even}. ODD numbers: press {map.odd}.', he: 'זוגי: {map.even}' },
    factors: [{ name: 'digit', levels: ['2'] }], repetitions: 1,
    trial: {
      phases: [{ name: 'show', display: { kind: 'text', text: '{digit}', size: 60 }, awaitsResponse: true }],
      response: { kind: 'choice', options: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
      correct: { kind: 'none' },
    },
    store: ['digit'],
  };
  await open(page, {
    ...common, slug: 'e2eGroupIntro',
    pools: { maps: [{ even: 'LEFT', odd: 'RIGHT' }, { even: 'RIGHT', odd: 'LEFT' }] },
    factors: [{ name: 'note', levels: ['ready'] }],
    trial: {
      phases: [{ name: 'read', display: { kind: 'text', text: 'Two blocks follow; the keys swap.' }, awaitsResponse: true }],
      response: { kind: 'choice', options: [{ value: 'ok', label: 'Continue', labelHe: 'המשך' }] },
      correct: { kind: 'none' },
    },
    store: [],
    stages: [{ forEach: 'maps', as: 'map', stages: [block] }],
    dashboard: { charts: [{ title: 'n', groupBy: 'digit', measure: 'count' }] },
  });
  await page.getByRole('button', { name: 'Continue' }).click({ timeout: 15_000 });
  const seen: string[] = [];
  for (let i = 0; i < 2; i++) {
    const intro = page.getByText(/EVEN numbers: press/);
    await expect(intro).toBeVisible({ timeout: 15_000 });
    const text = await intro.innerText();
    expect(text).not.toContain('{');
    expect(text).toMatch(/press (LEFT|RIGHT)\. ODD numbers: press (LEFT|RIGHT)\./);
    await expect(page.getByRole('heading', { name: /Block: even on (LEFT|RIGHT)/ })).toBeVisible();
    seen.push(text);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Left' }).click({ timeout: 15_000 });
  }
  expect(seen[0]).not.toBe(seen[1]);                    // the keys swapped
});

test('an English sentence reads left to right on a Hebrew run', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eReadDir',
    factors: [{ name: 'w', levels: ['one'] }],
    trial: {
      phases: [{ name: 'read', display: { kind: 'blank' }, awaitsResponse: true }],
      response: { kind: 'reading', text: 'The key / to the cabinets / was / rusty.', critical: 2 },
      correct: { kind: 'none' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  }, 'he');
  const area = page.locator('[data-response="reading"]');
  await expect(area).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Space');
  await expect(area.locator('[data-current]')).toHaveText('The key');
  const first = (await area.locator('[data-current]').boundingBox())!;
  await page.keyboard.press('Space');
  await expect(area.locator('[data-current]')).toHaveText('to the cabinets');
  const second = (await area.locator('[data-current]').boundingBox())!;
  // Left to right: the second part is to the right of the first, or on the next line.
  expect(second.x > first.x || second.y > first.y + 5).toBe(true);
});

test('a stimulus stays in place when the answer buttons arrive', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eStable',
    factors: [{ name: 'side', levels: ['top-left'] }],
    trial: {
      phases: [
        { name: 'sample', durationMs: 1500, display: { kind: 'array', count: 4, item: { kind: 'shape', shape: 'square', size: 30, color: 'red' }, area: { width: 400, height: 300 } } },
        { name: 'cue', durationMs: 1500, display: { kind: 'positioned', at: '{side}', content: { kind: 'shape', shape: 'circle', size: 30 } } },
        { name: 'test', awaitsResponse: true, display: { kind: 'stack', items: [
          { kind: 'array', count: 4, item: { kind: 'shape', shape: 'square', size: 30, color: 'red' }, area: { width: 400, height: 300 } },
        ] } },
      ],
      response: { kind: 'choice', options: [{ value: 'same', label: 'Same' }, { value: 'different', label: 'Different' }] },
      correct: { kind: 'none' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'side', measure: 'count' }] },
  });
  const spots = () => page.evaluate(() => [...document.querySelectorAll('main [data-display="array"] svg, main svg')]
    .slice(0, 4).map(el => { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y)]; }));
  await expect(page.locator('main svg').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);
  const sample = await spots();
  // The buttons' space is held, invisible and untouchable, while they are not yet shown.
  await expect(page.locator('[data-response-space]')).toHaveCount(1);
  expect(await page.locator('main button').count()).toBe(0);    // no hidden buttons either
  await expect(page.getByRole('button', { name: 'Same' })).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(300);
  const after = await spots();
  expect(after).toEqual(sample);
});

test('the thank-you screen shows only what the study measured', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eThanks',
    factors: [{ name: 'frame', levels: ['gain'] }],
    trial: {
      phases: [{ name: 'choose', display: { kind: 'text', text: 'Program A or B?' }, awaitsResponse: true }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: ['frame'], dashboard: { charts: [{ title: 'A', groupBy: 'frame', measure: 'proportion', ofResponse: 'a' }] },
  });
  await page.getByRole('button', { name: /^A/ }).click({ timeout: 15_000 });
  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('accuracy', { exact: true })).toHaveCount(0);
  // Nor a reaction time: nothing in this study is about speed (no RT chart or card).
  await expect(page.getByText('mean RT (ms)')).toHaveCount(0);
});

test('a 2×2 grid is drawn around the positions, and fits the phone', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eGrid',
    factors: [{ name: 'at', levels: ['top-right'] }],
    trial: {
      phases: [{ name: 'show', awaitsResponse: true, display: { kind: 'positioned', grid: true, at: '{at}', content: { kind: 'text', text: 'G7', size: 32 } } }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'at', measure: 'count' }] },
  });
  const grid = page.locator('[data-grid]');
  await expect(grid).toBeVisible({ timeout: 15_000 });
  const g = (await grid.boundingBox())!;
  expect(g.x).toBeGreaterThanOrEqual(0);
  expect(g.x + g.width).toBeLessThanOrEqual(PHONE.width);
  const item = (await page.getByText('G7').boundingBox())!;
  // In the top-right cell.
  expect(item.x).toBeGreaterThan(g.x + g.width / 2);
  expect(item.y + item.height).toBeLessThan(g.y + g.height / 2);
});

test('on a Hebrew run, "left" is on the left and a drawing slider runs left to right', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eSides',
    factors: [{ name: 'w', levels: ['one'] }],
    trial: {
      phases: [
        { name: 'side', display: { kind: 'text', text: '7' }, awaitsResponse: true },
        { name: 'size', display: { kind: 'blank' }, awaitsResponse: true },
      ],
      response: [
        // Listed right first, as a model may: the place still follows the meaning.
        { phase: 'side', kind: 'choice', options: [{ value: 'right', label: 'Right', labelHe: 'ימין' }, { value: 'left', label: 'Left', labelHe: 'שמאל' }] },
        { phase: 'size', kind: 'slider', min: 0, max: 200, startAt: 100, preview: { kind: 'svgPath', d: 'M0 10 L{value} 10', viewBox: '0 0 200 20', stroke: true }, submitLabel: { en: 'Done', he: 'סיום' } },
      ],
      correct: { kind: 'none' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  }, 'he');
  const left = page.getByRole('button', { name: 'שמאל' });
  await expect(left).toBeVisible({ timeout: 15_000 });
  const l = (await left.boundingBox())!;
  const r = (await page.getByRole('button', { name: 'ימין' }).boundingBox())!;
  expect(l.x).toBeLessThan(r.x);
  await left.click();

  const slider = page.locator('main input[type=range]');
  await expect(slider).toBeVisible({ timeout: 10_000 });
  expect(await slider.evaluate(el => getComputedStyle(el).direction)).toBe('ltr');
  // Pressing End moves to the maximum; the drawn line is then the longest, so right = more.
  await slider.focus();
  await page.keyboard.press('End');
  expect(await page.locator('main svg path').first().getAttribute('d')).toBe('M0 10 L200 10');
});

// ── Round 2 of the paper trial ───────────────────────────────────────────────

test('a label at a top corner stays on the screen, and two digits keep their gap', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eCorners',
    factors: [{ name: 'w', levels: ['one'] }],
    trial: {
      phases: [{ name: 'sort', awaitsResponse: true, display: { kind: 'stack', items: [
        { kind: 'overlay', items: [
          { kind: 'positioned', at: 'top-left', content: { kind: 'text', text: 'Flower or Pleasant', size: 18 } },
          { kind: 'positioned', at: 'top-right', content: { kind: 'text', text: 'Insect or Unpleasant', size: 18 } },
        ] },
        { kind: 'pair', gap: 120, left: { kind: 'text', text: '2', size: 60 }, right: { kind: 'text', text: '9', size: 60 } },
      ] } }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  });
  const left = page.getByText('Flower or Pleasant');
  await expect(left).toBeVisible({ timeout: 15_000 });
  for (const label of [left, page.getByText('Insect or Unpleasant')]) {
    const b = (await label.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(PHONE.width);
  }
  const two = (await page.getByText('2', { exact: true }).boundingBox())!;
  const nine = (await page.getByText('9', { exact: true }).boundingBox())!;
  expect(nine.x - (two.x + two.width)).toBeGreaterThan(80);   // asked 120; 25vw on a phone is 97
});

test('a feedback message in the buttons\' place does not move the stimulus', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eFeedbackPlace',
    factors: [{ name: 'w', levels: ['one'] }],
    trial: {
      phases: [{ name: 'go', display: { kind: 'frame', size: 80, content: { kind: 'text', text: '+' } }, awaitsResponse: true, timeoutMs: 1200 }],
      response: { kind: 'choice', options: [{ value: 'press', label: 'Dot!' }] },
      correct: { kind: 'mapping', factor: 'w', expect: { one: 'press' } },
      feedback: { durationMs: 1500, inMain: true, timeout: { en: 'Missed', he: 'פספוס' } },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  });
  const plus = page.getByText('+', { exact: true });
  await expect(page.getByRole('button', { name: 'Dot!' })).toBeVisible({ timeout: 15_000 });
  const before = (await plus.boundingBox())!;
  await expect(page.getByText('Missed')).toBeVisible({ timeout: 5_000 });
  const after = (await plus.boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
});

test('English typed on a Hebrew run reads left to right; a study with correctMeans shows no "accuracy"', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eTypedDir', correctMeans: 'Avoided the fallacy',
    factors: [{ name: 'w', levels: ['stoat harm'] }],
    trial: {
      phases: [{ name: 'recall', display: { kind: 'text', text: 'Type them' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'text' },
      correct: { kind: 'textMatch', factor: 'w', count: 'words' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  }, 'he');
  const input = page.locator('main input').first();
  await expect(input).toBeVisible({ timeout: 15_000 });
  await input.fill('stoat, harm');
  expect(await input.evaluate(el => getComputedStyle(el).direction)).toBe('ltr');
  await input.press('Enter');
  await expect(page.getByRole('heading', { name: /תודה/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('דיוק', { exact: true })).toHaveCount(0);
});

test('the dashboard shows a correlation card with two decimals, and tilts long group labels', async ({ page }) => {
  test.setTimeout(60_000);
  await page.route('**/rest/v1/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  const def = {
    ...common, slug: 'e2eDashCards',
    factors: [{ name: 'n', levels: [1, 2, 3, 4, 5, 6] }, { name: 'level', levels: ['Case (shallow)', 'Rhyme (middle)', 'Category (deep)', 'New words (false alarms)'] }],
    repetitions: 2,
    trial: {
      phases: [{ name: 'go', display: { kind: 'text', text: '{n}' }, awaitsResponse: true, startsClock: true }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: ['n', 'level'],
    mock: { participants: 8, baseRtMs: 600, baseAccuracy: 0.9, effects: [2, 3, 4, 5, 6].map(n => ({ factor: 'n', level: n, rtDeltaMs: n * 60 })) },
    dashboard: {
      charts: [{ kind: 'bar', title: 'By level', groupBy: 'level', measure: 'meanRt' }],
      stats: [{ label: 'RT rises with n', measure: 'correlation', against: 'n' }],
    },
  };
  await page.addInitScript(d => {
    sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug]: d }));
    sessionStorage.setItem('ss_teacher_authed', '1');
  }, def);
  await page.setViewportSize(PHONE);
  await page.goto(`/run/${def.slug}/teacher`);
  await page.getByRole('button', { name: 'Mock Data' }).click({ timeout: 30_000 });
  await expect(page.getByText(/^0\.\d\d$/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Reveal' }).first().click();
  for (const label of ['Case (shallow)', 'Rhyme (middle)', 'Category (deep)']) {
    await expect(page.locator('.recharts-cartesian-axis-tick-value', { hasText: label })).toHaveCount(1, { timeout: 10_000 });
  }
});

// ─── Third trial (docs/PAPER-TRIAL-3-FINDINGS.md) ──────────────────────────────

test('a positioned light lands on its own positioned button, before and while they are shown', async ({ page }) => {
  test.setTimeout(60_000);
  const places = ['top', 'top-right', 'right', 'bottom-right', 'bottom', 'bottom-left', 'left', 'top-left'];
  await open(page, {
    ...common, slug: 'e2eHick',
    factors: [{ name: 'where', levels: ['top-left'] }],
    trial: {
      phases: [
        // The light is on before the buttons come, and stays on while they are up.
        { name: 'warn', durationMs: 1200, display: { kind: 'positioned', at: '{where}', content: { kind: 'shape', shape: 'circle', size: 40, color: '#facc15' } } },
        { name: 'light', awaitsResponse: true, startsClock: true, display: { kind: 'positioned', at: '{where}', content: { kind: 'shape', shape: 'circle', size: 40, color: '#facc15' } } },
      ],
      response: { kind: 'choice', layout: 'positioned', options: places.map(p => ({ value: p, label: '○', at: p })) },
      correct: { kind: 'matchesFactor', factor: 'where' },
    },
    store: ['where'], dashboard: { charts: [{ title: 'n', groupBy: 'where', measure: 'count' }] },
  });
  const light = page.locator('[data-on-buttons] svg').first();
  await expect(light).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(200);
  const before = (await light.boundingBox())!;
  const button = page.getByRole('button', { name: '○' }).nth(places.indexOf('top-left'));
  await expect(button).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(200);
  const lit = (await page.locator('[data-on-buttons] svg').first().boundingBox())!;
  const b = (await button.boundingBox())!;
  const centre = (r: { x: number; y: number; width: number; height: number }) => [r.x + r.width / 2, r.y + r.height / 2];
  // On its button: the light's centre is the button's centre, within a couple of pixels.
  expect(Math.abs(centre(lit)[0] - centre(b)[0])).toBeLessThan(3);
  expect(Math.abs(centre(lit)[1] - centre(b)[1])).toBeLessThan(3);
  // And it did not move when the buttons came.
  expect(Math.abs(before.y - lit.y)).toBeLessThan(2);
  expect(Math.abs(before.x - lit.x)).toBeLessThan(2);
  // Pressing the lit button answers — the light on top does not catch the tap.
  await button.click();
  await expect(page.getByRole('button', { name: '○' })).toHaveCount(0, { timeout: 10_000 });
});

test('short multi-select options are cards side by side; long ones stay rows', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eCards',
    factors: [{ name: 'w', levels: ['one'] }],
    trial: {
      phases: [{ name: 'choose', display: { kind: 'text', text: 'Which cards must you turn over?' }, awaitsResponse: true }],
      response: { kind: 'multiSelect', options: ['E', 'K', '4', '7'].map(v => ({ value: v, label: v })) },
      correct: { kind: 'matchesFactor', factor: 'w' },
    },
    store: [], dashboard: { charts: [{ title: 'n', groupBy: 'w', measure: 'count' }] },
  });
  const cards = ['E', 'K', '4', '7'].map(l => page.getByRole('button', { name: new RegExp(`^✓?\\s*${l}$`) }));
  await expect(cards[0]).toBeVisible({ timeout: 15_000 });
  const boxes = await Promise.all(cards.map(async c => (await c.boundingBox())!));
  // One row of four, left to right, each inside the phone.
  for (const box of boxes) expect(Math.abs(box.y - boxes[0].y)).toBeLessThan(2);
  for (let i = 1; i < 4; i++) expect(boxes[i].x).toBeGreaterThan(boxes[i - 1].x);
  expect(boxes[3].x + boxes[3].width).toBeLessThanOrEqual(PHONE.width);
  await cards[0].click();
  await cards[3].click();
  await expect(cards[0]).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByRole('button', { name: 'Confirm' })).toHaveCount(0, { timeout: 10_000 });
});

// ─── Fourth trial (docs/PAPER-TRIAL-4-FINDINGS.md) ─────────────────────────────

test('the progress bar never jumps ahead between trials that ask nothing', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, {
    ...common, slug: 'e2eBar',
    factors: [{ name: 'n', levels: Array.from({ length: 20 }, (_, i) => i) }],
    trial: {
      phases: [{ name: 'see', display: { kind: 'text', text: '{n}' }, durationMs: 250 }, { name: 'gap', display: { kind: 'blank' }, durationMs: 150 }],
      response: { kind: 'none' }, correct: { kind: 'none' },
    },
    store: ['n'], dashboard: { charts: [{ title: 'n', groupBy: 'n', measure: 'count' }] },
  });
  await expect(page.locator('main .bg-purple-500')).toHaveCount(1, { timeout: 15_000 });
  // Sampled every 30ms over a few trials: never more than a few percent past where it should be.
  const widest = await page.evaluate(() => new Promise<number>(resolve => {
    let max = 0;
    const t = setInterval(() => {
      const bar = document.querySelector('main .bg-purple-500') as HTMLElement | null;
      const track = bar?.parentElement;
      if (bar && track) max = Math.max(max, bar.getBoundingClientRect().width / track.getBoundingClientRect().width);
    }, 30);
    setTimeout(() => { clearInterval(t); resolve(max); }, 2400);
  }));
  expect(widest).toBeLessThan(0.45);
});

test('every group label is shown — a short one beside a long one, and numbers', async ({ page }) => {
  test.setTimeout(60_000);
  await page.route('**/rest/v1/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  const def = {
    ...common, slug: 'e2eLabels',
    factors: [{ name: 'flanker', levels: ['congruent', 'incongruent', 'neutral'] }, { name: 'dur', levels: [200, 252, 317, 400, 504, 635, 800] }],
    repetitions: 1,
    trial: {
      phases: [{ name: 'go', display: { kind: 'text', text: '{dur}' }, awaitsResponse: true, startsClock: true }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: ['flanker', 'dur'],
    mock: { participants: 4, baseRtMs: 600, baseAccuracy: 0.9 },
    dashboard: { charts: [
      { kind: 'bar', title: 'By flanker', groupBy: 'flanker', measure: 'meanRt' },
      { kind: 'line', title: 'By duration', groupBy: 'dur', measure: 'proportion', ofResponse: 'b' },
    ] },
  };
  await page.addInitScript(d => {
    sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug]: d }));
    sessionStorage.setItem('ss_teacher_authed', '1');
  }, def);
  await page.setViewportSize(PHONE);
  await page.goto(`/run/${def.slug}/teacher`);
  await page.getByRole('button', { name: 'Mock Data' }).click({ timeout: 30_000 });
  for (const label of ['congruent', 'incongruent', 'neutral', '200', '252', '317', '400', '504', '635', '800']) {
    await expect(page.locator('.recharts-cartesian-axis-tick-value', { hasText: new RegExp(`^${label}$`) })).toHaveCount(1, { timeout: 10_000 });
  }
});

test('a tap is saved with how far, and which way, it missed the target', async ({ page }) => {
  test.setTimeout(60_000);
  const saved = await open(page, {
    ...common, slug: 'e2eBisect',
    pools: { lines: [{ len: 80, target: { x: 0.5, y: 0.5 } }] },
    factors: [{ name: 'line', from: 'lines' }],
    trial: {
      phases: [{ name: 'tap', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true }],
      response: { kind: 'location', frame: false, display: { kind: 'svgPath', d: 'M 10 50 L 90 50', viewBox: '0 0 100 100', size: 320, stroke: true } },
      correct: { kind: 'near', factor: 'line.target', within: 0.05 },
    },
    store: ['line.len'], dashboard: { charts: [{ title: 'dx', groupBy: 'line.len', measure: 'mean', of: 'location_dx' }] },
  });
  const area = page.locator('[data-response="location"]');
  await expect(area).toBeVisible({ timeout: 15_000 });
  expect(await area.evaluate(el => getComputedStyle(el).borderTopColor)).toBe('rgba(0, 0, 0, 0)');
  const box = (await area.boundingBox())!;
  // A little left of the middle: 40% across.
  await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
  await expect(page.getByRole('heading', { name: /thank you/i })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => saved.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const row = saved.flat().find((r: Record<string, unknown>) => r.payload) as { payload: Record<string, number> };
  expect(row.payload.location_dx).toBeLessThan(-0.07);
  expect(row.payload.location_dx).toBeGreaterThan(-0.13);
  expect(Math.abs(row.payload.location_dy)).toBeLessThan(0.02);
  expect(row.payload.location_error).toBeCloseTo(Math.abs(row.payload.location_dx), 1);
});

// ─── The paper's figures, per line (the pipeline review) ───────────────────────

test('a chart of several lines shows the paper\'s figure beside each line, in its colour', async ({ page }) => {
  test.setTimeout(60_000);
  await page.route('**/rest/v1/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  const def = {
    ...common, slug: 'e2ePerLine',
    factors: [{ name: 'lang', levels: ['English', 'Hebrew'] }, { name: 'cong', levels: ['congruent', 'incongruent'] }],
    repetitions: 3,
    trial: {
      phases: [{ name: 'go', display: { kind: 'text', text: '{lang}' }, awaitsResponse: true, startsClock: true }],
      response: twoButtons, correct: { kind: 'none' },
    },
    store: ['lang', 'cong'],
    mock: { participants: 4, baseRtMs: 600, baseAccuracy: 0.9 },
    dashboard: { charts: [{ kind: 'bar', title: 'Per line', groupBy: 'lang', seriesBy: 'cong', measure: 'meanRt',
      original: { source: 'Paper (2000)', values: { 'English|congruent': 650, 'English|Incongruent': 850, 'Hebrew|congruent': 640, 'Hebrew|incongruent': 830 } } }] },
  };
  await page.addInitScript(d => {
    sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug]: d }));
    sessionStorage.setItem('ss_teacher_authed', '1');
  }, def);
  await page.setViewportSize(PHONE);
  await page.goto(`/run/${def.slug}/teacher`);
  await page.getByRole('button', { name: 'Mock Data' }).click({ timeout: 30_000 });
  // Before Reveal: only the paper's bars, one legend entry per line.
  await expect(page.getByText('Original study: congruent')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Original study: incongruent')).toBeVisible();
  await expect(page.locator('.recharts-bar-rectangle')).toHaveCount(4);
  // After Reveal: each line's class bars join them — eight bars, the paper's and the class's.
  await page.getByRole('button', { name: 'Reveal' }).first().click();
  await expect(page.locator('.recharts-bar-rectangle')).toHaveCount(8, { timeout: 10_000 });
  await expect(page.getByText('Original study: Paper (2000)')).toBeVisible();
});
