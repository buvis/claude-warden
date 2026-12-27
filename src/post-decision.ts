import type { EvalResult } from './types';

export function isUnattended(env: NodeJS.ProcessEnv): boolean {
  return env.WARDEN_UNATTENDED === 'true' || env.WARDEN_UNATTENDED === '1';
}

const QUOTED_BACKTICK_REASON =
  'backticks inside double quotes: bash runs that text as a command. '
  + 'For literal backticks use single quotes, or write \\` inside the double quotes. '
  + 'To run a command use $(...).';

// Unattended mode (e.g. the autopilot loop): no human can answer an
// interactive permission prompt, so an `ask` would block the run forever — a
// subagent's `chmod +x` deadlocked an autopilot loop 1h51m on 2026-06-30.
// Convert `ask` -> `deny` so the run fails fast instead of hanging. `allow`
// and `deny` are untouched, so warden's catch is preserved; allowlist any
// safe command (warden.yaml / `/warden:allow`) so it resolves to `allow` and
// is permitted even here.
//
// A quoted backtick never prompts, attended or not: approving it runs a
// mangled command or a bash syntax error, while the agent can requote at once.
// `details` is dropped so no message advises allowlisting the quoted word.
export function finalizeDecision(result: EvalResult, env: NodeJS.ProcessEnv): EvalResult {
  if (result.quotedBacktick && result.decision !== 'allow') {
    return { decision: 'deny', reason: QUOTED_BACKTICK_REASON, rawReason: QUOTED_BACKTICK_REASON, details: [] };
  }
  if (result.decision === 'ask' && isUnattended(env)) {
    return {
      ...result,
      decision: 'deny',
      reason: `${result.reason} [unattended: ask not answerable, denied - allowlist to permit]`,
    };
  }
  return result;
}
