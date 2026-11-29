import { test, expect } from '@playwright/test';
import { STOP_SIGNAL } from '../lib/experiment-runtime/paradigms';

// A dashboard chart of a stored number (measure "mean"): here the stop-signal delay each
// participant settled at. Before it, a teacher view could show accuracy, RT, a proportion
// or a count — and nothing about a number the experiment recorded.

const DEF = {
  ...STOP_SIGNAL,
  slug: 'e2eMeanChart',
  dashboard: { charts: [{ kind: 'bar', title: 'Average stop-signal delay', groupBy: 'type', measure: 'mean', of: 'ssd' }] },
};

const rows = [250, 300, 350, 400].map((ssd, i) => ({
  id: i + 1,
  experiment_slug: DEF.slug,
  session_id: i < 2 ? 's1' : 's2',
  participant_name: i < 2 ? 'Ana' : 'Ben',
  trial_index: i,
  is_practice: false,
  response: 'none',
  is_correct: true,
  reaction_time_ms: null,
  created_at: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
  payload: { type: 'stop', direction: 'left', ssd },
}));

test('a chart of a stored number draws its average', async ({ page }) => {
  await page.route('**/rest/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/experiment_results**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(rows),
  }));
  await page.addInitScript(d => {
    sessionStorage.setItem('ss_teacher_authed', '1');
    sessionStorage.setItem('cognitives_preview_definitions', JSON.stringify({ [d.slug as string]: d }));
  }, DEF);
  await page.goto(`/run/${DEF.slug}/teacher`);

  await expect(page.getByText(/2 participants · 4 trials/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Reveal' }).first().click();
  // Per participant first (Ana 275, Ben 375), then across them: 325.
  await expect(page.getByText('Mean ssd').first()).toBeVisible();
  await expect(page.locator('svg').getByText('325').first()).toBeVisible();
});
