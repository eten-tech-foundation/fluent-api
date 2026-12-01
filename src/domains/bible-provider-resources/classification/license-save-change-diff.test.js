import { expect, it } from 'vitest';

import { changeHeading, fieldChanges } from './assets/save-change-diff.js';

it.each(['Policy', 'Classification'])('summarizes the %s destination before and after', (group) => {
  const row = {
    group,
    key: 'Notice',
    before: { status: 'allowed' },
    after: { status: 'forbidden' },
  };
  const heading = (operation, data = {}) => changeHeading({ ...row, operation, ...data });
  expect(heading('Update')).toContain('Allowed → Forbidden');
  expect(heading('Update', { after: { status: 'allowed', reviewer: 'Ada' } })).toContain(
    'Metadata change'
  );
  expect(heading('Insert', { before: null })).toContain('New · Forbidden');
  expect(heading('Delete', { after: null })).toContain('Deleted · Allowed');
  for (const operation of ['Move', 'Preserve', 'Unchanged'])
    expect(heading(operation)).toBe(`${operation} · ${group} · Notice`);
});

it.each(['Catalog', 'File metadata'])(
  'keeps a %s heading distinct from a permission change',
  (group) => {
    expect(changeHeading({ group, key: 'Title', operation: 'Update' })).toBe(
      `Update · ${group} · Title`
    );
  }
);

it('diffs nested evidence and arrays, escapes paths, and distinguishes absent from null', () => {
  const before = {
    status: 'allowed',
    unchanged: true,
    samples: [{ 'a/b~': null }, { rationale: 'old' }],
    note: null,
  };
  const after = {
    status: 'forbidden',
    unchanged: true,
    samples: [{ 'a/b~': 'text' }, { rationale: 'new' }, null],
    reviewer: null,
  };
  expect(fieldChanges({ before, after })).toEqual([
    { path: '/status', kind: 'Changed', before: '"allowed"', after: '"forbidden"' },
    { path: '/samples/0/a~1b~0', kind: 'Changed', before: 'null', after: '"text"' },
    { path: '/samples/1/rationale', kind: 'Changed', before: '"old"', after: '"new"' },
    { path: '/samples/2', kind: 'Added', before: 'Absent', after: 'null' },
    { path: '/note', kind: 'Removed', before: 'null', after: 'Absent' },
    { path: '/reviewer', kind: 'Added', before: 'Absent', after: 'null' },
  ]);
  expect(fieldChanges({ before, after: structuredClone(before) })).toEqual([]);
  expect(fieldChanges({ before, after: null })).toEqual([
    { path: '(record)', kind: 'Removed', before: JSON.stringify(before, null, 2), after: 'Absent' },
  ]);
  expect(fieldChanges({ before: null, after })).toEqual([
    { path: '(record)', kind: 'Added', before: 'Absent', after: JSON.stringify(after, null, 2) },
  ]);
});
