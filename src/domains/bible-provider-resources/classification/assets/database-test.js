import { changedConnection } from './settings-draft.js';

export function createDraftDatabaseTest(form, request, confirm, updateControls, getSetup) {
  const button = document.getElementById('database-test');
  const databaseFields = document.getElementById('session-database-fields');
  const databasePasswordState = document.getElementById('database-password-state');
  const result = document.getElementById('database-test-result');
  const generations = { source: 0, destination: 0 };
  const messages = { source: '', destination: '' };
  const draftResults = { source: '', destination: '' };
  const activeRole = () => form.elements.databaseRole.value;
  let queued;
  let availability = 'blocked';
  const showResult = () => {
    const role = activeRole();
    const setup = getSetup();
    const connection = setup?.[`${role}DatabaseConnection`];
    const applied =
      connection && !changedConnection(connection, read()) && setup[`${role}DatabaseTest`];
    result.textContent =
      (queued?.role === role && 'Waiting to test the destination connection…') ||
      messages[role] ||
      (applied === 'passed'
        ? 'Applied connection passed.'
        : applied === 'failed'
          ? 'Applied connection failed. Test again for connection details.'
          : '');
    result.dataset.state = result.textContent.includes('connection failed') ? 'error' : '';
  };
  let running = false;

  function syncFields(current) {
    showResult();
    const fields = form.elements;
    const selected = fields.databaseMode.value === 'session';
    databaseFields.hidden = !selected;
    for (const key of ['databaseHost', 'databasePort', 'databaseName', 'databaseUsername'])
      fields[key].required = selected;

    const retained = selected && current?.mode === 'session' && current.passwordRetained;
    const sameConnection =
      retained &&
      fields.databaseHost.value.trim() === current.host &&
      Number(fields.databasePort.value) === current.port &&
      fields.databaseName.value.trim() === current.database &&
      fields.databaseUsername.value.trim() === current.username &&
      fields.databaseTls.value === current.tls;
    const clearing = fields.databaseClearPassword.checked;
    fields.databasePassword.placeholder = sameConnection && !clearing ? '••••••••' : '';
    databasePasswordState.textContent = clearing
      ? 'Applying these settings clears the password.'
      : sameConnection
        ? 'Password retained for this connection. Enter a password to replace it.'
        : retained
          ? 'Re-enter the password for the changed connection.'
          : '';
  }

  function read() {
    const fields = form.elements;
    if (fields.databaseMode.value === 'environment') return { mode: 'environment' };
    return {
      mode: 'session',
      host: fields.databaseHost.value,
      port: Number(fields.databasePort.value),
      database: fields.databaseName.value,
      username: fields.databaseUsername.value,
      password: fields.databaseClearPassword.checked ? '' : fields.databasePassword.value,
      clearPassword: fields.databaseClearPassword.checked,
      tls: fields.databaseTls.value,
    };
  }

  function cancelQueued() {
    if (!queued) return;
    queued.resolve();
    queued = undefined;
    showResult();
  }

  function invalidate(role = activeRole(), acceptedSaveSettings = false) {
    // Our own settings acknowledgement normalizes the displayed values and retains
    // the submitted password server-side. A different destination invalidates the click.
    if (queued?.role === role && !acceptedSaveSettings) cancelQueued();
    generations[role]++;
    messages[role] = '';
    draftResults[role] = '';
    showResult();
  }

  async function run(role) {
    const setup = getSetup();
    const configurationRevision = setup[`${role}Revision`];
    const applied = setup[`${role}DatabaseConnection`];
    if (running) return;
    const databaseConnection = read();
    if (databaseConnection.mode === 'session') {
      const invalid = [...databaseFields.querySelectorAll('input, select')].find(
        (field) => !field.checkValidity()
      );
      if (invalid) {
        invalid.reportValidity();
        return;
      }
    }
    const draft = changedConnection(applied, databaseConnection);
    const label = draft ? 'Draft connection' : 'Applied connection';
    const startedGeneration = generations[role];
    running = true;
    updateControls();
    messages[role] = `Testing ${label.toLowerCase()}…`;
    showResult();
    let test = 'passed';
    let outcome = draft
      ? role === 'source'
        ? `Draft connection passed. ${setup.loadedSource ? 'Reload' : 'Load'} source to use it.`
        : 'Destination connection passed. The preview updates with these settings.'
      : 'Applied connection passed.';
    try {
      await request('database/test', 'POST', {
        configurationRevision,
        ...(draft ? { databaseConnection } : {}),
        role,
      });
    } catch (error) {
      test = 'failed';
      outcome = `${label} failed: ${error.message}`;
    }
    try {
      const confirmed = await confirm(configurationRevision, role);
      if (startedGeneration === generations[role]) {
        messages[role] = confirmed ? outcome : '';
        draftResults[role] = confirmed && draft ? test : '';
        showResult();
        if (!confirmed) return document.getElementById('status');
        if (test === 'failed' && activeRole() === role) return result;
      }
    } finally {
      running = false;
      updateControls();
    }
  }

  function syncAction(state) {
    availability = state;
    if (queued && (state === 'blocked' || activeRole() !== queued.role)) cancelQueued();
    button.disabled = state === 'blocked' || running || Boolean(queued);
    if (queued && state === 'ready') {
      // Finish the render (including role and revision changes) before dispatching.
      const intent = queued;
      queueMicrotask(() => {
        if (intent !== queued || availability !== 'ready') return;
        queued = undefined;
        syncAction('ready');
        showResult();
        intent.resolve(run(intent.role));
      });
    }
  }

  function start() {
    if (availability === 'blocked' || running || queued) return;
    const role = activeRole();
    if (availability === 'ready') return run(role);
    return new Promise((resolve) => {
      queued = { role, resolve };
      button.disabled = true;
      showResult();
    });
  }

  return {
    syncAction,
    start,
    syncFields,
    read,
    draftStatus: (role) => draftResults[role],
    invalidate,
    get running() {
      return running;
    },
  };
}

export async function confirmDatabaseTest(request, revision, role, render, conflict, unavailable) {
  const status = document.getElementById('status');
  try {
    const latest = await request('setup');
    render(latest);
    if (latest[`${role}Revision`] === revision) return true;
    status.textContent =
      conflict() ||
      'Connection settings changed while testing. Review the current settings and test again.';
  } catch {
    status.textContent = 'Session status is unavailable. Reload to check the current connection.';
    unavailable();
  }
  return false;
}
