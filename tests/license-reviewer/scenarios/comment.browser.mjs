import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

const permissionSelector = '.review-editor select[name=status]';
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

for (const scenario of ['after', 'across', 'narrow']) {
  const held = scenario !== 'after';
  const narrow = scenario === 'narrow';
  const timing = held ? 'across' : 'after';
  test(`Permission and comment keep focus and selection ${timing} a draft acknowledgement${narrow ? ' in a narrow viewport' : ''}`, async ({
    reviewer,
  }) => {
    const { page, record } = reviewer;
    if (narrow) await page.setViewportSize({ width: 390, height: 720 });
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
    const aiStatus = page.locator('#ai-state');
    if (held) {
      await expect(aiStatus).toHaveText('No model requests are needed.');
      // Keep the navigation's lower edge visible on desktop and the textarea near the bottom.
      const anchor = narrow ? comment : page.locator('nav');
      const gap = await anchor.evaluate((node, narrow) => {
        const edge = narrow ? window.innerHeight : 0;
        window.scrollBy(0, node.getBoundingClientRect().bottom - edge - 1);
        return node.getBoundingClientRect().bottom - edge;
      }, narrow);
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThan(2);
      if (!narrow) {
        const textareaPosition = await comment.evaluate(
          (node) => node.getBoundingClientRect().top / window.innerHeight
        );
        expect(textareaPosition).toBeGreaterThan(0.75);
        expect(textareaPosition).toBeLessThan(1);
      }
    }
    const selected = await readComment();
    const selectedTop = (await comment.boundingBox())?.y;
    if (held) {
      gate.release();
      await expect(feedback).toHaveText(kept);
      await expect(aiStatus).toBeEmpty();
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

async function openPeer(reviewer) {
  const { page } = reviewer;
  await page.clock.install();
  const editor = await openComment(reviewer);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await editor.comment.fill('A note');
  await page.clock.runFor(400);
  await expect(editor.feedback).toHaveText(kept);
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => window.open(location.href, '_blank') && undefined);
  const peer = await popup;
  await expect(peer.locator(commentSelector)).toHaveValue('A note');

  const commands = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === draftPath)
      commands.push(request.postDataJSON());
  });
  return { ...editor, page, peer, commands };
}

async function peerEdit(peer, field, text = 'B reply') {
  if (field === 'status') await peer.locator(permissionSelector).selectOption('unknown');
  else await peer.locator(commentSelector).fill(text);
  await peer.clock.runFor(400);
  await expect(peer.locator('.review-editor [role=status]')).toHaveText(kept);
}

async function selectComment(page, comment) {
  await comment.focus();
  const read = await observeEditor(page, commentSelector);
  for (const key of ['End', 'ArrowLeft', 'ArrowLeft', 'Shift+ArrowLeft', 'Shift+ArrowLeft'])
    await page.keyboard.press(key);
  return read;
}

const heldComment = {
  sameNode: true,
  focus: 'reviewComment',
  value: 'A note',
  selection: [2, 4, 'backward'],
  blurs: 0,
  disabled: false,
};

for (const mode of ['comment', 'permission', 'disjoint', 'blur', 'permission blur']) {
  test(`Active reviewer field survives passive observation (${mode})`, async ({ reviewer }) => {
    const { page, peer, rowId, permission, comment, feedback, commands } = await openPeer(reviewer);
    const isPermission = mode.startsWith('permission');
    const expected = isPermission ? { focus: 'status', value: 'forbidden' } : heldComment;
    if (isPermission) await permission.focus();
    const read = isPermission
      ? await observeEditor(page, permissionSelector)
      : await selectComment(page, comment);
    expect(await read()).toMatchObject(expected);

    await peerEdit(peer, isPermission || mode === 'disjoint' ? 'status' : 'reviewComment');
    const detail = page.waitForResponse((response) =>
      matchesResponse(response, 'GET', `/api/review/${rowId}`)
    );
    const applied = await feedback.evaluateHandle((node) => {
      let refreshed = false;
      new MutationObserver(() => (refreshed = true)).observe(node, { childList: true });
      return () => refreshed;
    });
    await page.clock.runFor(5100);
    const remote = await (await detail).json();
    await expect.poll(() => applied.evaluate((read) => read())).toBe(true);
    expect(await read()).toMatchObject({
      sameNode: true,
      blurs: 0,
      disabled: false,
      ...expected,
    });
    expect(commands).toHaveLength(0);
    if (mode.endsWith('blur')) {
      await page.keyboard.press('Tab');
      if (isPermission) {
        await expect(permission).toHaveValue('unknown');
        expect(remote.overrideWarnings.unknown).toContain('explicit human responsibility');
        await expect(page.locator('.review-editor .notice')).toHaveText(
          remote.overrideWarnings.unknown
        );
        await expect(page.locator('.review-editor .notice')).toBeVisible();
      } else await expect(comment).toHaveValue('B reply');
      await page.clock.runFor(400);
      expect(commands).toHaveLength(0);
      return;
    }

    if (isPermission) await page.keyboard.press('ArrowUp');
    else await page.keyboard.type('quo');
    expect(await read()).toMatchObject({ value: isPermission ? 'allowed' : 'A quote' });
    await page.clock.runFor(400);
    if (mode !== 'disjoint') {
      await expect(feedback).toContainText('Review changed.');
      expect(commands).toHaveLength(0);
      await page.getByRole('button', { name: 'Retry sync' }).click();
    }
    await expect(feedback).toHaveText(kept);
    const [command] = commands;
    expect(commands).toHaveLength(1);
    expect(command).toMatchObject({
      contentRevision: remote.contentRevision,
      ...(isPermission ? { status: 'allowed' } : { reviewComment: 'A quote' }),
    });
    expect(command).not.toHaveProperty(isPermission ? 'reviewComment' : 'status');
    expect((await reviewer.readSetup()).contentRevision).toBe(remote.contentRevision + 1);
    await peer.reload();
    await expect(peer.locator(commentSelector)).toHaveValue(isPermission ? 'A note' : 'A quote');
    await expect(peer.locator(permissionSelector)).toHaveValue(
      isPermission ? 'allowed' : remote.status
    );
  });
}

test('A rejected permission patch preserves the focused comment through a 409', async ({
  reviewer,
}) => {
  const { page, peer, permission, comment, feedback, commands } = await openPeer(reviewer);
  await peerEdit(peer, 'reviewComment');
  const rejected = reviewer.holdResponse('POST', draftPath, () => true);
  await permission.selectOption('allowed');
  await page.clock.runFor(400);
  expect(await rejected.fetched).toBe(409);
  const before = (await reviewer.readSetup()).contentRevision;
  const read = await selectComment(page, comment);
  rejected.release();
  await expect(feedback).toContainText('Review changed.');
  expect(await read()).toMatchObject(heldComment);
  await page.keyboard.type('quo');
  expect(await read()).toMatchObject({ value: 'A quote' });
  expect(commands).toHaveLength(1);
  await page.getByRole('button', { name: 'Retry sync' }).click();
  await expect(feedback).toHaveText(kept);
  expect(commands).toHaveLength(3);
  expect(commands[1]).toMatchObject({ status: 'allowed', contentRevision: before });
  expect(commands[1].mutationId).not.toBe(commands[0].mutationId);
  expect(commands[1]).not.toHaveProperty('reviewComment');
  expect(commands[2]).toMatchObject({ reviewComment: 'A quote', contentRevision: before + 1 });
  expect(commands[2]).not.toHaveProperty('status');
  expect((await reviewer.readSetup()).contentRevision).toBe(before + 2);
  await peer.reload();
  await expect(peer.locator(commentSelector)).toHaveValue('A quote');
  await expect(peer.locator(permissionSelector)).toHaveValue('allowed');
});

for (const recovery of ['newer revision', 'failed read']) {
  test(`Accepted draft is never replayed after a ${recovery}`, async ({ reviewer }) => {
    const { page, peer, rowId, comment, feedback, commands, back, row } = await openPeer(reviewer);
    const gate = reviewer.holdResponse('POST', draftPath, () => true);
    await comment.fill('A local');
    await page.clock.runFor(400);
    expect(await gate.fetched).toBe(200);
    let failedRead;
    if (recovery === 'newer revision') {
      await peer.reload();
      await expect(peer.locator(commentSelector)).toHaveValue('A local');
      await peerEdit(peer, 'reviewComment');
    } else {
      failedRead = reviewer.holdResponse('GET', `/api/review/${rowId}`, () => true);
    }
    const before = (await reviewer.readSetup()).contentRevision;
    gate.release();
    if (failedRead) {
      expect(await failedRead.fetched).toBe(200);
      failedRead.drop();
      const refresh = page.getByRole('button', { name: /^(Refresh review|Retry sync)$/ });
      await expect(refresh).toBeVisible();
      await back.click();
      await expect(row).toBeHidden();
      await refresh.click();
    } else {
      const retry = page.getByRole('button', { name: 'Retry sync' });
      await expect(feedback).not.toHaveText('Syncing…');
      if (await retry.isVisible()) await retry.click();
    }
    await expect(feedback).toHaveText(kept);
    expect(commands).toHaveLength(1);
    await expect(page.getByRole('button', { name: 'Retry sync' })).toBeHidden();
    if (!failedRead) {
      await expect(comment).toHaveValue('A local');
      await page.keyboard.press('Tab');
    }
    await expect(comment).toHaveValue(failedRead ? 'A local' : 'B reply');
    expect((await reviewer.readSetup()).contentRevision).toBe(before);
    await peer.reload();
    await expect(peer.locator(commentSelector)).toHaveValue(failedRead ? 'A local' : 'B reply');
  });
}

for (const outcome of ['newer conflict', 'newer edit']) {
  test(`A failed discard read preserves the ${outcome}`, async ({ reviewer }) => {
    const { page, peer, comment, feedback, commands } = await openPeer(reviewer);
    await peerEdit(peer, 'reviewComment');
    await comment.fill('A local');
    await page.clock.runFor(400);
    await expect(feedback).toContainText('B reply');
    const discard = page.getByRole('button', { name: /Discard my local edit/ });
    const retry = page.getByRole('button', { name: 'Retry sync' });
    const gate = reviewer.holdResponse(
      'GET',
      '/api/setup',
      (request) => request.frame().page() === page
    );
    await discard.click();
    expect(await gate.fetched).toBe(200);

    const newerConflict = outcome === 'newer conflict';
    if (newerConflict) {
      await peerEdit(peer, 'reviewComment', 'C reply');
      await retry.click();
      await expect(feedback).toContainText('C reply');
    } else await comment.fill('A newer local');
    const revision = (await reviewer.readSetup()).contentRevision;

    const failed = page.waitForEvent(
      'requestfailed',
      (request) => new URL(request.url()).pathname === '/api/setup'
    );
    gate.drop();
    await failed;
    // Let the renderer process the failed fetch before reading the live feedback.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(null);
        })
    );
    await expect(feedback).toContainText(newerConflict ? 'C reply' : 'You edited this row again.');
    await expect(comment).toHaveValue(newerConflict ? 'A local' : 'A newer local');
    await expect(retry).toBeVisible();
    await expect(discard).toBeVisible();
    expect(commands).toHaveLength(newerConflict ? 2 : 1);
    expect((await reviewer.readSetup()).contentRevision).toBe(revision);
  });
}

test('Discard keeps the draft guarded until a replacement row is ready', async ({ reviewer }) => {
  const { page, peer, rowId, permission, comment, feedback, commands, back, row } =
    await openPeer(reviewer);
  await peerEdit(peer, 'reviewComment');
  await comment.fill('A local');
  await page.clock.runFor(400);
  await expect(feedback).toContainText('B reply');
  const discard = page.getByRole('button', { name: /Discard my local edit/ });
  const retry = page.getByRole('button', { name: 'Retry sync' });
  const held = reviewer.holdResponse(
    'GET',
    `/api/review/${rowId}`,
    (request) => request.frame().page() === page
  );
  const revision = (await reviewer.readSetup()).contentRevision;
  await discard.click();
  expect(await held.fetched).toBe(200);
  await back.click();
  await expect(row).toBeHidden();
  await permission.selectOption('allowed');
  await expect(retry).toBeDisabled();
  held.release();
  await expect(feedback).toContainText('You edited this row again.');
  await expect(retry).toBeEnabled();
  await expect(comment).toHaveValue('A local');
  await expect(permission).toHaveValue('allowed');

  const failed = reviewer.holdResponse(
    'GET',
    `/api/review/${rowId}`,
    (request) => request.frame().page() === page
  );
  await discard.click();
  expect(await failed.fetched).toBe(200);
  failed.drop();
  await expect(feedback).toContainText('Your draft is still here.');
  await expect(retry).toBeEnabled();
  await expect(comment).toHaveValue('A local');

  await discard.click();
  await expect(feedback).toHaveText(kept);
  await expect(comment).toHaveValue('B reply');
  await expect(permission).toHaveValue('forbidden');
  await expect(retry).toBeHidden();
  expect(commands).toHaveLength(1);
  expect((await reviewer.readSetup()).contentRevision).toBe(revision);
  await back.click();
  await expect(row).toBeVisible();
});
