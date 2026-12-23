import type { EvalResult } from './types';

export function isUnattended(env: NodeJS.ProcessEnv): boolean {
  return env.WARDEN_UNATTENDED === 'true' || env.WARDEN_UNATTENDED === '1';
}

// Unattended mode (e.g. the autopilot loop): no human can answer an
// interactive permission prompt, so an `ask` would block the run forever — a
// subagent's `chmod +x` deadlocked an autopilot loop 1h51m on 2026-06-30.
// Convert `ask` -> `deny` so the run fails fast instead of hanging. `allow`
// and `deny` are untouched, so warden's catch is preserved; allowlist any
// safe command (warden.yaml / `/warden:allow`) so it resolves to `allow` and
// is permitted even here.
export function finalizeDecision(result: EvalResult, env: NodeJS.ProcessEnv): EvalResult {
  if (result.decision === 'ask' && isUnattended(env)) {
    return {
      ...result,
      decision: 'deny',
      reason: `${result.reason} [unattended: ask not answerable, denied - allowlist to permit]`,
    };
  }
  return result;
}
