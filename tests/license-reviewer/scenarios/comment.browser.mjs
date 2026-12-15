import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

const commentSelector = 'textarea[name=reviewComment]';
const draftPath = '/api/review/draft';
const estimatePath = '/api/ai/estimate';
const kept = 'Kept in session · awaiting Save';

async function openComment(reviewer) {
  const { page } = reviewer;
  await reviewer.open();
  await page.locator('#inspect').click();
  await page.locator('#review-ready').click();
  const row = page.locator('#review-rows [data-row-id]').filter({ hasText: 'All rights reserved' });
  await row.click();
  const permission = page.getByLabel('Permission', { exact: true });
  const comment = page.getByLabel('Optional comment', { exact: true });
  const feedback = page.locator('.review-editor [role=status]');
  const back = page.locator('#back-results-top');
  await expect(permission).toHaveValue('forbidden');
  await expect(comment).toBeEmpty();
  const rowId = await page.locator('#review-detail').getAttribute('data-row-id');
  expect(rowId).toMatch(/^[a-f0-9]{64}$/);
  return { row, permission, comment, feedback, back, rowId };
}

function matchesResponse(response, method, path) {
  return new URL(response.url()).pathname === path && response.request().method() === method;
}

async function expectKeptAfterReturning(page, { comment, permission, feedback, row, rowId }, text) {
  const detail = page.waitForResponse((response) =>
    matchesResponse(response, 'GET', `/api/review/${rowId}`)
  );
  await row.click();
  const response = await detail;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    status: 'allowed',
    reviewComment: text,
    pending: true,
  });
  await expect(permission).toHaveValue('allowed');
  await expect(comment).toHaveValue(text);
  await expect(feedback).toHaveText(kept);
}

for (const held of [false, true]) {
  test(`Permission and comment keep focus and selection ${held ? 'across' : 'after'} a draft acknowledgement`, async ({
    reviewer,
  }) => {
    const { page, record } = reviewer;
    const editor = await openComment(reviewer);
    const { permission, comment, feedback, back, row } = editor;
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const estimateStarts = await page.evaluateHandle((path) => {
      let count = 0;
      const fetch = window.fetch;
      window.fetch = (url, options) => {
        if (options?.method === 'POST' && new URL(url, location.href).pathname === path) count++;
        return fetch(url, options);
      };
      return () => count;
    }, estimatePath);

    const gate = reviewer.holdResponse('POST', draftPath, () => true);
    await permission.selectOption('allowed');
    await comment.click();
    const readComment = await observeEditor(page, commentSelector);
    await page.keyboard.type('A note');
    await page.clock.runFor(400);
    expect(await gate.fetched).toBe(200);
    await expect(feedback).toHaveText('Syncing…');
    if (!held) {
      gate.release();
      await expect(feedback).toHaveText(kept);
    }

    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    const selected = await readComment();
    const selectedTop = (await comment.boundingBox())?.y;
    if (held) {
      gate.release();
      await expect(feedback).toHaveText(kept);
    }
    const acknowledged = await readComment();
    const acknowledgedTop = (await comment.boundingBox())?.y;
    await page.keyboard.type('quo');
    await page.clock.runFor(400);
    await expect(feedback).toHaveText(kept);
    const continued = await readComment();

    await page.clock.runFor(1000);
    const estimatesWhileEditing = await estimateStarts.evaluate((read) => read());
    record({
      selected,
      acknowledged,
      continued,
      selectedTop,
      acknowledgedTop,
      estimatesWhileEditing,
    });
    const expectedSelection = {
      sameNode: true,
      focus: 'reviewComment',
      value: 'A note',
      selection: [2, 4, 'backward'],
      blurs: 0,
      disabled: false,
    };
    expect(selected).toMatchObject(expectedSelection);
    expect(acknowledged).toMatchObject(expectedSelection);
    if (held) {
      expect(selectedTop).toBeDefined();
      expect(acknowledgedTop).toBeDefined();
      expect(
        Math.abs(acknowledgedTop - selectedTop),
        'textarea viewport movement'
      ).toBeLessThanOrEqual(1);
    }
    expect(continued).toMatchObject({
      sameNode: true,
      focus: 'reviewComment',
      value: 'A quote',
      blurs: 0,
      disabled: false,
    });
    expect(continued.selection.slice(0, 2)).toEqual([5, 5]);
    expect(estimatesWhileEditing).toBe(0);

    const estimate = page.waitForResponse((response) =>
      matchesResponse(response, 'POST', estimatePath)
    );
    await back.click();
    await expect(row).toBeVisible();
    await page.clock.runFor(1000);
    const result = await estimate;
    expect(result.status()).toBe(200);
    const refreshed = await result.json();
    expect(refreshed.paidEstimate?.fingerprint).toBeTruthy();
    await expect(page.locator('#paid')).toHaveAttribute(
      'data-estimate',
      refreshed.paidEstimate.fingerprint
    );
    const estimatesAfterDeparture = await estimateStarts.evaluate((read) => read());
    record({ estimatesAfterDeparture, pendingReviews: refreshed.analysis.pendingReviews });
    expect(estimatesAfterDeparture).toBe(1);
    expect(refreshed.analysis.pendingReviews).toBe(1);
    await expectKeptAfterReturning(page, editor, 'A quote');
  });
}

test('Retry sync recovers a lost successful draft acknowledgement exactly once', async ({
  reviewer,
}) => {
  const { page, record } = reviewer;
  const editor = await openComment(reviewer);
  const { permission, comment, feedback, back, row } = editor;
  const before = await reviewer.readSetup();
  const commands = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === draftPath)
      commands.push(request.postDataJSON());
  });
  const first = reviewer.holdResponse('POST', draftPath, () => true);
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await permission.selectOption('allowed');
  await comment.click();
  await page.keyboard.type('Recover this edit');
  await page.clock.runFor(400);
  expect(await first.fetched).toBe(200);
  await back.click();
  await expect(row).toBeHidden();
  const committed = await reviewer.readSetup();
  expect(committed.contentRevision).toBe(before.contentRevision + 1);
  expect(committed.analysis.pendingReviews).toBe(1);
  first.drop();

  const retry = page.getByRole('button', { name: 'Retry sync' });
  await expect(retry).toBeVisible();
  await expect(feedback).toContainText('Could not sync.');
  await expect(comment).toHaveValue('Recover this edit');
  await expect(row).toBeHidden();

  const replay = page.waitForResponse((response) => matchesResponse(response, 'POST', draftPath));
  await retry.click();
  expect((await replay).status()).toBe(200);
  await expect(feedback).toHaveText(kept);
  await expect(row).toBeHidden();
  const recovered = await reviewer.readSetup();
  const sameMutation =
    Boolean(commands[0]?.mutationId) && commands[0].mutationId === commands[1]?.mutationId;
  record({
    attempts: commands.length,
    sameMutation,
    changesBeforeRetry: committed.contentRevision - before.contentRevision,
    changesAfterRetry: recovered.contentRevision - committed.contentRevision,
    pendingReviews: recovered.analysis.pendingReviews,
  });
  expect(commands).toHaveLength(2);
  expect(sameMutation).toBe(true);
  expect(commands[1]).toEqual(commands[0]);
  expect(recovered.contentRevision).toBe(committed.contentRevision);
  expect(recovered.analysis.pendingReviews).toBe(1);
  await back.click();
  await expect(row).toBeVisible();
  await expectKeptAfterReturning(page, editor, 'Recover this edit');
});
