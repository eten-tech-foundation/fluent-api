export function olderSetup(setup, next) {
  return (
    setup &&
    (next.loadRevision < setup.loadRevision ||
      next.configurationRevision < setup.configurationRevision ||
      next.estimateRevision < setup.estimateRevision ||
      next.reassessmentScopeRevision < setup.reassessmentScopeRevision ||
      (next.loadRevision === setup.loadRevision &&
        (next.contentRevision < setup.contentRevision ||
          (next.configurationRevision === setup.configurationRevision &&
            next.stateRevision < setup.stateRevision))))
  );
}

// Only one free refresh is submitted at a time. Edits made during its round trip
// retain their own generation, even if the user types an earlier value again.
export function createEstimateRefresh({
  getSetup,
  fields,
  restoreAi,
  request,
  render,
  available,
  reviewDetail,
  sync,
  settle,
}) {
  const fieldNames = {
    model: 'Model',
    sampleCount: 'Samples',
    cacheDir: 'Cache directory',
    noCache: 'Ignore cached requests',
  };
  const describe = (value) => (value === null ? 'the default cache directory' : String(value));
  const dirty = () => fields.changes('ai').length > 0;
  const conflicts = () => fields.changes('ai').filter(({ conflict }) => conflict);
  let error = '';
  let generation = 0;
  let editScope;
  let discarded;
  const scopeNotice = document.getElementById('ai-scope-change');
  const scopeOf = (next) =>
    JSON.stringify([next.loadRevision, next.selectedModelId, next.reassessmentScopeRevision]);
  function scopeLabel(next) {
    const id = next.selectedModelId ?? next.paidEstimate?.selection?.id;
    if (!id) {
      if (next.loadedSource?.source === 'database') return 'the loaded database';
      const path = next.loadedSource?.input;
      return path ? `the loaded source “${path}”` : 'the loaded source';
    }
    const notice =
      next.paidEstimate?.outstanding?.find((row) => row.id === id)?.exampleNotice ??
      (next.selectedPaid?.selectedModel?.id === id
        ? next.selectedPaid.selectedModel.notice
        : undefined) ??
      (next.reassessmentSourceChange?.id === id ? next.reassessmentSourceChange.notice : undefined);
    return notice ? `“${notice}”` : `row ${id}`;
  }
  // A new selection, even a return to the same row, closes the earlier form edits.
  // Restore only AI fields before rebasing the rest of the settings form.
  function rebase(next) {
    const prior = getSetup();
    if (prior && scopeOf(prior) !== scopeOf(next)) {
      generation++;
      error = '';
      if (fields.hasEdits('ai')) {
        if (dirty()) discarded = editScope?.label ?? scopeLabel(prior);
        restoreAi(next);
      }
      editScope = undefined;
    }
    scopeNotice.hidden = !discarded;
    if (discarded) {
      const message = `The selection changed. Pending AI settings for ${discarded} were cleared. The current model request estimate is for ${scopeLabel(next)}.`;
      if (scopeNotice.textContent !== message) scopeNotice.textContent = message;
    }
  }
  let preparation;
  let selecting = false;
  let timer;
  const retry = document.getElementById('retry-estimate');
  reviewDetail?.addEventListener('focusout', schedule);
  function needed(next) {
    return (
      next?.analysis &&
      ['inspected', 'reviewing', 'saved', 'previewed'].includes(next.state) &&
      !next.practice &&
      !next.sourceDraftPending &&
      (dirty() || !next.paidEstimate)
    );
  }
  function cancelTimer() {
    window.clearTimeout(timer);
    timer = undefined;
  }
  function schedule() {
    if (preparation || error || !readyToRefresh(getSetup())) cancelTimer();
    else timer ??= window.setTimeout(refresh, 220);
  }
  function readyToRefresh(current) {
    return (
      needed(current) &&
      available() &&
      !reviewDetail?.contains(document.activeElement) &&
      !fields.composing('ai') &&
      !conflicts().length
    );
  }
  function change() {
    const current = getSetup();
    editScope ??= {
      key: scopeOf(current),
      label: scopeLabel(current),
      revision: current.reassessmentScopeRevision,
    };
    discarded = undefined;
    scopeNotice.hidden = true;
    generation++;
    error = '';
    cancelTimer();
    sync();
    schedule();
  }
  async function refresh() {
    timer = undefined;
    const current = getSetup();
    if (preparation || error || !readyToRefresh(current)) return;
    const { edits, values } = fields.submission('ai');
    if (edits.size && editScope?.key !== scopeOf(current)) return;
    const { model, sampleCount, cacheDir, noCache } = { ...current, ...values };
    if (
      !/^google:[^\s:]+$/.test(model) ||
      !Number.isInteger(sampleCount) ||
      sampleCount < 2 ||
      (cacheDir !== null && !cacheDir.trim())
    ) {
      error = 'Enter a google:model name, at least two samples and a valid cache directory.';
      sync();
      return;
    }
    const started = generation;
    const attempt = Promise.withResolvers();
    preparation = attempt.promise;
    sync();
    try {
      const next = await request('ai/estimate', 'POST', {
        configurationRevision: current.configurationRevision,
        contentRevision: current.contentRevision,
        loadRevision: current.loadRevision,
        estimateRevision: current.estimateRevision,
        reassessmentScopeRevision: edits.size
          ? editScope.revision
          : current.reassessmentScopeRevision,
        model,
        sampleCount,
        cacheDir,
        noCache,
      });
      if (!olderSetup(getSetup(), next)) render(next, { stage: 'ai', edits });
    } catch (failure) {
      try {
        const latest = await request('setup');
        render(latest);
        // An unchanged scope can rebase disjoint settings after a revision conflict.
        if (
          started === generation &&
          current.configurationRevision === latest.configurationRevision &&
          current.contentRevision === latest.contentRevision &&
          current.estimateRevision === latest.estimateRevision
        )
          error = failure.message;
      } catch {
        if (started === generation) error = 'The session could not be reached.';
      }
    } finally {
      preparation = undefined;
      attempt.resolve();
      settle();
      sync();
      schedule();
    }
  }
  retry.addEventListener('click', () => {
    const current = getSetup();
    if (retry.hidden || (dirty() && editScope?.key !== scopeOf(current))) return;
    fields.keepEdits('ai');
    error = '';
    sync();
    schedule();
  });
  return {
    async select(body) {
      if (!available() || preparation || selecting || error || dirty())
        throw new Error('Wait for the current model request estimate.');
      selecting = true;
      sync();
      try {
        const next = await request('review/rerun', 'POST', body);
        if (olderSetup(getSetup(), next))
          throw Object.assign(new Error('The review changed. Select reassessment again.'), {
            requestRejected: true,
          });
        discarded = undefined;
        render(next);
        return next;
      } catch (failure) {
        if (failure.status === 409) {
          try {
            render(await request('setup'));
          } catch {
            // Keep the rejection visible until the next session read succeeds.
          }
        }
        throw failure;
      } finally {
        selecting = false;
        sync();
        schedule();
      }
    },
    change,
    schedule,
    rebase,
    get changingSettingsOrSelection() {
      return selecting || Boolean(dirty());
    },
    get edited() {
      return Boolean(dirty());
    },
    get running() {
      return Boolean(preparation) || selecting;
    },
    get selecting() {
      return selecting;
    },
    get preparation() {
      return preparation;
    },
    get blocked() {
      return Boolean(dirty() || preparation || error);
    },
    message() {
      const current = getSetup();
      const changed = conflicts();
      retry.hidden = !error && !changed.length;
      retry.textContent = changed.length
        ? 'Use my conflicting settings'
        : 'Retry model request estimate';
      if (changed.length) {
        const values = changed.map(
          ({ key, edit }) =>
            `${fieldNames[key]} changed to ${describe(current[key])} in the session. Your form shows ${describe(edit.value)}.`
        );
        return `AI settings changed in another tab. ${values.join(' ')} Enter the session value to keep it, or choose Use my conflicting settings.`;
      }
      if (error) return `Model request estimate unavailable. ${error}`;
      if (needed(getSetup()) || preparation) return 'Preparing the current model request estimate…';
      return '';
    },
  };
}
