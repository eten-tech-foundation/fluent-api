import { expect, it } from 'vitest';

import { roleConnectionDrafts } from './assets/settings-draft.js';
import { createSettingFields } from './assets/settings-fields.js';

function settingEdits() {
  const elements = Object.fromEntries(
    [
      'source',
      'input',
      'destination',
      'output',
      'reportFormats',
      'reportDir',
      'force',
      'preserve',
      'model',
      'samples',
      'cacheDir',
      'noCache',
    ].map((name) => [name, { value: '' }])
  );
  const form = { elements };
  const ownerDocument = { activeElement: null };
  for (const field of Object.values(form.elements)) field.ownerDocument = ownerDocument;
  let setup = {
    source: 'json',
    input: 'initial.json',
    destination: 'json',
    output: 'initial.json',
    reportDir: null,
    reportFormats: 'none',
  };
  const fields = createSettingFields(
    form,
    () => setup,
    () => false
  );
  fields.restore(undefined, setup);
  return {
    fields,
    form,
    focus(name) {
      ownerDocument.activeElement = name ? form.elements[name] : null;
    },
    update(values, accepted) {
      const next = { ...setup, ...values };
      fields.refresh(setup, next, accepted);
      setup = next;
    },
    type(name, value) {
      form.elements[name].value = value;
      fields.change(name);
    },
  };
}

it.each([false, true])(
  'defers a peer output while focused and reconciles on departure or input (typing %s)',
  (typing) => {
    const { fields, form, focus, update, type } = settingEdits();
    focus('output');
    update({ output: 'peer.json' });
    expect(form.elements.output.value).toBe('initial.json');
    type('reportDir', 'my reports');
    expect(fields.submission('save').values).toEqual({ reportDir: 'my reports' });

    if (typing) {
      type('output', 'local.json');
      expect(fields.changes('save')).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: 'output', conflict: true })])
      );
      fields.restore('save', { ...fields.applied(), output: 'peer.json' });
    } else {
      focus();
      fields.depart(() => false);
      expect(fields.submission('save').values).toEqual({ reportDir: 'my reports' });
    }
    expect(form.elements.output.value).toBe('peer.json');
  }
);

it.each([false, true])(
  'normalizes an acknowledgement on departure and keeps a newer return to the earlier value (new edit %s)',
  (newer) => {
    const { fields, form, focus, update, type } = settingEdits();
    focus('output');
    type('output', 'draft ');
    const submitted = fields.submission('save');
    if (newer) {
      type('output', 'other');
      type('output', 'initial.json');
    }

    update({ output: 'draft' }, submitted.edits);
    expect(form.elements.output.value).toBe(newer ? 'initial.json' : 'draft ');
    focus();
    fields.depart(() => false);
    expect(form.elements.output.value).toBe(newer ? 'initial.json' : 'draft');
    expect(fields.submission('save').values).toEqual(newer ? { output: 'initial.json' } : {});
  }
);

it.each([false, true])(
  'retains an input draft across peer mode change and adopts the mode on pristine departure (edited %s)',
  (edited) => {
    const { fields, form, focus, update, type } = settingEdits();
    focus('input');
    if (edited) type('input', 'draft.json');
    update({ source: 'database' });
    expect(form.elements.source.value).toBe('json');
    focus();
    fields.depart(() => false);
    expect(form.elements.source.value).toBe(edited ? 'json' : 'database');
    expect(fields.changes('load').some(({ conflict }) => conflict)).toBe(edited);
  }
);

it.each(['output', 'reportDir'])(
  'retires a blurred matching %s after settlement and allows fresh post-observation editing',
  (name) => {
    const { fields, form, focus, update, type } = settingEdits();
    type('output', 'first.json');
    const submitted = fields.submission('save');
    focus(name);
    type(name, 'undo me');
    type(name, name === 'output' ? 'first.json' : '');
    focus();
    fields.depart(() => true);

    update({ output: 'first.json' }, submitted.edits);
    fields.depart(() => false);
    const remote = name === 'output' ? 'peer.json' : 'peer reports';
    update({ [name]: remote });
    expect(form.elements[name].value).toBe(remote);
    type(name, 'new local');
    expect(fields.changes('save')).toMatchObject([{ name, conflict: false }]);
  }
);

it('holds an observed update through composition and releases it on departure', () => {
  const { fields, form, update } = settingEdits();
  fields.composition('output', true);
  update({ output: 'peer.json' });
  expect(form.elements.output.value).toBe('initial.json');
  expect(fields.composing('save')).toBe(true);
  expect(fields.submission('save').values).toEqual({});
  fields.composition('output', false);
  fields.depart(() => false);
  expect(form.elements.output.value).toBe('peer.json');
});

const modeCases = [
  { stage: 'load', mode: 'source', path: 'input', enabled: 'json' },
  { stage: 'save', mode: 'destination', path: 'output', enabled: 'both' },
];

it.each(modeCases)(
  'bases a newer $path on its acknowledged $mode',
  ({ stage, mode, path, enabled }) => {
    const { fields, form, update, type } = settingEdits();
    update({ [mode]: 'database' });
    type(mode, enabled);
    const activating = fields.submission(stage);
    type(path, 'local.json');
    update(activating.values, activating.edits);
    expect(fields.submission(stage).values).toEqual({ [path]: 'local.json' });

    update({ [mode]: 'database' });
    expect(form.elements[mode].value).toBe(enabled);
    expect(fields.changes(stage)).toMatchObject([{ key: path, conflict: true }]);
    expect(fields.submission(stage).values).toEqual({});
  }
);

it.each(modeCases)(
  'retains or abandons $path according to the latest $mode intent',
  ({ stage, mode, path, enabled }) => {
    const { fields, form, update, type } = settingEdits();
    type(path, 'hidden.json');
    type(mode, 'database');
    const removing = fields.submission(stage);
    expect(removing.values).toEqual({ [mode]: 'database' });

    type(mode, enabled);
    type(path, 'newer.json');
    update(removing.values, removing.edits);
    expect(fields.submission(stage).values).toEqual({ [mode]: enabled, [path]: 'newer.json' });

    const reactivating = fields.submission(stage);
    update(reactivating.values, reactivating.edits);
    type(path, 'abandoned.json');
    type(mode, 'database');
    const removingAgain = fields.submission(stage);
    update(removingAgain.values, removingAgain.edits);
    expect(fields.changes(stage)).toEqual([]);
    expect(form.elements[path].value).toBe('newer.json');

    update({ [mode]: enabled, [path]: 'peer.json' });
    expect(form.elements[path].value).toBe('peer.json');
    expect(fields.submission(stage).values).toEqual({});
  }
);

it('keeps JSON path edits when the destination stays applicable', () => {
  const { fields, update, type } = settingEdits();
  type('destination', 'both');
  const both = fields.submission('save');
  type('output', 'local.json');
  type('destination', 'json');
  update(both.values, both.edits);
  expect(fields.submission('save').values).toEqual({ destination: 'json', output: 'local.json' });
});

for (const { stage, mode, path } of modeCases) {
  it.each([false, true])(
    `merges peer ${mode} mode and connection (locally edited ${path} %s)`,
    (edited) => {
      const { form, focus } = settingEdits();
      const role = { value: 'source', addEventListener: (_, listener) => (role.change = listener) };
      form.elements.databaseRole = role;
      for (const name of [
        'Mode',
        'Host',
        'Port',
        'Name',
        'Username',
        'Tls',
        'Password',
        'ClearPassword',
      ])
        form.elements[`database${name}`] = { value: '' };
      form.elements.discardReviewedState = { checked: false };
      const environment = { mode: 'environment' };
      const connection = {
        mode: 'session',
        host: 'fixture.invalid',
        port: 5432,
        database: 'example',
        username: 'reader',
        tls: 'verify-full',
      };
      let setup = {
        source: 'json',
        destination: 'json',
        input: 'loaded.json',
        output: 'destination.json',
        reportFormats: 'none',
        sourceRevision: 1,
        destinationRevision: 1,
        sourceConnectionRevision: 1,
        destinationConnectionRevision: 1,
        sourceDatabaseConnection: environment,
        destinationDatabaseConnection: environment,
      };
      const drafts = roleConnectionDrafts(
        form,
        {
          read: () =>
            form.elements.databaseMode.value === 'environment'
              ? environment
              : { ...connection, database: form.elements.databaseName.value },
          invalidate: () => {},
          syncFields: () => {},
          resetPasswordAcceptance: () => {},
        },
        () => setup,
        () => {}
      );
      drafts.refresh(undefined, setup, true);
      role.value = mode;
      role.change();
      if (edited) {
        focus(path);
        form.elements[path].value = 'local.json';
        drafts.change(path);
      }

      const next = {
        ...setup,
        [mode]: 'database',
        [`${mode}DatabaseConnection`]: connection,
        [`${mode}Revision`]: 2,
        [`${mode}ConnectionRevision`]: 2,
      };
      drafts.refresh(setup, next, false);
      setup = next;

      expect(form.elements[mode].value).toBe(edited ? 'json' : 'database');
      expect(form.elements.databaseName.value).toBe('example');
      expect(drafts.fields.changes(stage).some(({ conflict }) => conflict)).toBe(edited);
      expect(drafts.conflicted(mode)).toBe(false);
      expect(drafts.stageSubmission(stage).body).not.toHaveProperty(`${mode}DatabaseConnection`);
    }
  );
}
