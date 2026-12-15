import { afterEach, describe, expect, it, vi } from 'vitest';

import { createInteractionIntent } from './assets/interaction-intent.js';
import { initReviewPagination } from './assets/review-pagination.js';

describe('review navigation intent', () => {
  it.each([
    'focusin',
    'input',
    'compositionstart',
    'compositionupdate',
    'compositionend',
    'pointerdown',
    'keydown',
    'wheel',
    'touchstart',
    'touchmove',
  ])('rejects restoration after %s without consuming the newer intent', (type) => {
    const document = new EventTarget();
    const tracker = createInteractionIntent(document);
    const previous = tracker.start();
    document.dispatchEvent(new Event(type));
    const current = tracker.capture();
    const target = { getClientRects: () => [{}], focus: vi.fn() };

    expect(previous.restore(target)).toBe(false);
    expect(current.restore(target)).toBe(true);
    expect(target.focus).toHaveBeenCalledOnce();
  });

  it('preserves the same intent through its own focus and layout, until the next navigation', () => {
    const document = new EventTarget();
    const tracker = createInteractionIntent(document);
    const intent = tracker.start();
    const hidden = { getClientRects: () => [], focus: vi.fn() };
    const focus = vi.fn(() => document.dispatchEvent(new Event('focusin')));
    const visible = { getClientRects: () => [{}], focus };

    document.dispatchEvent(new Event('scroll'));
    expect(intent.restore(hidden)).toBe(false);
    expect(intent.restore(visible)).toBe(true);
    expect(intent.restore(visible)).toBe(true);
    expect(hidden.focus).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(2);

    const next = tracker.start();
    expect(intent.current()).toBe(false);
    expect(next.current()).toBe(true);
  });
});

function paginationFixture() {
  const document = new EventTarget();
  document.body = {};
  document.activeElement = document.body;
  vi.stubGlobal('document', document);
  const control = () =>
    Object.assign(new EventTarget(), {
      getClientRects: () => [{}],
      focus() {
        document.activeElement = this;
      },
      getAttribute: vi.fn(),
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
    });
  const groups = Array.from({ length: 2 }, () => {
    const input = control();
    const submit = control();
    const status = control();
    const group = {
      contains: (target) => target === input,
      querySelector: (selector) =>
        ({
          '.page-jump': Object.assign(control(), {
            elements: { page: input },
            querySelector: () => submit,
            contains: (target) => target === input || target === submit,
          }),
          '.review-page-status': status,
        })[selector] ?? control(),
    };
    return { input, submit, status, group };
  });
  const section = { querySelectorAll: () => groups.map(({ group }) => group) };
  const go = vi.fn();
  const pager = initReviewPagination(section, go, (page) => `?page=${page}`);
  const tracker = createInteractionIntent(document);
  const result = (page) => ({ page, pageCount: 24, pageSize: 1, total: 24, rows: [{}] });
  pager.render(result(1));
  return { document, groups, pager, result, tracker };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  [0, 'input'],
  [1, 'input'],
  [0, 'submit'],
  [1, 'submit'],
])('keeps the jump at index %i across a passive render with %s focused', (index, control) => {
  const { document, groups, pager, result, tracker } = paginationFixture();
  const { input, submit, status } = groups[index];
  document.activeElement = groups[index][control];
  input.value = '23';
  pager.loading();
  expect(input).toMatchObject({ value: '23', disabled: false });
  expect(submit.disabled).toBe(false);

  pager.render(result(1));
  expect(input).toMatchObject({ value: '23', max: '24', disabled: false });
  expect(status.textContent).toContain('Page 1 of 24');
  expect(groups[1 - index].input.value).toBe('1');

  const intent = tracker.start();
  pager.loading(intent);
  pager.render(result(23), intent);
  expect(input.value).toBe('23');
  expect(status.textContent).toContain('Page 23 of 24');
});
