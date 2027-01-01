import { node } from './review-evidence.js';

const absent = Symbol('absent');
const jsonObject = (value) => value !== null && typeof value === 'object';
const permission = (row) => row.status[0].toUpperCase() + row.status.slice(1);

export function changeHeading(row) {
  let label = row.operation;
  if (['Policy', 'Classification'].includes(row.group)) {
    if (row.operation === 'Insert') label = `New · ${permission(row.after)}`;
    if (row.operation === 'Delete') label = `Deleted · ${permission(row.before)}`;
    if (row.operation === 'Update')
      label =
        row.before.status === row.after.status
          ? 'Metadata change'
          : `${permission(row.before)} → ${permission(row.after)}`;
  }
  return `${label} · ${row.group} · ${row.key || '(empty notice)'}`;
}

// JSON Pointer distinguishes missing properties, literal slashes and array indexes.
export function fieldChanges(row) {
  const changes = [];
  function compare(path, before, after) {
    if (before === after) return;
    if (jsonObject(before) && jsonObject(after) && Array.isArray(before) === Array.isArray(after)) {
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const segment = key.replaceAll('~', '~0').replaceAll('/', '~1');
        compare(
          `${path}/${segment}`,
          Object.hasOwn(before, key) ? before[key] : absent,
          Object.hasOwn(after, key) ? after[key] : absent
        );
      }
      return;
    }
    changes.push({
      path: path || '(record)',
      kind: before === absent ? 'Added' : after === absent ? 'Removed' : 'Changed',
      before: before === absent ? 'Absent' : JSON.stringify(before, null, 2),
      after: after === absent ? 'Absent' : JSON.stringify(after, null, 2),
    });
  }
  compare('', row.before === null ? absent : row.before, row.after === null ? absent : row.after);
  return changes;
}

export function recordView(row) {
  const details = node('details');
  details.append(node('summary', changeHeading(row)));
  details.addEventListener('toggle', () => {
    if (!details.open || details.childElementCount > 1) return;
    if (row.decision) details.append(node('p', row.decision));
    if (row.beforeIndex != null && row.afterIndex != null && row.beforeIndex !== row.afterIndex)
      details.append(node('p', `Position ${row.beforeIndex + 1} → ${row.afterIndex + 1}`));
    const changes = fieldChanges(row);
    if (!changes.length) details.append(node('p', 'No field changes.'));
    for (const change of changes) {
      const group = node('div', undefined, 'change-field');
      group.append(node('h4', `${change.kind} · ${change.path}`));
      const values = node('dl');
      for (const [title, value] of [
        ['Before', change.before],
        ['After', change.after],
      ]) {
        const entry = node('dd');
        entry.append(node('pre', value));
        values.append(node('dt', title), entry);
      }
      group.append(values);
      details.append(group);
    }
  });
  return details;
}
