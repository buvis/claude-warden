import type { Decision } from './types';

export const DECISION_RANK: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };

export function moreRestrictive(a: Decision, b: Decision): Decision {
  return DECISION_RANK[a] >= DECISION_RANK[b] ? a : b;
}
