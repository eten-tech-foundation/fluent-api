import { afterEach, describe, expect, it, vi } from 'vitest';

import { stopHttpAdmissionAndDrain } from '@/lib/http-shutdown';

describe('http shutdown', () => {
  afterEach(() => vi.useRealTimers());

  it('normally waits until the listener reports active responses drained', async () => {
    let drained!: (error?: Error) => void;
    const listener = {
      close: vi.fn((callback: (error?: Error) => void) => {
        drained = callback;
        return listener;
      }),
    };
    let settled = false;
    const closing = stopHttpAdmissionAndDrain(listener, async () => {}, 100).then((outcome) => {
      settled = true;
      return outcome;
    });

    await Promise.resolve();
    expect(listener.close).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    drained();
    await expect(closing).resolves.toBe('drained');
  });

  it('stops listener admission before settling active Assistant responses', async () => {
    const order: string[] = [];
    let drained!: () => void;
    const listener = {
      close: vi.fn((callback: () => void) => {
        order.push('listener-close');
        drained = callback;
        return listener;
      }),
    };

    const outcome = await stopHttpAdmissionAndDrain(listener, async () => {
      order.push('producer-shutdown');
      drained();
    });
    expect(outcome).toBe('drained');
    expect(order).toEqual(['listener-close', 'producer-shutdown']);
  });

  it('reports a timeout without claiming a forced close when the method is unavailable', async () => {
    vi.useFakeTimers();
    const listener = { close: vi.fn() };
    const closing = stopHttpAdmissionAndDrain(listener, async () => {}, 50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(closing).resolves.toBe('timed_out');
  });

  it('force-closes connections and finishes when normal drain exceeds its bound', async () => {
    vi.useFakeTimers();
    const listener = {
      close: vi.fn(() => listener),
      closeAllConnections: vi.fn(),
    };
    const closing = stopHttpAdmissionAndDrain(listener, async () => {}, 50);

    await vi.advanceTimersByTimeAsync(49);
    expect(listener.closeAllConnections).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(closing).resolves.toBe('forced');
    expect(listener.closeAllConnections).toHaveBeenCalledOnce();
  });

  it('bounds producer shutdown even if the listener already drained', async () => {
    vi.useFakeTimers();
    const listener = { close: (callback: () => void) => callback() };
    const closing = stopHttpAdmissionAndDrain(listener, () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(closing).resolves.toBe('timed_out');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates the listener error and clears the deadline without forcing a close', async () => {
    vi.useFakeTimers();
    const error = new Error('listener close failed');
    const listener = {
      close: (callback: (error: Error) => void) => callback(error),
      closeAllConnections: vi.fn(),
    };
    await expect(stopHttpAdmissionAndDrain(listener, async () => {})).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
    expect(listener.closeAllConnections).not.toHaveBeenCalled();
  });
});
