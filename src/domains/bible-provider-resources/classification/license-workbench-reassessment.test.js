import { afterEach, expect, it, vi } from 'vitest';

import { reviewRerunActions, syncRerunOutcome } from './assets/review-rerun.js';

const item = { id: 'selected', configurationRevision: 1, contentRevision: 2 };

function selectedEstimate(expectedUncachedRequests = 3) {
  return {
    estimateRevision: 1,
    selectedModelId: item.id,
    paidEstimate: {
      selection: { id: item.id, kind: 'model' },
      replacements: [],
      expectedUncachedRequests,
    },
  };
}

class Element extends EventTarget {
  constructor(tagName) {
    super();
    this.tagName = tagName;
  }

  attributes = {};
  dataset = {};
  children = [];
  textContent = '';

  append(...children) {
    this.children.push(...children);
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  querySelector(selector) {
    const dataKey = { '[data-rerun-status]': 'rerunStatus', '[data-go-to-ai]': 'goToAi' }[selector];
    return this.children.find((child) => Object.hasOwn(child.dataset, dataKey));
  }
}

function renderRerunActions(initial) {
  vi.stubGlobal('document', { createElement: (tagName) => new Element(tagName) });
  let setup = initial;
  const preparation = Promise.withResolvers();
  const selectRerun = vi.fn(() => preparation.promise);
  const goToAi = vi.fn();
  const actions = reviewRerunActions(item, {
    selectRerun,
    isBusy: () => false,
    goToAi,
    getSetup: () => setup,
    hasAiSettingsDraft: () => false,
  });
  return {
    rule: actions.children.find((child) => child.dataset.rerun === 'rule'),
    model: actions.children.find((child) => child.dataset.rerun === 'model'),
    link: actions.querySelector('[data-go-to-ai]'),
    status: actions.querySelector('[data-rerun-status]'),
    selectRerun,
    goToAi,
    resolvePreparation(result, latest = result) {
      setup = latest;
      preparation.resolve(result);
    },
    update: (next, id = item.id, aiSettingsPending = false) =>
      syncRerunOutcome(actions, id, next, aiSettingsPending),
  };
}

afterEach(() => vi.unstubAllGlobals());

it('stages a row with accessible feedback and leaves navigation to the AI link', async () => {
  const { model, status, link, selectRerun, goToAi, resolvePreparation } = renderRerunActions({
    estimateRevision: 0,
  });
  expect(model.textContent).toBe('Enlist for AI reassessment');
  expect(link.hidden).toBe(true);
  model.dispatchEvent(new Event('click'));
  resolvePreparation({ ...selectedEstimate(1), hasPaidCredential: false });
  await expect.poll(() => link.hidden).toBe(false);
  expect(selectRerun).toHaveBeenCalledExactlyOnceWith({
    ...item,
    operationId: expect.any(String),
    estimateRevision: 0,
    kind: 'model',
  });
  expect(status.attributes.role).toBe('status');
  expect(status.textContent).toContain('AI reassessment is set up.');
  expect(status.textContent).toContain('This notice needs 1 fresh model request.');
  expect(status.textContent).toContain('Preparing it sent 0 model requests.');
  expect(status.textContent).toContain('Go to AI classification to run it.');
  expect(goToAi).not.toHaveBeenCalled();
  expect(link.tagName).toBe('a');
  expect(link.textContent).toBe('Go to AI classification');
  expect(link.href).toBe('?stage=ai');

  const modified = Object.assign(new Event('click', { cancelable: true }), { ctrlKey: true });
  expect(link.dispatchEvent(modified)).toBe(true);
  expect(goToAi).not.toHaveBeenCalled();
  expect(link.dispatchEvent(new Event('click', { cancelable: true }))).toBe(false);
  expect(goToAi).toHaveBeenCalledTimes(1);
  expect(selectRerun).toHaveBeenCalledTimes(1);
});

it.each([
  {
    kind: 'rule',
    unmatchedRuleIds: [item.id],
    message: 'No rule matched the selected notice. Its decision was kept.',
  },
  { kind: 'model', unmatchedRuleIds: [], message: 'Free reassessment complete.' },
])(
  'acknowledges a zero-work $kind result on the Review row',
  async ({ kind, unmatchedRuleIds, message }) => {
    const view = renderRerunActions({ estimateRevision: 0 });
    view[kind].dispatchEvent(new Event('click'));
    view.resolvePreparation({
      estimateRevision: 1,
      paidEstimate: {
        selection: { id: item.id, kind },
        expectedUncachedRequests: 0,
        replacements: [],
        unmatchedRuleIds,
      },
    });
    await expect.poll(() => view.status.textContent).toContain(message);
    expect(view.link.hidden).toBe(true);
    expect(view.goToAi).not.toHaveBeenCalled();
  }
);

it('clears the preparation message if a later scope supersedes the response', async () => {
  const { model, status, link, resolvePreparation } = renderRerunActions({ estimateRevision: 0 });
  model.dispatchEvent(new Event('click'));
  expect(status.textContent).toBe('Estimating model requests for this notice…');
  resolvePreparation(selectedEstimate(), { estimateRevision: 2 });
  await expect.poll(() => model.disabled).toBe(false);
  expect(link.hidden).toBe(true);
  expect(status.textContent).toBe('');
});

it('clears staged feedback when the viewed row, estimated selection or loaded source changes', () => {
  const selected = selectedEstimate();
  const { link, status, update } = renderRerunActions(selected);
  expect(status.textContent).toContain('3 fresh model requests.');
  for (const [next, id] of [
    [selected, 'other row'],
    [{ ...selected, selectedModelId: 'other row' }],
    [{ ...selected, paidEstimate: null }],
    [{ ...selected, sourceDraftPending: true }],
  ]) {
    update(next, id);
    expect(link.hidden).toBe(true);
    expect(status.textContent).toBe('');
    update(selected);
    expect(link.hidden).toBe(false);
  }
});

it('keeps the AI settings link while the staged count awaits confirmation', () => {
  const selected = selectedEstimate();
  const { link, status, update } = renderRerunActions(selected);
  expect(status.textContent).toContain('3 fresh model requests.');

  update(selected, item.id, true);
  expect(link.hidden).toBe(false);
  expect(status.textContent).toContain('AI settings have pending changes.');
  expect(status.textContent).toContain('Go to AI classification to check the settings');
  expect(status.textContent).not.toContain('3 fresh model requests');
  expect(status.textContent).not.toContain('to run it');

  update({ ...selected, paidEstimate: null }, item.id, true);
  expect(link.hidden).toBe(false);
  expect(status.textContent).toContain('AI settings have pending changes.');
  update(selected, 'other row', true);
  expect(link.hidden).toBe(true);
  expect(status.textContent).toBe('');

  update(selectedEstimate(4));
  expect(link.hidden).toBe(false);
  expect(status.textContent).toContain('4 fresh model requests.');
  expect(status.textContent).toContain('Go to AI classification to run it.');
});

it('shows paid progress and completion, and links to retry only for a current estimate', () => {
  const selected = selectedEstimate();
  const selectedPaid = {
    selectedModel: { id: item.id, decision: 'allowed', freshSamples: 3, reusedSamples: 0 },
    progress: { attempts: 3 },
  };
  const { link, status, update } = renderRerunActions(selected);
  update({ ...selected, selectedPaid: { ...selectedPaid, state: 'running' } });
  expect(link.hidden).toBe(true);
  expect(status.textContent).toBe('Running the selected reassessment. 3 model attempts started.');

  const failed = { ...selectedPaid, state: 'failed', error: 'Model unavailable.' };
  update({ ...selected, selectedPaid: failed });
  expect(link.hidden).toBe(false);
  expect(status.textContent).toContain(
    'Model unavailable. Decision kept. 3 model attempts started.'
  );
  expect(status.textContent).toContain('Go to AI classification to retry.');
  expect(status.textContent).not.toContain('Preparing it sent 0 model requests.');
  update({ ...selected, selectedPaid: failed }, item.id, true);
  expect(link.hidden).toBe(false);
  expect(status.textContent).toContain(
    'Model unavailable. Decision kept. 3 model attempts started.'
  );
  expect(status.textContent).toContain('Go to AI classification to check the settings');
  expect(status.textContent).not.toContain('3 fresh model requests');
  update({ ...selected, selectedPaid: failed, paidEstimate: null });
  expect(link.hidden).toBe(true);
  expect(status.textContent).not.toContain('retry');

  update({ ...selected, selectedPaid: { ...selectedPaid, state: 'succeeded' } });
  expect(link.hidden).toBe(true);
  expect(status.textContent).toBe(
    'Reassessment complete. Decision: allowed. 3 fresh samples, 0 reused. 3 model attempts.'
  );
});

it('keeps zero-work and canceled reassessments separate from staged model work', () => {
  const { link, status, update } = renderRerunActions(selectedEstimate(0));
  expect(link.hidden).toBe(true);
  expect(status.textContent).toContain('Free reassessment complete.');
  expect(status.textContent).not.toContain('Go to AI classification');
  update({ canceledModelId: item.id });
  expect(link.hidden).toBe(true);
  expect(status.textContent).toBe('Canceled the reassessment. Your decision was kept.');
});
