import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';

import { reviseLicenseArtifact, serializeLicenseArtifact } from '../license-artifact';
import { makeCommandFixture } from './license-command.test-fixtures';
import * as preparation from './license-free-preparation';
import { LicenseWorkbenchSession } from './license-workbench-session';

vi.mock('./assets/review.js', () => ({ hasUnsavedReviewDraft: () => false }));

it('dismisses Preview changes on a backdrop click and keeps clicks inside the drawer', async () => {
  const listeners = new Map();
  const drawer = {
    addEventListener(event, listener) {
      listeners.set(event, listener);
    },
    close: vi.fn(),
    getBoundingClientRect: () => ({ left: 200, right: 1100, top: 0, bottom: 800 }),
  };
  vi.stubGlobal('document', {
    getElementById: (id) => (id === 'changes-drawer' ? drawer : { addEventListener: vi.fn() }),
  });
  vi.resetModules();
  try {
    const { initSaveChanges } = await import('./assets/save-changes.js');
    const request = vi.fn();
    initSaveChanges(request);
    const click = listeners.get('click');
    expect(click).toBeTypeOf('function');
    click({ target: drawer, clientX: 201, clientY: 1 }); // Drawer padding.
    click({ target: {}, clientX: 199, clientY: 1 }); // A child extending beyond the drawer.
    expect(drawer.close).not.toHaveBeenCalled();
    click({ target: drawer, clientX: 199, clientY: 1 });
    expect(drawer.close).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  } finally {
    vi.resetModules();
    vi.unstubAllGlobals();
  }
});

function mockChangesDrawer() {
  const listeners = new Map();
  const controls = new Map();
  function element(id) {
    if (!controls.has(id)) {
      controls.set(id, {
        addEventListener: (event, listener) => listeners.set(`${id}:${event}`, listener),
        open: false,
        showModal() {
          this.open = true;
        },
        close() {
          this.open = false;
        },
        replaceChildren: vi.fn(),
        setAttribute: vi.fn(),
        removeAttribute: vi.fn(),
        dataset: {},
      });
    }
    return controls.get(id);
  }
  vi.stubGlobal('document', { getElementById: element });
  vi.resetModules();
  return { listeners, element };
}

it('ignores errors from a closed Changes view and preserves a reopened view during an old download', async () => {
  const { listeners, element } = mockChangesDrawer();
  try {
    const { dismissSaveChanges, initSaveChanges, syncSaveChanges } =
      await import('./assets/save-changes.js');
    const request = vi.fn();
    const invalidate = vi.fn();
    const refreshSession = vi.fn();
    const open = () => listeners.get('view-changes:click')();
    const download = element('changes-download');
    const status = element('changes-status');
    const stale = Object.assign(new Error('Old destination'), { status: 409 });
    initSaveChanges(request, { invalidate }, vi.fn(), refreshSession);
    syncSaveChanges('preview', false);
    const closed = Promise.withResolvers();
    request.mockReturnValueOnce(closed.promise);
    const opening = open();
    element('changes-drawer').close(); // Native Escape, before the queued close event.
    closed.reject(stale);
    await opening;
    expect(download.disabled).toBe(true);
    expect(status.textContent).toBe('Loading destination changes…');

    const response = { previewToken: 'preview', destinations: [], reviewer: 'Reviewer' };
    request.mockResolvedValueOnce(response);
    await open();
    expect(download.disabled).toBe(false);
    const abandoned = Promise.withResolvers();
    request.mockReturnValueOnce(abandoned.promise);
    const downloading = listeners.get('changes-download:click')();
    dismissSaveChanges();
    expect(element('changes-drawer').open).toBe(false);
    expect(download.disabled).toBe(true);
    expect(status.textContent).toBe('');

    const reopened = Promise.withResolvers();
    request.mockReturnValueOnce(reopened.promise);
    const reopening = open();
    abandoned.reject(stale);
    await downloading;
    expect(download.disabled).toBe(true);
    expect(status.textContent).toBe('Loading destination changes…');
    reopened.resolve(response);
    await reopening;
    expect(download.disabled).toBe(false);
    expect(status.textContent).toBe('Pending decisions reviewed by Reviewer.');
    expect(invalidate).not.toHaveBeenCalled();
    expect(refreshSession).not.toHaveBeenCalled();
  } finally {
    vi.resetModules();
    vi.unstubAllGlobals();
  }
});

it('confirms the saved receipt only for the current Changes view or download', async () => {
  const { listeners, element } = mockChangesDrawer();
  try {
    const { dismissSaveChanges, initSaveChanges, syncSaveChanges } =
      await import('./assets/save-changes.js');
    const changes = { previewToken: 'preview', destinations: [] };
    const setup = {
      preview: { saved: true, token: 'preview' },
      saveOutcome: { operationId: 'save', state: 'succeeded', configurationRevision: 1 },
      configurationRevision: 1,
    };
    const request = vi.fn(async (path) => (path === 'setup' ? setup : changes));
    initSaveChanges(request, { invalidate: vi.fn() }, vi.fn(), vi.fn());
    const open = listeners.get('view-changes:click');
    syncSaveChanges('preview', false, 'save');

    const pendingView = Promise.withResolvers();
    request.mockReturnValueOnce(pendingView.promise);
    const opening = open();
    element('changes-drawer').close();
    pendingView.resolve(changes);
    await opening;
    expect(request.mock.calls).toEqual([['changes/preview']]);

    request.mockClear();
    await open();
    expect(request.mock.calls).toEqual([['changes/preview'], ['setup']]);
    expect(element('changes-download').disabled).toBe(false);

    request.mockClear();
    const pendingDownload = Promise.withResolvers();
    request.mockReturnValueOnce(pendingDownload.promise);
    const downloading = listeners.get('changes-download:click')();
    dismissSaveChanges();
    await open();
    pendingDownload.resolve(changes);
    await downloading;
    expect(request.mock.calls).toEqual([['changes/preview'], ['changes/preview'], ['setup']]);
    expect(element('changes-download').disabled).toBe(false);
  } finally {
    vi.resetModules();
    vi.unstubAllGlobals();
  }
});

it('keeps the completed report and expanded changes through an estimate and closes them at a real receipt or preview boundary', async () => {
  const controls = new Map();
  const element = (id) => {
    if (!controls.has(id))
      controls.set(id, {
        value: '',
        elements: [],
        querySelector: () => element(`${id}-summary`),
        replaceChildren: vi.fn(),
        setAttribute: vi.fn(),
        removeAttribute: vi.fn(),
        dataset: {},
        close() {
          this.open = false;
        },
      });
    return controls.get(id);
  };
  vi.stubGlobal('document', { getElementById: element });
  try {
    const { renderExactPreview } = await import('./assets/preview-ui.js');
    const receipt = {
      operationId: 'save-a',
      state: 'succeeded',
      result: { previewToken: 'preview-a' },
      configurationRevision: 3,
    };
    const saved = {
      state: 'saved',
      analysis: {},
      preview: { saved: true, token: 'preview-a', conflicts: [], targets: [] },
      configurationRevision: 3,
      sessionSave: receipt,
      saveOutcome: receipt,
    };
    const report = element('current-report');
    const drawer = element('changes-drawer');
    const records = element('changes-records');
    const exportButton = element('report-write');
    element('report-path').value = '/tmp/synthetic-report.md';
    for (const [next, flags] of [
      [{ ...saved, saveOutcome: { ...receipt, operationId: 'save-b' } }, {}],
      [{ ...saved, preview: { ...saved.preview, token: 'preview-b' } }, {}],
      [{ ...saved, configurationRevision: 4 }, {}],
      [{ ...saved, sourceChanged: true }, {}],
      [{ ...saved, activeOperationId: 'save-b' }, {}],
      [saved, { dirty: 'Output path' }],
      [saved, { savedViewBusy: true }],
    ]) {
      renderExactPreview(saved, {});
      expect(report.hidden).toBe(false);
      expect(element('changes-heading').textContent).toBe('Changes from last save');
      expect(element('view-changes').disabled).toBe(false);
      expect(exportButton.disabled).toBe(false);
      report.open = drawer.open = true;
      records.replaceChildren.mockClear();
      for (const state of ['saved', 'analyzing', 'saved']) {
        renderExactPreview(
          { ...saved, state },
          { settingsBusy: true, readiness: 'Waiting for estimate' }
        );
        expect(report.open).toBe(true);
        expect(report.hidden).toBe(false);
        expect(drawer.open).toBe(true);
        expect(element('view-changes').disabled).toBe(false);
        expect(records.replaceChildren).not.toHaveBeenCalled();
        expect(exportButton.disabled).toBe(true);
      }
      renderExactPreview(next, flags);
      expect(report.open).toBe(false);
      expect(report.hidden).toBe(true);
      expect(drawer.open).toBe(false);
      expect(records.replaceChildren).toHaveBeenCalledOnce();
    }
    renderExactPreview({ ...saved, preview: undefined, state: 'reviewing' }, {});
    expect(element('changes-heading').textContent).toBe('Preview changes');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('serves the signed saved preview while a quote runs and still fences writes and obsolete tokens', async () => {
  const fixture = await makeCommandFixture();
  const session = new LicenseWorkbenchSession(fixture.options, false, fixture.dependencies);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let quote;
  try {
    const configurationRevision = session.visible.configurationRevision;
    const load = session.start('inspect', {
      configurationRevision,
      operationId: crypto.randomUUID(),
    });
    await vi.waitFor(() => expect(session.operation(load.operationId).state).toBe('succeeded'));
    const { contentRevision } = session.visible;
    await session.preview(configurationRevision, contentRevision, false);
    const previewToken = session.visible.preview.token;
    const save = {
      configurationRevision,
      contentRevision,
      previewToken,
      operationId: crypto.randomUUID(),
      agreeToReplace: false,
    };
    session.save(save);
    await vi.waitFor(() => expect(session.operation(save.operationId).state).toBe('succeeded'));
    const receipt = session.visible.saveOutcome;
    expect(receipt.result).toMatchObject({ previewToken, incomplete: false });
    const changes = session.currentChanges(previewToken);
    const report = session.currentReport(previewToken, 'markdown');
    expect(report).toContain('#');
    await expect(session.compareAfterSave(previewToken, 'another-save')).rejects.toThrow();
    await expect(session.compareAfterSave('another-preview', save.operationId)).rejects.toThrow();
    const comparison = await session.compareAfterSave(previewToken, save.operationId);
    expect(
      comparison.destinations
        .flatMap((target) => target.records)
        .every((row) => row.operation === 'Unchanged')
    ).toBe(true);
    expect(session.currentChanges(previewToken)).toEqual(changes);
    expect(session.currentReport(previewToken, 'markdown')).toBe(report);
    expect(session.visible.saveOutcome).toEqual(receipt);
    const bytes = await readFile(fixture.output);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      changes.destinations[0].wholeFileHash
    );
    expect(JSON.parse(bytes).attestation).toEqual(fixture.artifact.attestation);
    const prepare = preparation.stageFreePreparation;
    vi.spyOn(preparation, 'stageFreePreparation').mockImplementationOnce(async (input) => {
      entered.resolve();
      await resume.promise;
      return prepare(input);
    });
    quote = session.refreshEstimate(session.visible);
    await entered.promise;
    expect(session.visible.state).toBe('analyzing');
    expect(session.visible.preview).toMatchObject({ saved: true, token: previewToken });
    expect(session.visible.saveOutcome).toEqual(receipt);
    expect(session.currentReport(previewToken, 'markdown')).toBe(report);
    expect(session.currentChanges(previewToken)).toEqual(changes);
    expect(() => session.save({ ...save, operationId: crypto.randomUUID() })).toThrow(/operation/);
    resume.resolve();
    await quote;
    expect(session.visible.state).toBe('saved');
    expect(session.currentReport(previewToken, 'markdown')).toBe(report);
    await session.configure({
      ...session.visible,
      output: `${fixture.output}.next`,
      discardReviewedState: false,
    });
    expect(session.currentReport(previewToken, 'markdown')).toBeUndefined();
    expect(session.currentChanges(previewToken)).toBeUndefined();
    expect(() => session.save({ ...save, operationId: crypto.randomUUID() })).toThrow(/Stale/);
    expect(fixture.dependencies.transport).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await quote;
    vi.restoreAllMocks();
    await session.close();
    await fixture.cleanup();
  }
});

it('compares an externally replaced same-file target without rearming Save and rejects a stale receipt revision', async () => {
  const fixture = await makeCommandFixture();
  const session = new LicenseWorkbenchSession(
    { ...fixture.options, output: fixture.input },
    false,
    fixture.dependencies
  );
  try {
    const configurationRevision = session.visible.configurationRevision;
    const load = session.start('inspect', {
      configurationRevision,
      operationId: crypto.randomUUID(),
    });
    await vi.waitFor(() => expect(session.operation(load.operationId).state).toBe('succeeded'));
    const { contentRevision } = session.visible;
    await session.preview(configurationRevision, contentRevision, false);
    const previewToken = session.visible.preview.token;
    const save = {
      configurationRevision,
      contentRevision,
      previewToken,
      operationId: crypto.randomUUID(),
      agreeToReplace: true,
    };
    session.save(save);
    await vi.waitFor(() => expect(session.operation(save.operationId).state).toBe('succeeded'));
    const historical = session.currentChanges(previewToken);
    const changed = reviseLicenseArtifact(
      JSON.parse(await readFile(fixture.input, 'utf8')),
      (draft) => {
        draft.classifications[0].rowNote = 'Changed outside the workbench';
      }
    );
    const replaced = serializeLicenseArtifact(changed).bytes;
    await writeFile(fixture.output, replaced);
    await rename(fixture.output, fixture.input);
    const comparison = await session.compareAfterSave(previewToken, save.operationId);
    expect(comparison.destinations[0].records).toContainEqual(
      expect.objectContaining({
        operation: 'Update',
        before: expect.objectContaining({ rowNote: 'Changed outside the workbench' }),
      })
    );
    expect(session.visible.state).toBe('saved');
    expect(session.currentChanges(previewToken)).toEqual(historical);
    expect(await readFile(fixture.input, 'utf8')).toBe(replaced);
    await session.configure({
      ...session.visible,
      input: fixture.output,
      discardReviewedState: false,
    });
    expect(session.visible.preview.token).toBe(previewToken);
    expect(session.currentChanges(previewToken)).toBeUndefined();
    await expect(session.compareAfterSave(previewToken, save.operationId)).rejects.toThrow(
      /completed Save changed/
    );
    expect(fixture.dependencies.transport).not.toHaveBeenCalled();
  } finally {
    await session.close();
    await fixture.cleanup();
  }
});
