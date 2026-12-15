import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

test.use({ settingsSources: true });

async function holdPost(page, path) {
  const arrived = Promise.withResolvers();
  const response = Promise.withResolvers();
  await page.route(
    new URL(path, page.url()).href,
    async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      arrived.resolve();
      await route.fulfill(await response.promise);
    },
    { times: 1 }
  );
  return { arrived: arrived.promise, respond: response.resolve };
}

async function expectFeedback(message, state) {
  await expect(message).toHaveAttribute('data-state', state);
  await expect(message).toHaveCSS('border-inline-start-width', '3px');
  await expect(message).toHaveCSS('font-weight', '600');
}

for (const width of [1280, 390]) {
  test(`Load and destination setup describe the current state at ${width}px`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    await page.setViewportSize({ width, height: width === 390 ? 720 : 840 });
    await reviewer.open();
    const load = page.locator('#inspect');
    const source = page.locator('#setup select[name=source]');
    const status = page.locator('#status');
    const feedback = page.locator('#settings-change-status');
    await source.selectOption('json');
    await page.locator('#setup input[name=input]').fill('');
    await load.click();
    await expect(status).toHaveAttribute('data-state', 'error');
    await source.selectOption('database');
    await expect(status).toHaveAttribute('data-state', 'ready');
    await source.selectOption('');
    await expect(load).toBeDisabled();
    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(status).toHaveText('Choose a source, then load it to prepare its evidence.');
    await expect(load).toHaveAccessibleDescription(/Choose a source before loading/);
    await expectFeedback(feedback, 'error');
    await expect(status).toHaveCSS('border-inline-start-width', '4px');

    await source.selectOption('database');
    await expect(load).toBeEnabled();
    await expect(status).toHaveText('Settings ready. Load the source.');
    await expect(load).toHaveAccessibleDescription('Settings ready. Load the source.');
    const testButton = page.locator('#database-test');
    const database = await holdPost(page, '/api/database/test');
    await testButton.click();
    await database.arrived;
    await expect(testButton).toHaveAccessibleDescription(/Testing applied connection/);
    await expect(page.locator('#database-test-result')).toHaveCSS(
      'border-inline-start-width',
      '4px'
    );
    database.respond({ json: {} });
    await expect(testButton).toHaveAccessibleDescription(/passed/);

    await load.click();
    await expect(page.locator('#review-ready')).toBeVisible();
    await page.locator('a[data-route=save]').click();
    const changes = page.locator('#view-changes');
    await expect(changes).toBeEnabled();
    const setup = await holdPost(page, '/api/setup');
    const target = `${(await reviewer.readSetup()).output}-retry`;
    const output = page.locator('input[name=output]');
    await output.fill(target);
    const active = await observeEditor(page, 'input[name=output]');
    await setup.arrived;
    await expect(feedback).toHaveText('Updating destination settings: output path.');
    await expectFeedback(feedback, 'busy');
    setup.respond({ status: 400, body: 'Synthetic settings refusal' });

    const retry = page.getByRole('button', { name: 'Retry destination settings' });
    await expect(retry).toBeVisible();
    await expect(page.locator('#preview-result')).toHaveText(
      'Preview is waiting for the destination settings above.'
    );
    await expect(changes).toHaveAccessibleDescription(/Synthetic settings refusal/);
    await expect(page.locator('#changes-availability')).toBeEmpty();
    await expect(retry).toHaveAccessibleDescription(
      /Destination settings could not be prepared.*Synthetic settings refusal/
    );
    await expectFeedback(feedback, 'error');
    expect(await active()).toMatchObject({
      sameNode: true,
      focus: 'output',
      value: target,
      blurs: 0,
    });
    await retry.click();
    await expect(page.locator('#preview-result')).toContainText(target);
    await expect(feedback).toBeEmpty();
    await expect(changes).toHaveAccessibleDescription('');
    await expect(changes).toBeEnabled();
  });

  test(`Draft retry and Export feedback remain local at ${width}px`, async ({ reviewer }) => {
    const { page } = reviewer;
    const reduceMotion = width === 390;
    await page.setViewportSize({ width, height: reduceMotion ? 720 : 840 });
    await page.emulateMedia({ reducedMotion: reduceMotion ? 'reduce' : 'no-preference' });
    await reviewer.open();
    await page.locator('#inspect').click();
    await page.locator('#review-ready').click();
    await page.locator('#review-rows [data-row-id]').first().click();
    const editor = page.locator('.review-editor');
    const comment = editor.locator('textarea');
    const feedback = editor.getByRole('status');
    const draft = reviewer.holdResponse('POST', '/api/review/draft', () => true);
    await comment.fill('Fixture note');
    const active = await observeEditor(page, '.review-editor textarea');
    const before = await comment.boundingBox();
    expect(await draft.fetched).toBe(200);
    await expectFeedback(feedback, 'busy');
    draft.drop();
    const retry = editor.getByRole('button', { name: 'Retry sync' });
    await expect(retry).toHaveAccessibleDescription(/.+/);
    await expectFeedback(feedback, 'error');
    expect(await comment.boundingBox()).toEqual(before);
    expect(await active()).toMatchObject({
      sameNode: true,
      focus: 'reviewComment',
      value: 'Fixture note',
      blurs: 0,
    });
    await retry.click();
    await expect(feedback).toHaveText('Kept in session · awaiting Save');
    await expectFeedback(feedback, 'ready');

    await page.locator('a[data-route=save]').click();
    const save = page.locator('#normal-save-button');
    await expect(save).toHaveAccessibleDescription(/Enter the reviewer name/);
    await page.locator('#save-reviewer').fill('Fixture Reviewer');
    await expect(page.locator('#view-changes')).toBeEnabled();
    await page.locator('#report-export summary').click();
    const exportButton = page.getByRole('button', { name: 'Export report' });
    const report = page.locator('#report-target');
    const refused = await holdPost(page, '/api/report/inspect');
    await exportButton.click();
    await refused.arrived;
    await expect(exportButton).toHaveAttribute('aria-busy', 'true');
    expect(
      await exportButton.evaluate((button) => getComputedStyle(button, '::after').animationName)
    ).toBe(reduceMotion ? 'none' : 'save-spin');
    expect(
      await exportButton.evaluate((button) => getComputedStyle(button, '::after').borderLeftWidth)
    ).toBe('2px');
    await expect(exportButton).toHaveAccessibleDescription('Checking report target…');
    await expectFeedback(report, 'busy');
    refused.respond({ status: 400, body: 'Synthetic target refusal' });
    await expect(exportButton).toHaveAccessibleDescription(/Synthetic target refusal/);
    await expectFeedback(report, 'error');
    const inspect = await holdPost(page, '/api/report/inspect');
    const write = await holdPost(page, '/api/report/export');
    await exportButton.click();
    await inspect.arrived;
    inspect.respond({ json: { id: 'fixture-plan', existed: false } });
    await write.arrived;
    await expect(exportButton).toHaveAccessibleDescription('Exporting report…');
    write.respond({
      json: { operationId: 'fixture-export', format: 'html', displayPath: 'fixture-report.html' },
    });
    await expect(exportButton).toHaveAccessibleDescription('Exported html report.');
    await expectFeedback(report, 'ready');
  });
}
