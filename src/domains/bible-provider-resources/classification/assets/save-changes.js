import { closeOnBackdropClick, node } from './review-evidence.js';
import { recordView } from './save-change-diff.js';

const dialog = document.getElementById('changes-drawer');
const button = document.getElementById('view-changes');
const refreshButton = document.getElementById('refresh-changes');
const refreshStatus = document.getElementById('refresh-changes-status');
const heading = document.getElementById('changes-heading');
const download = document.getElementById('changes-download');
const status = document.getElementById('changes-status');
const records = document.getElementById('changes-records');
let token;
let receipt;
let comparison;
let refreshing = false;
export const refreshingChanges = () => refreshing;
let snapshot;
let generation = 0;

function destinationView(destination) {
  const section = node('section', '');
  section.append(node('h3', `${destination.kind} · ${destination.target}`));
  if (destination.kind === 'Database')
    section.append(
      node(
        'p',
        'Policy columns are shown below. PostgreSQL sets the creation and update timestamps at write time.'
      )
    );
  const changed = destination.records.filter(
    (row) => !['Preserve', 'Unchanged'].includes(row.operation)
  );
  if (destination.kind === 'Database') {
    const counts = { Insert: 0, Update: 0, Preserve: 0, Unchanged: 0 };
    for (const row of destination.records) counts[row.operation]++;
    section.append(
      node(
        'p',
        `${counts.Insert} inserted, ${counts.Update} updated, ${counts.Preserve} preserved, ${counts.Unchanged} unchanged.`
      )
    );
  }
  section.append(node('p', `${changed.length} changed records.`), ...changed.map(recordView));
  const retained = destination.records.filter((row) =>
    ['Preserve', 'Unchanged'].includes(row.operation)
  );
  if (retained.length) {
    const details = node('details', '');
    details.append(node('summary', `Preserved and unchanged records (${retained.length})`));
    details.addEventListener('toggle', () => {
      if (details.open && details.childElementCount === 1)
        details.append(...retained.map(recordView));
    });
    section.append(details);
  }
  return section;
}

export function dismissSaveChanges() {
  if (dialog.open) dialog.close();
  snapshot = undefined;
  status.textContent = '';
  download.disabled = true;
  records.replaceChildren();
}

const currentView = (started) => dialog.open && started === generation;

export function syncSaveChanges(viewToken, conflicts, operationId, mayRefresh) {
  const key = conflicts ? undefined : viewToken;
  if (token !== key || receipt !== operationId) {
    generation++;
    comparison = undefined;
    refreshStatus.textContent = '';
    dismissSaveChanges();
  }
  token = key;
  receipt = operationId;
  heading.textContent = receipt && !comparison ? 'Changes from last save' : 'Preview changes';
  button.disabled = !key || refreshing || Boolean(comparison?.conflicts);
  refreshButton.disabled = !viewToken || !mayRefresh || refreshing;
}

export function initSaveChanges(request, preview, sync, refreshSession) {
  function stale(message) {
    preview.invalidate(message);
    void refreshSession();
  }
  document.getElementById('changes-close').addEventListener('click', () => dialog.close());
  closeOnBackdropClick(dialog);
  async function confirmReceipt(expected, operationId) {
    const current = await request('setup');
    const outcome = current.saveOutcome;
    if (
      !current.preview?.saved ||
      current.preview.token !== expected ||
      current.sourceChanged ||
      current.activeOperationId ||
      outcome?.operationId !== operationId ||
      outcome.state !== 'succeeded' ||
      outcome.configurationRevision !== current.configurationRevision
    ) {
      throw Object.assign(new Error('The Save preview changed. Check the current destination.'), {
        status: 409,
      });
    }
  }
  async function currentChanges(expected, started) {
    const operationId = receipt;
    const displayed = comparison ?? (await request(`changes/${expected}`));
    if (operationId && currentView(started)) await confirmReceipt(expected, operationId);
    return displayed;
  }
  refreshButton.addEventListener('click', async () => {
    if (refreshButton.disabled) return;
    if (!receipt) return preview.schedule(true);
    const expected = token;
    const operationId = receipt;
    const started = ++generation;
    let recheck = false;
    refreshing = true;
    refreshStatus.textContent = 'Refreshing changes…';
    sync();
    try {
      const result = await request(`changes/${expected}/refresh`, 'POST', { operationId });
      await confirmReceipt(expected, operationId);
      if (generation !== started || result.previewToken !== expected) return;
      comparison = result;
      refreshStatus.textContent = result.conflicts?.length
        ? `Destination conflicts: ${result.conflicts.join('; ')}`
        : 'Changes refreshed. View changes to inspect the current comparison.';
    } catch (error) {
      if (generation === started) {
        // Retain the historical receipt and identify it explicitly after a failed comparison.
        comparison = undefined;
        recheck = true;
        refreshStatus.textContent = `Could not refresh changes. ${error.message} View changes shows the last save.`;
      }
    } finally {
      refreshing = false;
      sync();
      if (recheck) void refreshSession();
    }
  });
  button.addEventListener('click', async () => {
    if (button.disabled || !token) return;
    const started = ++generation;
    const expected = token;
    snapshot = undefined;
    download.disabled = true;
    status.textContent = 'Loading destination changes…';
    records.replaceChildren();
    dialog.showModal();
    try {
      const response = await currentChanges(expected, started);
      if (!currentView(started) || response.previewToken !== token) return;
      snapshot = response;
      records.replaceChildren(...response.destinations.map(destinationView));
      status.textContent = response.reviewer
        ? `${receipt ? 'Saved' : 'Pending'} decisions reviewed by ${response.reviewer}.`
        : '';
      download.disabled = false;
    } catch (error) {
      if (currentView(started)) {
        status.textContent = error.message;
        if (error.status === 409) stale(error.message);
      }
    }
  });
  download.addEventListener('click', async () => {
    if (!snapshot || token !== snapshot.previewToken || download.disabled) return;
    const started = generation;
    const expected = token;
    download.disabled = true;
    try {
      const current = await currentChanges(expected, started);
      if (!currentView(started) || current.previewToken !== token) return;
      const url = URL.createObjectURL(
        new Blob([`${JSON.stringify(current, null, 2)}\n`], { type: 'application/json' })
      );
      const link = node('a', '');
      link.href = url;
      link.download = 'license-destination-changes.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (error) {
      if (currentView(started)) {
        snapshot = undefined;
        records.replaceChildren();
        status.textContent = error.message;
        if (error.status === 409) stale(error.message);
      }
    } finally {
      if (currentView(started)) download.disabled = !snapshot;
    }
  });
}
