import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

async function pendingReportDirectory(reviewer) {
  const { page } = reviewer;
  await reviewer.open();
  await page.locator('#inspect').click();
  await page.locator('a[data-route=save]').click();
  const initial = await reviewer.readSetup();
  await expect(page.locator('#preview-result')).toContainText(initial.output);
  await page.locator('#report-export summary').click();

  const path = page.locator('#report-path');
  const exportButton = page.locator('#report-write');
  const initialPath = `${initial.reportDir}/license-impact.html`;
  const directory = `${initial.reportDir}-updated`;
  await expect(path).toHaveValue(initialPath);
  const gate = reviewer.holdResponse(
    'POST',
    '/api/setup',
    (request) => request.postDataJSON().reportDir === directory
  );
  await page.locator('input[name=reportDir]').fill(directory);
  expect(await gate.fetched).toBe(200);
  const changeStatus = page.locator('#settings-change-status');
  await expect(changeStatus).toContainText('report directory');

  await path.focus();
  return { path, exportButton, initialPath, directory, gate, changeStatus };
}

for (const mode of ['selected extension', 'cleared path', 'manual path', 'untouched suggestion']) {
  test(`Report directory acknowledgement respects the ${mode}`, async ({ reviewer }) => {
    const { page } = reviewer;
    const { path, exportButton, initialPath, directory, gate, changeStatus } =
      await pendingReportDirectory(reviewer);
    const format = page.locator('#report-format');
    const manualPath = initialPath.replace('license-impact.html', 'custom-report.html');
    const readPath = await observeEditor(page, '#report-path');
    if (mode === 'selected extension') {
      await page.keyboard.press('End');
      for (let index = 0; index < 4; index++) await page.keyboard.press('Shift+ArrowLeft');
    }
    if (mode === 'cleared path') {
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Backspace');
    }
    if (mode === 'manual path') await path.fill(manualPath);
    const before = await readPath();
    if (mode === 'selected extension') {
      expect(before.selection).toEqual([initialPath.length - 4, initialPath.length, 'backward']);
    }
    if (mode === 'cleared path') expect(before.value).toBe('');
    gate.release();
    await expect(changeStatus).toBeEmpty();

    expect.soft(await readPath(), 'native editor state across acknowledgement').toEqual(before);
    await expect.soft(path).toBeFocused();
    if (mode === 'untouched suggestion') {
      await page.keyboard.press('Shift+Tab');
      await expect(path).toHaveValue(`${directory}/license-impact.html`);
      await format.selectOption('markdown');
      await expect(path).toHaveValue(`${directory}/license-impact.md`);
    } else {
      if (mode === 'cleared path') await expect.soft(exportButton).toBeDisabled();
      await page.keyboard.type('txt');
      const continuedPath = {
        'cleared path': 'txt',
        'selected extension': initialPath.replace(/html$/, 'txt'),
        'manual path': `${manualPath}txt`,
      }[mode];
      await expect.soft(path).toHaveValue(continuedPath, { timeout: 1000 });
      await format.selectOption('markdown');
      await expect(path).toHaveValue(continuedPath, { timeout: 1000 });
    }
  });
}

for (const activation of ['pointer from path', 'keyboard from path', 'after ordinary departure']) {
  test(`Export checks the displayed report path ${activation}`, async ({ reviewer }) => {
    const { page } = reviewer;
    const { path, exportButton, initialPath, directory, gate, changeStatus } =
      await pendingReportDirectory(reviewer);
    const inspected = [];
    const inspectUrl = new URL('/api/report/inspect', page.url()).href;
    await page.route(inspectUrl, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const { path } = route.request().postDataJSON();
      inspected.push(path);
      await route.fulfill({ json: { id: 'fixture-plan', displayPath: path, existed: true } });
    });

    gate.release();
    await expect(changeStatus).toBeEmpty();
    await expect(exportButton).toBeEnabled();
    await expect(path).toHaveValue(initialPath);

    const expected =
      activation === 'after ordinary departure' ? `${directory}/license-impact.html` : initialPath;
    if (activation === 'pointer from path') {
      await exportButton.hover();
      await page.mouse.down();
      await expect(exportButton).toBeFocused();
      expect.soft(await path.inputValue()).toBe(expected);
      await page.mouse.up();
    } else if (activation === 'keyboard from path') {
      await page.keyboard.press('Tab');
      await expect(exportButton).toBeFocused();
      expect.soft(await path.inputValue()).toBe(expected);
      await page.keyboard.press('Space');
    } else {
      await page.keyboard.press('Shift+Tab');
      await expect(path).toHaveValue(expected);
      await exportButton.click();
    }
    await expect(page.locator('#report-confirm')).toBeVisible();
    expect.soft(inspected).toEqual([expected]);
    await expect.soft(page.locator('#report-confirm-path')).toHaveText(expected, { timeout: 1000 });
    await page.locator('#report-cancel').click();
    await expect(page.locator('#report-confirm')).toBeHidden();
  });
}
