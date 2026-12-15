import { expect } from '@playwright/test';
import { randomBytes } from 'node:crypto';

import { test } from '../reviewer-fixture.mjs';

const passwordSelector = 'input[name=databasePassword]';
const previewSelector = '#preview-result';
const firstHost = 'destination.example.invalid';
const changedHost = 'other.example.invalid';

async function prepareDestination(reviewer) {
  const { page } = reviewer;
  const seed = randomBytes(12).toString('hex');
  const replacement = randomBytes(12).toString('hex');
  const middle = replacement.length / 2;
  const prefix = replacement.slice(0, middle);
  const suffix = replacement.slice(middle);
  const edited = `${prefix}!${suffix}`;
  const known = { seed, prefix, suffix, replacement, edited };
  await reviewer.open();
  await page.locator('#inspect').click();
  await page.locator('a[data-route=save]').click();
  await expect
    .poll(() =>
      page.evaluate(
        (selector) => /JSON /.test(document.querySelector(selector).textContent),
        previewSelector
      )
    )
    .toBe(true);
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));

  const requests = await page.evaluateHandle((passwords) => {
    const settings = [];
    let previews = 0;
    const fetch = window.fetch;
    window.fetch = (url, options) => {
      if (options?.method === 'POST') {
        const path = new URL(url, location.href).pathname;
        if (path === '/api/preview') previews++;
        if (path === '/api/setup') {
          const password = JSON.parse(options.body).destinationDatabaseConnection?.password;
          settings.push({
            hasPassword: Boolean(password),
            seedMatches: password === passwords.seed,
            prefixMatches: password === passwords.prefix,
            replacementMatches: password === passwords.replacement,
            editMatches: password === passwords.edited,
          });
        }
      }
      return fetch(url, options);
    };
    return () => ({ settings, previews });
  }, known);
  const readRequests = () => requests.evaluate((read) => read());

  // Playwright keyboard.type includes text in the reported step title.
  // Chromium's key dispatch uses a generic command title with no payload.
  const keyboard = await page.context().newCDPSession(page);
  async function typePassword(text) {
    for (const key of text) {
      const unshifted = key === '!' ? '1' : key;
      const code = /^\d$/.test(unshifted) ? `Digit${unshifted}` : `Key${unshifted.toUpperCase()}`;
      const modifiers = key === '!' ? 8 : 0;
      try {
        await keyboard.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code,
          modifiers,
          text: key,
          unmodifiedText: unshifted,
        });
        await keyboard.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers });
      } catch {
        throw new Error('Chromium could not enter password text');
      }
    }
  }

  const password = page.locator(passwordSelector);
  const focusPassword = () => password.focus();
  let observation;
  async function watchFocus() {
    await observation?.dispose();
    observation = await password.evaluateHandle((field) => {
      let blurs = 0;
      let disabled = field.disabled;
      field.addEventListener('blur', () => blurs++);
      const monitor = new MutationObserver((changes) => {
        // A disabled attribute's removal also proves the field was disabled.
        disabled ||= field.disabled || changes.some(({ oldValue }) => oldValue !== null);
      });
      monitor.observe(field, { attributeFilter: ['disabled'], attributeOldValue: true });
      return (expected, caret) => ({
        sameNode: document.querySelector('input[name=databasePassword]') === field,
        focused: document.activeElement === field,
        matches: field.value === expected,
        caretMatches: field.selectionStart === caret && field.selectionEnd === caret,
        blurs,
        disabled,
      });
    });
  }
  const passwordMatches = (expected) =>
    password.evaluate(
      (field, value) => field.type === 'password' && field.value === value,
      expected
    );
  const inspectFocus = (expected, caret) =>
    observation.evaluate((read, { expected, caret }) => read(expected, caret), { expected, caret });
  const statusIsClear = () =>
    page.evaluate(() => document.querySelector('#settings-change-status').textContent === '');
  const retainsPassword = () =>
    page.evaluate(() =>
      document.querySelector('#database-password-state').textContent.startsWith('Password retained')
    );
  async function readSetup() {
    const setup = await reviewer.readSetup().catch(() => {
      throw new Error('Could not read the reviewer setup response');
    });
    const serialized = JSON.stringify(setup);
    expect(
      Object.values(known).some((value) => serialized.includes(value)),
      'setup response exposed synthetic credential text'
    ).toBe(false);
    return setup;
  }
  const expectPendingSettings = () =>
    expect.poll(statusIsClear, { message: 'settings still pending before release' }).toBe(false);
  async function expectCurrentPreview() {
    const setup = await readSetup();
    const revision = setup.configurationRevision;
    const content = setup.contentRevision;
    expect(
      setup.preview?.configurationRevision === revision &&
        setup.preview.contentRevision === content &&
        Boolean(setup.preview.destinationDatabaseLabel),
      'server has a preview for the current revisions'
    ).toBe(true);
    await expect
      .poll(
        () =>
          page.evaluate(
            ({ previewSelector, revision, content, label }) => {
              const text = document.querySelector(previewSelector).textContent;
              return (
                text.includes(`Configuration ${revision}; content revision ${content}.`) &&
                text.includes(`Destination: ${label}.`)
              );
            },
            { previewSelector, revision, content, label: setup.preview.destinationDatabaseLabel }
          ),
        { message: 'current preview rendered' }
      )
      .toBe(true);
  }
  async function applySettings(gate) {
    await page.clock.runFor(500);
    expect(await gate.fetched, 'settings response accepted').toBe(200);
    await expectPendingSettings();
    gate.release();
    await expect.poll(statusIsClear, { message: 'settings acknowledgement applied' }).toBe(true);
  }
  const holdSettings = () => reviewer.holdResponse('POST', '/api/setup', () => true);
  const holdPreview = () => reviewer.holdResponse('POST', '/api/preview', () => true);
  async function finishPreview(gate) {
    await page.clock.runFor(500);
    expect(await gate.fetched, 'preview response accepted').toBe(200);
    gate.release();
    await expectCurrentPreview();
  }

  const seedGate = holdSettings();
  const seedPreview = holdPreview();
  await page.locator('select[name=destination]').selectOption('database');
  await page.locator('select[name=databaseMode]').selectOption('session');
  await page.locator('input[name=databaseHost]').fill(firstHost);
  await page.locator('input[name=databaseName]').fill('reviewer_fixture');
  await page.locator('input[name=databaseUsername]').fill('reviewer_fixture');
  await focusPassword();
  await typePassword(seed);
  await page.keyboard.press('Tab');
  expect(await passwordMatches(seed), 'seed remains masked after blur').toBe(true);
  await applySettings(seedGate);
  expect(await passwordMatches(seed), 'seed remains masked after acknowledgement').toBe(true);
  expect((await readRequests()).settings).toEqual([
    {
      hasPassword: true,
      seedMatches: true,
      prefixMatches: false,
      replacementMatches: false,
      editMatches: false,
    },
  ]);
  expect(await retainsPassword(), 'seed password retained in UI').toBe(true);
  expect((await readSetup()).destinationDatabaseConnection.passwordRetained === true).toBe(true);
  await finishPreview(seedPreview);

  return {
    applySettings,
    edited,
    finishPreview,
    expectPendingSettings,
    focusPassword,
    holdPreview,
    holdSettings,
    inspectFocus,
    passwordMatches,
    seed,
    middle,
    prefix,
    readRequests,
    readSetup,
    replacement,
    retainsPassword,
    statusIsClear,
    suffix,
    typePassword,
    watchFocus,
  };
}

const intactFocus = {
  sameNode: true,
  focused: true,
  matches: true,
  caretMatches: true,
  blurs: 0,
  disabled: false,
};

for (const paused of [false, true]) {
  test(`Destination password replacement ${paused ? 'across a pause and refocus' : 'with continuous typing'}`, async ({
    reviewer,
  }) => {
    const { page, record } = reviewer;
    const destination = await prepareDestination(reviewer);
    const { replacement, middle, prefix, suffix, edited } = destination;
    const initial = await destination.readRequests();
    const acknowledgement = destination.holdSettings();
    await destination.focusPassword();
    await page.keyboard.press('ControlOrMeta+a');
    await destination.watchFocus();
    await destination.typePassword(prefix);
    if (paused) await page.clock.runFor(1000);
    expect(await destination.readRequests(), 'no requests with a partial password').toEqual(
      initial
    );
    expect(await destination.inspectFocus(prefix, middle)).toEqual(intactFocus);
    await destination.typePassword(suffix);
    if (paused) await page.clock.runFor(1000);
    const beforeDeparture = await destination.inspectFocus(replacement, replacement.length);
    record({ beforeDeparture, paused });
    expect(beforeDeparture).toEqual(intactFocus);
    expect(await destination.readRequests(), 'no requests before departure').toEqual(initial);
    await page.keyboard.press('Tab');

    if (paused) {
      await page.clock.runFor(500);
      expect(await acknowledgement.fetched, 'replacement acknowledgement held').toBe(200);
      await destination.focusPassword();
      await destination.watchFocus();
      await page.keyboard.press('Home');
      for (let offset = 0; offset < middle; offset++) await page.keyboard.press('ArrowRight');
      const beforeAcknowledgement = await destination.inspectFocus(replacement, middle);
      expect(beforeAcknowledgement).toEqual(intactFocus);
      await destination.expectPendingSettings();
      acknowledgement.release();
      await expect
        .poll(destination.statusIsClear, { message: 'held acknowledgement applied' })
        .toBe(true);
      const afterAcknowledgement = await destination.inspectFocus(replacement, middle);
      record({ afterAcknowledgement });
      expect(afterAcknowledgement).toEqual(beforeAcknowledgement);

      await destination.typePassword('!');
      await page.clock.runFor(1000);
      const afterEdit = await destination.inspectFocus(edited, middle + 1);
      record({ afterEdit });
      expect(afterEdit).toEqual(intactFocus);
      const { settings, previews } = await destination.readRequests();
      expect(settings.slice(initial.settings.length)).toMatchObject([
        { hasPassword: true, replacementMatches: true },
      ]);
      expect(previews, 'no preview while the password is focused again').toBe(initial.previews);
      const lastAcknowledgement = destination.holdSettings();
      await page.keyboard.press('Tab');
      await destination.applySettings(lastAcknowledgement);
    } else {
      await destination.applySettings(acknowledgement);
    }

    const final = await destination.readRequests();
    const replacements = final.settings.slice(initial.settings.length);
    record({ replacements });
    expect(replacements).toMatchObject(
      paused
        ? [
            { hasPassword: true, replacementMatches: true },
            { hasPassword: true, editMatches: true },
          ]
        : [{ hasPassword: true, replacementMatches: true }]
    );
    expect(
      await destination.passwordMatches(paused ? edited : replacement),
      'accepted password stays masked after departure'
    ).toBe(true);
    expect(await destination.retainsPassword(), 'replacement retained in UI').toBe(true);
    expect(
      (await destination.readSetup()).destinationDatabaseConnection.passwordRetained === true
    ).toBe(true);
  });
}

test('Destination credentials survive TLS changes and are invalidated by a changed account', async ({
  reviewer,
}) => {
  const { page, record } = reviewer;
  const destination = await prepareDestination(reviewer);
  const initial = await destination.readSetup();
  const initialRequests = await destination.readRequests();
  const tls = destination.holdSettings();
  const deferredPreview = destination.holdPreview();
  await page.locator('select[name=databaseTls]').selectOption('disable');
  await page.clock.runFor(500);
  expect(await tls.fetched, 'TLS-only settings response accepted').toBe(200);
  await destination.focusPassword();
  await destination.watchFocus();
  await destination.expectPendingSettings();
  tls.release();
  await expect
    .poll(destination.statusIsClear, { message: 'TLS acknowledgement applied' })
    .toBe(true);
  const afterTls = await destination.readSetup();
  const tlsRetained =
    afterTls.destinationDatabaseConnection.tls === 'disable' &&
    afterTls.destinationDatabaseConnection.host === firstHost &&
    afterTls.destinationDatabaseConnection.passwordRetained === true;
  record({ tlsRetained });
  expect(tlsRetained, 'TLS changes retain the same account password').toBe(true);
  expect(await destination.retainsPassword(), 'TLS retention visible in UI').toBe(true);
  expect(afterTls.configurationRevision > initial.configurationRevision).toBe(true);
  expect(Boolean(afterTls.preview), 'new configuration requires a fresh preview').toBe(false);

  await page.clock.runFor(1000);
  expect(await destination.inspectFocus(destination.seed, destination.seed.length)).toEqual(
    intactFocus
  );
  const whileFocused = await destination.readRequests();
  record({ previewsWhileFocused: whileFocused.previews - initialRequests.previews });
  expect(whileFocused.settings.slice(initialRequests.settings.length)).toMatchObject([
    { hasPassword: false },
  ]);
  expect(whileFocused.previews, 'no otherwise eligible preview while focused').toBe(
    initialRequests.previews
  );
  await page.keyboard.press('Tab');
  await destination.finishPreview(deferredPreview);
  expect(
    await destination.passwordMatches(destination.seed),
    'deferred TLS sync keeps the password'
  ).toBe(true);
  const afterBlur = await destination.readRequests();
  record({ previewsAfterBlur: afterBlur.previews - whileFocused.previews });
  expect(afterBlur.previews, 'one fresh preview after blur').toBe(whileFocused.previews + 1);
  expect(afterBlur.settings, 'blur required no settings change').toEqual(whileFocused.settings);

  const changedAccount = destination.holdSettings();
  await page.locator('input[name=databaseHost]').fill(changedHost);
  await page.keyboard.press('Tab');
  await destination.applySettings(changedAccount);
  expect(await destination.passwordMatches(''), 'changed account clears the field').toBe(true);
  const changed = (await destination.readSetup()).destinationDatabaseConnection;
  const accountChanged = changed.host === changedHost;
  record({ accountChanged, retainedAfterAccountChange: changed.passwordRetained === true });
  expect(accountChanged).toBe(true);
  expect(changed.passwordRetained === false, 'new account has no retained credential').toBe(true);
  expect(await destination.retainsPassword(), 'no retained password shown in UI').toBe(false);
  expect(
    (await destination.readRequests()).settings.slice(afterBlur.settings.length)
  ).toMatchObject([{ hasPassword: false }]);
});

test('A TLS edit made before the password acknowledgement keeps the accepted password', async ({
  reviewer,
}) => {
  const { page } = reviewer;
  const destination = await prepareDestination(reviewer);
  const initial = await destination.readRequests();
  const passwordAcknowledgement = destination.holdSettings();
  const tlsAcknowledgement = destination.holdSettings();
  const preview = destination.holdPreview();

  await destination.focusPassword();
  await page.keyboard.press('ControlOrMeta+a');
  await destination.typePassword(destination.replacement);
  await page.keyboard.press('Tab');
  await page.clock.runFor(500);
  expect(await passwordAcknowledgement.fetched).toBe(200);

  await page.locator('select[name=databaseTls]').selectOption('disable');
  expect(await destination.passwordMatches(destination.replacement)).toBe(true);
  // Both edits share a pending message. The retry control becomes enabled
  // when the first save settles and the page schedules the TLS save.
  const retry = page.locator('#retry-save-settings');
  await expect(retry).toBeDisabled();
  passwordAcknowledgement.release();
  await expect(retry, 'password save settled before advancing the TLS timer').toBeEnabled();
  await destination.applySettings(tlsAcknowledgement);
  await destination.finishPreview(preview);
  expect((await destination.readRequests()).settings.slice(initial.settings.length)).toMatchObject([
    { hasPassword: true, replacementMatches: true },
    { hasPassword: false },
  ]);
  expect(await destination.passwordMatches(destination.replacement)).toBe(true);

  const connection = (await destination.readSetup()).destinationDatabaseConnection;
  expect(connection.tls).toBe('disable');
  expect(connection.passwordRetained).toBe(true);

  // Exercise the real UI and confirmation refresh without reaching the database
  // test route, which does not use the fixture's database adapter.
  const tested = await page.evaluateHandle(() => {
    let body;
    const fetch = window.fetch;
    window.fetch = (url, options) => {
      if (
        options?.method === 'POST' &&
        new URL(url, location.href).pathname === '/api/database/test'
      ) {
        const request = JSON.parse(options.body);
        body = { role: request.role, sentDraft: 'databaseConnection' in request };
        return Promise.resolve(Response.json({}));
      }
      return fetch(url, options);
    };
    return () => body;
  });
  await page.locator('#database-test').click();
  await expect(page.locator('#database-test-result')).toHaveText('Applied connection passed.');
  expect(await tested.evaluate((read) => read())).toEqual({
    role: 'destination',
    sentDraft: false,
  });
  expect(await destination.passwordMatches(destination.replacement)).toBe(true);
});
