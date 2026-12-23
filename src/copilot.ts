import { wardenEvalWithConfig } from './core';
import { loadConfig } from './rules';
import { readStdin } from './stdin';
import { writeStdout } from './stdout';
import { parseCommand } from './parser';
import { commandPrivateHit, privateDecision } from './private-paths';
import type { PrivatePathsConfig } from './private-paths';
import { logPrivateDecision } from './audit';
import type { Decision } from './types';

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

function askAndExit(reason: string): never {
  output('ask', reason);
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
  // commandPrivateHit has its own no-op fast path ahead of its own
  // parseError fail-closed check - see src/index.ts for the full rationale.
  const privateHit = commandPrivateHit(parsed, input.cwd, config.privatePaths ?? EMPTY_PRIVATE_PATHS, process.env);
  if (privateHit) {
    const decision = privateDecision('copilot', process.env);
    logPrivateDecision(config, {
      sid: 'copilot',
      host: 'copilot',
      tool: 'bash',
      call: null,
      decision,
    });
    output(decision, '[warden] private-path: bash touches a private root');
    process.exit(0);
  }

  const result = wardenEvalWithConfig(command, config, input.cwd);

  output(result.decision, `[warden] ${result.reason}`);
  process.exit(0);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  output('ask', `[warden] fatal: ${message}`);
  process.exit(0);
});
