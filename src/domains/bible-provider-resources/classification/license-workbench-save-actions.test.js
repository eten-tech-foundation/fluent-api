import { afterEach, expect, it, vi } from 'vitest';

import { createEvidencePolling, workflowStatus } from './assets/analysis-progress.js';
import { createDraftDatabaseTest } from './assets/database-test.js';

vi.mock('./assets/review.js', () => ({ hasUnsavedReviewDraft: () => false }));
vi.mock('./assets/report-controls.js', () => ({ invalidateReportSelection: vi.fn() }));

function controls() {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id))
      elements.set(
        id,
        Object.assign(new EventTarget(), {
          value: '',
          dataset: {},
          querySelectorAll: () => [],
        })
      );
    return elements.get(id);
  };
  vi.stubGlobal('document', { getElementById: element });
  return element;
}

afterEach(() => vi.unstubAllGlobals());

function connectionTest() {
  const element = controls();
  const fields = {};
  const connection = {
    mode: 'session',
    host: 'fixture',
    port: 5432,
    database: 'review',
    username: 'reader',
    tls: 'disable',
  };
  for (const [name, value] of Object.entries({
    Role: 'destination',
    Mode: 'session',
    Host: 'fixture',
    Port: '5432',
    Name: 'review',
    Username: 'reader',
    Tls: 'disable',
    Password: '',
    ClearPassword: '',
  }))
    fields[`database${name}`] = Object.assign(new EventTarget(), { value });
  const setup = { destinationRevision: 3, destinationDatabaseConnection: connection };
  const request = vi.fn().mockResolvedValue({});
  const action = createDraftDatabaseTest(
    { elements: fields },
    request,
    async () => true,
    () => action.syncAction(action.running ? 'blocked' : 'ready'),
    () => setup
  );
  return {
    action,
    request,
    setup,
    fields,
    result: element('database-test-result'),
    button: element('database-test'),
  };
}

it('tests the applied connection without resending the visible password', async () => {
  const { action, fields, request } = connectionTest();
  const password = fields.databasePassword;
  password.value = 'applied-fixture-password';
  action.acceptPassword();
  password.dispatchEvent(new Event('blur'));
  expect(password.value).toBe('applied-fixture-password');
  expect(action.read().password).toBe('');

  action.syncAction('ready');
  await action.start();
  expect(request.mock.calls).toEqual([
    ['database/test', 'POST', { configurationRevision: 3, role: 'destination' }],
  ]);
  expect(password.value).toBe('applied-fixture-password');

  password.value += '!';
  password.dispatchEvent(new Event('input'));
  expect(action.read().password).toBe('applied-fixture-password!');
});

it('erases the typed password when requesting an explicit clear or changing to environment mode', () => {
  const { action, fields } = connectionTest();
  const password = fields.databasePassword;
  password.value = 'applied-fixture-password';
  action.acceptPassword();
  fields.databaseClearPassword.checked = true;
  fields.databaseClearPassword.dispatchEvent(new Event('change'));
  expect(password.value).toBe('');
  expect(action.read()).toMatchObject({ password: '', clearPassword: true });
  password.value = 'new-fixture-password';
  password.dispatchEvent(new Event('input'));
  expect(action.read()).toMatchObject({ password: 'new-fixture-password', clearPassword: false });
  fields.databaseMode.value = 'environment';
  fields.databaseMode.dispatchEvent(new Event('input'));
  expect(password.value).toBe('');
  expect(action.read()).toEqual({ mode: 'environment' });
});

it.each(['Host', 'Port', 'Name', 'Username'])(
  'does not carry an entered password across a change to database %s',
  (name) => {
    const { action, fields } = connectionTest();
    fields.databasePassword.value = 'original-fixture-password';
    fields.databaseTls.value = 'verify-full';
    fields.databaseTls.dispatchEvent(new Event('input'));
    expect(action.read().password).toBe('original-fixture-password');

    const accountField = fields[`database${name}`];
    accountField.value = name === 'Port' ? '05432' : `${accountField.value} `;
    accountField.dispatchEvent(new Event('input'));
    expect(action.read().password).toBe('original-fixture-password');

    accountField.value = name === 'Port' ? '5433' : 'replacement-fixture';
    accountField.dispatchEvent(new Event('input'));
    expect(fields.databasePassword.value).toBe('');
    expect(action.read().password).toBe('');

    fields.databasePassword.value = 'replacement-fixture-password';
    expect(action.read().password).toBe('replacement-fixture-password');
  }
);

it('queues one test across a local settings acknowledgement and tests the acknowledged revision', async () => {
  const { action, request, setup, result, button } = connectionTest();
  action.syncAction('waiting');
  expect(button.disabled).toBe(false);
  const click = action.start();
  action.start();
  expect(button.disabled).toBe(true);
  expect(result.textContent).toContain('Waiting to test');
  expect(result.dataset.state).toBe('busy');
  expect(request).not.toHaveBeenCalled();
  setup.destinationRevision++;
  action.invalidate('destination', true);
  action.syncAction('ready');
  action.syncAction('ready');
  await click;
  expect(request.mock.calls).toEqual([
    ['database/test', 'POST', { configurationRevision: 4, role: 'destination' }],
  ]);
  expect(result.textContent).toContain('passed');
  expect(button.disabled).toBe(false);
});

it.each(['edit', 'external revision', 'blocked', 'left destination'])(
  'cancels a queued test on %s',
  async (reason) => {
    const { action, fields, request, result } = connectionTest();
    action.syncAction('waiting');
    const click = action.start();
    action.syncAction('ready');
    if (reason === 'edit' || reason === 'external revision') action.invalidate('destination');
    else if (reason === 'blocked') action.syncAction('blocked');
    else {
      fields.databaseRole.value = 'source';
      action.syncAction('ready');
    }
    await click;
    expect(request).not.toHaveBeenCalled();
    expect(result.textContent).toBe('');
  }
);

it('keeps failure and retry feedback with the tested fields and discards a late result', async () => {
  const { action, fields, request, result, setup } = connectionTest();
  action.syncAction('ready');
  request.mockRejectedValueOnce(new Error('connection refused'));
  await action.start();
  expect(result.textContent).toContain('Applied connection failed: connection refused');
  expect(result.dataset.state).toBe('error');
  await action.start();
  expect(result.textContent).toContain('passed');
  expect(result.dataset.state).toBe('ready');
  setup.destinationDatabaseTest = 'passed';
  const response = Promise.withResolvers();
  request.mockReturnValueOnce(response.promise);
  const pending = action.start();
  fields.databaseName.value = 'different';
  action.invalidate('destination');
  response.resolve({});
  await pending;
  expect(result.textContent).toBe('');
  expect(request).toHaveBeenCalledTimes(3);
});

it('renders a confirmed preview after releasing the local busy flag', async () => {
  const element = controls();
  const { createSavePreview } = await import('./assets/preview-ui.js');
  const response = Promise.withResolvers();
  const current = { state: 'previewed', preview: { token: 'current' } };
  const request = vi.fn().mockReturnValueOnce(response.promise).mockResolvedValueOnce(current);
  const seen = [];
  const preview = createSavePreview({
    getSetup: () => current,
    saveSettings: { editingPassword: false },
    field: element('save-reviewer'),
    saveChanges: () => false,
    available: () => true,
    request,
    sync: vi.fn(),
    render: (next) => seen.push([next.state, preview.busy]),
  });
  const action = preview.action('preview', { reviewedBy: 'Fixture' });
  expect(preview.busy).toBe(true);
  response.resolve(current);
  await action;
  expect(seen).toEqual([['previewed', false]]);
  expect(preview.pending).toBe(false);
});

it('resumes a scheduled preview after password focus blocks its timer', async () => {
  vi.useFakeTimers();
  try {
    const element = controls();
    const { createSavePreview } = await import('./assets/preview-ui.js');
    const saveSettings = { editingPassword: false };
    let setup = {
      state: 'reviewing',
      configurationRevision: 1,
      contentRevision: 2,
      destination: 'database',
      analysis: { pendingReviews: 0 },
    };
    const prepared = { ...setup, state: 'previewed', preview: { token: 'prepared' } };
    const request = vi.fn().mockResolvedValue(prepared);
    const preview = createSavePreview({
      getSetup: () => setup,
      saveSettings,
      field: element('save-reviewer'),
      saveChanges: () => false,
      available: () => true,
      request,
      sync: vi.fn(),
      render: (next) => {
        setup = next;
      },
    });
    preview.schedule();
    saveSettings.editingPassword = true;
    await vi.advanceTimersByTimeAsync(300);
    expect(request).not.toHaveBeenCalled();

    saveSettings.editingPassword = false;
    preview.schedule();
    await vi.advanceTimersByTimeAsync(300);
    expect(request).toHaveBeenCalledWith('preview', 'POST', {
      expectedPreviewToken: null,
      configurationRevision: 1,
      contentRevision: 2,
      reviewedBy: '',
    });
    expect(setup.preview?.token).toBe('prepared');
  } finally {
    vi.useRealTimers();
  }
});

it('clears the entered password when switching the role connection to the environment', () => {
  const { action, fields } = connectionTest();
  fields.databasePassword.value = 'fixture-password';
  fields.databaseMode.value = 'environment';
  fields.databaseMode.dispatchEvent(new Event('input'));
  expect(action.read()).toEqual({ mode: 'environment' });
  fields.databaseMode.value = 'session';
  expect(Boolean(action.read().password)).toBe(false);
});

it.each([
  ['matching newer preview', 'Stale configuration revision', 'Reviewer', 5, false],
  [
    'matching preview returned during recovery',
    'Stale configuration revision',
    'Reviewer',
    5,
    false,
    'recovery',
  ],
  ['different reviewer', 'Stale configuration revision', 'Someone else', 5, true],
  ['previous revision', 'Stale configuration revision', 'Reviewer', 4, true],
  ['unchanged token', 'Stale configuration revision', 'Reviewer', 5, true, 'unchanged token'],
  ['read error', 'Unable to read destination', 'Reviewer', 5, true],
])(
  'rechecks a preview failure against %s',
  async (_case, message, reviewer, revision, blocked, scenario) => {
    const element = controls();
    const { createSavePreview } = await import('./assets/preview-ui.js');
    const field = element('save-reviewer');
    field.value = 'Reviewer';
    let setup = {
      state: 'reviewing',
      loadRevision: 1,
      configurationRevision: 3,
      contentRevision: 4,
      stateRevision: 4,
      analysis: { pendingReviews: 1 },
    };
    const next = {
      ...setup,
      state: 'previewed',
      stateRevision: revision,
      preview: {
        token: scenario === 'unchanged token' ? 'previous' : 'new',
        reviewer,
        configurationRevision: setup.configurationRevision,
        contentRevision: setup.contentRevision,
      },
    };
    const request = vi.fn().mockRejectedValue(Object.assign(new Error(message), { status: 409 }));
    const recover = vi.fn();
    const preview = createSavePreview({
      getSetup: () => setup,
      saveSettings: { editingPassword: false },
      field,
      saveChanges: () => false,
      available: () => true,
      request,
      sync: vi.fn(),
      unconfirmed: () => false,
      recover,
    });
    const observe = () => {
      preview.rebase(setup, next);
      setup = next;
    };
    if (scenario === 'recovery')
      recover.mockImplementation(async (_message, { previewFailure, resolved }) => {
        observe();
        expect(previewFailure).toBe(true);
        expect(resolved()).toBeTruthy();
      });
    await preview.action('preview', {
      reviewedBy: 'Reviewer',
      configurationRevision: setup.configurationRevision - 1,
      contentRevision: setup.contentRevision,
      expectedPreviewToken: 'previous',
    });
    if (scenario !== 'recovery') {
      expect(preview.blocked).toBe(true);
      observe();
    }
    expect(preview.blocked).toBe(blocked);
  }
);

it.each([
  ['Reviewer', 4, false],
  ['Someone else', 4, true],
  ['Reviewer', 3, true],
])('checks a superseding preview for %s at revision %s', async (reviewer, revision, blocked) => {
  const element = controls();
  const { createSavePreview } = await import('./assets/preview-ui.js');
  const field = element('save-reviewer');
  field.value = 'Reviewer';
  let setup = {
    state: 'reviewing',
    loadRevision: 1,
    configurationRevision: 2,
    contentRevision: 3,
    stateRevision: 2,
    analysis: { pendingReviews: 1 },
  };
  const published = {
    ...setup,
    state: 'previewed',
    stateRevision: 3,
    preview: {
      token: 'published',
      reviewer: field.value,
      configurationRevision: setup.configurationRevision,
      contentRevision: setup.contentRevision,
    },
  };
  const current = {
    ...published,
    stateRevision: revision,
    preview: { ...published.preview, token: 'current', reviewer },
  };
  const request = vi.fn().mockResolvedValueOnce(published).mockResolvedValueOnce(current);
  const preview = createSavePreview({
    getSetup: () => setup,
    saveSettings: { editingPassword: false },
    field,
    saveChanges: () => false,
    available: () => true,
    request,
    render: (next) => {
      setup = next;
    },
    sync: vi.fn(),
    unconfirmed: () => false,
  });
  await preview.action('preview', { reviewedBy: field.value });
  expect(preview.blocked).toBe(blocked);
});

it.each([false, true])(
  'recovers a rejected attestation with its original intent after newer interaction: %s',
  async (interrupted) => {
    vi.resetModules();
    const element = controls();
    document.addEventListener = vi.fn();
    const { createSavePreview, initAttestation } = await import('./assets/preview-ui.js');
    const response = Promise.withResolvers();
    const recovered = Promise.withResolvers();
    const setup = {
      configurationRevision: 1,
      contentRevision: 2,
      preview: { reviewContentHash: 'fixture-hash' },
    };
    const getSetup = () => setup;
    const request = vi.fn().mockReturnValue(response.promise);
    const preview = createSavePreview({
      getSetup,
      saveSettings: { editingPassword: false },
      field: element('save-reviewer'),
      saveChanges: () => false,
      available: () => true,
      request,
      sync: vi.fn(),
      recover: (...args) => recovered.resolve(args),
    });
    const attestation = element('attestation');
    attestation.elements = {
      responsibility: { checked: true },
      reviewedBy: { value: 'Reviewer' },
      reviewReason: { value: 'Fixture review' },
    };
    initAttestation(getSetup, preview.action, () => false);
    attestation.dispatchEvent(new Event('submit'));
    expect(request).toHaveBeenCalledWith('attest', 'POST', {
      configurationRevision: 1,
      contentRevision: 2,
      reviewContentHash: 'fixture-hash',
      reviewedBy: 'Reviewer',
      reviewReason: 'Fixture review',
      responsibility: true,
    });
    if (interrupted) {
      const wheel = document.addEventListener.mock.calls.find(([type]) => type === 'wheel');
      wheel?.[1]();
    }
    response.reject(new Error('Fixture attestation rejection'));
    const [message, { intent } = {}] = await recovered.promise;
    expect(message).toBe('Fixture attestation rejection');
    expect(intent?.current()).toBe(!interrupted);
  }
);

it('keeps Save polling passive through a delayed content revision change', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout });
  try {
    const saving = { state: 'saving', contentRevision: 5, activeOperationId: 'fixture-save' };
    const saved = { state: 'saved', contentRevision: 6 };
    const request = vi
      .fn()
      .mockResolvedValueOnce(saving)
      .mockResolvedValueOnce({ state: 'running' })
      .mockResolvedValueOnce(saving)
      .mockResolvedValueOnce({ state: 'running' })
      .mockResolvedValueOnce(saving)
      .mockResolvedValueOnce({ state: 'completed' })
      .mockResolvedValueOnce(saved);
    let setup;
    const render = vi.fn((next) => (setup = next));
    const renderPassive = vi.fn((next) => (setup = next));
    const unavailable = vi.fn();
    const { refresh } = createEvidencePolling(() => setup, request, render, unavailable);

    await refresh(renderPassive);
    await vi.runAllTimersAsync();

    expect(renderPassive.mock.calls).toEqual([[saving], [saving], [saving], [saved]]);
    expect(render).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
    expect(request.mock.calls).toEqual([
      ['setup'],
      ['operations/fixture-save'],
      ['setup'],
      ['operations/fixture-save'],
      ['setup'],
      ['operations/fixture-save'],
      ['setup'],
    ]);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('uses the live source choice for Load guidance after clearing and restoring it', () => {
  const setup = { state: 'setup', readyForInspect: true };
  const options = { busy: false, dirty: 'source' };
  expect(workflowStatus(setup, { ...options, source: '' })).toBe(
    'Choose a source, then load it to prepare its evidence.'
  );
  expect(workflowStatus(setup, { source: 'database' })).toBe('Settings ready. Load the source.');
  expect(workflowStatus({ ...setup, state: 'uncertain' }, { ...options, source: '' })).toContain(
    'Save outcome uncertain'
  );
});
