import { ruleNonmatchMessage } from './analysis-progress.js';
import { reviewLink } from './review-navigation.js';

function confirmReplacement(kind) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'rerun-confirmation';
    dialog.setAttribute('aria-label', 'Replace this human review?');
    const message = document.createElement('p');
    message.textContent = `Replace this row’s human decision with the prepared ${kind === 'rule' ? 'rule' : 'cached model'} result?`;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Keep human review';
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.textContent = 'Replace this decision';
    const finish = (accepted) => {
      dialog.close();
      dialog.remove();
      resolve(accepted);
    };
    cancel.addEventListener('click', () => finish(false));
    accept.addEventListener('click', () => finish(true));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(false);
    });
    dialog.append(message, cancel, accept);
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}

export function reviewRerunActions(
  item,
  { selectRerun, isBusy, goToAi, getSetup, hasAiSettingsDraft }
) {
  const actions = document.createElement('div');
  actions.className = 'actions';
  const outcome = document.createElement('p');
  outcome.dataset.rerunStatus = '';
  outcome.id = 'review-rerun-status';
  outcome.className = 'action-feedback';
  outcome.setAttribute('role', 'status');
  const open = reviewLink('Go to AI classification', goToAi);
  open.href = '?stage=ai';
  open.dataset.goToAi = '';
  for (const [kind, label] of [
    ['rule', 'Reevaluate this row with rules'],
    ['model', 'Enlist for AI reassessment'],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.rerun = kind;
    button.setAttribute('aria-describedby', outcome.id);
    button.textContent = label;
    button.disabled = isBusy();
    let request;
    button.addEventListener('click', async () => {
      if (isBusy()) return;
      button.dataset.running = 'true';
      button.disabled = true;
      if (kind === 'model') button.textContent = 'Estimating model requests…';
      const pendingMessage =
        kind === 'model'
          ? 'Estimating model requests for this notice…'
          : 'Checking this notice against the rules…';
      outcome.dataset.state = 'busy';
      outcome.textContent = pendingMessage;
      try {
        request ??= {
          operationId: crypto.randomUUID(),
          configurationRevision: item.configurationRevision,
          contentRevision: item.contentRevision,
          estimateRevision: getSetup().estimateRevision,
          id: item.id,
          kind,
        };
        let result = await selectRerun(request);
        const replacement = result.paidEstimate?.replacements.find((row) => row.id === item.id);
        if (replacement && !isBusy()) {
          const accepted = await confirmReplacement(kind);
          request = {
            ...request,
            operationId: crypto.randomUUID(),
            estimateRevision: result.estimateRevision,
            confirmation: replacement.confirmation,
            ...(accepted ? {} : { cancel: true }),
          };
          result = await selectRerun(request);
        }
        const latest = getSetup();
        if (outcome.textContent === pendingMessage) {
          outcome.textContent = '';
          outcome.dataset.state = 'ready';
        }
        if (
          !syncRerunOutcome(actions, item.id, latest, hasAiSettingsDraft()) &&
          latest.estimateRevision === result.estimateRevision
        )
          outcome.textContent = reassessmentStatus(request, result.paidEstimate);
        request = undefined;
      } catch (error) {
        if (error.requestRejected) request = undefined;
        outcome.dataset.state = 'error';
        outcome.textContent = error.message;
      } finally {
        button.textContent = label;
        delete button.dataset.running;
        button.disabled = isBusy();
      }
    });
    actions.append(button);
  }
  actions.append(open, outcome);
  syncRerunOutcome(actions, item.id, getSetup(), hasAiSettingsDraft());
  return actions;
}

export function reassessmentUnavailable(setup, busy) {
  return (
    busy ||
    setup?.sourceDraftPending ||
    Boolean(setup?.activeOperationId) ||
    !['inspected', 'reviewing', 'previewed', 'saved'].includes(setup?.state)
  );
}

export function syncRerunButtons(detail, unavailable) {
  for (const button of detail.querySelectorAll('[data-rerun]'))
    button.disabled = unavailable || button.dataset.running === 'true';
}

export function syncRerunOutcome(detail, id, setup, aiSettingsPending) {
  const label = detail.querySelector('[data-rerun-status]');
  if (!label) return;
  const estimate = setup.paidEstimate;
  const selected = !setup.sourceDraftPending && setup.selectedModelId === id;
  const operation = setup.selectedPaid?.selectedModel?.id === id && setup.selectedPaid;
  const offer = selected && estimate?.selection?.id === id;
  const canceled = setup.canceledModelId === id;
  const requests = offer ? estimate.expectedUncachedRequests : 0;
  const open = detail.querySelector('[data-go-to-ai]');
  open.hidden =
    !(requests || (selected && aiSettingsPending)) ||
    canceled ||
    Boolean(operation && operation.state !== 'failed');
  const parts = [];
  if (operation) {
    const { attempts } = operation.progress;
    const result = operation.selectedModel;
    if (operation.state === 'succeeded')
      parts.push(
        `Reassessment complete. Decision: ${result.decision}. ${result.freshSamples} fresh samples, ${result.reusedSamples} reused. ${attempts} model attempts.`
      );
    else if (operation.state === 'failed')
      parts.push(`${operation.error} Decision kept. ${attempts} model attempts started.`);
    else parts.push(`Running the selected reassessment. ${attempts} model attempts started.`);
  }
  if (canceled && !operation)
    parts.push(
      setup.reassessmentSourceChange
        ? 'The source changed and closed this reassessment.'
        : 'Canceled the reassessment. Your decision was kept.'
    );
  if (!open.hidden && aiSettingsPending) {
    parts.push(
      'AI settings have pending changes. Go to AI classification to check the settings and update this notice’s model request estimate.'
    );
  } else if (!open.hidden) {
    const count = `This notice needs ${requests} fresh model request${requests === 1 ? '' : 's'}.`;
    parts.push(
      operation
        ? `${count} Go to AI classification to retry.`
        : `AI reassessment is set up. ${count} Preparing it sent 0 model requests. Go to AI classification to run it.`
    );
  } else if (offer && !canceled && !operation) {
    parts.push(reassessmentStatus(estimate.selection, estimate));
  }
  if (parts.length) {
    const message = parts.join(' ');
    if (label.textContent !== message) label.textContent = message;
    label.dataset.state =
      operation?.state === 'failed'
        ? 'error'
        : operation?.state === 'running' || aiSettingsPending
          ? 'busy'
          : 'ready';
    label.dataset.scoped = 'true';
  } else if (label.dataset.scoped) {
    label.textContent = '';
    delete label.dataset.scoped;
  }
  return parts.length > 0;
}

export function reassessmentStatus(request, estimate) {
  if (request.cancel) return 'Selection closed. The current decision was kept.';
  const ready =
    request.kind === 'model'
      ? 'Model request estimate ready. Preparing it sent 0 model requests. '
      : '';
  if (estimate?.replacements.length) return `${ready}Confirm replacement of this human decision.`;
  const requests = estimate?.expectedUncachedRequests;
  if (requests)
    return `${ready}This notice needs ${requests} fresh model request${requests === 1 ? '' : 's'}. Review the model request estimate before running paid classification.`;
  return `${ready}${ruleNonmatchMessage(estimate) || 'Free reassessment complete.'}`;
}
