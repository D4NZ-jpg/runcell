import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLongTimeout } from './long-timeout.js';

const MAX = 2_147_483_647;

afterEach(() => {
  vi.useRealTimers();
});

describe('setLongTimeout', () => {
  it('fires once after a delay beyond the native limit', async () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    setLongTimeout(callback, 2 * MAX + 5);
    await vi.advanceTimersByTimeAsync(2 * MAX + 4);
    expect(callback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fires a NaN delay once, as setTimeout does', async () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    setLongTimeout(callback, NaN);
    await vi.advanceTimersByTimeAsync(1);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
