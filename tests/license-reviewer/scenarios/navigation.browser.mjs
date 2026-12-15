import { expect } from '@playwright/test';

import { test } from '../reviewer-fixture.mjs';

for (const delayed of [false, true]) {
  test(`Back restores row focus ${delayed ? 'after a held response' : 'in normal order'}`, async ({
    reviewer,
  }) => {
    const { page, record } = reviewer;
    await reviewer.open();
    await page.locator('#inspect').click();
    await page.locator('#review-ready').click();
    const row = page.locator('#review-rows [data-row-id]');
    await expect(row).toHaveCount(1);
    await row.click();
    await expect(page.locator('textarea[name=reviewComment]')).toBeVisible();
    record('review detail ready');

    const gate = delayed
      ? reviewer.holdResponse(
          'GET',
          '/api/review',
          (_, target) => target.searchParams.get('search') === ''
        )
      : undefined;
    await page.locator('#back-results-top').click();
    if (gate) {
      await gate.arrived;
      expect(await gate.fetched).toBe(200);
      await expect(page.locator('input[name=search]')).toBeVisible();
      await expect(page.locator('.review-page-status[role=status]')).toHaveText('Loading results…');
      await expect(row).toHaveCount(0);
      record('list still loading');
      gate.release();
    }

    await expect(row).toBeFocused();
    record('restored row focus');
    const search = page.locator('input[name=search]');
    await search.click();
    await page.keyboard.type('Copyright');
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('Copyright');
    expect((await reviewer.readSetup()).analysis.rows).toBe(1);
  });
}
