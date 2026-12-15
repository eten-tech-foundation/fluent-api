import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

const searchSelector = 'input[name=search]';

async function openReviewRow(reviewer) {
  const { page, record } = reviewer;
  await reviewer.open();
  await page.locator('#inspect').click();
  await page.locator('#review-ready').click();
  const row = page.locator('#review-rows [data-row-id]');
  await expect(row).toHaveCount(1);
  // Save the list position near the row, below Search, before opening detail.
  const savedScrollY = await row.evaluate((link) => {
    link.scrollIntoView({ block: 'start', behavior: 'instant' });
    return window.scrollY;
  });
  record({ savedResultsScrollY: savedScrollY });
  await row.click();
  await expect(page.locator('textarea[name=reviewComment]')).toBeVisible();
  record('review detail ready');
  return { row, savedScrollY };
}

function holdResults(reviewer) {
  return reviewer.holdResponse(
    'GET',
    '/api/review',
    (_, target) => target.searchParams.get('search') === ''
  );
}

async function waitForHeldResults(page, row, gate) {
  expect(await gate.fetched).toBe(200);
  await expect(page.locator(searchSelector)).toBeVisible();
  await expect(page.locator('.review-page-status[role=status]')).toHaveText('Loading results…');
  await expect(row).toHaveCount(0);
}

for (const delayed of [false, true]) {
  test(`Back restores row focus ${delayed ? 'after a held response' : 'in normal order'}`, async ({
    reviewer,
  }) => {
    const { page, record } = reviewer;
    const { row, savedScrollY } = await openReviewRow(reviewer);

    const gate = delayed ? holdResults(reviewer) : undefined;
    await page.locator('#back-results-top').click();
    if (gate) {
      await waitForHeldResults(page, row, gate);
      record('list still loading');
      gate.release();
    }

    await expect(row).toBeFocused();
    const restoredScrollY = await page.evaluate(() => window.scrollY);
    record({ restoredResultsScrollY: restoredScrollY });
    expect(restoredScrollY).toBe(savedScrollY);
    const search = page.locator(searchSelector);
    await search.click();
    await page.keyboard.type('Copyright');
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('Copyright');
    expect((await reviewer.readSetup()).analysis.rows).toBe(1);
  });
}

test('Search keeps the active edit across the returned results', async ({ reviewer }) => {
  const { page, record } = reviewer;
  const { row, savedScrollY } = await openReviewRow(reviewer);
  const gate = holdResults(reviewer);
  await page.locator('#back-results-top').click();
  await waitForHeldResults(page, row, gate);
  const search = page.locator(searchSelector);
  await search.click();
  const readSearch = await observeEditor(page, searchSelector);
  await page.keyboard.type('Cop');
  const before = await readSearch();
  record({ searchBeforeResults: before });
  await expect(search).toBeInViewport({ ratio: 1 });
  expect(
    before.scrollY,
    'Search must be at a different scroll position from the saved list'
  ).not.toBe(savedScrollY);

  gate.release();
  await expect(row).toBeVisible();
  const after = await readSearch();
  record({ searchAfterResults: after });
  await page.keyboard.type('yright');
  const final = await readSearch();
  record({ finalSearch: final });

  expect(before).toMatchObject({
    sameNode: true,
    focus: 'search',
    value: 'Cop',
    blurs: 0,
  });
  expect(before.selection.slice(0, 2)).toEqual([3, 3]);
  expect.soft(after, 'Search state after the list renders').toEqual(before);
  expect(final, 'Search state after continuing to type').toEqual({
    ...before,
    value: 'Copyright',
    selection: [9, 9, before.selection[2]],
  });
});
