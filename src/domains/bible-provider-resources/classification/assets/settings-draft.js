import { createSettingFields } from './settings-fields.js';

const connectionFields = [
  ['databaseHost', 'host', ''],
  ['databasePort', 'port', 5432],
  ['databaseName', 'database', ''],
  ['databaseUsername', 'username', ''],
  ['databaseTls', 'tls', 'verify-full'],
];

const fixedPracticeFields = new Set([
  'source',
  'destination',
  'output',
  'model',
  'samples',
  'force',
  'noCache',
  'cacheDir',
  'reportFormats',
  'reportDir',
  'preserve',
]);

export function syncSettingsFields(form, locked, practice) {
  for (const field of form.elements) {
    const disabled = locked || (practice && fixedPracticeFields.has(field.name));
    if (field.disabled !== disabled) field.disabled = disabled;
  }
}

export function populateConnection(form, connection, keepPassword = false) {
  const fields = form.elements;
  if (fields.databaseMode.value !== connection.mode) fields.databaseMode.value = connection.mode;
  for (const [name, key, fallback] of connectionFields) {
    const value = connection[key] ?? fallback;
    if (String(fields[name].value) !== String(value)) fields[name].value = value;
  }
  if (!keepPassword) fields.databasePassword.value = connection.password ?? '';
  fields.databaseClearPassword.checked = Boolean(connection.clearPassword);
}

export function changedConnection(current, entered) {
  return (
    entered.mode !== current.mode ||
    (entered.mode === 'session' &&
      (entered.password ||
        entered.clearPassword ||
        connectionFields.some(([, key]) => {
          const value = entered[key];
          return (typeof value === 'string' ? value.trim() : value) !== current[key];
        })))
  );
}

export function roleConnectionDrafts(form, draftDatabase, getSetup, onChange) {
  let databaseRole = 'source';
  let submittedLoad;
  let roleDrafts = {};
  let pendingLabels = '';
  const conflicts = new Set();
  const connectionEdits = { source: 0, destination: 0 };
  const populateVisible = (connection, keepPassword = false) => {
    if (!keepPassword) draftDatabase.resetPasswordAcceptance();
    populateConnection(form, connection, keepPassword);
  };
  const deferredConnections = new Map();
  const activeConnection = () => {
    const active = form.elements.databaseMode.ownerDocument?.activeElement;
    return Boolean(
      active && active !== form.elements.databaseRole && active.name?.startsWith('database')
    );
  };
  const connectionKey = (role) => `${role}DatabaseConnection`;
  const appliedConnection = () => getSetup()?.[connectionKey(databaseRole)];
  const usesDatabase = (mode) => ['database', 'both'].includes(mode);
  const connectionDraft = (role) =>
    role === databaseRole ? draftDatabase.read() : roleDrafts[role];
  const connectionEdited = (role, setup) => {
    const draft = connectionDraft(role);
    return draft && changedConnection(setup[connectionKey(role)], draft);
  };
  const fields = createSettingFields(
    form,
    getSetup,
    (role, next) =>
      (role === databaseRole && (activeConnection() || deferredConnections.has(role))) ||
      conflicts.has(role) ||
      connectionEdited(role, next)
  );
  const readDraft = () => ({
    ...fields.read(),
    ...Object.fromEntries(
      ['source', 'destination']
        .filter((role) => connectionEdited(role, getSetup()))
        .map((role) => [connectionKey(role), connectionDraft(role)])
    ),
  });
  const pending = (...stages) => {
    const setup = getSetup();
    if (!setup) return '';
    const changes = (stages.length ? stages : [undefined]).flatMap(fields.changes);
    const selected = { ...setup, ...fields.submission().values };
    const labels = changes.map(({ label }) => label);
    for (const role of ['source', 'destination']) {
      if (stages.length && !stages.includes(role === 'source' ? 'load' : 'save')) continue;
      if (conflicts.has(role)) labels.push(`${role} database connection conflict`);
      else if (
        usesDatabase(selected[role]) &&
        !deferredConnections.has(role) &&
        connectionEdited(role, setup)
      )
        labels.push(`${role} database connection`);
    }
    return labels.join(', ');
  };
  const rememberPending = () => (pendingLabels = pending());
  const checkPending = () => {
    const before = pendingLabels;
    if (rememberPending() !== before) onChange();
  };
  form.elements.databaseRole.addEventListener('change', () => {
    const deferred = deferredConnections.delete(databaseRole);
    if (!deferred) roleDrafts[databaseRole] = draftDatabase.read();
    else delete roleDrafts[databaseRole];
    databaseRole = form.elements.databaseRole.value;
    populateVisible(roleDrafts[databaseRole] ?? appliedConnection());
    draftDatabase.syncFields(appliedConnection());
    checkPending();
  });
  return {
    fields,
    readDraft,
    change(name) {
      fields.change(name);
      if (!name.startsWith('database') || name === 'databaseRole') return;
      connectionEdits[databaseRole]++;
      const deferred = deferredConnections.get(databaseRole);
      if (!deferred) return;
      deferredConnections.delete(databaseRole);
      if (deferred.peer) conflicts.add(databaseRole);
      else if (name !== 'databaseClearPassword' && deferred.clear) {
        form.elements.databaseClearPassword.checked = false;
      }
    },
    depart(inFlight) {
      const setup = getSetup();
      if (!setup) return;
      this.rebase(setup, setup);
      fields.depart((stage) => inFlight[stage]);
      draftDatabase.syncFields(appliedConnection());
    },
    get loadBlocked() {
      return (
        fields.changes('load').some(({ conflict }) => conflict) ||
        fields.composing('load') ||
        fields.waiting('load') ||
        (form.elements.source.value === 'database' &&
          (this.conflicted('source') || this.connectionWaiting('source')))
      );
    },
    pending,
    rememberPending,
    checkPending,
    stageSubmission(stage) {
      const applied = getSetup();
      const { edits, values } = fields.submission(stage);
      const body = { ...fields.applied(), ...values };
      const role = stage === 'load' ? 'source' : 'destination';
      const connection =
        usesDatabase(body[role]) &&
        !deferredConnections.has(role) &&
        !conflicts.has(role) &&
        connectionEdited(role, applied) &&
        connectionDraft(role);
      if (connection) body[connectionKey(role)] = connection;
      const confirmation =
        stage === 'load' ? this.discardConfirmation() : { discardReviewedState: false };
      return {
        stage,
        body: { ...body, configurationRevision: applied.configurationRevision, ...confirmation },
        edits,
        role: connection ? role : null,
        connectionEdit: connectionEdits[role],
        passwordRevision: connection?.password ? draftDatabase.passwordRevision(role) : undefined,
      };
    },
    get loading() {
      return Boolean(submittedLoad);
    },
    submitLoad(id) {
      const { body, ...submission } = this.stageSubmission('load');
      submittedLoad = { ...submission, id, loadRevision: getSetup().loadRevision };
      const source = body.source;
      const reload = Boolean(getSetup().loadedSource);
      if (source === 'database')
        return { source, connection: body.sourceDatabaseConnection, reload };
      return {
        source,
        input: getSetup().practice ? body.input.trim() || 'Bundled example' : body.input,
        reload,
      };
    },
    rejectLoad(id = submittedLoad?.id) {
      if (submittedLoad?.id === id) submittedLoad = undefined;
    },
    appliedConnection,
    discardConfirmation() {
      const setup = getSetup();
      return setup.analysis && form.elements.discardReviewedState.checked
        ? { discardReviewedState: true, expectedContentRevision: setup.contentRevision }
        : { discardReviewedState: false };
    },
    conflicted(role) {
      return conflicts.has(role);
    },
    get conflict() {
      if (!conflicts.size) return '';
      return `The ${[...conflicts].join(' and ')} database connection changed in another tab. Use the current connection before re-entering credentials.`;
    },
    get role() {
      return databaseRole;
    },
    connectionWaiting(role) {
      return Boolean(deferredConnections.get(role)?.peer);
    },
    rebase(prior, next, accepted) {
      for (const role of ['source', 'destination']) {
        const key = connectionKey(role);
        const visible = role === databaseRole;
        const active = visible && activeConnection();
        if (role === accepted?.role || role === accepted?.keepConnection) {
          const keepPassword = next[key].mode === 'session' && next[key].passwordRetained;
          if (
            keepPassword &&
            accepted.passwordRevision !== undefined &&
            accepted.passwordRevision === draftDatabase.passwordRevision(role)
          ) {
            if (visible) draftDatabase.acceptPassword();
            else if (roleDrafts[role]) roleDrafts[role].password = '';
          }
          if (role === accepted.keepConnection || accepted.connectionEdit !== connectionEdits[role])
            continue;
          delete roleDrafts[role];
          deferredConnections.delete(role);
          if (visible) {
            if (active) {
              deferredConnections.set(role, {
                peer: false,
                clear: form.elements.databaseClearPassword.checked,
              });
            } else populateVisible(next[key], keepPassword);
          }
          continue;
        }
        const changed =
          prior[`${role}ConnectionRevision`] !== next[`${role}ConnectionRevision`] ||
          (!accepted?.edits?.has(role) && usesDatabase(prior[role]) !== usesDatabase(next[role]));
        const deferred = deferredConnections.get(role);
        if (!changed && !deferred) continue;
        if (!deferred && connectionEdited(role, prior)) {
          if (changed) conflicts.add(role);
          continue;
        }
        if (active) {
          if (changed) deferredConnections.set(role, { ...deferred, peer: true });
          continue;
        }
        deferredConnections.delete(role);
        delete roleDrafts[role];
        if (visible)
          populateVisible(next[key], !changed && !deferred?.peer && next[key].passwordRetained);
      }
    },
    refresh(prior, next, populate, accepted) {
      if (submittedLoad) {
        const receipt = next.lastSourceLoad;
        if (receipt?.operationId === submittedLoad.id) {
          if (receipt.sourceRevision === next.sourceRevision) accepted = submittedLoad;
          submittedLoad = undefined;
        } else if (
          next.loadRevision > submittedLoad.loadRevision ||
          (next.latestOperation?.operationId === submittedLoad.id &&
            next.latestOperation.state === 'failed')
        ) {
          submittedLoad = undefined;
        }
      }
      for (const role of ['source', 'destination']) {
        const revision = `${role}Revision`;
        if (prior && prior[revision] !== next[revision])
          draftDatabase.invalidate(role, role === 'destination' && accepted?.stage === 'save');
      }
      if (populate) {
        const priorDraft = draftDatabase.read();
        conflicts.clear();
        roleDrafts = {};
        deferredConnections.clear();
        fields.restore(undefined, next);
        populateVisible(next[connectionKey(databaseRole)]);
        form.elements.discardReviewedState.checked = false;
        if (JSON.stringify(priorDraft) !== JSON.stringify(draftDatabase.read()))
          draftDatabase.invalidate();
      } else if (prior) {
        this.rebase(prior, next, accepted);
        fields.refresh(prior, next, accepted?.edits);
      }
    },
    restoreConnection(role) {
      conflicts.delete(role);
      deferredConnections.delete(role);
      delete roleDrafts[role];
      draftDatabase.invalidate(role);
      if (databaseRole === role) populateVisible(getSetup()[connectionKey(role)]);
    },
    restore(stage, applied = getSetup()) {
      fields.restore(stage, applied);
      if (stage === 'save') this.restoreConnection('destination');
      if (stage === 'load') this.restoreConnection('source');
    },
  };
}

export function stageSettingsActions(
  form,
  drafts,
  isBlocked,
  syncDatabaseTest,
  pendingDestination,
  destinationMessage,
  onRestore
) {
  const settingsChangeStatus = document.getElementById('settings-change-status');
  const reload = document.getElementById('reload-source-connection');
  const loadSource = document.getElementById('inspect');
  const discardLabel = document.getElementById('discard-label');
  const hasLoadConflict = () => drafts.fields.changes('load').some(({ conflict }) => conflict);
  reload.addEventListener('click', () => {
    if (reload.hidden || reload.disabled) return;
    if (hasLoadConflict()) {
      drafts.restore('load');
      form.elements.discardReviewedState.checked = false;
    } else drafts.restoreConnection('source');
    onRestore();
  });
  return (next, stage) => {
    const blocked = isBlocked(next);
    reload.disabled = blocked;
    const loadLabel = next.loadedSource ? 'Reload source' : 'Load source';
    loadSource.textContent = loadLabel;
    const mustDiscard = Boolean(next.loadedSource && next.hasUnsavedReview);
    discardLabel.hidden = !mustDiscard;
    form.elements.discardReviewedState.required = mustDiscard;

    const destination =
      stage === 'save' && ['database', 'both'].includes(form.elements.destination.value);
    const canWait = destination && !isBlocked(next, true);
    const unavailable =
      next.practice ||
      next.state === 'uncertain' ||
      drafts.conflicted(drafts.role) ||
      drafts.connectionWaiting(drafts.role) ||
      (stage !== 'load' && !destination) ||
      (blocked && !canWait);
    syncDatabaseTest(
      unavailable ? 'blocked' : canWait && (blocked || pendingDestination()) ? 'waiting' : 'ready'
    );
    const role = stage === 'load' ? 'source' : stage === 'save' ? 'destination' : null;
    const conflicted =
      role && ['database', 'both'].includes(form.elements[role].value) && drafts.conflicted(role);
    const settingsConflicted = stage === 'load' && hasLoadConflict();
    reload.hidden = stage !== 'load' || (!conflicted && !settingsConflicted);
    reload.textContent = settingsConflicted
      ? 'Use current source settings'
      : 'Use current source connection';
    const changes = drafts.pending(stage);
    const reason =
      stage === 'save'
        ? (conflicted && drafts.conflict) || destinationMessage()
        : stage === 'load'
          ? settingsConflicted
            ? 'Source settings changed in another tab. Use the current source settings before loading.'
            : conflicted
              ? 'The source connection changed in another tab. Review its current settings before re-entering credentials.'
              : !form.elements.source.value
                ? 'Choose a source before loading.'
                : ''
          : '';
    const message =
      reason ||
      (changes &&
        {
          load: `${loadLabel} to use these settings. Your current review stays available until the selected source loads.`,
          ai: 'AI settings update the model request estimate automatically.',
          save: `Updating destination settings: ${changes}.`,
        }[stage]) ||
      '';
    if (settingsChangeStatus.textContent !== message) settingsChangeStatus.textContent = message;
    settingsChangeStatus.dataset.state = reason
      ? 'error'
      : stage === 'save' && message
        ? 'busy'
        : '';
  };
}

export function equivalentCliCommand(next) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  return [
    'npm run db:classify:licenses -- --ui=cli',
    ...(next.source ? [`--source=${quote(next.source)}`] : []),
    ...(next.destination ? [`--destination=${quote(next.destination)}`] : []),
    `--input=${quote(next.input)}`,
    `--output=${quote(next.output)}`,
    `--model=${quote(next.model)}`,
    `--sample-count=${next.sampleCount}`,
    `--report-formats=${quote(next.reportFormats)}`,
    ...(next.reportDir ? [`--report-dir=${quote(next.reportDir)}`] : []),
    ...(next.cacheDir ? [`--cache-dir=${quote(next.cacheDir)}`] : []),
    ...(next.noCache ? ['--no-cache'] : []),
    ...(next.force ? ['--force'] : []),
    ...(next.preserveExistingNonUnknowns ? ['--preserve-existing-non-unknowns'] : []),
  ].join(' ');
}

export function bindSettingsEditing(form, drafts, { checkPending, reconcile, sync, submitLoad }) {
  document.getElementById('inspect').addEventListener('click', submitLoad);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submitLoad();
  });
  for (const event of ['compositionstart', 'compositionend'])
    form.addEventListener(event, ({ type, target }) => {
      drafts.fields.composition(target.name, type === 'compositionstart');
      sync();
    });
  form.addEventListener('focusout', ({ target }) => {
    if (!target.name) return;
    queueMicrotask(() => {
      reconcile();
      sync();
    });
  });
  form.addEventListener('change', ({ target }) => {
    checkPending();
    if (target === form.elements.source) sync();
  });
  document.addEventListener('focusin', checkPending);
  document.addEventListener('pointerdown', checkPending, true);
}
