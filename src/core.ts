import { parseCommand } from './parser';
import { evaluate } from './evaluator';
import { loadConfig } from './rules';
import type { WardenConfig, EvalResult } from './types';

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
      reason: 'user config ~/.claude/warden.yaml failed to parse; allow upgraded to ask (run warden validate)',
    };
  }
  return result;
}
