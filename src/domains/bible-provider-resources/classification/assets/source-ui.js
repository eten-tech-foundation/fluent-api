function sourceScope(setup) {
  if (!setup?.sourceChanged || setup.state !== 'reviewing') return '';
  return JSON.stringify([
    setup.launchId,
    setup.loadRevision,
    setup.configurationRevision,
    setup.contentRevision,
  ]);
}

function renderChoices(form, proposal) {
  form.replaceChildren();
  for (const change of proposal.changes) {
    const details = document.createElement('details');
    const title = document.createElement('summary');
    title.textContent = change.label + (change.conflict ? ' (conflict)' : '');
    const records = document.createElement('pre');
    records.textContent = JSON.stringify(
      {
        original: change.original,
        working: change.working,
        pending: change.pending,
        source: change.source,
      },
      null,
      2
    );
    details.append(title, records);
    const control = document.createElement('select');
    control.name = change.id;
    control.setAttribute('aria-label', change.label);
    control.required = change.conflict;
    const proposed =
      change.proposed === 'working' ? 'Keep session version' : 'Use refreshed source';
    control.add(new Option(change.conflict ? 'Choose a version' : `Proposed: ${proposed}`, ''));
    control.add(new Option('Keep session version', 'working'));
    control.add(
      new Option(
        change.source === null ? 'Accept deletion from source' : 'Use refreshed source',
        'source'
      )
    );
    if (change.pending && change.source)
      control.add(new Option('Use refreshed source and keep pending mark', 'source-with-mark'));
    form.append(details, control);
  }
}

export function createSourceReconciliation({ request, getSetup, refresh, available }) {
  const section = document.getElementById('source-drift');
  const form = document.getElementById('source-resolution');
  const compare = document.getElementById('source-inspect');
  const status = document.getElementById('source-resolution-status');
  let scope = '';
  let pending;
  let accept;

  function sync(setup) {
    const next = sourceScope(setup);
    if (scope !== next) {
      scope = next;
      pending?.control.removeAttribute('aria-busy');
      pending = undefined;
      accept = undefined;
      form.hidden = true;
      form.onsubmit = null;
      status.textContent = '';
    }
    section.hidden = !scope;
    if (!scope) return;
    const blocked = !available();
    compare.disabled = blocked;
    if (accept) accept.disabled = blocked;
  }

  async function run(control, body, settle) {
    const current = sourceScope(getSetup());
    if (
      (control !== compare && control !== accept) ||
      pending ||
      !current ||
      scope !== current ||
      !available()
    )
      return;
    const attempt = { control };
    pending = attempt;
    const owns = () => pending === attempt && sourceScope(getSetup()) === current;
    status.textContent = '';
    control.setAttribute('aria-busy', 'true');
    try {
      const reply = await request('source/reconcile', 'POST', body);
      if (owns()) await settle(reply);
    } catch (error) {
      if (owns()) {
        status.dataset.state = 'error';
        status.textContent = error.message;
      }
    } finally {
      if (pending === attempt) {
        pending = undefined;
        control.removeAttribute('aria-busy');
      }
    }
  }

  compare.addEventListener('click', () =>
    run(compare, {}, (proposal) => {
      renderChoices(form, proposal);
      accept = document.createElement('button');
      accept.textContent = 'Accept reconciliation';
      accept.setAttribute('aria-describedby', status.id);
      form.append(accept);
      form.hidden = false;
      const submit = accept;
      form.onsubmit = (event) => {
        event.preventDefault();
        const choices = Object.fromEntries([...new FormData(form)].filter(([, value]) => value));
        return run(submit, { token: proposal.token, choices }, async () => {
          form.hidden = true;
          await refresh();
        });
      };
    })
  );
  return { sync };
}
