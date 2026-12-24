import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

const draftPath = '/api/review/draft';
const commentSelector = 'textarea[name=reviewComment]';

async function openComment(reviewer) {
  const { page } = reviewer;
  await reviewer.open();
  await page.locator('#inspect').click();
  await page.locator('#review-ready').click();
  const row = page.locator('#review-rows [data-row-id]').filter({ hasText: 'All rights reserved' });
  await row.click();
  const comment = page.locator(commentSelector);
  await expect(comment).toBeEmpty();
  const rowId = await page.locator('#review-detail').getAttribute('data-row-id');
  const readRow = () =>
    page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === `/api/review/${rowId}`
    );
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const writes = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === draftPath)
      writes.push(request.postDataJSON().reviewComment);
  });
  return { page, row, comment, readRow, writes, back: page.locator('#back-results-top') };
}

async function compose(page, comment, selection = 'End') {
  await comment.focus();
  await page.keyboard.press(selection);
  const cdp = await page.context().newCDPSession(page);
  const set = (text) =>
    cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await set('かんじ');
  return {
    cancel: () => set(''),
    commit: (text = '漢字') => cdp.send('Input.insertText', { text }),
  };
}

for (const order of ['receipt first', 'commit first', 'receipt then cancel']) {
  test(`composition during guarded departure, ${order}`, async ({ reviewer }) => {
    const { page, row, comment, readRow, writes, back } = await openComment(reviewer);
    const gate = reviewer.holdResponse('POST', draftPath, () => true);
    await comment.fill('A note');
    await back.click();
    expect(await gate.fetched).toBe(200);

    const ime = await compose(page, comment);
    const editor = await observeEditor(page, commentSelector);
    const before = await editor();
    expect(before).toMatchObject({
      focus: 'reviewComment',
      value: 'A noteかんじ',
    });
    if (order === 'commit first') await ime.commit();
    const receiptRead = readRow();
    gate.release();
    expect(await (await receiptRead).finished()).toBeNull();

    if (order !== 'commit first') {
      await page.clock.runFor(1200);
      expect(writes).toEqual(['A note']);
      expect(await editor()).toMatchObject({
        sameNode: true,
        focus: before.focus,
        value: before.value,
        selection: before.selection,
        blurs: 0,
        disabled: false,
      });
      await expect(row).toBeHidden();
      if (order === 'receipt first') await ime.commit();
      else await ime.cancel();
    }

    await expect(row).toBeVisible();
    const reopened = readRow();
    await row.click();
    const expected = order === 'receipt then cancel' ? 'A note' : 'A note漢字';
    expect((await (await reopened).json()).reviewComment).toBe(expected);
    expect(writes).toEqual(order === 'receipt then cancel' ? ['A note'] : ['A note', expected]);
  });
}

for (const outcome of ['commit', 'cancel', 'type and erase']) {
  test(`composition on a pristine comment, ${outcome}`, async ({ reviewer }) => {
    const { page, row, comment, readRow, writes, back } = await openComment(reviewer);
    if (outcome === 'type and erase') {
      await comment.press('a');
      await page.keyboard.press('Backspace');
    } else {
      const ime = await compose(page, comment);
      await page.clock.runFor(1200);
      expect(writes).toEqual([]);
      await ime[outcome]();
    }

    await back.click();
    await expect(row).toBeVisible();
    const reopened = readRow();
    await row.click();
    const expected = outcome === 'commit' ? '漢字' : null;
    expect(await (await reopened).json()).toMatchObject({
      reviewComment: expected,
      pending: outcome !== 'cancel',
    });
    expect(writes).toEqual(outcome === 'cancel' ? [] : [expected]);
  });
}

test('composition that commits the original selection supersedes a held Revert', async ({
  reviewer,
}) => {
  const { page, row, comment, readRow, writes, back } = await openComment(reviewer);
  await comment.fill('A note');
  const feedback = page.locator('.review-editor [role=status]');
  await page.clock.runFor(300);
  await expect(feedback).toHaveText('Kept in session · awaiting Save');
  const gate = reviewer.holdResponse(
    'POST',
    draftPath,
    (request) => request.postDataJSON().kind === 'revert'
  );
  await page.getByRole('button', { name: /Revert edit/ }).click();
  expect(await gate.fetched).toBe(200);
  const ime = await compose(page, comment, 'Control+a');
  await expect(comment).toHaveValue('かんじ');
  await ime.commit('A note');
  gate.release();

  await back.click();
  await expect(row).toBeVisible();
  const reopened = readRow();
  await row.click();
  expect(await (await reopened).json()).toMatchObject({ reviewComment: 'A note', pending: true });
  expect(writes).toEqual(['A note', undefined, 'A note']);
});
