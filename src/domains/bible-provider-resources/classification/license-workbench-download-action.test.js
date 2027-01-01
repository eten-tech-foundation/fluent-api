import { afterEach, expect, it, vi } from 'vitest';

import { createDownloadAction } from './assets/download-action.js';

function fixture() {
  vi.useFakeTimers();
  const attributes = new Map();
  const button = {
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
  };
  const status = { dataset: {}, textContent: '' };
  const anchor = { click: vi.fn() };
  const createObjectURL = vi.fn(() => 'blob:fixture');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('document', { createElement: () => anchor });
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
  const action = createDownloadAction(button, status);
  const blob = new Blob(['fixture report']);
  return { action, attributes, anchor, blob, status, createObjectURL, revokeObjectURL };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('prepares once and reports a handoff after the browser click', async () => {
  const { action, attributes, anchor, blob, status, createObjectURL, revokeObjectURL } = fixture();
  const held = Promise.withResolvers();
  const load = vi.fn(() => held.promise);
  const options = { load, filename: 'fixture.html' };
  const first = action.run(options);
  expect(status.textContent).toBe('Preparing download…');
  expect(attributes.get('aria-disabled')).toBe('true');
  await action.run(options);
  expect(load).toHaveBeenCalledOnce();

  held.resolve(blob);
  await first;
  expect(createObjectURL).toHaveBeenCalledWith(blob);
  expect(anchor.download).toBe('fixture.html');
  expect(anchor.click).toHaveBeenCalledOnce();
  expect(status.textContent).toBe('Download sent to your browser.');
  expect(attributes.has('aria-disabled')).toBe(false);
  vi.advanceTimersByTime(30_000);
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:fixture');
});

it('shows recovery after a failure and replaces that result on a successful retry', async () => {
  const { action, attributes, anchor, blob, status } = fixture();
  const error = new Error('Fixture rejected');
  const onError = vi.fn();
  await action.run({ load: () => Promise.reject(error), filename: 'fixture.html', onError });
  expect(anchor.click).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(error);
  expect(status.textContent).toContain('Choose Download report to try again.');
  expect(status.dataset.state).toBe('error');
  expect(attributes.has('aria-disabled')).toBe(false);

  await action.run({ load: () => Promise.resolve(blob), filename: 'fixture.html' });
  expect(anchor.click).toHaveBeenCalledOnce();
  expect(status.textContent).toBe('Download sent to your browser.');
});

it('ignores stale replies, including when a newer download is already preparing', async () => {
  const { action, attributes, anchor, blob, status } = fixture();
  const superseded = Promise.withResolvers();
  const old = action.run({ load: () => superseded.promise, filename: 'old.html' });
  action.clear();
  expect(status.textContent).toBe('');
  const held = Promise.withResolvers();
  const pending = action.run({ load: () => held.promise, filename: 'new.html' });
  superseded.resolve(blob);
  await old;
  expect(attributes.get('aria-disabled')).toBe('true');
  expect(anchor.click).not.toHaveBeenCalled();
  expect(status.textContent).toBe('Preparing download…');

  held.resolve(blob);
  await pending;
  expect(anchor.click).toHaveBeenCalledOnce();
  expect(anchor.download).toBe('new.html');
});

it('suppresses failure when the original view has been dismissed', async () => {
  const { action, status, attributes } = fixture();
  let current = true;
  const held = Promise.withResolvers();
  const onError = vi.fn();
  const pending = action.run({
    load: () => held.promise,
    filename: 'fixture.html',
    current: () => current,
    onError,
  });
  current = false;
  held.reject(new Error('Fixture rejected'));
  await pending;
  expect(status.textContent).toBe('');
  expect(attributes.has('aria-disabled')).toBe(false);
  expect(onError).not.toHaveBeenCalled();
});
