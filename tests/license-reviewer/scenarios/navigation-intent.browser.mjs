import { expect } from '@playwright/test';

import { test } from '../reviewer-fixture.mjs';

test.use({ navigationRows: true });

const rows = '#review-rows [data-row-id]';
const comment = 'textarea[name=reviewComment]';
const back = '#back-results-top';
const status = '.review-page-status';
const reviewLink = 'a[data-route=review]';

async function list(reviewer) {
  const { page } = reviewer;
  await reviewer.open();
  await page.locator('#inspect').click();
  await page.locator('#review-ready').click();
  await expect(page.locator(rows)).toHaveCount(24);
  return page.locator(rows).first();
}

async function tabToReview(page, key) {
  for (let index = 0; index < 12; index++) {
    if (await page.locator(reviewLink).evaluate((link) => link === document.activeElement)) break;
    await page.keyboard.press(key);
  }
  await expect(page.locator(reviewLink)).toBeFocused();
}

for (const wheel of [false, true]) {
  test(`Back after a held list response with ${wheel ? 'wheel input' : 'no interruption'}`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const row = await list(reviewer);
    const savedScroll = await row.evaluate((link) => {
      link.scrollIntoView({ block: 'start' });
      return window.scrollY;
    });
    await row.click();
    await expect(page.locator(comment)).toBeVisible();
    const gate = reviewer.holdResponse('GET', '/api/review', () => true);
    await page.locator(back).click();
    expect(await gate.fetched).toBe(200);
    const pendingScroll = await page.evaluate(() => window.scrollY);
    if (wheel) {
      expect(pendingScroll).toBeGreaterThan(0);
      await page.mouse.move(80, 390);
      await page.mouse.wheel(0, -1600);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    }
    gate.release();
    await expect(row).toBeVisible();
    if (wheel) await expect(row).not.toBeFocused();
    else await expect(row).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(wheel ? 0 : savedScroll);
  });
}

for (const moved of [false, true]) {
  test(`A delayed detail ${moved ? 'respects newer focus' : 'focuses Back'}`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const row = await list(reviewer);
    const gate = reviewer.holdResponse(
      'GET',
      `/api/review/${await row.getAttribute('data-row-id')}`,
      () => true
    );
    await row.click();
    expect(await gate.fetched).toBe(200);
    if (moved) await tabToReview(page, 'Shift+Tab');
    gate.release();
    await expect(page.locator(comment)).toBeVisible();
    await expect(page.locator(moved ? reviewLink : back)).toBeFocused();
  });

  for (const action of ['Back', 'History Back', 'Next', 'Load', 'Save']) {
    test(`${action} after a held draft acknowledgement ${moved ? 'respects newer focus' : 'restores focus'}`, async ({
      reviewer,
    }) => {
      const { page } = reviewer;
      const row = await list(reviewer);
      await row.click();
      await expect(page.locator(comment)).toBeVisible();
      const detail = page.locator('#review-detail');
      const previous = await detail.getAttribute('data-row-id');
      const gate = reviewer.holdResponse('POST', '/api/review/draft', () => true);
      await page.locator(comment).fill('A local edit');
      const target = {
        Back: page.locator(back),
        Next: page.getByText('Next (J)', { exact: true }),
        Load: page.locator('a[data-route=load]'),
        Save: page.locator('a[data-route=save]'),
      }[action];
      if (action === 'History Back') {
        await page.evaluate(() => {
          window.reviewPops = 0;
          window.addEventListener('popstate', () => window.reviewPops++);
          history.back();
        });
        await expect.poll(() => page.evaluate(() => window.reviewPops)).toBe(2);
      } else await target.click();
      expect(await gate.fetched).toBe(200);
      if (moved) {
        if (['Save', 'History Back'].includes(action)) await page.locator(reviewLink).focus();
        else await tabToReview(page, action === 'Load' ? 'Tab' : 'Shift+Tab');
      }
      gate.release();
      if (action === 'Load') await expect(page.locator('#inspect')).toBeVisible();
      else if (action === 'Save') await expect(page.locator('#save-reviewer')).toBeVisible();
      else if (action.endsWith('Back')) await expect(row).toBeVisible();
      else {
        await expect(detail).not.toHaveAttribute('data-row-id', previous);
        await expect(page.locator(comment)).toBeVisible();
      }
      const restored = {
        Back: row,
        'History Back': row,
        Save: page.locator('#save-reviewer'),
        Next: page.getByText('Next (J)', { exact: true }),
        Load: page.locator('#setup-heading'),
      }[action];
      await expect(moved ? page.locator(reviewLink) : restored).toBeFocused();
      expect((await reviewer.readSetup()).analysis.pendingReviews).toBe(1);
    });
  }
}

for (const [index, useGo] of [
  [0, false],
  [1, false],
  [0, true],
  [1, true],
]) {
  test(`Page jump ${index === 0 ? 'above' : 'below'} the list keeps its edit across a peer refresh with ${useGo ? 'Go' : 'input'} focused`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const row = await list(reviewer);
    await page.locator('[name=pageSize]').first().selectOption('1');
    await expect(page.locator(status).first()).toContainText('Page 1 of 24');
    const peer = page.waitForEvent('popup');
    await page.evaluate(() => window.open(location.href, '_blank'));
    const other = await peer;
    await other.locator(rows).first().click();
    await expect(other.locator(comment)).toBeVisible();
    await page.bringToFront();

    const jump = page.locator('.page-jump input').nth(index);
    await jump.fill('2');
    await jump.evaluate((input) => {
      input.dataset.blurs = '0';
      input.addEventListener('blur', () => (input.dataset.blurs = '1'), { once: true });
    });
    const gate = reviewer.holdResponse('GET', '/api/review', () => true);
    await other.locator(comment).fill('Edited by another tab');
    await expect(other.locator('.review-editor [role=status]')).toContainText('Kept in session');
    expect(await gate.fetched).toBe(200);
    const pending = await jump.evaluate((input) => ({
      value: input.value,
      disabled: input.disabled,
      focused: input === document.activeElement,
    }));
    const go = page.locator('.page-jump button').nth(index);
    if (useGo) {
      await page.keyboard.type('3');
      await page.keyboard.press('Tab');
      await expect(go).toBeFocused();
      await expect(jump).toHaveValue('23');
    }
    gate.release();
    await expect(row).toBeVisible();
    await expect(page.locator('#review-rows')).toContainText('Unsaved');
    expect.soft(pending).toEqual({ value: '2', disabled: false, focused: true });
    if (useGo) {
      await expect(go).toBeFocused();
      await expect.soft(jump).toHaveValue('23');
    } else {
      await expect.soft(jump).toBeFocused();
      await expect.soft(jump).toHaveAttribute('data-blurs', '0');
      await page.keyboard.type('3');
    }
    await page.keyboard.press('Enter');
    await expect(page.locator(status).first()).toContainText('Page 23 of 24');
  });
}

for (const wheel of [false, true]) {
  test(`Last-page fallback ${wheel ? 'respects wheel input' : 'focuses the page status'}`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    await list(reviewer);
    await page.locator('[name=pageSize]').first().selectOption('10');
    const summary = page.locator(status).first();
    await expect(summary).toContainText('Page 1 of 3');
    const next = page.locator('a[name=next]').first();
    await next.click();
    await expect(summary).toContainText('Page 2 of 3');
    const gate = reviewer.holdResponse('GET', '/api/review', () => true);
    await next.click();
    expect(await gate.fetched).toBe(200);
    if (wheel) {
      await page.evaluate(() =>
        document.addEventListener('wheel', () => (document.body.dataset.wheeled = 'yes'), {
          once: true,
        })
      );
      await page.mouse.move(200, 450);
      await page.mouse.wheel(0, 300);
      await expect(page.locator('body')).toHaveAttribute('data-wheeled', 'yes');
    }
    gate.release();
    await expect(summary).toContainText('Page 3 of 3');
    if (wheel) await expect(summary).not.toBeFocused();
    else await expect(summary).toBeFocused();
  });
}

for (const next of [false, true]) {
  for (const moved of [false, true]) {
    test(`A newer ${next ? 'detail' : 'list'} response ${moved ? 'respects later focus' : 'retains original restoration'}`, async ({
      reviewer,
    }) => {
      const { page } = reviewer;
      const row = await list(reviewer);
      const following = page.getByText('Next (J)', { exact: true });
      const nextId = await page.locator(rows).nth(1).getAttribute('data-row-id');
      const popup = page.waitForEvent('popup');
      await page.evaluate(() => void window.open(location.href, '_blank'));
      const other = await popup;
      await other.locator(rows).last().click();
      await expect(other.locator(comment)).toBeVisible();
      await page.bringToFront();
      const saved = await row.evaluate((link) => {
        link.scrollIntoView({ block: 'start' });
        return window.scrollY;
      });
      await row.click();
      await expect(page.locator(comment)).toBeVisible();

      const path = next ? `/api/review/${nextId}` : '/api/review';
      const fromMainTab = (request) => request.frame().page() === page;
      const original = reviewer.holdResponse('GET', path, fromMainTab);
      await (next ? following : page.locator(back)).click();
      expect(await original.fetched).toBe(200);
      if (moved) await page.locator(reviewLink).focus();

      const replacement = reviewer.holdResponse('GET', path, fromMainTab);
      await other.locator(comment).fill('Edited by another tab');
      await expect(other.locator('.review-editor [role=status]')).toContainText('Kept in session');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      expect(await replacement.fetched).toBe(200);
      replacement.release();
      const restored = next ? following : row;
      await expect(restored).toBeVisible();
      const delivered = page.waitForResponse(
        (response) => new URL(response.url()).pathname === path
      );
      original.release();
      await (await delivered).finished();
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      );

      await expect(moved ? page.locator(reviewLink) : restored).toBeFocused();
      if (!moved && !next) expect(await page.evaluate(() => window.scrollY)).toBe(saved);
    });
  }
}

for (const failed of [false, true]) {
  test(`Duplicate Back ${failed ? 'leaves the failed draft in its editor' : 'traverses once'}`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const row = await list(reviewer);
    await row.click();
    await expect(page.locator(comment)).toBeVisible();
    const gate = reviewer.holdResponse('POST', '/api/review/draft', () => true);
    let patches = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/review/draft') patches++;
    });
    await page.evaluate(() => {
      window.reviewPops = 0;
      window.addEventListener('popstate', () => window.reviewPops++);
    });
    await page.locator(comment).fill('A draft');
    await page.locator(back).click();
    expect(await gate.fetched).toBe(200);
    await page.locator(back).click();

    if (failed) {
      gate.drop();
      await expect(page.getByRole('button', { name: 'Retry sync', exact: true })).toBeVisible();
      await expect(page.locator(comment)).toHaveValue('A draft');
      await expect(page.locator(back)).toBeFocused();
    } else {
      gate.release();
      await expect(row).toBeVisible();
    }
    expect(await page.evaluate(() => window.reviewPops)).toBe(failed ? 0 : 1);
    expect(patches).toBe(1);
  });
}

test('Forward supersedes a pending return to the results', async ({ reviewer }) => {
  const { page } = reviewer;
  const row = await list(reviewer);
  await row.click();
  await expect(page.locator(comment)).toBeVisible();
  const gate = reviewer.holdResponse('GET', '/api/review', () => true);
  await page.locator(back).click();
  expect(await gate.fetched).toBe(200);
  await page.goForward();
  await page.locator(comment).click();
  const delivered = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/review'
  );
  gate.release();
  await (await delivered).finished();
  await page.keyboard.type('afujkr');
  await expect(page.locator(comment)).toBeFocused();
  await expect(page.locator(comment)).toHaveValue('afujkr');
  await expect(row).toBeHidden();
});

test('Filter rendering preserves newer typing and Clear returns focus to Search', async ({
  reviewer,
}) => {
  const { page } = reviewer;
  await list(reviewer);
  const field = page.locator('[name=search]');
  const gate = reviewer.holdResponse('GET', '/api/review', () => true);
  await field.fill('Copyright');
  await page.keyboard.press('Enter');
  expect(await gate.fetched).toBe(200);
  await page.keyboard.type(' E');
  gate.release();
  await expect(page.locator(rows)).toHaveCount(24);
  await expect(field).toHaveValue('Copyright E');
  await expect(field).toBeFocused();
  await page.locator('#clear-review-filters').click();
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
});

test('Escape leaves IME composition in the comment editor', async ({ reviewer }) => {
  const { page } = reviewer;
  const row = await list(reviewer);
  await row.click();
  await page.locator(comment).click();
  const native = await page.context().newCDPSession(page);
  await native.send('Input.imeSetComposition', { text: 'あ', selectionStart: 1, selectionEnd: 1 });
  await page.keyboard.press('Escape');
  await expect(page.locator(comment)).toBeFocused();
});
