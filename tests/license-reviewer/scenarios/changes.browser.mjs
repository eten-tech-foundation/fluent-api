import { expect } from '@playwright/test';

import { test } from '../reviewer-fixture.mjs';

for (const departure of ['Back', 'Escape']) {
  test(`Changes drawer closes with ${departure} while the response is held`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    await reviewer.open();
    await page.locator('#inspect').click();
    await page.locator('#review-ready').click();
    const row = page.locator('#review-rows [data-row-id]');
    await expect(row).toBeVisible();
    const save = page.locator('a[data-route=save]');
    await save.click();
    const reviewHeading = page.locator('#setup-heading');
    if (departure === 'Back') {
      await page.goBack();
      await expect(reviewHeading).toBeFocused();
      await save.click();
    }

    const opener = page.locator('#view-changes');
    await expect(opener).toBeEnabled();
    const { preview } = await reviewer.readSetup();
    const path = `/api/changes/${preview.token}`;
    const gate = reviewer.holdResponse('GET', path, () => true);
    await opener.click();
    expect(await gate.fetched).toBe(200);

    const drawer = page.locator('#changes-drawer');
    const records = page.locator('#changes-records');
    const download = page.locator('#changes-download');
    await expect(drawer).toBeVisible();
    await expect(download).toBeDisabled();
    let focus = opener;
    if (departure === 'Back') {
      await page.goBack();
      await expect(row).toBeVisible();
      focus = reviewHeading;
    } else {
      await page.keyboard.press('Escape');
    }

    await expect(drawer).toBeHidden();
    await expect(focus).toBeFocused();
    const delivered = page.waitForResponse((response) => new URL(response.url()).pathname === path);
    gate.release();
    await (await delivered).finished();
    // Let the page consume the response before asserting that the closed drawer stayed inert.
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    );
    await expect(drawer).toBeHidden();
    await expect(records).toBeEmpty();
    await expect(download).toBeDisabled();
    await expect(focus).toBeFocused();

    if (departure === 'Back') await save.click();
    await opener.click();
    await expect(drawer).toBeVisible();
    await expect(download).toBeEnabled();
  });
}
