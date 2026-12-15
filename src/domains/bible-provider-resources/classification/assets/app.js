import {
  createAnalysisProgress,
  createEvidencePolling,
  evidenceActions,
  inspectionSummary,
  trackOperationFocus,
  watchSession,
  workflowStatus,
} from './analysis-progress.js';
import { confirmDatabaseTest, createDraftDatabaseTest } from './database-test.js';
import { createEstimateRefresh, olderSetup } from './estimate-refresh.js';
import { createStageNavigation, renderSetupContext, trackActionFocus } from './guide.js';
import { createPaidControls } from './paid-controls.js';
import {
  createSavePreview,
  initAttestation,
  renderExactPreview as updateExactPreview,
  syncPracticeDraftControls as updatePracticeDraftControls,
} from './preview-ui.js';
import { initReportControls, invalidateReportSelection } from './report-controls.js';
import { openWorkbenchSession, requestWorkbenchLauncher } from './review-address.js';
import { reassessmentStatus } from './review-rerun.js';
import {
  hasUnsavedReviewDraft,
  initReview,
  pushStage,
  setReviewBusy,
  updateReview,
} from './review.js';
import { initSaveChanges, refreshingChanges } from './save-changes.js';
import { createSaveSettings } from './save-settings.js';
import {
  initSave,
  renderSave,
  saveStatusUnconfirmed,
  saveSubmitting,
  withTabSaveOutcome,
} from './save.js';
import {
  roleConnectionDrafts,
  stageSettingsActions,
  syncSettingsFields,
} from './settings-draft.js';

const token = openWorkbenchSession();
const status = document.getElementById('status');
const form = document.getElementById('setup');
const inspect = document.getElementById('inspect');
const paid = document.getElementById('paid');
const stop = document.getElementById('stop');
const inspection = document.getElementById('inspection');
const databaseTest = document.getElementById('database-test');
const databaseSettings = document.getElementById('database-settings');
let setup;
let dirty = '';
let saveSettings;
let savePreview;
let practiceBusy = false;
let estimateRefresh;
let sessionUnconfirmed = false;

const getSetup = () => setup;
const fetchApi = (path, options) => fetch(`./api/${path}`, options);
const observer = watchSession(
  fetchApi,
  token,
  (next) => render(next, false, undefined, true),
  mayObserve
);
const { request } = observer;
const saveReviewer = document.getElementById('save-reviewer');
const draftDatabase = createDraftDatabaseTest(
  form,
  request,
  confirmTestRevision,
  updateDraftControls,
  getSetup
);

const analysisProgress = createAnalysisProgress(getSetup, render, () => sessionUnconfirmed);
function mayObserve() {
  return (
    setup &&
    !settingsRequestActive(null) &&
    !savePreview.busy &&
    !practiceBusy &&
    !sessionUnconfirmed &&
    !saveStatusUnconfirmed() &&
    !analysisProgress.starting
  );
}
const drafts = roleConnectionDrafts(form, draftDatabase, getSetup, checkPendingSettings);
const { appliedConnection, pending } = drafts;
const loadChanges = () => pending('load');
const evidenceChanges = () => pending('ai');
const saveChanges = () => pending('save');

function settingsRequestActive(
  next = setup,
  estimateBusy = estimateRefresh.running,
  comparing = refreshingChanges()
) {
  return (
    estimateBusy ||
    comparing ||
    saveSettings.running ||
    draftDatabase.running ||
    next?.testingDatabase
  );
}

function workbenchBusy(next, waitForPreview = false) {
  return (
    (savePreview.busy && !(waitForPreview && savePreview.pending)) ||
    saveSubmitting() ||
    practiceBusy ||
    Boolean(analysisProgress.starting) ||
    sessionUnconfirmed ||
    saveStatusUnconfirmed() ||
    Boolean(next.activeOperationId) ||
    ['inspecting', 'analyzing', 'previewing', 'saving', 'exporting', 'reconfiguring'].includes(
      next.state
    )
  );
}

const syncRoleActions = stageSettingsActions(
  form,
  drafts,
  (next, waitForPreparation) =>
    workbenchBusy(next, waitForPreparation) ||
    estimateRefresh.running ||
    draftDatabase.running ||
    next.testingDatabase ||
    (!waitForPreparation && (saveSettings.running || refreshingChanges())),
  draftDatabase.syncAction,
  () => saveChanges() && !saveSettings.message() && !hasUnsavedReviewDraft(),
  () => {
    draftDatabase.syncFields(appliedConnection());
    checkPendingSettings();
    render(setup);
  }
);
const stages = createStageNavigation(form, {
  getSetup,
  pushStage,
  draftStatus: draftDatabase.draftStatus,
  onVisit: observer.refresh,
  syncRoleActions,
  onStage: visitStage,
  hasAiDraft: () => Boolean(pending('ai')) || estimateRefresh.blocked,
});
const paidControls = createPaidControls(getSetup, syncSettingsActions, start, cancelRerun);
estimateRefresh = createEstimateRefresh({
  getSetup,
  read: drafts.readDraft,
  restoreAi: (next) => drafts.restore('ai', next),
  dirty: evidenceChanges,
  request,
  render: (next) => render(next, false, undefined, true),
  available: () => !workbenchBusy(setup) && !settingsRequestActive() && !hasUnsavedReviewDraft(),
  reviewDetail: document.getElementById('review-detail'),
  sync: syncSessionControls,
});
saveSettings = createSaveSettings({
  getSetup,
  drafts,
  form,
  request,
  render: (next, accepted) => render(next, false, accepted, true),
  sync: syncSessionControls,
  available: () =>
    stages.current === 'save' &&
    !setup.practice &&
    !workbenchBusy(setup) &&
    !settingsRequestActive() &&
    !hasUnsavedReviewDraft() &&
    setup.state !== 'uncertain',
});
function syncSettingsActions(next) {
  const busy = workbenchBusy(next);
  syncSettingsFields(
    form,
    saveSubmitting() ||
      next.state === 'saving' ||
      (busy && !savePreview.pending && (!observer.observingOperation || drafts.loading)),
    next.practice
  );
  const blocked = busy || settingsRequestActive(next);
  syncRoleActions(next, stages.current);
  const actions = evidenceActions(
    next,
    blocked,
    { load: loadChanges(), analysis: evidenceChanges(), source: form.elements.source.value },
    hasUnsavedReviewDraft()
  );
  paidControls.update(next, actions.analyze && !estimateRefresh.blocked, estimateRefresh.message());
  inspect.disabled =
    !actions.inspect || (form.elements.source.value === 'database' && drafts.conflicted('source'));
  inspection.hidden = !next.inspected;
  inspection.textContent = inspectionSummary(next, evidenceChanges());
}

function syncSessionControls() {
  syncSettingsActions(setup);
  syncReviewAvailability(setup);
  stages.update(setup);
}
const captureFocus = trackActionFocus();
const operationFocus = trackOperationFocus(captureFocus, status);

const previewFlags = () => ({
  dirty: saveChanges(),
  practiceBusy: practiceBusy || savePreview.busy,
  sessionUnconfirmed,
  readiness: savePreview.reason(setup),
  settingsBusy: settingsRequestActive(),
  savedViewBusy:
    savePreview.blocked ||
    saveSubmitting() ||
    analysisProgress.starting ||
    settingsRequestActive(setup, estimateRefresh.changingSettingsOrSelection, false),
});
savePreview = createSavePreview({
  getSetup,
  form,
  field: saveReviewer,
  saveSettings,
  saveChanges,
  request,
  render: (next) => render(next, false, undefined, true),
  sync: syncSessionControls,
  available: () => stages.current === 'save' && !workbenchBusy(setup) && !settingsRequestActive(),
  unconfirmed: () => sessionUnconfirmed,
  testing: () => draftDatabase.running,
  estimating: () => estimateRefresh.running,
  recover: recoverActionFailure,
});
initSaveChanges(request, savePreview, syncSessionControls, observer.refresh);
function visitStage(stage) {
  saveSettings.schedule();
  savePreview.schedule(true);
  estimateRefresh.schedule();
  if (stage === 'save' && setup?.analysis?.pendingReviews && !saveReviewer.value.trim())
    saveReviewer.focus();
}
const renderExactPreview = (next) => updateExactPreview(next, previewFlags());
const syncPracticeDraftControls = () => updatePracticeDraftControls(setup, previewFlags());

function syncReviewAvailability(next) {
  saveSettings.schedule();
  savePreview.schedule();
  renderExactPreview(next);
  renderSave(next);
  syncPracticeDraftControls();
  setReviewBusy(
    workbenchBusy(next) || practiceBusy || settingsRequestActive(next),
    Boolean(evidenceChanges()) || estimateRefresh.edited
  );
}

function checkPendingSettings() {
  const changes = pending();
  if (changes !== dirty) {
    dirty = changes;
    syncSessionControls();
  }
  return Boolean(changes);
}

initReview(
  request,
  (body) => request('review/draft', 'POST', body),
  () => {
    if (!setup) return;
    estimateRefresh.schedule();
    syncSessionControls();
  },
  (body) => estimateRefresh.select(body),
  { refresh: (next) => render(next, false, undefined, true), getSetup },
  () => stages.navigate('ai')
);
async function cancelRerun(body) {
  await estimateRefresh.select(body);
  if (stages.current === 'ai') status.textContent = reassessmentStatus(body);
}
function render(raw, populate = false, accepted, passive = false) {
  if (olderSetup(setup, raw)) return;
  observer.remember(raw);
  const next = withTabSaveOutcome(raw, setup);
  savePreview.rebase(setup, next);
  sessionUnconfirmed = false;
  if (setup?.loadRevision !== next.loadRevision || setup?.contentRevision !== next.contentRevision)
    form.elements.discardReviewedState.checked = false;
  drafts.refresh(setup, next, populate, accepted, estimateRefresh.rebase(next));
  setup = next;
  if (!passive || !hasUnsavedReviewDraft()) updateReview(next, !passive);
  draftDatabase.syncFields(appliedConnection());
  form.hidden = false;
  renderSetupContext(form, next, drafts.readDraft());
  dirty = pending();
  const busy = workbenchBusy(next);
  syncSettingsActions(next);
  databaseTest.hidden = next.practice;
  if (next.practice) {
    document.getElementById('database-settings').hidden = true;
    form.elements.input.required = false;
    form.elements.input.placeholder = 'Bundled example or an absolute saved JSON path';
  }
  stop.hidden = next.state !== 'analyzing';
  stop.disabled =
    next.state !== 'analyzing' || Boolean(next.latestOperation?.progress?.stopRequested);
  analysisProgress.update(next);
  status.dataset.state = busy
    ? 'busy'
    : next.latestOperation?.state === 'failed' || next.state === 'uncertain'
      ? 'error'
      : 'ready';
  status.textContent = workflowStatus(next, { busy, dirty, starting: analysisProgress.starting });
  const practiceReview = document.getElementById('practice-review');
  practiceReview.hidden = !next.practice || !next.analysis;
  syncReviewAvailability(next);
  stages.update(next);
  savePreview.schedule();
  estimateRefresh.schedule();
  if (!analysisProgress.starting) operationFocus.observe(next.latestOperation);
}
const { refresh, pollEvidence } = createEvidencePolling(getSetup, request, render, () => {
  sessionUnconfirmed = true;
  stop.disabled = true;
  const message = 'Operation status is unavailable. Reload to check the result.';
  analysisProgress.update(setup, message);
  status.dataset.state = 'error';
  status.textContent = message;
  operationFocus.fail();
  syncSessionControls();
});
form.addEventListener('input', (event) => {
  if (
    stages.current === 'save' &&
    (event.target.closest('label')?.dataset.stage === 'save' ||
      databaseSettings.contains(event.target))
  ) {
    savePreview.change();
    saveSettings.change(event.target.name);
  }
  if (event.target.closest('label')?.dataset.stage === 'ai') {
    paidControls.resetConsent();
    estimateRefresh.change(event.target.name);
  }
  draftDatabase.syncFields(appliedConnection());
  if (databaseSettings.contains(event.target) || event.target === form.elements.destination) {
    draftDatabase.invalidate();
    stages.update(setup);
  }
  if (stages.current === 'load' && event.target !== form.elements.discardReviewedState) {
    drafts.rejectLoad();
    form.elements.discardReviewedState.checked = false;
  }
  checkPendingSettings();
  if (stages.current === 'save') syncSessionControls();
  renderSetupContext(form, setup, drafts.readDraft());
});
form.addEventListener('change', (event) => {
  checkPendingSettings();
  if (event.target === form.elements.source) syncSettingsActions(setup);
});
document.addEventListener('focusin', checkPendingSettings);
document.addEventListener('pointerdown', checkPendingSettings, true);
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (stages.current === 'load') return start('inspect');
});
function confirmTestRevision(revision, role) {
  return confirmDatabaseTest(
    request,
    revision,
    role,
    render,
    () => drafts.conflict,
    () => {
      sessionUnconfirmed = true;
    }
  );
}

function updateDraftControls() {
  syncSessionControls();
  if (setup.testingDatabase && !draftDatabase.running && !sessionUnconfirmed)
    window.setTimeout(refresh, 800);
}

databaseTest.addEventListener('click', async () => {
  const focusError = captureFocus();
  focusError(await draftDatabase.start());
});
async function start(kind, paidBody) {
  if (hasUnsavedReviewDraft() || (kind === 'inspect' ? inspect.disabled : paid.disabled)) return;
  if (
    !setup ||
    workbenchBusy(setup) ||
    settingsRequestActive() ||
    (kind === 'inspect' ? !stages.validate() : evidenceChanges())
  )
    return;
  const body = paidBody ?? {
    operationId: crypto.randomUUID(),
    configurationRevision: setup.configurationRevision,
    ...drafts.discardConfirmation(),
  };
  if (kind === 'inspect') body.sourceSettings = drafts.submitLoad(body.operationId);
  operationFocus.start(body.operationId);
  const begin = async () => {
    await request(kind, 'POST', body);
    await refresh();
  };
  try {
    await analysisProgress.start(kind, begin, pollEvidence);
  } catch (error) {
    if (sessionUnconfirmed) return;
    if (kind === 'inspect' && error.requestRejected) drafts.rejectLoad(body.operationId);
    status.dataset.state = 'error';
    status.textContent = error.message;
    operationFocus.fail();
    if (kind !== 'inspect') analysisProgress.update(setup, error.message);
    if (kind === 'paid' && error.requestRejected) paidControls.resetReceipt();
  }
}
inspect.addEventListener('click', () => start('inspect'));
stop.addEventListener('click', async () => {
  if (stop.disabled || sessionUnconfirmed) return;
  const focusError = captureFocus();
  try {
    await request('stop', 'POST');
    stop.disabled = true;
    status.textContent = 'Stop requested after the current key.';
  } catch (error) {
    status.dataset.state = 'error';
    status.textContent = error.message;
    focusError(status);
  }
});
async function recoverActionFailure(message, previewFailure = false) {
  try {
    render(await request('setup'));
    status.textContent = `${message} ${setup.state === 'configuring' ? 'Inspect inputs again.' : 'Check the current session before retrying.'}`;
  } catch {
    sessionUnconfirmed = true;
    if (setup) {
      syncSettingsActions(setup);
      renderExactPreview(setup);
      syncPracticeDraftControls();
      setReviewBusy(true);
      stages.update(setup);
    }
    status.textContent = `${message} Session status unavailable; inspect actual targets and reload before retrying.`;
  }
  status.dataset.state = 'error';
  if (previewFailure && stages.current === 'save' && setup && !setup.preview) {
    document.getElementById(
      setup.practice ? 'practice-preview-result' : 'preview-result'
    ).textContent = `Preview failed: ${message} Check the settings, then return to Save to retry.`;
  }
  if (previewFailure) syncSessionControls();
  else status.focus();
}
initSave({
  request,
  getSetup,
  refresh,
  recover: recoverActionFailure,
  hasDraft: hasUnsavedReviewDraft,
  readiness: savePreview.reason,
  canReconcileSource: () =>
    setup.sourceChanged &&
    setup.state === 'reviewing' &&
    !workbenchBusy(setup) &&
    !settingsRequestActive() &&
    !hasUnsavedReviewDraft(),
  sync: syncSessionControls,
  isBlocked: () =>
    savePreview.blocked ||
    savePreview.busy ||
    sessionUnconfirmed ||
    practiceBusy ||
    Boolean(saveChanges()) ||
    settingsRequestActive(),
  setPracticeBusy: (value) => {
    practiceBusy = value;
    if (value) invalidateReportSelection();
    if (setup) {
      syncReviewAvailability(setup);
      stages.update(setup);
    }
  },
});
initAttestation(
  getSetup,
  savePreview.action,
  () => saveChanges() || sessionUnconfirmed || saveStatusUnconfirmed()
);
initReportControls(request, getSetup, recoverActionFailure, token, saveChanges);
if (!token) {
  status.textContent = requestWorkbenchLauncher();
} else {
  try {
    render(await request('setup'), true);
    if (setup.activeOperationId || setup.testingDatabase) await pollEvidence();
  } catch (error) {
    status.dataset.state = 'error';
    status.textContent = error.status === 403 ? requestWorkbenchLauncher() : error.message;
  }
}
