import { describe, it, expect } from 'vitest';
import { DECISION_RANK, moreRestrictive } from '../decision-rank';
import type { Decision } from '../types';

describe('DECISION_RANK', () => {
  it('orders allow < ask < deny', () => {
    expect(DECISION_RANK).toEqual({ allow: 0, ask: 1, deny: 2 });
  });
});

describe('moreRestrictive', () => {
  it('picks deny over allow regardless of argument order', () => {
    expect(moreRestrictive('allow', 'deny')).toBe('deny');
    expect(moreRestrictive('deny', 'allow')).toBe('deny');
  });

  it('picks ask over allow regardless of argument order', () => {
    expect(moreRestrictive('allow', 'ask')).toBe('ask');
    expect(moreRestrictive('ask', 'allow')).toBe('ask');
  });

  it('picks deny over ask regardless of argument order', () => {
    expect(moreRestrictive('ask', 'deny')).toBe('deny');
    expect(moreRestrictive('deny', 'ask')).toBe('deny');
  });

  it('returns the shared decision when both are equal', () => {
    const all: Decision[] = ['allow', 'ask', 'deny'];
    for (const d of all) expect(moreRestrictive(d, d)).toBe(d);
  });
});
