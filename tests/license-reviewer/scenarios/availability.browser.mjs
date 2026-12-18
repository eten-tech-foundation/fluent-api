import { expect } from '@playwright/test';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

const setup = '/api/setup';
const estimate = '/api/ai/estimate';
const preview = '/api/preview';
const draft = '/api/review/draft';
const stage = (page, name) => page.locator(`a[data-route=${name}]`);
const field = (page, name) => page.locator(`#setup [name=${name}]`);
const reply = (page, path, method = 'POST') =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === path && response.request().method() === method
  );

test.use({ settingsSources: true });

async function inspect(reviewer) {
  const { page } = reviewer;
  await page.clock.install();
  await reviewer.open();
  await page.locator('#inspect').click();
  await expect(page.locator('#review-ready')).toBeVisible();
  return page;
}

async function pause(page) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
}

async function release(page, gate, path) {
  const response = reply(page, path);
  gate.release();
  expect((await response).status()).toBe(200);
}

async function observe(page) {
  const seen = reply(page, setup, 'GET');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const response = await seen;
  await response.finished();
}

test('resumes the latest AI estimate when destination settings settle after leaving Save', async ({
  reviewer,
}) => {
  const page = await inspect(reviewer);
  const initial = await reviewer.readSetup();
  await stage(page, 'save').click();
  await expect(page.locator('#preview-result')).toContainText(initial.output);
  await pause(page);
  const settings = reviewer.holdResponse('POST', setup, () => true);
  const estimates = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === estimate) estimates.push(request.postDataJSON().model);
  });
  await field(page, 'output').fill(`${initial.output}-new`);
  await page.clock.runFor(600);
  expect(await settings.fetched).toBe(200);

  await stage(page, 'ai').click();
  await field(page, 'model').fill(`${initial.model}-first`);
  await page.clock.runFor(300);
  await field(page, 'model').fill(`${initial.model}-latest`);
  await page.clock.runFor(700);
  expect(estimates).toEqual([]);
  await release(page, settings, setup);
  await expect(page.locator('#preview-result')).not.toContainText('Updating destination settings');
  await page.clock.runFor(600);
  await expect.poll(async () => (await reviewer.readSetup()).model).toBe(`${initial.model}-latest`);
  expect(estimates).toEqual([`${initial.model}-latest`]);
});

test('keeps row editors usable and defers their next draft during an automatic free estimate', async ({
  reviewer,
}) => {
  const page = await inspect(reviewer);
  await pause(page);
  await stage(page, 'review').click();
  await page
    .locator('#review-rows [data-row-id]')
    .filter({ hasText: 'All rights reserved' })
    .click();
  const comment = page.locator('textarea[name=reviewComment]');
  const first = reply(page, draft);
  await comment.fill('First row');
  await page.clock.runFor(500);
  expect((await first).status()).toBe(200);
  await expect(page.locator('.review-editor [role=status]')).toContainText('Kept');
  const held = reviewer.holdResponse('POST', estimate, () => true);
  await page.locator('#back-results-top').click();
  await page.clock.runFor(650);
  expect(await held.fetched).toBe(200);
  await page.locator('#review-rows [data-row-id]').filter({ hasText: 'Terms available' }).click();
  const permission = page.locator('.review-editor select[name=status]');
  await expect(permission).toBeEnabled();
  await expect(comment).toBeEnabled();
  await expect(page.locator('.review-editor button').first()).toBeDisabled();
  await expect(page.locator('#paid')).toBeDisabled();

  let writes = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === draft) writes++;
  });
  await permission.selectOption('forbidden');
  await comment.fill('Second row');
  const editor = await observeEditor(page, 'textarea[name=reviewComment]');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.clock.runFor(450);
  expect(writes).toBe(0);
  const before = await editor();
  const second = reply(page, draft);
  await release(page, held, estimate);
  expect((await second).status()).toBe(200);
  await expect(page.locator('.review-editor [role=status]')).toContainText('Kept');
  expect(await editor()).toMatchObject({ ...before, sameNode: true, blurs: 0, disabled: false });
  expect(writes).toBe(1);
  await comment.blur();
  await page.locator('#back-results-top').click();
  await page.locator('#review-rows [data-row-id]').filter({ hasText: 'Terms available' }).click();
  await expect(permission).toHaveValue('forbidden');
  await expect(comment).toHaveValue('Second row');
});

async function twoSaveTabs(reviewer) {
  const local = await inspect(reviewer);
  await stage(local, 'save').click();
  const initial = await reviewer.readSetup();
  await expect(local.locator('#preview-result')).toContainText(initial.output);
  const popup = local.waitForEvent('popup');
  await local.evaluate(() => void window.open('?stage=save', '_blank'));
  const peer = await popup;
  await expect(peer.locator('#preview-result')).toContainText(initial.output);
  await local.bringToFront();
  await pause(local);
  return { local, peer, initial };
}

test('accepts a matching peer preview after a stale automatic preview is rejected', async ({
  reviewer,
}) => {
  const { local, peer, initial } = await twoSaveTabs(reviewer);
  const delayed = reviewer.holdRequest(
    'POST',
    preview,
    (request) => request.frame().page() === peer
  );
  const peerSettings = reply(peer, setup);
  await field(peer, 'output').fill(`${initial.output}-peer`);
  await peer.clock.runFor(400);
  expect((await peerSettings).status()).toBe(200);
  await expect(peer.locator('#settings-change-status')).toBeEmpty();
  await field(local, 'reportDir').fill(`${initial.reportDir}-new`);
  await observe(local);
  await expect(field(local, 'output')).toHaveValue(`${initial.output}-peer`);
  await peer.clock.runFor(300);
  await delayed.arrived;
  const localSettings = reply(local, setup);
  await local.clock.runFor(400);
  expect((await localSettings).status()).toBe(200);
  await expect(local.locator('#settings-change-status')).toBeEmpty();

  const stale = reply(peer, preview);
  delayed.release();
  expect((await stale).status()).toBe(409);
  await expect(peer.locator('#retry-preview')).toBeVisible();
  await expect(peer.locator('#normal-save-button')).toBeDisabled();
  const prepared = reply(local, preview);
  await local.clock.runFor(300);
  expect((await prepared).status()).toBe(200);
  await expect(local.locator('#normal-save-button')).toBeEnabled();
  await observe(peer);
  await expect(peer.locator('#retry-preview')).toBeHidden();
  await expect(peer.locator('#normal-save-button')).toBeEnabled();
});

test('keeps a focused password local during a peer preview and commits after deliberate blur', async ({
  reviewer,
}) => {
  const { local, peer, initial } = await twoSaveTabs(reviewer);
  const peerSettings = reply(peer, setup);
  const output = `${initial.output}-held-preview`;
  await field(peer, 'output').fill(output);
  await peer.clock.runFor(400);
  expect((await peerSettings).status()).toBe(200);
  await expect(peer.locator('#settings-change-status')).toBeEmpty();

  await peer.clock.runFor(300);
  await reviewer.previewReadHeld;
  expect((await reviewer.readSetup()).state).toBe('previewing');
  await field(local, 'destination').selectOption('both');
  await field(local, 'databaseMode').selectOption('session');
  await field(local, 'databaseHost').fill('fixture.invalid');
  await field(local, 'databaseName').fill('fixture');
  await field(local, 'databaseUsername').fill('reviewer');
  const password = field(local, 'databasePassword');
  const read = await password.evaluateHandle((node) => {
    const synthetic = `fixture-${crypto.randomUUID()}`;
    let blurs = 0;
    let writes = 0;
    node.focus();
    node.value = synthetic;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.addEventListener('blur', () => blurs++);
    const fetch = window.fetch;
    window.fetch = (url, options) => {
      if (options?.method === 'POST' && new URL(url, location.href).pathname === '/api/setup')
        writes++;
      return fetch(url, options);
    };
    return () => ({
      focused: node === document.activeElement,
      enabled: !node.disabled,
      original: node.value === synthetic,
      blurs,
      writes,
    });
  });
  const state = () => read.evaluate((check) => check());
  await observe(local);
  await expect(local.locator('#status')).toContainText('The workbench is busy');
  await local.clock.runFor(450);
  expect(await state()).toEqual({
    focused: true,
    enabled: true,
    original: true,
    blurs: 0,
    writes: 0,
  });

  const prepared = reply(peer, preview);
  reviewer.releasePreviewRead();
  expect((await prepared).status()).toBe(200);
  await expect(peer.locator('#preview-result')).toContainText(output);
  await observe(local);
  await expect(field(local, 'output')).toHaveValue(output);
  await local.clock.runFor(500);
  expect(await state()).toEqual({
    focused: true,
    enabled: true,
    original: true,
    blurs: 0,
    writes: 0,
  });
  expect(
    Boolean((await reviewer.readSetup()).destinationDatabaseConnection?.passwordRetained)
  ).toBe(false);

  await local.keyboard.type('z');
  expect((await state()).original).toBe(false);
  const committed = reply(local, setup);
  await password.blur();
  await local.clock.runFor(500);
  expect((await committed).status()).toBe(200);
  expect(await state()).toMatchObject({ focused: false, blurs: 1, writes: 1 });
  expect(
    Boolean((await reviewer.readSetup()).destinationDatabaseConnection?.passwordRetained)
  ).toBe(true);
});
