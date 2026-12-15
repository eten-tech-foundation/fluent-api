import { createDownloadAction } from './download-action.js';
import { captureInteraction } from './interaction-intent.js';

const path = document.getElementById('report-path');
const format = document.getElementById('report-format');
const status = document.getElementById('report-target');
const exportButton = document.getElementById('report-write');
const actions = document.getElementById('report-actions');
const exportedFile = document.getElementById('report-exported-file');
const confirmation = document.getElementById('report-confirm');
const confirmationPath = document.getElementById('report-confirm-path');
const view = document.getElementById('report-dialog');
const download = document.getElementById('report-download');
const current = document.getElementById('current-report');
const exportDisclosure = document.getElementById('report-export');
const currentFormat = document.getElementById('current-format');
const currentDownload = document.getElementById('current-download');
const currentDownloadAction = createDownloadAction(
  currentDownload,
  document.getElementById('current-download-status')
);
const exportDownloadAction = createDownloadAction(
  download,
  document.getElementById('report-download-status')
);
let previewKey = '';
let currentViewToken;
let blocked = false;
let generation = 0;
let attempt;
let message = '';
let messageState = '';
let suggestedPath = '';
let pathEdited = false;
let exportedReport;

function reportViewOpen(disclosure) {
  return disclosure.open && !disclosure.closest('[hidden], .stage-hidden');
}

function clearDownloadOnCollapse(disclosure, action) {
  disclosure.addEventListener('toggle', () => {
    if (!disclosure.open) action.clear();
  });
  disclosure.querySelector('summary').addEventListener('click', () => {
    if (disclosure.open) action.clear();
  });
}

export function dismissReportDownloads() {
  currentDownloadAction.clear();
  exportDownloadAction.clear();
}

function suggestPath(directory) {
  if (
    !directory ||
    pathEdited ||
    document.activeElement === path ||
    (!attempt && document.activeElement === exportButton) ||
    (path.value && path.value !== suggestedPath)
  )
    return false;
  const extension = format.value === 'html' ? 'html' : 'md';
  suggestedPath = `${directory.replace(/\/$/, '')}/license-impact.${extension}`;
  if (path.value === suggestedPath) return false;
  path.value = suggestedPath;
  return true;
}

function unavailable() {
  if (blocked) return 'Finish the current operation or resolve pending changes before exporting.';
  if (!previewKey) return 'Create a current preview before exporting a report.';
  if (!path.value.trim()) return 'Enter a report path before exporting.';
  return '';
}

function renderControls() {
  const reason = unavailable();
  exportButton.disabled = Boolean(attempt || reason);
  path.disabled = format.disabled = attempt?.step === 'writing';
  const text =
    attempt?.step === 'checking'
      ? 'Checking report target…'
      : attempt?.step === 'writing'
        ? 'Exporting report…'
        : attempt?.step === 'confirming'
          ? 'Confirm whether to overwrite the existing report.'
          : reason || message;
  const writing = attempt?.step === 'writing';
  const checking = attempt?.step === 'checking';
  exportButton.setAttribute('aria-busy', String(writing || checking));
  status.dataset.state = attempt ? 'busy' : reason ? '' : messageState;
  if (status.textContent !== text) status.textContent = text;
}

function finish(text, pending, state = '') {
  attempt = undefined;
  message = text;
  messageState = state;
  const wasConfirming = confirmation.open;
  if (wasConfirming) confirmation.close();
  renderControls();
  if (exportButton.disabled) return;
  if (wasConfirming) exportButton.focus();
  else if (pending?.restoreFocus && document.activeElement === document.body)
    pending.intent.restore(exportButton);
}

export function invalidateReportSelection() {
  generation++;
  if (attempt?.step === 'confirming') {
    finish('The report selection or preview changed. Choose Export report again.');
  }
}

export function renderReportControls(next, workflowBlocked, viewToken) {
  const nextKey = ['saved', 'previewed'].includes(next.state) ? (next.preview?.token ?? '') : '';
  const nextBlocked = Boolean(workflowBlocked || next.activeOperationId);
  const pathChanged = suggestPath(next.reportDir);
  const changed = nextKey !== previewKey || nextBlocked !== blocked || pathChanged;
  previewKey = nextKey;
  blocked = nextBlocked;
  if (changed) invalidateReportSelection();
  if (currentViewToken !== viewToken) {
    current.open = false;
    currentDownloadAction.clear();
  }
  currentViewToken = viewToken;
  current.hidden = !viewToken;
  current.querySelector('summary').textContent = next.preview?.saved
    ? 'View report from completed Save'
    : 'View report, results and impact';
  renderControls();
}

function isCurrent(pending) {
  return (
    attempt === pending &&
    pending.generation === generation &&
    pending.selection.path === path.value.trim() &&
    pending.selection.format === format.value &&
    !unavailable()
  );
}

export function initReportControls(request, getSetup, recover, token, settingsPending) {
  function changeSelection() {
    message = '';
    invalidateReportSelection();
    renderControls();
  }
  path.addEventListener('input', () => {
    pathEdited = true;
    changeSelection();
  });
  function refreshSuggestionOnDeparture(event) {
    // Moving from the path to Export must keep the target visible at activation.
    if (attempt || event.relatedTarget === path || event.relatedTarget === exportButton) return;
    if (suggestPath(getSetup()?.reportDir)) changeSelection();
  }
  path.addEventListener('blur', refreshSuggestionOnDeparture);
  exportButton.addEventListener('blur', refreshSuggestionOnDeparture);
  format.addEventListener('change', () => {
    suggestPath(getSetup()?.reportDir);
    changeSelection();
  });

  const cancel = () => {
    if (attempt?.step === 'confirming') finish('Export canceled.');
  };
  document.getElementById('report-cancel').addEventListener('click', cancel);
  confirmation.addEventListener('cancel', (event) => {
    event.preventDefault();
    cancel();
  });

  async function write(pending, overwrite) {
    if (settingsPending() || !isCurrent(pending)) {
      if (attempt === pending)
        finish('The report selection or preview changed. Choose Export report again.');
      return;
    }
    pending.step = 'writing';
    if (confirmation.open) pending.intent.restore(confirmation, () => confirmation.close());
    renderControls();
    try {
      const result = await request('report/export', 'POST', {
        planId: pending.plan.id,
        operationId: crypto.randomUUID(),
        agreeToOverwrite: overwrite,
      });
      exportDownloadAction.clear();
      exportedReport = result;
      exportedFile.textContent = `Last export: ${result.format} report · ${result.displayPath}`;
      actions.hidden = false;
      finish(`Exported ${result.format} report.`, pending, 'ready');
    } catch (error) {
      await recover(error.message, { intent: pending.intent });
      finish(`${error.message} Choose Export report to check the target again.`, pending, 'error');
    }
  }

  document.getElementById('report-confirm-write').addEventListener('click', () => {
    if (attempt?.step !== 'confirming') return;
    attempt.intent = captureInteraction();
    void write(attempt, true);
  });
  exportButton.addEventListener('click', async () => {
    if (settingsPending() || exportButton.disabled) return;
    const { configurationRevision, contentRevision } = getSetup();
    const selection = {
      previewToken: getSetup().preview.token,
      configurationRevision,
      contentRevision,
      path: path.value.trim(),
      format: format.value,
    };
    const pending = {
      generation,
      selection,
      step: 'checking',
      intent: captureInteraction(),
      restoreFocus: document.activeElement === exportButton,
    };
    attempt = pending;
    renderControls();
    try {
      const plan = await request('report/inspect', 'POST', selection);
      if (!isCurrent(pending)) {
        finish('The report selection or preview changed. Choose Export report again.');
        return;
      }
      pending.plan = plan;
      if (plan.existed) {
        const opened = pending.intent.restore(exportButton, () => {
          pending.step = 'confirming';
          confirmationPath.textContent = plan.displayPath;
          confirmation.showModal();
          renderControls();
        });
        if (!opened) finish('The report already exists. Choose Export report again to confirm.');
      } else if (
        !pending.intent.current() &&
        (document.activeElement === path || document.activeElement === format)
      ) {
        finish(
          'No report was written. Review the path and format, then choose Export report again.'
        );
      } else await write(pending, false);
    } catch (error) {
      if (!isCurrent(pending)) {
        finish('The report selection or preview changed. Choose Export report again.');
        return;
      }
      await recover(error.message, { intent: pending.intent });
      finish(error.message, pending, 'error');
    }
  });

  document.getElementById('report-close').addEventListener('click', () => view.close());
  function openReport(fields, target) {
    const form = document.createElement('form');
    form.action = './report-view';
    form.method = 'POST';
    form.target = target;
    form.hidden = true;
    for (const [name, value] of Object.entries({ token, ...fields })) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.append(input);
    }
    document.body.append(form);
    form.requestSubmit();
    form.remove();
  }
  const openCurrent = () => {
    if (current.open && !current.hidden)
      openReport({ id: currentViewToken, current: 'true' }, 'current-report-frame');
  };
  current.addEventListener('toggle', openCurrent);
  clearDownloadOnCollapse(current, currentDownloadAction);
  clearDownloadOnCollapse(exportDisclosure, exportDownloadAction);
  document.getElementById('report-open').addEventListener('click', () => {
    if (!exportedReport) return;
    view.showModal();
    openReport({ id: exportedReport.operationId }, 'license-report-frame');
  });
  download.addEventListener('click', () => {
    const report = exportedReport;
    if (!report) return;
    void exportDownloadAction.run({
      load: () => request(`report/${report.operationId}`, 'GET', undefined, 'blob'),
      filename: report.filename,
      current: () => exportedReport === report && reportViewOpen(exportDisclosure),
    });
  });
  currentFormat.addEventListener('change', currentDownloadAction.clear);
  currentDownload.addEventListener('click', () => {
    const viewToken = currentViewToken;
    const type = currentFormat.value;
    void currentDownloadAction.run({
      load: () => request(`current-report/${viewToken}/${type}`, 'GET', undefined, 'blob'),
      filename: `license-impact.${type === 'html' ? 'html' : 'md'}`,
      current: () =>
        viewToken === currentViewToken && type === currentFormat.value && reportViewOpen(current),
    });
  });
}
