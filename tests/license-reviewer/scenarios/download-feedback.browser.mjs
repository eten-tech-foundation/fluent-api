import { expect } from '@playwright/test';

import { test } from '../reviewer-fixture.mjs';

async function preview(reviewer, width = 1280, named = false) {
  const { page } = reviewer;
  await page.setViewportSize({ width, height: width < 500 ? 720 : 840 });
  await page.addInitScript(() => {
    const click = HTMLAnchorElement.prototype.click;
    window.downloadHandoffs = [];
    HTMLAnchorElement.prototype.click = function () {
      if (this.download && this.protocol === 'blob:') window.downloadHandoffs.push(this.download);
      else click.call(this);
    };
  });
  await reviewer.open();
  await page.locator('#inspect').click();
  if (named) {
    await page.locator('#review-ready').click();
    await page
      .locator('#review-rows [data-row-id]')
      .filter({ hasText: 'All rights reserved' })
      .click();
    await page.getByLabel('Permission', { exact: true }).selectOption('allowed');
    await expect(page.locator('.review-editor [role=status]')).toHaveText(
      'Kept in session · awaiting Save'
    );
  }
  await page.locator('a[data-route=save]').click();
  if (named) {
    await page.locator('#save-reviewer').fill('Fixture reviewer');
    await page.locator('#save-reviewer').blur();
  }
  await expect(page.locator('#view-changes')).toBeEnabled();
  return (await reviewer.readSetup()).preview.token;
}

function mockRoute(page, path, method, respond) {
  return page.route(new URL(path, page.url()).href, (route) =>
    route.request().method() === method ? respond(route) : route.fallback()
  );
}

async function holdReport(page, path) {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  await mockRoute(page, path, 'GET', async (route) => {
    started.resolve();
    await route.fulfill(await response.promise);
  });
  return {
    started: started.promise,
    reject: () => response.resolve({ status: 403, body: 'Fixture report rejected' }),
    release: () => response.resolve({ body: 'fixture report' }),
  };
}

function frame(page) {
  return mockRoute(page, '/report-view', 'POST', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<p>Fixture report</p>' })
  );
}

async function mockExport(page) {
  let operationId = 0;
  await mockRoute(page, '/api/report/inspect', 'POST', (route) =>
    route.fulfill({ json: { id: 'fixture-plan', existed: false } })
  );
  await mockRoute(page, '/api/report/export', 'POST', (route) =>
    route.fulfill({
      json: {
        operationId: `fixture-export-${++operationId}`,
        filename: 'exported-report.html',
        displayPath: 'fixture-report.html',
        format: 'html',
      },
    })
  );
  await page.locator('#report-export summary').click();
  await page.locator('#report-write').click();
  await expect(page.locator('#report-target')).toHaveText('Exported html report.');
}

function downloadControl(page, id) {
  const button = page.locator(`#${id}`);
  const status = page.locator(`#${id}-status`);
  return { button, status };
}

async function clickDownload(button) {
  await button.scrollIntoViewIfNeeded();
  const previous = await button.boundingBox();
  await button.click();
  return previous;
}

async function preparing(button, status, previous) {
  await expect(status).toHaveText('Preparing download…');
  await expect(status).toHaveAttribute('role', 'status');
  await expect(button).toHaveAccessibleDescription('Preparing download…');
  await expect(button).toBeDisabled();
  await expect(button).toBeFocused();
  await expect(status).toBeInViewport();
  const current = await button.boundingBox();
  expect(Math.abs(current.y - previous.y)).toBeLessThanOrEqual(1);
  const style = await status.evaluate((element) => {
    const computed = getComputedStyle(element);
    return [computed.borderInlineStartWidth, computed.fontWeight];
  });
  expect(style).toEqual(['3px', '600']);
  const indicator = await button.evaluate(
    (element) => getComputedStyle(element, '::after').borderTopColor
  );
  expect(indicator).toBe('rgb(22, 79, 110)');
}

async function handoffs(page, filenames) {
  await expect.poll(() => page.evaluate(() => window.downloadHandoffs)).toEqual(filenames);
}

async function afterResponse(page, path, release) {
  const delivered = page.waitForResponse((response) => new URL(response.url()).pathname === path);
  release();
  await (await delivered).finished();
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  );
}

for (const { type, width } of [
  { type: 'current', width: 390 },
  { type: 'current', width: 1280 },
  { type: 'exported', width: 390 },
]) {
  test(`${type} report download prepares, reports rejection, and replaces it after retry at ${width}px`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const token = await preview(reviewer, width);
    const current = type === 'current';
    if (current) {
      await frame(page);
      await page.locator('#current-report summary').click();
    } else await mockExport(page);
    const { button, status } = downloadControl(
      page,
      current ? 'current-download' : 'report-download'
    );
    const path = current ? `/api/current-report/${token}/html` : '/api/report/fixture-export-1';
    const first = await holdReport(page, path);
    const position = await clickDownload(button);
    await first.started;
    await preparing(button, status, position);
    first.reject();
    await expect(status).toContainText('Choose Download report to try again.');
    await expect(button).toHaveAccessibleDescription(/Download failed/);
    await handoffs(page, []);

    const retry = await holdReport(page, path);
    const retryPosition = await clickDownload(button);
    await retry.started;
    await preparing(button, status, retryPosition);
    retry.release();
    await expect(status).toHaveText('Download sent to your browser.');
    await expect(button).toHaveAccessibleDescription('Download sent to your browser.');
    await expect(button).toBeFocused();
    await handoffs(page, [current ? 'license-impact.html' : 'exported-report.html']);
    if (!current) await expect(page.locator('#report-target')).toHaveText('Exported html report.');
  });
}

test('a dropped Changes download explains how to reopen and retry without replacing reviewer attribution', async ({
  reviewer,
}) => {
  const { page } = reviewer;
  const token = await preview(reviewer, 1280, true);
  const opener = page.locator('#view-changes');
  await opener.click();
  const { button, status } = downloadControl(page, 'changes-download');
  const attribution = page.locator('#changes-status');
  await expect(button).toBeEnabled();
  const reviewedBy = 'Pending decisions reviewed by Fixture reviewer.';
  await expect(attribution).toHaveText(reviewedBy);
  const path = `/api/changes/${token}`;
  const first = reviewer.holdResponse('GET', path, () => true);
  const position = await clickDownload(button);
  expect(await first.fetched).toBe(200);
  await preparing(button, status, position);
  first.drop();
  await expect(status).toContainText('Close and reopen View changes');
  await expect(button).toBeDisabled();
  await expect(attribution).toHaveText(reviewedBy);
  await handoffs(page, []);

  await page.locator('#changes-close').click();
  await opener.click();
  await expect(button).toBeEnabled();
  await expect(status).toBeEmpty();
  await button.click();
  await expect(status).toHaveText('Download sent to your browser.');
  await expect(attribution).toHaveText(reviewedBy);
  await handoffs(page, ['license-destination-changes.json']);
});

test('a Changes download settling after Escape stays dismissed and reopening starts clean', async ({
  reviewer,
}) => {
  const { page } = reviewer;
  const token = await preview(reviewer);
  const opener = page.locator('#view-changes');
  await opener.click();
  const { button, status } = downloadControl(page, 'changes-download');
  const path = `/api/changes/${token}`;
  await expect(button).toBeEnabled();
  const first = reviewer.holdResponse('GET', path, () => true);
  await button.click();
  expect(await first.fetched).toBe(200);
  expect.soft(await status.count()).toBe(1);
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();
  await afterResponse(page, path, first.release);
  await expect(page.locator('#changes-drawer')).toBeHidden();
  await expect(status).toBeEmpty();
  await handoffs(page, []);
  await opener.click();
  await expect(button).toBeEnabled();
  await expect(status).toBeEmpty();
  await button.click();
  await expect(status).toHaveText('Download sent to your browser.');
  await handoffs(page, ['license-destination-changes.json']);
});

for (const context of ['format', 'token', 'export']) {
  test(`an old report reply is ignored after a new ${context}`, async ({ reviewer }) => {
    const { page } = reviewer;
    const token = await preview(reviewer);
    const replacement = context === 'export';
    if (replacement) await mockExport(page);
    else {
      await frame(page);
      await page.locator('#current-report summary').click();
    }
    const { button, status } = downloadControl(
      page,
      replacement ? 'report-download' : 'current-download'
    );
    const path = replacement ? '/api/report/fixture-export-1' : `/api/current-report/${token}/html`;
    const old = await holdReport(page, path);
    await button.click();
    await old.started;
    if (context === 'format') {
      await page.locator('#current-format').selectOption('markdown');
    } else if (context === 'token') {
      await page.locator('input[name=output]').fill('replacement-output.json');
      await page.locator('input[name=output]').blur();
      await expect(page.locator('#preview-result')).toContainText('replacement-output.json');
      await expect(page.locator('#view-changes')).toBeEnabled();
      expect((await reviewer.readSetup()).preview.token !== token).toBe(true);
      await expect(page.locator('#current-report summary')).toBeVisible();
      await page.locator('#current-report summary').click();
    } else {
      await page.locator('#report-write').click();
      await expect(page.locator('#report-write')).toBeEnabled();
    }
    const fresh = replacement
      ? '/api/report/fixture-export-2'
      : `/api/current-report/${(await reviewer.readSetup()).preview.token}/${context === 'format' ? 'markdown' : 'html'}`;
    await expect(status).toBeEmpty();
    const next = await holdReport(page, fresh);
    await button.click();
    await next.started;
    await afterResponse(page, path, old.release);
    await handoffs(page, []);
    await expect(status).toHaveText('Preparing download…');
    await expect(button).toBeDisabled();
    next.release();
    await expect(status).toHaveText('Download sent to your browser.');
    await handoffs(page, [
      replacement
        ? 'exported-report.html'
        : `license-impact.${context === 'format' ? 'md' : 'html'}`,
    ]);
  });
}

for (const scenario of ['export collapse', 'current collapse', 'export stage', 'current stage']) {
  test(`dismissed report download stays retired after ${scenario}`, async ({ reviewer }) => {
    const { page } = reviewer;
    const token = await preview(reviewer);
    const exported = scenario.startsWith('export');
    const collapse = scenario.endsWith('collapse');
    const summary = page.locator(exported ? '#report-export summary' : '#current-report summary');
    if (exported) await mockExport(page);
    else {
      await frame(page);
      await summary.click();
    }
    const { button, status } = downloadControl(
      page,
      exported ? 'report-download' : 'current-download'
    );
    const path = exported ? '/api/report/fixture-export-1' : `/api/current-report/${token}/html`;
    const old = await holdReport(page, path);
    await button.click();
    await old.started;
    await expect(status).toHaveText('Preparing download…');

    if (collapse) {
      await summary.click();
      await expect(button).toBeHidden();
      await afterResponse(page, path, old.release);
      await summary.click();
    } else {
      await page.locator('a[data-route=review]').click();
      await expect(button).toBeHidden();
      if (!exported) await afterResponse(page, path, old.release);
      await page.locator('a[data-route=save]').click();
      await expect(page.locator('#view-changes')).toBeEnabled();
      if (exported) await afterResponse(page, path, old.release);
      else if (!(await button.isVisible())) await summary.click();
      await expect(button).toBeVisible();
    }
    await handoffs(page, []);
    await expect(status).toBeEmpty();
    await expect(button).toBeEnabled();
    if (exported) {
      await expect(page.locator('#report-exported-file')).toContainText('fixture-report.html');
      await expect(page.locator('#report-target')).toHaveText('Exported html report.');
    }
    const retryPath = exported
      ? path
      : `/api/current-report/${(await reviewer.readSetup()).preview.token}/html`;
    const retry = await holdReport(page, retryPath);
    await button.click();
    await retry.started;
    retry.release();
    await expect(status).toHaveText('Download sent to your browser.');
    await handoffs(page, [exported ? 'exported-report.html' : 'license-impact.html']);
  });
}
