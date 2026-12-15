import { afterEach, expect, it, vi } from 'vitest';

import { bindStopAction } from './assets/analysis-progress.js';
import { createSourceReconciliation } from './assets/source-ui.js';

function mockDom() {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      const attributes = new Map();
      elements.set(id, {
        id,
        dataset: {},
        attributes,
        addEventListener: (name, listener) => (element(id)[name] = listener),
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: (name) => attributes.delete(name),
        append: vi.fn(),
        replaceChildren: vi.fn(),
        hidden: false,
      });
    }
    return elements.get(id);
  };
  vi.stubGlobal('document', {
    getElementById: element,
    createElement: () => element(crypto.randomUUID()),
    addEventListener: vi.fn(),
  });
  return element;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

function paidRun(operationId, stopRequested = false) {
  return {
    state: 'analyzing',
    activeOperationId: operationId,
    latestOperation: { operationId, progress: { stopRequested } },
  };
}

it('admits one Stop for the current run and ignores a superseded response', async () => {
  const element = mockDom();
  const stop = element('stop');
  const status = element('status');
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const focus = vi.fn();
  let setup = paidRun('original');
  const sync = bindStopAction(
    stop,
    status,
    request,
    () => focus,
    () => setup
  );
  sync(setup);
  const started = stop.click();
  await stop.click();
  expect(request).toHaveBeenCalledExactlyOnceWith('stop', 'POST');
  expect(stop.attributes.get('aria-busy')).toBe('true');
  setup = paidRun('replacement');
  sync(setup);
  const replacement = stop.click();
  first.reject(new Error('Stale rejection'));
  await started;
  expect(status.textContent).toBeUndefined();
  expect(stop.attributes.get('aria-busy')).toBe('true');
  second.resolve({});
  await replacement;
  sync(setup);
  expect(status.textContent).toBe('Stop requested after the current key.');
  expect(stop.disabled).toBe(true);
  expect(stop.attributes.has('aria-busy')).toBe(false);
  expect(focus).not.toHaveBeenCalled();
});

it('replaces a Stop error with busy feedback when a retry is acknowledged before a poll', async () => {
  const element = mockDom();
  const stop = element('stop');
  const status = element('status');
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('Stop temporarily unavailable'))
    .mockResolvedValueOnce({});
  const setup = paidRun('same-run');
  const sync = bindStopAction(
    stop,
    status,
    request,
    () => vi.fn(),
    () => setup
  );
  sync(setup);

  await stop.click();
  expect(status.dataset.state).toBe('error');
  expect(status.textContent).toBe('Stop temporarily unavailable');
  expect(stop.disabled).toBe(false);

  await stop.click();
  expect(request).toHaveBeenCalledTimes(2);
  expect(status.dataset.state).toBe('busy');
  expect(status.textContent).toBe('Stop requested after the current key.');
  expect(stop.disabled).toBe(true);
});

it('removes the Stop cue when polling observes acceptance or completion', async () => {
  const element = mockDom();
  const stop = element('stop');
  const status = element('status');
  const response = Promise.withResolvers();
  let setup = paidRun('poll');
  const sync = bindStopAction(
    stop,
    status,
    () => response.promise,
    () => vi.fn(),
    () => setup
  );
  sync(setup);
  const started = stop.click();
  setup = paidRun('poll', true);
  sync(setup);
  expect(stop.disabled).toBe(true);
  expect(stop.attributes.has('aria-busy')).toBe(false);
  response.reject(new Error('Late refusal'));
  await started;
  expect(status.textContent).toBeUndefined();
});

it('keeps Compare and Accept feedback and proposals with their current source revision', async () => {
  const element = mockDom();
  vi.stubGlobal(
    'FormData',
    class {
      *[Symbol.iterator]() {}
    }
  );
  const compare = element('source-inspect');
  const form = element('source-resolution');
  const status = element('source-resolution-status');
  const first = Promise.withResolvers();
  const accept = Promise.withResolvers();
  const request = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ token: 'current', changes: [] })
    .mockReturnValueOnce(accept.promise)
    .mockResolvedValueOnce({ token: 'replacement', changes: [] });
  const refresh = vi.fn();
  let setup = { state: 'reviewing', sourceChanged: true, contentRevision: 1 };
  const controller = createSourceReconciliation({
    request,
    getSetup: () => setup,
    refresh,
    available: () => true,
  });
  controller.sync(setup);

  const obsolete = compare.click();
  await compare.click();
  expect(request).toHaveBeenCalledTimes(1);
  setup = { ...setup, contentRevision: 2 };
  controller.sync(setup);
  await compare.click();
  expect(form.hidden).toBe(false);
  first.resolve({ token: 'obsolete', changes: [] });
  await obsolete;
  expect(form.replaceChildren).toHaveBeenCalledTimes(1);

  const acceptCurrent = form.onsubmit;
  const submit = { preventDefault: vi.fn() };
  const accepting = acceptCurrent(submit);
  await acceptCurrent(submit);
  await compare.click();
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenLastCalledWith('source/reconcile', 'POST', {
    token: 'current',
    choices: {},
  });

  setup = { ...setup, sourceChanged: false };
  controller.sync(setup);
  expect(form.hidden).toBe(true);
  expect(form.onsubmit).toBeNull();
  setup = { ...setup, contentRevision: 3, sourceChanged: true };
  controller.sync(setup);
  await compare.click();
  accept.reject(new Error('Obsolete refusal'));
  await accepting;
  expect(form.hidden).toBe(false);
  expect(status.textContent).toBe('');
  expect(refresh).not.toHaveBeenCalled();
});

it('keeps a resolved Save receipt when a late reconciliation request for that operation fails', async () => {
  const element = mockDom();
  const { initSave } = await import('./assets/save.js');
  const response = Promise.withResolvers();
  const operationId = 'fixture-save';
  let setup = { state: 'uncertain', sessionSave: { operationId }, saveOutcome: { operationId } };
  initSave({ getSetup: () => setup, request: () => response.promise });
  const button = element('reconcile-save');
  const result = element('save-result');
  const started = button.click({ currentTarget: button });
  setup = { ...setup, state: 'saved' };
  result.textContent = 'Save completed.';
  response.reject(new Error('Late refusal'));
  await started;
  expect(result.textContent).toBe('Save completed.');
  expect(button.attributes.has('aria-busy')).toBe(false);
});

it('gives Changes its own comparison feedback and borrows only a shared blocking reason', async () => {
  const element = mockDom();
  const { syncSaveChanges } = await import('./assets/save-changes.js');
  const view = element('view-changes');
  const refresh = element('refresh-changes');
  const availability = element('changes-availability');
  const description = (control) => control.attributes.get('aria-describedby');

  syncSaveChanges('preview', false, undefined, true, 'Confirm replacement before saving.');
  expect(view.disabled).toBe(false);
  expect(description(view)).toBe('refresh-changes-status');
  expect(description(refresh)).toBe('refresh-changes-status');

  syncSaveChanges(undefined, false, undefined, false, 'Enter the reviewer name.');
  expect(view.disabled).toBe(true);
  expect(description(view)).toBe('save-readiness');
  expect(description(refresh)).toBe('save-readiness');
  expect(availability.textContent).toBe('');

  syncSaveChanges(undefined, false, undefined, false, '');
  expect(description(view)).toBe('changes-availability');
  expect(availability.textContent).toContain('Prepare a current preview');
});

it('admits Stop during free preparation without borrowing the previous paid operation identity', async () => {
  const element = mockDom();
  const stop = element('stop');
  const response = Promise.withResolvers();
  const request = vi.fn(() => response.promise);
  const status = element('status');
  let setup = {
    state: 'analyzing',
    contentRevision: 3,
    latestOperation: { operationId: 'old', progress: { stopRequested: true } },
  };
  const sync = bindStopAction(
    stop,
    status,
    request,
    () => vi.fn(),
    () => setup
  );
  sync(setup);
  expect(stop.disabled).toBe(false);
  const started = stop.click();
  expect(request).toHaveBeenCalledExactlyOnceWith('stop', 'POST');
  setup = { ...setup, state: 'reviewing', contentRevision: 4 };
  sync(setup);
  response.resolve({});
  await started;
  expect(stop.hidden).toBe(true);
  expect(status.textContent).toBeUndefined();
});
