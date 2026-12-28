import { describe, expect, it } from 'vitest';
import { withoutAlert, type QuotaAlert } from './alerts.js';

const sent: QuotaAlert = {
  windowSeconds: 18_000,
  resetsAt: null,
  threshold: 50,
};
const previous: QuotaAlert = { ...sent, threshold: 30 };

describe('withoutAlert', () => {
  it('puts the entry back that the failed alert replaced', () => {
    const weekly: QuotaAlert = {
      windowSeconds: 604_800,
      resetsAt: null,
      threshold: 80,
    };
    expect(withoutAlert([weekly, sent], sent, previous)).toEqual([
      weekly,
      previous,
    ]);
    expect(withoutAlert([sent], sent, undefined)).toEqual([]);
  });

  it('takes the failed alert out when its entry learned the reset', () => {
    const at = new Date().toISOString();
    const learned = { ...sent, at, resetsAt: new Date().toISOString() };
    expect(withoutAlert([learned], { ...sent, at }, undefined)).toEqual([]);
  });

  it('leaves the entry that another process sent since', () => {
    const newer: QuotaAlert = { ...sent, threshold: 80 };
    expect(withoutAlert([newer], sent, previous)).toBeUndefined();
  });
});
