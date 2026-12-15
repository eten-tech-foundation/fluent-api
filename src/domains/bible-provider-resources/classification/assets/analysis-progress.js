export function trackOperationFocus(captureFocus, status) {
  let operation;
  function finish(failed) {
    if (failed) operation?.focusError(status);
    operation = undefined;
  }
  return {
    start(id) {
      operation = { id, focusError: captureFocus() };
    },
    observe(latest) {
      if (operation && latest?.operationId === operation.id && latest.state !== 'running')
        finish(latest.state === 'failed');
    },
    fail() {
      finish(true);
    },
  };
}

function loadingSource(next, starting) {
  const operation = next.latestOperation;
  return (
    starting === 'inspect' ||
    next.state === 'inspecting' ||
    (Boolean(next.activeOperationId) &&
      operation?.operationId === next.activeOperationId &&
      operation.kind === 'inspect' &&
      operation.state === 'running')
  );
}

export function createAnalysisProgress(getSetup, render, isUnconfirmed) {
  const actions = document.getElementById('analysis-actions');
  const spinner = document.querySelector('.analysis-spinner');
  const label = document.getElementById('analysis-progress-text');
  let starting = null;

  function update(next, error) {
    const running = next.state === 'analyzing';
    const loading = loadingSource(next, starting);
    const busy = !isUnconfirmed() && (loading || Boolean(starting) || running);
    const operation = next.latestOperation;
    const progress = operation?.kind === 'paid' && operation.progress;
    let text = error ?? '';
    if (!text && loading) {
      text = 'Loading source and preparing free evidence…';
    } else if (!text && starting === 'paid' && operation?.state !== 'running') {
      text = 'Starting paid classification…';
    } else if (!text && progress) {
      const status =
        operation.state === 'failed'
          ? operation.error
          : operation.state === 'succeeded'
            ? 'Paid batch applied.'
            : progress.stopRequested
              ? 'Stop requested. Waiting for in-flight requests…'
              : 'Running paid classification…';
      text = `${status} ${progress.completedRows} of ${progress.totalRows} rows classified. ${progress.attempts} model attempts started.`;
    } else if (!text && busy) {
      text = running ? 'Preparing free review evidence…' : 'Starting free preparation…';
    } else if (!text && operation?.kind === 'analysis' && operation.state === 'failed') {
      text = operation.error;
    }
    actions.setAttribute('aria-busy', String(busy));
    spinner.hidden = !busy;
    if (text !== label.textContent) label.textContent = text;
  }
  return {
    get starting() {
      return starting;
    },
    update,
    async start(kind, begin, recover) {
      starting = kind;
      render(getSetup());
      try {
        await begin();
      } catch (error) {
        await recover();
        throw error;
      } finally {
        starting = null;
        if (!isUnconfirmed()) render(getSetup());
      }
    },
  };
}

export const workflowFreePreparation = (next) =>
  !next.activeOperationId && ['analyzing', 'previewing'].includes(next.state);

export function workflowOperationBusy(next, allowFreePreparation = false) {
  return (
    Boolean(next.activeOperationId) ||
    (!allowFreePreparation && workflowFreePreparation(next)) ||
    ['inspecting', 'saving', 'exporting', 'reconfiguring'].includes(next.state)
  );
}

export const chooseSourceMessage = 'Choose a source, then load it to prepare its evidence.';

export function workflowStatusState(next, busy, source) {
  if (busy) return 'busy';
  if (source === '' || next.latestOperation?.state === 'failed' || next.state === 'uncertain')
    return 'error';
  return 'ready';
}

export function workflowStatus(next, { busy, dirty, starting, source }) {
  if (next.state === 'uncertain')
    return 'Save outcome uncertain. Check the actual Save targets before continuing.';
  const operation = next.latestOperation;
  if (loadingSource(next, starting)) return 'Inspecting the selected source…';
  if (starting === 'analysis') return 'Starting free preparation…';
  if (starting === 'paid') return 'Starting paid classification…';
  if (operation?.state === 'running') {
    if (operation.kind === 'paid')
      return operation.progress?.stopRequested
        ? 'Stopping paid classification after in-flight requests finish…'
        : 'Running paid classification…';
    if (operation.kind === 'analysis') return 'Preparing free evidence…';
    if (operation.kind === 'save') return 'Saving the previewed changes…';
  }
  if (operation?.kind === 'inspect') {
    if (operation.state === 'failed')
      return [operation.error, operation.cleanupWarning].filter(Boolean).join(' ');
    if (operation.state === 'succeeded' && operation.cleanupWarning)
      return `Loaded the selected source. ${operation.cleanupWarning}`;
  }
  if (operation?.state === 'failed') return operation.error;
  if (next.state === 'saved' && next.saveOutcome?.state !== 'succeeded')
    return next.saveOutcome?.error ?? 'Checking this tab’s Save operation.';
  if (!next.practice && next.state === 'saved')
    return 'Save completed. See the written paths, hashes and policy result below.';
  if (next.practice && next.state === 'saved')
    return `Incomplete practice JSON saved to ${next.saveOutcome.result.targets[0]?.path}. Discard the scratch directory when finished.`;
  if (busy) return 'The workbench is busy. Checking operation status…';
  if (source === '') return chooseSourceMessage;
  if (next.analysis)
    return next.practice
      ? `Practice analysis ready: ${next.analysis.rows} rows. Review the evidence below, then save only to scratch.`
      : `Review available for ${next.analysis.rows} rows. Open a row to inspect its evidence.`;

  if (dirty) return `Unapplied settings: ${dirty}.`;
  return (source ?? next.readyForInspect)
    ? 'Settings ready. Load the source.'
    : chooseSourceMessage;
}

export function evidenceActions(next, blocked, dirtySettings, dirtyRow) {
  const available = !blocked && !dirtyRow;
  return {
    inspect:
      available &&
      next.state !== 'uncertain' &&
      (dirtySettings.source === undefined ? next.readyForInspect : Boolean(dirtySettings.source)) &&
      (Boolean(dirtySettings.load) ||
        Boolean(next.loadedSource && next.analysis) ||
        next.sourceDraftPending ||
        (next.practice && next.state === 'inspected' && !next.analysis) ||
        ['configuring', 'error'].includes(next.state)),
    analyze:
      available &&
      !dirtySettings.analysis &&
      !next.sourceDraftPending &&
      (next.state === 'inspected' ||
        (!next.practice && ['reviewing', 'previewed', 'saved'].includes(next.state))),
  };
}

export function ruleNonmatchMessage(estimate) {
  const count = estimate?.unmatchedRuleIds?.length;
  if (!count) return '';
  return estimate.selection || count === 1
    ? 'No rule matched the selected notice. Its decision was kept.'
    : `No rule matched ${count} selected notices. Their decisions were kept.`;
}

export function inspectionSummary(next, dirtySettings) {
  const loaded = next.inspected;
  if (!loaded) return '';
  const inventory = `Inspected ${loaded.inspectedAt}. ${loaded.preflight.distinctKeys} distinct keys.`;
  if (next.practice) return `${inventory} Offline practice uses saved evidence.`;
  if (dirtySettings)
    return `${inventory} Preparing the model request estimate for the current AI settings.`;
  if (next.sourceDraftPending)
    return `${inventory} Load the selected source for its model request estimate.`;
  const estimate = next.paidEstimate;
  if (!estimate || estimate.contentRevision !== next.contentRevision)
    return `${inventory} The model request estimate is being refreshed automatically.`;
  const nonmatch = ruleNonmatchMessage(estimate);
  const requests = estimate.expectedUncachedRequests;
  const scope = estimate.selection ? 'Selected row' : 'Loaded source';
  const revision = `${scope}, revision ${estimate.contentRevision}.`;
  if (!requests) {
    const outcome =
      [nonmatch, estimate.replacements.length ? 'Free replacement awaits confirmation.' : '']
        .filter(Boolean)
        .join(' ') || 'No AI work needed.';
    return `${inventory} ${revision} 0 outstanding model requests. ${outcome}`;
  }
  const credential =
    next.hasPaidCredential === false ? ' Paid classification requires GOOGLE_AI_API_KEY.' : '';
  const ruleResult = nonmatch ? ` ${nonmatch}` : '';
  const protectedRows =
    estimate.outstanding?.some((row) => row.human) || estimate.replacements.length;
  const humanReview = protectedRows
    ? ' Replacing a selected human decision requires confirmation.'
    : '';
  return `${inventory} ${revision} The estimate is ${requests} outstanding model request${requests === 1 ? '' : 's'}, with up to ${estimate.maximumAttempts} attempts including retries. ${estimate.provider}:${estimate.model}, ${estimate.sampleCount} samples per row.${humanReview}${ruleResult}${credential}`;
}

// Observe other tabs without allowing an older GET to overwrite a local mutation or render.
export function watchSession(fetchApi, token, apply, canRead, unavailable) {
  let snapshot;
  let generation = 0;
  let writes = 0;
  let reading = false;
  let timer;
  let observingOperation = false;
  const request = sessionRequest(fetchApi, token, async (send) => {
    generation++;
    writes++;
    try {
      return await send();
    } finally {
      writes--;
    }
  });
  function schedule() {
    window.clearTimeout(timer);
    if (!document.hidden) timer = window.setTimeout(refresh, observingOperation ? 800 : 5000);
  }
  async function refresh() {
    if (document.hidden || reading) return;
    if (writes || !canRead()) {
      schedule();
      return;
    }
    window.clearTimeout(timer);
    const started = generation;
    reading = true;
    try {
      const next = await request('setup');
      if (started !== generation || writes || !canRead()) return;
      observingOperation = Boolean(next.activeOperationId || next.testingDatabase);
      if (snapshot !== JSON.stringify(next)) apply(next);
    } catch {
      unavailable?.();
      // Keep the acknowledged snapshot until a later read succeeds.
    } finally {
      reading = false;
      schedule();
    }
  }
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  return {
    request,
    refresh,
    get observingOperation() {
      return observingOperation;
    },
    remember(raw) {
      generation++;
      if (!Object.hasOwn(raw, 'sessionSave')) snapshot = JSON.stringify(raw);
      if (!reading && !timer) schedule();
    },
  };
}

function sessionRequest(fetchApi, token, write) {
  async function send(path, method = 'GET', body, responseType = 'json') {
    const response = await fetchApi(path, {
      method,
      headers: {
        'x-workbench-token': token,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      const error = new Error(await response.text());
      error.status = response.status;
      error.requestRejected = [400, 403, 409].includes(response.status);
      throw error;
    }
    return responseType === 'blob' ? response.blob() : response.json();
  }
  return (path, method = 'GET', body, type) =>
    method === 'GET' ? send(path, method, body, type) : write(() => send(path, method, body, type));
}

export function createEvidencePolling(getSetup, request, render, unavailable) {
  async function refresh(renderSetup = render) {
    const pollAgain = () => window.setTimeout(pollEvidence, 800, renderSetup);
    renderSetup(await request('setup'));
    const setup = getSetup();
    if (setup.activeOperationId) {
      const operation = await request(`operations/${encodeURIComponent(setup.activeOperationId)}`);
      if (operation.state === 'running') pollAgain();
      else renderSetup(await request('setup'));
    } else if (setup.testingDatabase) pollAgain();
  }
  async function pollEvidence(renderSetup) {
    try {
      await refresh(renderSetup);
    } catch {
      unavailable();
    }
  }
  return { refresh, pollEvidence };
}

export function bindStopAction(stop, status, request, captureFocus, getSetup) {
  let pending;
  let acknowledged;
  const owner = (setup) => {
    if (setup?.state !== 'analyzing') return;
    return (
      setup.activeOperationId ??
      JSON.stringify([
        setup.launchId,
        setup.loadRevision,
        setup.configurationRevision,
        setup.contentRevision,
      ])
    );
  };
  const stopping = (setup) =>
    Boolean(
      setup.activeOperationId &&
      setup.latestOperation?.operationId === setup.activeOperationId &&
      setup.latestOperation.progress?.stopRequested
    );
  function sync(setup) {
    const id = owner(setup);
    if (pending && (pending.id !== id || stopping(setup))) pending = undefined;
    if (acknowledged !== id) acknowledged = undefined;
    if (pending) stop.setAttribute('aria-busy', 'true');
    else stop.removeAttribute('aria-busy');
    stop.hidden = setup.state !== 'analyzing';
    stop.disabled = stop.hidden || stopping(setup) || Boolean(id && acknowledged === id);
  }
  stop.addEventListener('click', async () => {
    const setup = getSetup();
    const id = owner(setup);
    if (!id || stop.disabled || pending) return;
    const attempt = { id };
    pending = attempt;
    sync(setup);
    const focusError = captureFocus();
    const owns = () => pending === attempt && owner(getSetup()) === id && !stopping(getSetup());
    try {
      await request('stop', 'POST');
      if (!owns()) return;
      acknowledged = id;
      status.dataset.state = 'busy';
      status.textContent = 'Stop requested after the current key.';
    } catch (error) {
      if (!owns()) return;
      status.dataset.state = 'error';
      status.textContent = error.message;
      focusError(status);
    } finally {
      if (pending === attempt) {
        pending = undefined;
        if (getSetup()) sync(getSetup());
        else stop.removeAttribute('aria-busy');
      }
    }
  });
  return sync;
}
