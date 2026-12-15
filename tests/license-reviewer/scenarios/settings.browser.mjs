import { expect } from '@playwright/test';
import { dirname, join } from 'node:path';

import { observeEditor } from '../edit-observer.mjs';
import { test } from '../reviewer-fixture.mjs';

test.use({ settingsSources: true });

const setupPath = '/api/setup';
const estimatePath = '/api/ai/estimate';
const status = '#settings-change-status';
const preview = '#preview-result';
const selector = (name) => `#setup [name=${name}]`;
const field = (page, name) => page.locator(selector(name));

function response(page, path, method = 'POST') {
  return page.waitForResponse(
    (reply) => reply.request().method() === method && new URL(reply.url()).pathname === path
  );
}

function countWrites(page, path) {
  let count = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === path) count++;
  });
  return () => count;
}

async function freeze(page) {
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
}

async function loaded(reviewer, stage, source = 'database') {
  const { page } = reviewer;
  await reviewer.open();
  if (source === 'json') await field(page, 'source').selectOption(source);
  await page.locator('#inspect').click();
  await expect(page.locator('#review-ready')).toBeVisible();
  if (stage !== 'load') await page.locator(`a[data-route=${stage}]`).click();
  const initial = await reviewer.readSetup();
  if (stage === 'save') await expect(page.locator(preview)).toContainText(initial.output);
  return initial;
}

async function openPeer(page, stage) {
  const popup = page.waitForEvent('popup');
  await page.evaluate((stage) => void window.open(`?stage=${stage}`, '_blank'), stage);
  return popup;
}

async function observePeer(reviewer) {
  const { page } = reviewer;
  const observed = reviewer.holdResponse(
    'GET',
    setupPath,
    (request) => request.frame().page() === page
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(await observed.fetched).toBe(200);
  await releaseRendered(page, observed);
}

async function releaseRendered(page, gate) {
  const rendered = await page.evaluateHandle(() => ({
    done: new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve(true);
      });
      observer.observe(document.getElementById('status'), { childList: true });
    }),
  }));
  gate.release();
  expect(await rendered.evaluate(({ done }) => done)).toBe(true);
}

async function settlePreview(reviewer, page) {
  const { configurationRevision } = await reviewer.readSetup();
  await page.clock.runFor(500);
  await expect(page.locator(preview)).toContainText(`Configuration ${configurationRevision};`);
}

async function selectEnd(page, name, length = 1) {
  await field(page, name).focus();
  await page.keyboard.press('End');
  for (let i = 0; i < length; i++) await page.keyboard.press('Shift+ArrowLeft');
  return observeEditor(page, selector(name));
}

for (const paused of [false, true]) {
  test(`Report directory retains the separator ${paused ? 'across acknowledgement' : 'in continuous input'}`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const initial = await loaded(reviewer, 'save');
    const prefix = join(dirname(initial.output), 'December');
    await freeze(page);
    await field(page, 'reportDir').fill(`${prefix} `);
    const read = await observeEditor(page, selector('reportDir'));
    const before = await read();
    if (paused) {
      const accepted = response(page, setupPath);
      await page.clock.runFor(400);
      expect((await accepted).status()).toBe(200);
      await expect(page.locator(status)).toBeEmpty();
      expect.soft(await read()).toEqual(before);
    }
    await page.keyboard.type('reports');
    await page.keyboard.press('Tab');
    const final = response(page, setupPath);
    await page.clock.runFor(400);
    expect((await final).status()).toBe(200);
    await expect(page.locator(status)).toBeEmpty();
    expect((await reviewer.readSetup()).reportDir).toBe(`${prefix} reports`);
    await expect(field(page, 'reportDir')).toHaveValue(`${prefix} reports`);
  });
}

for (const mode of ['conflict', 'departure', 'disjoint', 'pristine sibling']) {
  test(`Destination fields reconcile peer changes (${mode})`, async ({ reviewer }) => {
    const { page } = reviewer;
    const initial = await loaded(reviewer, 'save');
    const peer = await openPeer(page, 'save');
    await expect(peer.locator(preview)).toContainText(initial.output);
    await page.bringToFront();
    await freeze(page);
    const read = await selectEnd(page, 'output', 'output.json'.length);
    const before = await read();
    expect(before.selection[2]).toBe('backward');
    const peerName = mode === 'disjoint' ? 'reportDir' : 'output';
    const remote = join(dirname(initial.output), 'peer.json');
    const local = join(dirname(initial.output), 'local.json');
    const accepted = response(peer, setupPath);
    await field(peer, peerName).fill(remote);
    await peer.clock.runFor(400);
    expect((await accepted).status()).toBe(200);
    await expect(peer.locator(status)).toBeEmpty();
    await settlePreview(reviewer, peer);
    if (mode === 'disjoint') await page.keyboard.type('local.json');
    if (mode === 'pristine sibling') {
      await field(page, 'reportDir').fill(local);
      await field(page, 'output').focus();
    }
    const writes = countWrites(page, setupPath);
    await observePeer(reviewer);

    if (mode === 'disjoint' || mode === 'pristine sibling') {
      expect(await page.locator('#current-save-settings').isVisible()).toBe(false);
      const patched = response(page, setupPath);
      await page.clock.runFor(500);
      expect((await patched).status()).toBe(200);
      await expect(page.locator(status)).toBeEmpty();
      const setup = await reviewer.readSetup();
      expect(setup.output).toBe(mode === 'disjoint' ? local : remote);
      expect(setup.reportDir).toBe(mode === 'disjoint' ? remote : local);
      expect(writes()).toBe(1);
      return;
    }

    expect.soft(await read()).toEqual(before);
    if (mode === 'departure') {
      await page.keyboard.press('Tab');
      await expect(field(page, 'output')).toHaveValue(remote);
    } else {
      await page.keyboard.type('local.json');
      await expect(field(page, 'output')).toHaveValue(local);
      await expect(page.locator('#current-save-settings')).toBeVisible();
    }
    await page.clock.runFor(500);
    expect(writes()).toBe(0);
    expect((await reviewer.readSetup()).output).toBe(remote);
    if (mode === 'conflict') {
      await page.locator('#current-save-settings').click();
      await expect(field(page, 'output')).toHaveValue(remote);
      await expect(page.locator('#current-save-settings')).toBeHidden();
    }
  });
}

for (const name of ['model', 'cacheDir', 'samples']) {
  for (const sameField of [false, true]) {
    test(`AI ${name} keeps the edit across a ${sameField ? 'same-field' : 'disjoint'} observation`, async ({
      reviewer,
    }) => {
      const { page } = reviewer;
      const initial = await loaded(reviewer, 'ai');
      const peer = await openPeer(page, 'ai');
      await expect(field(peer, 'model')).toHaveValue(initial.model);
      await page.bringToFront();
      await freeze(page);
      const read = await selectEnd(page, name, name === 'samples' ? 0 : 1);
      const before = await read();
      const remoteName = sameField ? name : name === 'model' ? 'cacheDir' : 'model';
      const remoteKey = remoteName === 'samples' ? 'sampleCount' : remoteName;
      const remote = remoteName === 'samples' ? 4 : `${initial[remoteKey]}b`;
      const accepted = response(peer, estimatePath);
      await field(peer, remoteName).fill(String(remote));
      await peer.clock.runFor(400);
      expect((await accepted).status()).toBe(200);
      await expect(peer.locator('#paid-reason')).not.toContainText('Preparing');
      const writes = countWrites(page, estimatePath);
      await observePeer(reviewer);
      expect.soft(await read()).toEqual(before);
      const local =
        name === 'samples' ? Number(`${before.value}2`) : `${before.value.slice(0, -1)}z`;
      await page.keyboard.type(name === 'samples' ? '2' : 'z');
      await expect(field(page, name)).toHaveValue(String(local));
      if (sameField) {
        await page.clock.runFor(400);
        expect(writes()).toBe(0);
        expect((await reviewer.readSetup())[remoteKey]).toBe(remote);
        await expect(page.locator('#paid-reason')).toContainText(
          'AI settings changed in another tab.'
        );
        await page.getByRole('button', { name: 'Use my conflicting settings' }).click();
      }
      const sent = response(page, estimatePath);
      await page.clock.runFor(400);
      expect((await sent).status()).toBe(200);
      const setup = await reviewer.readSetup();
      expect(setup[name === 'samples' ? 'sampleCount' : name]).toBe(local);
      if (!sameField) expect(setup[remoteKey]).toBe(remote);
      expect(writes()).toBe(1);
    });
  }
}

for (const mode of ['pristine departure', 'pristine input', 'dirty input', 'database switch']) {
  test(`Load input reconciles peer publications (${mode})`, async ({ reviewer }) => {
    const { page } = reviewer;
    const initial = await loaded(reviewer, 'load', 'json');
    const peer = await openPeer(page, 'load');
    await expect(field(peer, 'source')).toHaveValue('json');
    await page.bringToFront();
    await freeze(page);
    const read = await selectEnd(page, 'input');
    const edited = mode === 'dirty input' || mode === 'database switch';
    if (edited) await page.keyboard.type('a');
    const before = await read();
    const replacement = join(dirname(initial.input), 'alternate.json');
    if (mode === 'database switch') await field(peer, 'source').selectOption('database');
    else await field(peer, 'input').fill(replacement);
    await peer.locator('#inspect').click();
    const source = mode === 'database switch' ? 'environment database' : 'alternate.json';
    await expect(peer.locator('#inspect-help')).toContainText(source);
    const writes = countWrites(page, '/api/inspect');
    await observePeer(reviewer);
    await expect(page.locator('#inspect-help')).toContainText(source);
    await expect(field(page, 'input')).toBeVisible();
    expect.soft(await read()).toEqual(before);
    if (mode === 'pristine departure') {
      await page.keyboard.press('Tab');
      await expect(field(page, 'input')).toHaveValue(replacement);
    } else {
      await page.keyboard.type('z');
      const value = edited ? before.value : before.value.slice(0, -1);
      await expect(field(page, 'input')).toHaveValue(`${value}z`);
      expect(await page.locator('#inspect').isEnabled()).toBe(false);
      await page.getByRole('button', { name: 'Use current source settings' }).click();
      if (mode === 'database switch') {
        await expect(field(page, 'source')).toHaveValue('database');
        await expect(field(page, 'input')).toBeHidden();
      } else await expect(field(page, 'input')).toHaveValue(replacement);
    }
    expect(writes()).toBe(0);
  });
}

async function sessionDestination(reviewer) {
  const { page } = reviewer;
  const initial = await loaded(reviewer, 'save');
  await freeze(page);
  await field(page, 'destination').selectOption('both');
  await field(page, 'databaseMode').selectOption('session');
  await field(page, 'databaseHost').fill('fixture.invalid');
  await field(page, 'databaseName').fill('example');
  await field(page, 'databaseUsername').fill('reader');
  const accepted = response(page, setupPath);
  await page.clock.runFor(400);
  expect((await accepted).status()).toBe(200);
  await expect(page.locator(status)).toBeEmpty();
  const prepared = response(page, '/api/preview');
  await page.clock.runFor(500);
  expect((await prepared).status()).toBe(200);
  await expect(page.locator(preview)).toContainText('Destination:');
  return initial;
}

for (const paused of [false, true]) {
  test(`Session database name retains a space (${paused ? 'acknowledgement' : 'continuous'})`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    await sessionDestination(reviewer);
    await field(page, 'databaseName').fill('private ');
    const read = await observeEditor(page, selector('databaseName'));
    const before = await read();
    if (paused) {
      const accepted = response(page, setupPath);
      await page.clock.runFor(400);
      expect((await accepted).status()).toBe(200);
      await expect(page.locator(status)).toBeEmpty();
      expect.soft(await read()).toEqual(before);
    }
    await page.keyboard.type('test');
    await page.keyboard.press('Tab');
    const accepted = response(page, setupPath);
    await page.clock.runFor(500);
    expect((await accepted).status()).toBe(200);
    expect((await reviewer.readSetup()).destinationDatabaseConnection.database).toBe(
      'private test'
    );
  });
}

for (const name of ['reportDir', 'databaseName', 'databaseMode', 'destination']) {
  test(`Destination preserves a focused dependent field across a peer change to ${name}`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const db = name.startsWith('database');
    const initial = db ? await sessionDestination(reviewer) : await loaded(reviewer, 'save');
    const peer = await openPeer(page, 'save');
    await expect(peer.locator(preview)).toContainText(initial.output);
    await page.bringToFront();
    if (!db) await freeze(page);
    const edited = db ? 'databaseName' : 'output';
    const read = await selectEnd(page, edited);
    const before = await read();
    const accepted = response(peer, setupPath);
    if (name === 'destination') await field(peer, name).selectOption('database');
    else if (name === 'databaseMode') await field(peer, name).selectOption('environment');
    else
      await field(peer, name).fill(
        name === 'databaseName' ? 'peer' : join(dirname(initial.output), 'reports-peer')
      );
    await peer.clock.runFor(400);
    expect((await accepted).status()).toBe(200);
    await expect(peer.locator(status)).toBeEmpty();
    await settlePreview(reviewer, peer);
    const writes = countWrites(page, setupPath);
    await observePeer(reviewer);
    await expect(field(page, edited)).toBeVisible();
    expect.soft(await read()).toEqual(before);
    await page.keyboard.type('z');
    await expect(field(page, edited)).toHaveValue(`${before.value.slice(0, -1)}z`);
    await page.clock.runFor(500);
    if (name === 'reportDir') {
      await expect(page.locator(status)).toBeEmpty();
      expect((await reviewer.readSetup()).output).toBe(`${before.value.slice(0, -1)}z`);
      expect(writes()).toBe(1);
    } else {
      await expect(page.locator('#current-save-settings')).toBeVisible();
      expect(writes()).toBe(0);
    }
  });
}

test('A newer output edit survives acknowledgement of the first generation', async ({
  reviewer,
}) => {
  const { page } = reviewer;
  const initial = await loaded(reviewer, 'save');
  await freeze(page);
  const output = field(page, 'output');
  const writes = countWrites(page, setupPath);
  const first = reviewer.holdResponse('POST', setupPath, () => true);
  await output.fill(join(dirname(initial.output), 'first.json'));
  await page.clock.runFor(400);
  expect(await first.fetched).toBe(200);
  await output.fill(join(dirname(initial.output), 'intermediate.json'));
  await output.fill(initial.output);
  const read = await selectEnd(page, 'output');
  const before = await read();
  await releaseRendered(page, first);
  // The first request may settle with the newer draft still visibly pending.
  await expect(page.locator(status)).toContainText('output path');
  const accepted = response(page, setupPath);
  await page.clock.runFor(500);
  expect((await accepted).status()).toBe(200);
  await expect(page.locator(status)).toBeEmpty();
  expect(await read()).toEqual(before);
  expect((await reviewer.readSetup()).output).toBe(initial.output);
  expect(writes()).toBe(2);
});

test('A partial numeric edit survives an estimate acknowledgement', async ({ reviewer }) => {
  const { page } = reviewer;
  const initial = await loaded(reviewer, 'ai');
  await freeze(page);
  const samples = field(page, 'samples');
  const held = reviewer.holdResponse('POST', estimatePath, () => true);
  await samples.fill(String(initial.sampleCount + 1));
  await page.clock.runFor(350);
  expect(await held.fetched).toBe(200);
  const read = await selectEnd(page, 'samples', 0);
  await page.keyboard.type('e');
  const before = await read();
  expect(before.value).toBe('');
  await releaseRendered(page, held);
  expect(await read()).toEqual(before);
  await page.keyboard.type('1');
  const accepted = response(page, estimatePath);
  await page.clock.runFor(500);
  expect((await accepted).status()).toBe(200);
  expect((await reviewer.readSetup()).sampleCount).toBe((initial.sampleCount + 1) * 10);
});

for (const interrupted of [false, true]) {
  test(`Connection edits follow a mode acknowledgement (${interrupted ? 'held' : 'settled'})`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    await loaded(reviewer, 'save');
    await freeze(page);
    const mode = reviewer.holdResponse('POST', setupPath, () => true);
    await field(page, 'destination').selectOption('database');
    await page.clock.runFor(400);
    expect(await mode.fetched).toBe(200);

    if (!interrupted) await releaseRendered(page, mode);
    await field(page, 'databaseMode').selectOption('session');
    await field(page, 'databaseHost').fill('fixture.invalid');
    await field(page, 'databaseName').fill('example');
    await field(page, 'databaseUsername').fill('reader');
    if (interrupted) await releaseRendered(page, mode);

    expect(await page.locator('#current-save-settings').isVisible()).toBe(false);
    const accepted = response(page, setupPath);
    await page.clock.runFor(400);
    expect((await accepted).status()).toBe(200);
    await expect(page.locator(status)).toBeEmpty();
    expect((await reviewer.readSetup()).destinationDatabaseConnection).toMatchObject({
      mode: 'session',
      database: 'example',
    });
  });
}

async function setDestination(reviewer, page, mode) {
  const accepted = reviewer.holdResponse(
    'POST',
    setupPath,
    (request) => request.frame().page() === page
  );
  await field(page, 'destination').selectOption(mode);
  await page.clock.runFor(400);
  expect(await accepted.fetched).toBe(200);
  await releaseRendered(page, accepted);
  expect(await page.locator('#current-save-settings').isVisible()).toBe(false);
  await settlePreview(reviewer, page);
}

for (const held of [false, true]) {
  test(`Newly enabled output retains its dependency after a ${held ? 'held' : 'settled'} mode acknowledgement`, async ({
    reviewer,
  }) => {
    const { page } = reviewer;
    const initial = await loaded(reviewer, 'save');
    await freeze(page);
    await setDestination(reviewer, page, 'database');
    const mode = reviewer.holdResponse(
      'POST',
      setupPath,
      (request) => request.frame().page() === page
    );
    await field(page, 'destination').selectOption('both');
    await page.clock.runFor(400);
    expect(await mode.fetched).toBe(200);
    const peer = await openPeer(page, 'load');
    await expect(field(peer, 'destination')).toHaveValue('both');
    await peer.locator('a[data-route=save]').click();
    await settlePreview(reviewer, peer);

    const local = join(dirname(initial.output), 'local.json');
    if (held) await field(page, 'output').fill(local);
    await setDestination(reviewer, peer, 'database');
    await releaseRendered(page, mode);
    if (!held) await field(page, 'output').fill(local);
    const writes = countWrites(page, setupPath);
    await observePeer(reviewer);

    await expect(field(page, 'output')).toHaveValue(local);
    expect(await page.locator('#current-save-settings').isVisible()).toBe(true);
    await page.clock.runFor(500);
    expect(writes()).toBe(0);
  });
}

test('An accepted database-only destination abandons its earlier JSON path edit', async ({
  reviewer,
}) => {
  const { page } = reviewer;
  const initial = await loaded(reviewer, 'save');
  await freeze(page);
  await field(page, 'output').fill(join(dirname(initial.output), 'abandoned.json'));
  await setDestination(reviewer, page, 'database');
  expect(await page.locator('#current-save-settings').isVisible()).toBe(false);
  const peer = await openPeer(page, 'save');
  await expect(peer.locator(preview)).toContainText('Destination:');
  await setDestination(reviewer, peer, 'json');
  const writes = countWrites(page, setupPath);
  await observePeer(reviewer);
  await expect(field(page, 'output')).toHaveValue(initial.output);
  await page.clock.runFor(500);
  expect(writes()).toBe(0);
  expect((await reviewer.readSetup()).output).toBe(initial.output);
});
