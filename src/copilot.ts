import { wardenEvalWithConfig, deniedByRules } from './core';
import { loadConfig } from './rules';
import { readStdin } from './stdin';
import { writeStdout } from './stdout';
import { parseCommand } from './parser';
import { privateHitKind, privateDecision, LIMIT_REASON } from './private-paths';
import type { PrivatePathsConfig } from './private-paths';
import { logDecision, logPrivateDecision } from './audit';
import { finalizeDecision } from './post-decision';
import type { Decision, HookInput } from './types';

const EMPTY_PRIVATE_PATHS: PrivatePathsConfig = { roots: [], rootsReal: [], commands: [] };

interface CopilotHookInput {
  timestamp: number;
  cwd: string;
  toolName: string;
  toolArgs: string | Record<string, unknown>;
}

const MAX_STDIN_SIZE = 1024 * 1024; // 1MB

function output(decision: Decision, reason: string): void {
  const result = {
    permissionDecision: decision,
    permissionDecisionReason: reason,
  };
  writeStdout(JSON.stringify(result));
}

// No caller has the config in scope, so there is no audit line.
// Copilot has no exit-code deny: an unattended deny also exits 0.
function askAndExit(reason: string): never {
  const result = finalizeDecision({ decision: 'ask', reason, rawReason: reason, details: [] }, process.env);
  output(result.decision, result.reason);
  process.exit(0);
}

function readCommand(toolArgs: unknown): string {
  let args: unknown;
  if (typeof toolArgs === 'string') {
    try {
      args = JSON.parse(toolArgs);
    } catch {
      return askAndExit('[warden] could not read tool arguments');
    }
  } else {
    args = toolArgs;
  }

  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return askAndExit('[warden] could not read tool arguments');
  }

  const command = (args as Record<string, unknown>).command;
  if (!command || typeof command !== 'string') {
    return askAndExit('[warden] bash call without a command');
  }

  return command;
}

async function main() {
  const startTime = Date.now();
  const stdin = await readStdin(MAX_STDIN_SIZE);
  if ('tooLarge' in stdin) {
    askAndExit('[warden] Input exceeds size limit');
  }
  const raw = stdin.data;

  let input: CopilotHookInput;
  try {
    input = JSON.parse(raw);
  } catch {
    askAndExit('[warden] could not read hook input');
  }

  if (String(input.toolName).toLowerCase() !== 'bash') {
    process.exit(0);
  }

  const command = readCommand(input.toolArgs);

  const config = loadConfig(input.cwd);

  const parsed = parseCommand(command);
  // privateHitKind has its own no-op fast path ahead of its own
  // parseError fail-closed check - see src/index.ts for the full rationale.
  const kind = privateHitKind(parsed, input.cwd, config.privatePaths ?? EMPTY_PRIVATE_PATHS, process.env);
  if (kind !== 'none') {
    const decision = privateDecision('copilot', process.env);
    // A rules deny wins over the private-path ask: the pipeline below gives it.
    if (decision !== 'ask' || !deniedByRules(command, config, input.cwd, process.env)) {
      logPrivateDecision(config, {
        sid: 'copilot',
        host: 'copilot',
        tool: 'bash',
        call: null,
        decision,
      });
      output(decision, kind === 'limit'
        ? LIMIT_REASON
        : '[warden] private-path: bash touches a private root');
      process.exit(0);
    }
  }

  let result = wardenEvalWithConfig(command, config, input.cwd);
  const elapsed = Date.now() - startTime;

  result = finalizeDecision(result, process.env);

  const hookInput: HookInput = {
    session_id: 'copilot',
    hook_event_name: 'PreToolUse',
    cwd: input.cwd,
    tool_input: { command },
  };
  logDecision(config, hookInput, result, elapsed, false);

  output(result.decision, `[warden] ${result.reason}`);
  process.exit(0);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  askAndExit(`[warden] fatal: ${message}`);
});
