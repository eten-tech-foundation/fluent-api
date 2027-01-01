import { node } from './review-evidence.js';

export function reviewEditorFields(item) {
  const editor = node('section', undefined, 'review-editor');
  const decision = node('select');
  decision.name = 'status';
  for (const [status, key] of [
    ['allowed', 'A'],
    ['forbidden', 'F'],
    ['unknown', 'U'],
  ])
    decision.append(new Option(`${status[0].toUpperCase() + status.slice(1)} (${key})`, status));
  decision.value = item.status;
  const comment = node('textarea');
  comment.name = 'reviewComment';
  comment.maxLength = 2000;
  comment.value = item.reviewComment ?? '';
  const state = node('p');
  const count = node('span');
  const warning = node('p', '', 'notice');
  const feedback = node('p', undefined, 'action-feedback');
  feedback.id = 'review-edit-status';
  feedback.setAttribute('role', 'status');
  const decisionLabel = node('label', 'Permission');
  const commentLabel = node('label', 'Optional comment');
  decisionLabel.append(decision);
  commentLabel.append(comment);
  const button = (text, run) => {
    const el = node('button', text);
    el.type = 'button';
    el.setAttribute('aria-describedby', feedback.id);
    el.addEventListener('click', run);
    return el;
  };
  const guide = node('details');
  guide.append(
    node('summary', 'Keyboard shortcuts'),
    node(
      'p',
      'J / K: next / previous. A / F / U: Allowed / Forbidden / Unknown. R: mark reviewed. Shift+Enter: mark reviewed and next. Ctrl+Backspace: revert. Escape: back to results. Shift+Enter also works in Permission and Optional comment. Other editing keys keep their ordinary behavior. Tab leaves the field.'
    )
  );
  editor.append(state, decisionLabel, warning, commentLabel);
  return { editor, decision, comment, state, count, warning, feedback, button, guide };
}

export function bindReviewEdits(controls, sync, update, dirty, invalidateDiscard) {
  const { status: decision, reviewComment: comment } = controls;
  const change = (field) => {
    sync.schedule(field);
    update();
  };
  decision.addEventListener('change', () => change('status'));
  comment.addEventListener('input', (event) => {
    if (!event.isComposing && !sync.composing) change('reviewComment');
  });
  comment.addEventListener('compositionstart', () => {
    invalidateDiscard();
    sync.beginComposition();
    update();
  });
  comment.addEventListener('compositionend', ({ data }) => {
    sync.endComposition(data);
    update();
  });
  for (const [field, el] of Object.entries(controls))
    el.addEventListener('blur', () => {
      sync.reconcile(field);
      update();
      if (dirty()) void sync.flush();
    });
  return () => change('status');
}

const fields = ['status', 'reviewComment'];
const fieldValue = (values, field) => values[field] ?? null;

// The accepted row can move ahead while a focused control still displays its previous base.
export class ReviewDraftSourceChanged extends Error {
  constructor() {
    super('The loaded source changed. Discard your local edit to return to the current review.');
  }
}

export function createDraftSync(
  item,
  { send, values, write, dirty, feedback, refresh, prepare, stillPreparing }
) {
  let generation = 0;
  let kept = 0;
  const changedAt = new Map();
  const displayed = new Map(fields.map((field) => [field, fieldValue(item, field)]));
  const bases = new Map();
  let timer;
  let pending;
  let receipt;
  let running;
  let failed = false;
  let finishPreparation;
  let conflict;
  let action;
  let composition;

  function reconcile(field, force = false) {
    if (field === 'reviewComment' && composition) {
      if (force) composition.reset = true;
      return;
    }
    const value = fieldValue(item, field);
    if ((changedAt.get(field) ?? 0) <= kept && write(field, value, force))
      displayed.set(field, value);
  }
  function observe(fresh) {
    Object.assign(item, fresh);
    for (const field of fields) reconcile(field);
  }
  function schedule(field) {
    if (field === 'reviewComment' && composition) return;
    if ((changedAt.get(field) ?? 0) <= kept) bases.set(field, displayed.get(field));
    changedAt.set(field, ++generation);
    dirty(true);
    clearTimeout(timer);
    if (!failed) {
      feedback('Syncing…');
      timer = setTimeout(flush, 300);
    }
  }
  function snapshot() {
    return { generation, values: values(), changedAt: new Map(changedAt) };
  }
  function patch(before) {
    const edit = { kind: 'patch', touched: true };
    for (const field of fields)
      if (before.changedAt.get(field) > kept) edit[field] = before.values[field];
    return edit;
  }
  function stop(error, rejected, discardOnly = false) {
    failed = true;
    conflict = rejected;
    const server = conflict?.values;
    if (server && conflict.epoch === item.epoch && conflict.contentRevision >= item.contentRevision)
      observe({ ...server, contentRevision: conflict.contentRevision });
    feedback(
      server
        ? `Review changed. Current session decision: ${server.status}. Comment: ${server.reviewComment ?? '(none)'}. Retry sync to apply your local edit, or discard it.`
        : error,
      !discardOnly,
      discardOnly || Boolean(conflict),
      Boolean(receipt)
    );
    return false;
  }
  function accept(ack, { body, before }) {
    for (const field of fields) {
      const previous = fieldValue(item, field);
      const value = fieldValue(ack.values, field);
      const submitted = body.kind === 'patch' && before.changedAt.get(field) > kept;
      if (submitted || (body.kind === 'revert' && displayed.get(field) === previous))
        displayed.set(field, value);
      if (submitted || (body.kind === 'revert' && bases.get(field) === previous))
        bases.set(field, value);
    }
    if (body.kind === 'patch') {
      kept = before.generation;
      if (action?.revision === body.contentRevision) action.revision = ack.contentRevision;
    } else action = undefined;
    Object.assign(item, ack.values, { contentRevision: ack.contentRevision });
    for (const field of fields) reconcile(field, body.kind === 'revert');
    pending = undefined;
    receipt = { ack, kind: body.kind };
  }
  function waitForPreparation() {
    return new Promise((resolve) => {
      const timeout = setTimeout(finish, 15_000, false);
      function finish(ready) {
        clearTimeout(timeout);
        finishPreparation = undefined;
        resolve(ready);
      }
      finishPreparation = finish;
      feedback('Waiting for preparation before syncing…');
    });
  }
  async function drain() {
    for (;;) {
      if (receipt) {
        try {
          const fresh = await refresh(receipt.ack, receipt.kind);
          if (!fresh) return false;
          observe(fresh);
          receipt = undefined;
        } catch {
          return stop('Edit kept in session. Refresh the review to check the latest version.');
        }
        continue;
      }
      if (composition) {
        await composition.done;
        continue;
      }
      if (!pending && kept === generation && !action) break;
      try {
        const preparation = prepare?.(!pending);
        const fresh = preparation && (await preparation);
        if (fresh === false) {
          if (!(await waitForPreparation()))
            return stop('Could not confirm preparation finished. Retry sync to check the session.');
          continue;
        }
        if (fresh) observe(fresh);
      } catch (error) {
        return stop(
          `Could not sync. ${error.message}`,
          undefined,
          error instanceof ReviewDraftSourceChanged
        );
      }
      if (composition) continue;
      if (!pending) {
        // The action separates earlier inputs from typing that followed its click.
        const before = action?.before ?? snapshot();
        const edit = kept < before.generation ? patch(before) : action.command;
        pending = {
          before,
          body: {
            ...edit,
            epoch: item.epoch,
            id: item.id,
            contentRevision: item.contentRevision,
            mutationId: crypto.randomUUID(),
          },
        };
        const changed =
          edit.kind === 'patch'
            ? fields.some(
                (field) =>
                  Object.hasOwn(edit, field) &&
                  edit[field] !== fieldValue(item, field) &&
                  bases.get(field) !== fieldValue(item, field)
              )
            : action.revision !== item.contentRevision;
        if (changed)
          return stop('', {
            epoch: item.epoch,
            contentRevision: item.contentRevision,
            values: { ...item },
          });
      }
      const { body } = pending;
      let ack;
      try {
        ack = await send(body);
        if (
          ack.conflict !== false ||
          ack.id !== body.id ||
          ack.epoch !== body.epoch ||
          ack.mutationId !== body.mutationId ||
          !ack.values ||
          (ack.contentRevision !== body.contentRevision &&
            ack.contentRevision !== body.contentRevision + 1)
        )
          throw new Error('The draft receipt could not be verified.');
      } catch (error) {
        let rejected;
        if (error.status === 409) {
          try {
            rejected = JSON.parse(error.message);
          } catch {
            rejected = {};
          }
        }
        return stop(
          `Could not sync. ${rejected ? 'This row is unavailable.' : error.message}`,
          rejected
        );
      }
      accept(ack, pending);
    }
    settled();
    return true;
  }
  function settled() {
    clearTimeout(timer);
    dirty(false);
    feedback(item.pending ? 'Kept in session · awaiting Save' : 'No pending edit');
  }
  function flush() {
    clearTimeout(timer);
    if (failed) return Promise.resolve(false);
    running ??= drain().finally(() => {
      running = undefined;
    });
    return running;
  }
  return {
    observe,
    discard(fresh) {
      kept = generation;
      changedAt.clear();
      bases.clear();
      pending = undefined;
      receipt = undefined;
      action = undefined;
      conflict = undefined;
      failed = false;
      Object.assign(item, fresh);
      for (const field of fields) reconcile(field, true);
      settled();
    },
    reconcile,
    schedule,
    beginComposition() {
      if (composition) return;
      const { promise: done, resolve: finish } = Promise.withResolvers();
      composition = { before: values().reviewComment, done, finish, reset: false };
      dirty(true);
    },
    endComposition(data) {
      if (!composition) return;
      const { before, finish, reset } = composition;
      composition = undefined;
      // Chromium delivers the final composing input before compositionend.
      const changed = Boolean(data) || before !== values().reviewComment;
      if (changed) schedule('reviewComment');
      else reconcile('reviewComment', reset);
      finish();
      if (!changed) void flush();
    },
    get composing() {
      return Boolean(composition);
    },
    flush,
    resume() {
      if (finishPreparation && !stillPreparing()) finishPreparation(true);
    },
    cancelPreparation() {
      finishPreparation?.(false);
    },
    get generation() {
      return generation;
    },
    get hasLocalIntent() {
      return (
        kept < generation || action?.command.kind === 'mark' || action?.command.kind === 'mark-next'
      );
    },
    async command(command) {
      if (action || failed || composition) return false;
      action = { command, before: snapshot(), revision: item.contentRevision };
      dirty(true);
      feedback('Syncing…');
      return flush();
    },
    retry() {
      if (conflict) {
        if (conflict.epoch !== item.epoch || !conflict.values || !pending) return;
        for (const field of fields)
          if ((changedAt.get(field) ?? 0) > kept)
            bases.set(field, fieldValue(conflict.values, field));
        pending.body = {
          ...pending.body,
          contentRevision: conflict.contentRevision,
          mutationId: crypto.randomUUID(),
        };
        conflict = undefined;
      }
      failed = false;
      feedback('Syncing…');
      return flush();
    },
  };
}

export function createReviewDiscard({
  generation,
  current,
  readSetup,
  readRow,
  replace,
  report,
  waiting,
  progress = () => {},
}) {
  let revision = 0;
  return {
    invalidate() {
      revision++;
      waiting(false);
      progress(false);
    },
    async load() {
      const attempt = ++revision;
      const before = generation();
      const ownsDiscard = () => attempt === revision && current();
      function stillApplies(setup) {
        if (!ownsDiscard()) return false;
        if (before !== generation()) {
          report('You edited this row again. Retry sync or discard the current edit.');
          return false;
        }
        if (setup && !current(setup)) throw new Error('Review changed during refresh.');
        return true;
      }
      try {
        progress(true);
        const setup = await readSetup();
        if (!stillApplies(setup)) return;
        waiting(true);
        const row = await readRow(setup);
        if (stillApplies(setup)) replace(row, setup);
      } catch (error) {
        if (stillApplies())
          report(`Could not load the session version. Your draft is still here. ${error.message}`);
      } finally {
        if (ownsDiscard()) {
          waiting(false);
          progress(false);
        }
      }
    },
  };
}

export function reviewShortcuts({ back, decision, comment, change, mark, next, revert, move }) {
  return (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.repeat ||
      event.altKey ||
      event.metaKey ||
      document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')
    )
      return;
    const key = event.key.toLowerCase();
    if (key === 'escape' && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      void back();
      return;
    }
    const editing = event.target.closest?.(
      'textarea,input,select,[contenteditable]:not([contenteditable=false])'
    );
    if (
      event.shiftKey &&
      !event.ctrlKey &&
      key === 'enter' &&
      (!editing || editing === comment || editing === decision)
    ) {
      event.preventDefault();
      next.click();
      return;
    }
    if (editing) return;
    if (event.ctrlKey && !event.shiftKey && key === 'backspace') {
      event.preventDefault();
      revert.click();
      return;
    }
    if (event.ctrlKey || event.shiftKey) return;
    const choice = { a: 'allowed', f: 'forbidden', u: 'unknown' }[key];
    if (choice && !decision.disabled) {
      event.preventDefault();
      if (decision.value !== choice) {
        decision.value = choice;
        change();
      }
    }
    if (['j', 'k', 'r'].includes(key)) {
      event.preventDefault();
      if (key === 'r') mark.click();
      else void move(key === 'j' ? 'nextId' : 'previousId');
    }
  };
}

export function showReviewEditFeedback(
  feedback,
  text,
  state = text.endsWith('…') ? 'busy' : 'ready'
) {
  feedback.dataset.state = state;
  feedback.textContent = text;
}
