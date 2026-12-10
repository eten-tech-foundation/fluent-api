import { afterEach, expect, it, vi } from 'vitest';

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

it('keeps an acknowledged password editable without treating it as an unsaved draft', () => {
  const { action, fields } = connectionTest();
  const password = fields.databasePassword;
  password.value = 'applied-fixture-password';
  document.activeElement = password;
  expect(action.keepAcceptedPassword()).toBe(true);
  expect(password.value).toBe('applied-fixture-password');
  expect(action.read().password).toBe('');

  password.dispatchEvent(new Event('blur'));
  expect(password.value).toBe('');
  password.value = 'new-fixture-password';
  expect(action.keepAcceptedPassword()).toBe(true);
  password.value += '!';
  password.dispatchEvent(new Event('input'));
  password.dispatchEvent(new Event('blur'));
  expect(action.read().password).toBe('new-fixture-password!');
});

it('queues one test across a local settings acknowledgement and tests the acknowledged revision', async () => {
  const { action, request, setup, result, button } = connectionTest();
  action.syncAction('waiting');
  expect(button.disabled).toBe(false);
  const click = action.start();
  action.start();
  expect(button.disabled).toBe(true);
  expect(result.textContent).toContain('Waiting to test');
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
