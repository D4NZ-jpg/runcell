import { describe, expect, it } from 'vitest';
import { recentCount } from './counters.js';

describe('recentCount', () => {
  const minute = 60_000;
  const bucket = Math.floor(Date.now() / minute) * minute;

  it('adds the share of the previous bucket that is still in the window', () => {
    const counter = { at: new Date(bucket), current: 4, before: 10 };
    expect(recentCount(counter, 60, bucket)).toBe(14);
    expect(recentCount(counter, 60, bucket + 30_000)).toBe(9);
    expect(recentCount(counter, 60, bucket + 59_999)).toBe(4);
  });

  it('ages a bucket that was the last one', () => {
    const counter = { at: new Date(bucket - minute), current: 10, before: 7 };
    expect(recentCount(counter, 60, bucket + 15_000)).toBe(8);
    expect(recentCount(counter, 60, bucket + minute)).toBe(0);
  });

  it('is zero without a bucket', () => {
    expect(recentCount({ at: null, current: 0, before: 0 }, 60, bucket)).toBe(
      0,
    );
  });
});
