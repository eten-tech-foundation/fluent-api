import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

const rejection = 'Fixture action rejection';

async function openSave(reviewer) {
  const { page } = reviewer;
  await reviewer.open();
  await page.locator('#inspect').click();
  await page.locator('a[data-route=save]').click();
  const { output } = await reviewer.readSetup();
  await expect(page.locator('#preview-result')).toContainText(output);
  await page.locator('#report-export summary').click();
}

async function holdAction(page, action, respond) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(new URL(`/api/${action}`, page.url()).href, async (route) => {
    if (route.request().method() !== 'POST') return route.abort();
    entered.resolve();
    await release.promise;
    await route.fulfill(respond);
  });
  return { entered: entered.promise, release: release.resolve };
}

async function selectEnd(page, field) {
  await field.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(field).toBeFocused();
}

for (const [action, interrupt] of [
  ['save', 'none'],
  ['save', 'reread'],
  ['report/inspect', 'selection'],
  ['report/export', 'confirmed'],
  ['report/export', 'selection'],
  ['report/export', 'wheel'],
]) {
  test(`Preserves focus intent during ${action} with ${interrupt}`, async ({ reviewer }) => {
    const { page } = reviewer;
    await openSave(reviewer);
    const isSave = action === 'save';
    const confirmed = interrupt === 'confirmed';
    if (action === 'report/export') {
      const plan = await holdAction(page, 'report/inspect', {
        json: { id: 'fixture-plan', displayPath: 'fixture target', existed: confirmed },
      });
      plan.release();
    }
    const successful = interrupt === 'wheel';
    const held = await holdAction(
      page,
      action,
      successful
        ? { json: { format: 'html', displayPath: 'fixture target' } }
        : { status: 409, body: rejection }
    );
    let reread;
    try {
      await page.locator(isSave ? '#normal-save-button' : '#report-write').click();
      if (confirmed) await page.locator('#report-confirm-write').click();
      await held.entered;

      reread =
        interrupt === 'reread' ? reviewer.holdResponse('GET', '/api/setup', () => true) : null;
      if (reread) {
        held.release();
        expect(await reread.fetched).toBe(200);
      }

      const selector = action === 'report/export' ? 'input[name=output]' : '#report-path';
      const field = page.locator(selector);
      const read = await observeEditor(page, selector);
      if (interrupt === 'reread' || interrupt === 'selection') await selectEnd(page, field);
      if (interrupt === 'wheel') {
        await expect(page.locator('body')).toBeFocused();
        await page.mouse.move(1100, 700);
        const y = await page.evaluate(() => scrollY);
        await page.mouse.wheel(0, 300);
        await page.waitForFunction((old) => scrollY !== old, y);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      }
      const { scrollY: initialScroll, ...before } = await read();
      const initialTop = await field.evaluate((node) => node.getBoundingClientRect().top);
      reread?.release();
      held.release();
      const status = page.locator('#status');
      if (!successful) await expect(status).toContainText(rejection);
      await expect(page.locator(isSave ? '#save-result' : '#report-target')).toContainText(
        isSave ? 'rejected before writing' : successful ? 'Exported html report.' : rejection
      );
      if (interrupt === 'none' || confirmed) await expect(status).toBeFocused();
      else {
        const { scrollY, ...after } = await read();
        expect(after).toEqual(before);
        if (successful) expect(scrollY).toBe(initialScroll);
        else {
          // Feedback can move the document while scroll anchoring keeps the field in place.
          if (scrollY !== initialScroll) {
            const top = await field.evaluate((node) => node.getBoundingClientRect().top);
            expect(top).toBeCloseTo(initialTop, 0);
          }
          await page.keyboard.type('X');
          await expect(field).toHaveValue(`${before.value.slice(0, -1)}X`);
        }
      }
    } finally {
      reread?.release();
      held.release();
    }
  });
}

test('A delayed report inspection leaves the newer text selection active', async ({ reviewer }) => {
  const { page } = reviewer;
  await openSave(reviewer);
  const held = await holdAction(page, 'report/inspect', {
    json: { id: 'fixture-plan', displayPath: 'fixture target', existed: true },
  });
  try {
    const path = page.locator('#report-path');
    const read = await observeEditor(page, '#report-path');
    const button = page.locator('#report-write');
    await button.click();
    await held.entered;
    await selectEnd(page, path);
    const before = await read();
    held.release();
    await expect(page.locator('#report-target')).not.toHaveText('Checking report target…');
    await expect.soft(page.locator('#report-confirm')).toBeHidden({ timeout: 500 });
    expect(await read()).toEqual(before);
  } finally {
    held.release();
  }
});

for (const target of ['path', 'format']) {
  test(`A delayed new report inspection preserves editing the ${target}`, async ({ reviewer }) => {
    const { page } = reviewer;
    await openSave(reviewer);
    const inspected = await holdAction(page, 'report/inspect', {
      json: { id: 'fixture-plan', displayPath: 'fixture target', existed: false },
    });
    let writes = 0;
    await page.route(new URL('/api/report/export', page.url()).href, async (route) => {
      if (route.request().method() !== 'POST') return route.abort();
      writes++;
      await route.fulfill({ json: { format: 'html', displayPath: 'fixture target' } });
    });

    try {
      const button = page.locator('#report-write');
      await button.click();
      await inspected.entered;
      const selector = `#report-${target}`;
      const field = page.locator(selector);
      if (target === 'path') await selectEnd(page, field);
      else await field.focus();
      const read = await observeEditor(page, selector);
      const { scrollY: initialScroll, ...before } = await read();
      const initialTop = await field.evaluate((node) => node.getBoundingClientRect().top);
      inspected.release();

      const status = page.locator('#report-target');
      await expect(status).not.toHaveText('Checking report target…');
      await expect.soft(status).toContainText('No report was written', { timeout: 500 });
      await expect.soft(button).toBeEnabled({ timeout: 500 });
      const { scrollY, ...after } = await read();
      expect.soft(after).toEqual(before);
      if (scrollY !== initialScroll) {
        const top = await field.evaluate((node) => node.getBoundingClientRect().top);
        expect.soft(top).toBeCloseTo(initialTop, 0);
      }
      expect(writes).toBe(0);

      if (target === 'path') {
        await page.keyboard.type('X');
        await expect(field).toHaveValue(`${before.value.slice(0, -1)}X`);
      } else {
        await page.keyboard.press('ArrowDown');
        await expect(field).toHaveValue('markdown');
      }
    } finally {
      inspected.release();
    }
  });
}
