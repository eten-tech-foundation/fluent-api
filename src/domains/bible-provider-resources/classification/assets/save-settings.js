// Commit the destination form after typing settles. A later edit owns its field
// even when its value is identical to an earlier, still unacknowledged edit.
export function createSaveSettings({
  getSetup,
  drafts,
  form,
  request,
  render,
  sync,
  settle,
  available,
}) {
  let timer;
  let running = false;
  let error = '';
  let generation = 0;
  let connectionGeneration = 0;
  let unconfirmedConnection = false;
  const retry = document.getElementById('retry-save-settings');
  const current = document.getElementById('current-save-settings');
  const password = form.elements.databasePassword;
  const editingPassword = () => Boolean(password && document.activeElement === password);
  const canCommit = () => available() && !editingPassword() && !drafts.fields.composing('save');
  password?.addEventListener('blur', () => sync());
  const dirty = () => drafts.pending('save');
  const conflict = () =>
    drafts.fields.changes('save').some(({ conflict }) => conflict) ||
    drafts.conflicted('destination') ||
    unconfirmedConnection;
  function message() {
    if (conflict())
      return 'Destination settings changed in another tab. Review the current destination before continuing.';
    if (error) return error;
    if (
      dirty() &&
      ['json', 'both'].includes(form.elements.destination.value) &&
      !form.elements.output.value.trim()
    )
      return 'Enter the output JSON path.';
    return '';
  }
  function schedule() {
    clearTimeout(timer);
    const changes = dirty();
    const reason = message();
    retry.disabled = current.disabled = running || !available();
    retry.hidden = !error || conflict();
    current.hidden = !conflict();
    if (!running && changes && !reason && canCommit()) timer = setTimeout(commit, 350);
  }
  function change(name) {
    generation++;
    if (name.startsWith('database')) connectionGeneration++;
    error = '';
    schedule();
  }
  async function commit() {
    if (running || !dirty() || message() || !canCommit()) return;
    const invalid = [...form.elements].find(
      (field) =>
        field.name &&
        field.willValidate &&
        !field.closest('[hidden], .stage-hidden') &&
        !field.checkValidity()
    );
    if (invalid) {
      error = `Check ${invalid.labels?.[0]?.firstChild?.textContent.trim() || invalid.name}. ${invalid.validationMessage}`;
      sync();
      return;
    }
    const submission = drafts.stageSubmission('save');
    const started = generation;
    const connectionStarted = connectionGeneration;
    const { configurationRevision, destinationConnectionRevision } = getSetup();
    running = true;
    sync();
    try {
      const next = await request('setup', 'POST', submission.body);
      const keepConnection = connectionGeneration !== connectionStarted ? submission.role : null;
      render(next, {
        ...submission,
        role: keepConnection ? null : submission.role,
        keepConnection,
      });
    } catch (failure) {
      try {
        render(await request('setup'));
        const next = getSetup();
        const rebased =
          failure.status === 409 && next.configurationRevision !== configurationRevision;
        if (generation === started && !rebased)
          error = `Destination settings could not be prepared. ${failure.message}`;
        if (
          submission.role &&
          !failure.requestRejected &&
          next.destinationConnectionRevision !== destinationConnectionRevision
        )
          unconfirmedConnection = true;
      } catch {
        error = 'Session status unavailable. Recheck the destination settings before saving.';
      }
    } finally {
      running = false;
      settle();
      sync();
      schedule();
    }
  }
  retry.addEventListener('click', () => {
    error = '';
    schedule();
    sync();
  });
  current.addEventListener('click', () => {
    if (current.hidden || current.disabled) return;
    drafts.restore('save');
    unconfirmedConnection = false;
    error = '';
    render(getSetup());
  });
  return {
    change,
    schedule,
    message,
    get editingPassword() {
      return editingPassword();
    },
    get running() {
      return running;
    },
  };
}
