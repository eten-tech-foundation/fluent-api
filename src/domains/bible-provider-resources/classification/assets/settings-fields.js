const settingFields = [
  ['source', 'source', 'source', 'load'],
  ['destination', 'destination', 'destination', 'save'],
  ['input', 'input', 'input path', 'load'],
  ['output', 'output', 'output path', 'save'],
  ['model', 'model', 'model', 'ai'],
  ['samples', 'sampleCount', 'samples', 'ai'],
  ['cacheDir', 'cacheDir', 'cache directory', 'ai'],
  ['reportFormats', 'reportFormats', 'report formats', 'save'],
  ['reportDir', 'reportDir', 'report directory', 'save'],
  ['force', 'force', 'replacement option', 'save'],
  ['noCache', 'noCache', 'cache option', 'ai'],
  ['preserve', 'preserveExistingNonUnknowns', 'preserve status', 'save'],
];
const optionalFields = ['source', 'destination', 'cacheDir', 'reportDir'];
const paths = ['input', 'output', 'cacheDir', 'reportDir'];
const reportFormats = (value) =>
  [...new Set(value.split(',').map((part) => part.trim()))].sort().reverse().join(',');

function displaySetting(form, applied, name, key) {
  const field = form.elements[name];
  const value = canonical(key, applied[key]);
  if (field.type === 'checkbox') {
    if (field.checked !== value) field.checked = value;
  } else if (field.value !== String(value ?? '')) {
    field.value = value ?? '';
  }
}

function canonical(key, value) {
  if (key === 'reportFormats') return reportFormats(value);
  return paths.includes(key) && typeof value === 'string' ? value.trim() : value;
}

function readField(field, key) {
  if (field.type === 'checkbox') return field.checked;
  if (field.type === 'number') return Number(field.value);
  if (optionalFields.includes(key)) return field.value || null;
  return field.value;
}

const dependencies = { input: 'source', output: 'destination' };
const dependents = { source: 'input', destination: 'output' };
function applies(key, settings) {
  if (key === 'input') return settings.source === 'json';
  if (key === 'output') return ['json', 'both'].includes(settings.destination);
  return true;
}

// Form values belong to the native control. Only owned edits enter commands;
// deferred display values retain the base from which the next input will begin.
export function createSettingFields(form, getSetup, protectsConnection) {
  const edits = new Map();
  const deferred = new Map();
  const composing = new Set();
  const byName = new Map(settingFields.map((field) => [field[0], field]));
  const active = (name) => {
    const field = form.elements[name];
    return field && field.ownerDocument?.activeElement === field;
  };
  const protectedField = (name) => active(name) || composing.has(name);
  const protectedDependent = (name, next) => {
    const dependent = dependents[name];
    return (
      dependent &&
      (protectedField(dependent) || edits.has(dependent) || protectsConnection(name, next))
    );
  };

  function display(next, name, key, base) {
    const field = form.elements[name];
    const value = canonical(key, next[key]);
    const displayed = field.type === 'checkbox' ? field.checked : field.value;
    if (displayed === (field.type === 'checkbox' ? value : String(value ?? ''))) {
      deferred.delete(name);
      return;
    }
    if (protectedField(name) || protectedDependent(name, next)) {
      if (!deferred.has(name)) deferred.set(name, base);
      return;
    }
    deferred.delete(name);
    displaySetting(form, next, name, key);
  }

  function change(name) {
    const field = byName.get(name);
    if (!field) return;
    const [, key] = field;
    const setup = getSetup();
    const prior = edits.get(name);
    const parent = dependencies[key];
    const dependent = dependents[name];
    const value = canonical(key, readField(form.elements[name], key));
    edits.set(name, {
      base: prior
        ? prior.base
        : deferred.has(name)
          ? deferred.get(name)
          : canonical(key, setup[key]),
      parentBase: prior
        ? prior.parentBase
        : deferred.has(parent)
          ? deferred.get(parent)
          : setup[parent],
      value,
      abandoned:
        dependent && !applies(dependent, { [key]: value }) ? edits.get(dependent) : undefined,
    });
    deferred.delete(name);
  }

  function changes(stage) {
    const next = getSetup();
    // An explicit mode change controls its own dependent. A deferred peer mode
    // change blocks an old dependent edit until the operator resolves it.
    const mode = (parent) => (edits.has(parent) ? edits.get(parent).value : next[parent]);
    return settingFields.flatMap(([name, key, label, owner]) => {
      const edit = edits.get(name);
      if (!edit || (stage && stage !== owner)) return [];
      const parent = dependencies[key];
      const current = canonical(key, next[key]);
      const incompatible =
        parent &&
        !edits.has(parent) &&
        applies(key, { [parent]: edit.parentBase }) &&
        !applies(key, next);
      if (!incompatible && parent && !applies(key, { [parent]: mode(parent) })) return [];
      const conflict = Boolean(incompatible || (edit.base !== current && edit.value !== current));
      return conflict || edit.value !== current ? [{ name, key, label, edit, conflict }] : [];
    });
  }

  function acknowledgeMode(next, parent, acknowledged) {
    const path = dependents[parent];
    const edit = edits.get(path);
    if (!edit) return;
    if (applies(path, next)) edit.parentBase = next[parent];
    else if (
      acknowledged.abandoned === edit &&
      !applies(path, { [parent]: edits.get(parent)?.value ?? next[parent] })
    ) {
      edits.delete(path);
      deferred.delete(path);
      display(next, path, path, canonical(path, next[path]));
    }
  }

  function refresh(prior, next, submitted) {
    for (const [name, key] of settingFields) {
      const acknowledged = submitted?.get(name);
      if (acknowledged) {
        const latest = edits.get(name);
        if (dependents[name]) acknowledgeMode(next, name, acknowledged);
        if (latest !== acknowledged) {
          // Keep a newer edit even if its value matches an older generation.
          if (latest) latest.base = canonical(key, next[key]);
          continue;
        }
        edits.delete(name);
        deferred.delete(name);
        display(next, name, key, canonical(key, next[key]));
      } else if (!edits.has(name) && (prior[key] !== next[key] || deferred.has(name))) {
        display(next, name, key, canonical(key, prior[key]));
      }
    }
  }

  return {
    read() {
      return Object.fromEntries(
        settingFields.map(([name, key]) => [key, readField(form.elements[name], key)])
      );
    },
    change,
    changes,
    applied() {
      const setup = getSetup();
      return Object.fromEntries(settingFields.map(([, key]) => [key, setup[key]]));
    },
    depart(inFlight) {
      const setup = getSetup();
      for (const [name, key, , stage] of settingFields) {
        const edit = edits.get(name);
        if (
          edit &&
          !inFlight(stage) &&
          !protectedField(name) &&
          edit.value === canonical(key, setup[key]) &&
          applies(key, setup)
        ) {
          edits.delete(name);
          if (dependents[name]) acknowledgeMode(setup, name, edit);
          display(setup, name, key, canonical(key, setup[key]));
        }
      }
      refresh(setup, setup);
    },
    composing(stage) {
      return [...composing].some((name) => byName.get(name)[3] === stage);
    },
    composition(name, building) {
      if (!byName.has(name)) return;
      if (building) composing.add(name);
      else composing.delete(name);
    },
    submission(stage) {
      const owned = changes(stage).filter(({ conflict }) => !conflict);
      return {
        edits: new Map(owned.map(({ name, edit }) => [name, edit])),
        values: Object.fromEntries(owned.map(({ key, edit }) => [key, edit.value])),
      };
    },
    hasEdits: (stage) => [...edits.keys()].some((name) => byName.get(name)[3] === stage),
    waiting: (stage) => [...deferred.keys()].some((name) => byName.get(name)[3] === stage),
    keepEdits(stage) {
      const next = getSetup();
      for (const { key, edit, conflict } of changes(stage))
        if (conflict) edit.base = canonical(key, next[key]);
    },
    refresh,
    restore(stage, next) {
      for (const [name, key, , owner] of settingFields) {
        if (stage && stage !== owner) continue;
        edits.delete(name);
        deferred.delete(name);
        composing.delete(name);
        displaySetting(form, next, name, key);
      }
    },
  };
}
