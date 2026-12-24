import { expect } from '@playwright/test';
import { dirname, join } from 'node:path';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

const outputSelector = 'input[name=output]';
const destinationStatus = '#settings-change-status';

async function observeSettingsRequests(page) {
  return page.evaluateHandle(() => {
    let started = 0;
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (options?.method === 'POST' && new URL(url, location.href).pathname === '/api/setup')
        started++;
      return original(url, options);
    };
    return () => {
      window.fetch = original;
      return started;
    };
  });
}

for (const interrupted of [false, true]) {
  test(`Output path preserves a space ${interrupted ? 'across a pause' : 'with continuous typing'}`, async ({
    reviewer,
  }) => {
    const { page, record } = reviewer;
    await reviewer.open();
    await page.locator('#inspect').click();
    await page.locator('a[data-route=save]').click();
    const preview = page.locator('#preview-result');
    const initial = (await reviewer.readSetup()).output;
    await expect(preview).toContainText(initial);
    const prefix = join(dirname(initial), 'December');
    const target = `${prefix} review.json`;
    const finalPreviewText = `output: ${target} (new file).`;

    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const gate = interrupted
      ? reviewer.holdResponse(
          'POST',
          '/api/setup',
          (request) => request.postDataJSON().output?.trim() === prefix
        )
      : undefined;

    const settingsRequests = await observeSettingsRequests(page);
    await page.locator(outputSelector).click();
    const readOutput = await observeEditor(page, outputSelector);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(`${prefix} `);
    const before = await readOutput();
    record({ outputAfterSpace: before });

    if (interrupted) await page.clock.runFor(1000);
    const started = await settingsRequests.evaluate((stopWatching) => stopWatching());
    record({ intermediateSettingsRequests: started });
    expect(started, 'intermediate settings requests').toBeLessThanOrEqual(interrupted ? 1 : 0);
    if (gate && started) {
      expect(await gate.fetched).toBe(200);
      const changeStatus = page.locator(destinationStatus);
      await expect(changeStatus).toContainText('output path');
      gate.release();
      await expect(changeStatus).toBeEmpty();
    }

    const after = await readOutput();
    record({ outputBeforeContinuation: after });
    await page.keyboard.type('review.json');
    const final = await readOutput();
    record({ outputAfterContinuation: final });
    await page.keyboard.press('Tab');
    await page.clock.resume();

    const outputPreview = preview.locator('p').filter({ hasText: /^output:/ });
    await expect(outputPreview).toHaveText(/^output: .+review\.json \(new file\)\.$/);
    const rendered = await outputPreview.textContent();
    const setup = await reviewer.readSetup();
    record({
      finalPreview: rendered,
      appliedOutput: setup.output,
      previewOutput: setup.preview?.output,
    });

    expect(before).toMatchObject({
      sameNode: true,
      focus: 'output',
      value: `${prefix} `,
      blurs: 0,
    });
    expect(before.selection.slice(0, 2)).toEqual([prefix.length + 1, prefix.length + 1]);
    expect.soft(after, 'Output state across the typing pause').toEqual(before);
    expect.soft(final, 'Output state after typing the rest of the filename').toEqual({
      ...before,
      value: target,
      selection: [target.length, target.length, before.selection[2]],
    });
    expect.soft(setup.output, 'applied output path').toBe(target);
    expect.soft(setup.preview?.output, 'server preview output path').toBe(target);
    expect(rendered, 'rendered preview target').toBe(finalPreviewText);
  });
}
