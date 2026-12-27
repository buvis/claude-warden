import type { EvalResult } from './types';

const QUOTED_BACKTICK_REASON =
  'backticks inside double quotes: bash runs that text as a command. '
  + 'For literal backticks use single quotes, or write \\` inside the double quotes. '
  + 'To run a command use $(...).';

/**
 * Backticks inside double quotes are nearly always literal text quoted wrongly,
 * so a prompt only asks the user to approve a broken command. Deny at once and
 * tell the agent how to quote it. Never upgrades a decision to `allow`.
 */
export function denyQuotedBacktick(result: EvalResult): EvalResult {
  if (!result.quotedBacktick || result.decision === 'allow') return result;
  return { decision: 'deny', reason: QUOTED_BACKTICK_REASON, details: [] };
}
