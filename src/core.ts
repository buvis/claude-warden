import { parseCommand } from './parser';
import { evaluate } from './evaluator';
import { loadConfig } from './rules';
import { describeSignals } from './process-signals';
import { displayReason } from './suggest';
import type { WardenConfig, EvalResult } from './types';

// The exact reason text for the userConfigFailed allow->ask upgrade below.
// Exported so callers (src/index.ts) can match it precisely instead of
// substring-matching on "failed to parse", which also appears in ordinary
// parse-failure warnings and could misfire on an unrelated ask reason that
// happens to contain the same text.
export const USER_CONFIG_FAILED_REASON = 'user config ~/.claude/warden.yaml failed to parse; allow upgraded to ask (run warden validate)';

/** Evaluate a shell command against Warden rules, loading config automatically. */
export function wardenEval(command: string, options?: { cwd?: string }): EvalResult {
  const config = loadConfig(options?.cwd);
  return wardenEvalWithConfig(command, config, options?.cwd);
}

/** Evaluate a shell command against Warden rules with a pre-loaded config. */
export function wardenEvalWithConfig(command: string, config: WardenConfig, cwd?: string): EvalResult {
  const parsed = parseCommand(command);
  const result = evaluate(parsed, config, 0, cwd);
  if (config.userConfigFailed && result.decision === 'allow') {
    return {
      ...result,
      decision: 'ask',
      reason: USER_CONFIG_FAILED_REASON,
      rawReason: USER_CONFIG_FAILED_REASON,
    };
  }
  if (result.decision !== 'ask') return result;
  const summaries = describeSignals(result.details);
  if (!summaries.size) return result;
  const details = result.details.map(d => {
    const summary = summaries.get(d);
    if (!summary) return d;
    const prior = displayReason(d);
    return { ...d, displayReason: (prior === 'needs review' ? '' : prior + ' - ') + summary };
  });
  const reason = details.filter(d => d.decision === 'ask').map(d => `${d.command}: ${displayReason(d)}`).join('; ');
  return { ...result, details, reason: result.reason.startsWith('Subshell command: ') ? 'Subshell command: ' + reason : reason };
}

/** True when the rules deny, so a private-path ask must give way. False when WARDEN_YOLO is 'true'/'1', or when evaluation throws. */
export function deniedByRules(
  command: string,
  config: WardenConfig,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (env.WARDEN_YOLO === 'true' || env.WARDEN_YOLO === '1') return false;
  try {
    return wardenEvalWithConfig(command, config, cwd).decision === 'deny';
  } catch {
    // The caller then keeps its private-path ask.
    return false;
  }
}
