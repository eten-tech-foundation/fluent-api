import { expect, it, vi } from 'vitest';

import { createEstimateRefresh } from './assets/estimate-refresh.js';
import { readReview, reviewAddress } from './assets/review-address.js';
import { reviewShortcuts } from './assets/review-edit-feedback.js';
import { initReviewNavigation } from './assets/review-navigation.js';
import { createSaveSettings } from './assets/save-settings.js';
import { stageSettingsActions } from './assets/settings-draft.js';
import { createSettingFields } from './assets/settings-fields.js';

function gate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it('consumes one navigation intent while the row acknowledgement is outstanding', async () => {
  const window = new EventTarget();
  const history = {
    state: null,
    pushState: vi.fn(function (state) {
      this.state = structuredClone(state);
    }),
    replaceState(state) {
      this.state = structuredClone(state);
    },
    go: vi.fn(),
  };
  const field = () => Object.assign(new EventTarget(), { value: 'all' });
  const form = Object.assign(new EventTarget(), {
    elements: { search: field(), status: field(), source: field(), reviewState: field() },
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('history', history);
  vi.stubGlobal('location', new URL('http://localhost/?stage=review'));
  try {
    const response = gate();
    const navigation = initReviewNavigation(form, vi.fn(), () => response.promise);
    navigation.sync({ launchId: crypto.randomUUID(), loadRevision: 1, analysis: {} });
    await navigation.openRow('a'.repeat(64));
    navigation.setDirty(true);
    const first = navigation.openRow(() => 'b'.repeat(64));
    const duplicate = navigation.openRow(() => 'b'.repeat(64));
    const stage = navigation.pushStage('?stage=save');
    expect(history.pushState).toHaveBeenCalledTimes(1);
    navigation.setDirty(false);
    response.release(true);
    expect(await Promise.all([first, duplicate, stage])).toEqual([true, false, false]);
    expect(history.pushState).toHaveBeenCalledTimes(2);
    expect(history.state.licenseReviewNavigationV2.row).toBe('b'.repeat(64));
  } finally {
    vi.unstubAllGlobals();
  }
});

it('defers a queued model request estimate while the reviewer is editing', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { getElementById: () => new EventTarget() });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  let editingReview = false;
  const reviewDetail = Object.assign(new EventTarget(), { contains: () => editingReview });
  let setup = {
    state: 'reviewing',
    analysis: {},
    model: 'google:fixture',
    sampleCount: 3,
    cacheDir: null,
  };
  const request = vi.fn(async () => ({ ...setup, paidEstimate: {} }));
  try {
    const refresh = createEstimateRefresh({
      getSetup: () => setup,
      fields: createSettingFields({ elements: {} }, () => setup, vi.fn()),
      request,
      render: (next) => {
        setup = next;
      },
      available: () => true,
      reviewDetail,
      sync: vi.fn(),
      settle: vi.fn(),
    });
    refresh.schedule();
    editingReview = true;
    await vi.advanceTimersByTimeAsync(250);
    refresh.schedule();
    await vi.advanceTimersByTimeAsync(250);
    expect(request).not.toHaveBeenCalled();

    editingReview = false;
    reviewDetail.dispatchEvent(new Event('focusout'));
    await vi.advanceTimersByTimeAsync(250);
    expect(request).toHaveBeenCalledExactlyOnceWith('ai/estimate', 'POST', expect.any(Object));
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(['disjoint', 'conflicting', 'retargeted', 'reselected'])(
  'rebases only locally edited AI fields after %s changes in another tab',
  async (mode) => {
    vi.useFakeTimers();
    const retry = new EventTarget();
    const scopeNotice = {};
    vi.stubGlobal('document', {
      getElementById: (id) => (id === 'retry-estimate' ? retry : scopeNotice),
    });
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    let current = {
      state: 'reviewing',
      analysis: {},
      paidEstimate: {},
      configurationRevision: 1,
      estimateRevision: 1,
      loadRevision: 1,
      contentRevision: 1,
      selectedModelId: 'row',
      reassessmentScopeRevision: 1,
      model: 'google:original',
      sampleCount: 3,
      noCache: false,
      cacheDir: null,
    };
    const remote = {
      ...current,
      model: 'google:updated',
      configurationRevision: 2,
      estimateRevision: 2,
      sampleCount: ['conflicting', 'retargeted'].includes(mode) ? 5 : 3,
      selectedModelId: mode === 'retargeted' ? 'new-row' : current.selectedModelId,
      reassessmentScopeRevision: ['retargeted', 'reselected'].includes(mode) ? 3 : 1,
    };
    const form = {
      elements: {
        model: {},
        samples: { value: '4', type: 'number' },
        cacheDir: {},
        noCache: { type: 'checkbox' },
        reportFormats: { value: 'none' },
      },
    };
    const fields = createSettingFields(form, () => current, vi.fn());
    const restoreAi = vi.fn((next) => fields.restore('ai', next));
    const request = vi.fn(async (path, _method, body) => {
      if (path === 'setup') return remote;
      if (body.configurationRevision === 1) throw new Error('Configuration changed');
      return { ...remote, ...body, configurationRevision: 3, estimateRevision: 3 };
    });
    try {
      const refresh = createEstimateRefresh({
        getSetup: () => current,
        fields,
        restoreAi,
        available: () => true,
        sync: () => refresh.message(),
        settle: vi.fn(),
        render: (next, accepted) => {
          refresh.rebase(next);
          fields.refresh(current, next, accepted?.edits);
          current = next;
        },
        request,
      });
      fields.change('samples');
      refresh.change();
      await vi.advanceTimersByTimeAsync(1000);
      if (['retargeted', 'reselected'].includes(mode)) {
        expect(restoreAi).toHaveBeenCalledWith(remote);
        expect(refresh.edited).toBe(false);
        expect(scopeNotice.textContent).toContain('Pending AI settings for row row were cleared.');
        expect(scopeNotice.textContent).toContain(
          `current model request estimate is for row ${remote.selectedModelId}.`
        );
        expect(retry.hidden).toBe(true);
        retry.dispatchEvent(new Event('click'));
        await vi.advanceTimersByTimeAsync(500);
        expect(request).toHaveBeenCalledTimes(2);
        return;
      }
      expect(restoreAi).not.toHaveBeenCalled();
      if (mode === 'conflicting') {
        expect(request).toHaveBeenCalledTimes(2);
        expect(current.sampleCount).toBe(5);
        expect(refresh.message()).toContain(
          'Samples changed to 5 in the session. Your form shows 4'
        );
        expect(retry.hidden).toBe(false);
        retry.dispatchEvent(new Event('click'));
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(request).toHaveBeenCalledTimes(3);
      expect(request).toHaveBeenLastCalledWith(
        'ai/estimate',
        'POST',
        expect.objectContaining({
          configurationRevision: 2,
          estimateRevision: 2,
          model: 'google:updated',
          sampleCount: 4,
        })
      );
      expect(refresh.blocked).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }
);

it('transfers only review navigation through a shared address and a delayed source load', () => {
  const row = 'a'.repeat(64);
  const query = new URLSearchParams({
    stage: 'review',
    row,
    search: 'filtered & paged',
    source: 'rule',
    status: 'unknown',
    reviewState: 'unreviewed',
    page: '3',
    pageSize: '10',
    password: 'discard',
    reviewComment: 'unpublished',
    token: 'discard',
  });
  const location = new URL(`http://localhost/?${query}`);
  const history = {
    state: null,
    replaceState(state, _, url) {
      this.state = structuredClone(state);
      location.href = new URL(url, location);
    },
  };
  const field = () => new EventTarget();
  const form = Object.assign(field(), {
    elements: { search: field(), status: field(), source: field(), reviewState: field() },
  });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', history);
  try {
    const navigation = initReviewNavigation(form, vi.fn(), vi.fn());
    const launchId = crypto.randomUUID();
    const cold = navigation.sync({ launchId, loadRevision: 1 });
    expect(cold).toMatchObject({ row, search: 'filtered & paged', pageSize: 10, page: 3 });
    for (const key of ['password', 'reviewComment', 'token'])
      expect(location.searchParams.has(key)).toBe(false);
    for (const key of ['row', 'status', 'reviewState', 'pageSize', 'page', 'source', 'search'])
      expect(location.searchParams.get(key)).toBe(query.get(key));
    const loaded = navigation.sync({ launchId, loadRevision: 2, analysis: {} });
    expect(loaded.row).toBe(row);
    const replaced = navigation.sync({ launchId, loadRevision: 3, analysis: {} });
    expect(replaced.row).toBeNull();
    expect(location.search).toBe('?stage=review');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('warns only with recognized invalid field names when cleaning a shared review address', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const params = new URLSearchParams({
      stage: 'review',
      search: 'good filter',
      status: 'private comment',
      page: 'secret',
      row: 'invalid-credential',
      password: 'sensitive',
    });
    expect(reviewAddress(readReview(params))).toBe('?stage=review&search=good+filter');
    expect(warn.mock.calls).toEqual([
      ['Ignoring invalid review address field: status'],
      ['Ignoring invalid review address field: page'],
      ['Ignoring invalid review address field: row'],
    ]);
  } finally {
    warn.mockRestore();
  }
});

it('reserves Shift+Enter in the comment and permission fields while preserving native editing', () => {
  const field = () => {
    const element = { closest: () => element };
    return element;
  };
  const comment = field();
  const decision = field();
  const next = { click: vi.fn() };
  let modal = false;
  vi.stubGlobal('document', { querySelector: () => modal });
  try {
    const shortcut = reviewShortcuts({ comment, decision, next });
    function press(target, key, modifiers = {}) {
      const preventDefault = vi.fn();
      shortcut({ key, target, preventDefault, ...modifiers });
      return preventDefault.mock.calls.length;
    }
    for (const target of [comment, decision]) {
      expect(press(target, 'Enter', { shiftKey: true })).toBe(1);
      expect(press(target, 'Enter')).toBe(0);
      expect(press(target, 'r')).toBe(0);
      expect(press(target, 'Backspace', { ctrlKey: true })).toBe(0);
      for (const guard of [
        { ctrlKey: true },
        { repeat: true },
        { isComposing: true },
        { keyCode: 229 },
      ])
        expect(press(target, 'Enter', { shiftKey: true, ...guard })).toBe(0);
    }
    modal = true;
    expect(press(comment, 'Enter', { shiftKey: true })).toBe(0);
    modal = false;
    expect(press(field(), 'Enter', { shiftKey: true })).toBe(0);
    expect(next.click).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('only applies a typed destination password after the field loses focus', async () => {
  vi.useFakeTimers();
  const password = Object.assign(new EventTarget(), {
    name: 'databasePassword',
    value: 'first part',
    willValidate: false,
  });
  const document = { activeElement: null, getElementById: () => new EventTarget() };
  vi.stubGlobal('document', document);
  const elements = Object.assign([password], {
    databasePassword: password,
    destination: { value: 'database' },
  });
  let current = { destinationRevision: 1 };
  let dirty = true;
  const request = vi.fn(async () => ({ destinationRevision: 2 }));
  try {
    const settings = createSaveSettings({
      getSetup: () => current,
      form: { elements },
      drafts: {
        pending: () => dirty,
        conflicted: () => false,
        fields: { changes: () => [], composing: () => false },
        stageSubmission: () => ({
          body: { destinationDatabaseConnection: { password: password.value } },
          fields: [],
        }),
      },
      request,
      render: (next) => {
        current = next;
        dirty = false;
      },
      sync: () => settings.schedule(),
      settle: vi.fn(),
      available: () => true,
    });
    settings.change('databasePassword');
    document.activeElement = password;
    await vi.advanceTimersByTimeAsync(500);
    password.value += ' plus the rest';
    settings.change('databasePassword');
    await vi.advanceTimersByTimeAsync(500);
    expect(request).not.toHaveBeenCalled();

    document.activeElement = null;
    password.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(500);
    expect(request).toHaveBeenCalledExactlyOnceWith('setup', 'POST', {
      destinationDatabaseConnection: { password: 'first part plus the rest' },
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('starts one estimate after its blocker settles despite repeated control updates', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { getElementById: () => new EventTarget() });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  let available = false;
  let setup = {
    state: 'reviewing',
    analysis: {},
    model: 'google:fixture',
    sampleCount: 3,
    cacheDir: null,
  };
  const request = vi.fn(async () => ({ ...setup, paidEstimate: {} }));
  try {
    const refresh = createEstimateRefresh({
      getSetup: () => setup,
      fields: createSettingFields({ elements: {} }, () => setup, vi.fn()),
      request,
      render: (next) => {
        setup = next;
      },
      available: () => available,
      sync: vi.fn(),
      settle: vi.fn(),
    });
    refresh.schedule();
    await vi.advanceTimersByTimeAsync(300);
    expect(request).not.toHaveBeenCalled();
    available = true;
    for (let update = 0; update < 4; update++) {
      refresh.schedule();
      await vi.advanceTimersByTimeAsync(75);
    }
    expect(request).toHaveBeenCalledExactlyOnceWith('ai/estimate', 'POST', expect.any(Object));
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('shows a destination setup failure only in its own stage and resumes pending feedback on retry', () => {
  const nodes = new Map();
  const getElementById = (id) => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new EventTarget(), { dataset: {} }));
    return nodes.get(id);
  };
  vi.stubGlobal('document', { getElementById });
  const failure = 'Destination settings could not be prepared. Fixture refusal.';
  const reason = vi.fn().mockReturnValue(failure);
  const form = {
    elements: {
      source: { value: 'json' },
      discardReviewedState: {},
      destination: { value: 'json' },
    },
  };
  const drafts = {
    fields: { changes: () => [] },
    conflicted: () => false,
    connectionWaiting: () => false,
    pending: (stage) => (stage === 'save' ? 'output path' : ''),
  };
  try {
    const sync = stageSettingsActions(
      form,
      drafts,
      () => false,
      vi.fn(),
      () => true,
      reason
    );
    const status = getElementById('settings-change-status');
    sync({}, 'save');
    expect(status).toMatchObject({ textContent: failure, dataset: { state: 'error' } });
    sync({}, 'load');
    expect(status.textContent).toBe('');
    reason.mockReturnValue('');
    sync({}, 'save');
    expect(status).toMatchObject({
      textContent: 'Updating destination settings: output path.',
      dataset: { state: 'busy' },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
