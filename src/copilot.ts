import { wardenEvalWithConfig } from './core';
import { loadConfig } from './rules';
import { readStdin } from './stdin';
import { parseCommand } from './parser';
import { denyQuotedBacktick } from './post-decision';
import { commandPrivateHit, privateDecision } from './private-paths';
import type { PrivatePathsConfig } from './private-paths';
import { logPrivateDecision } from './audit';
import type { Decision } from './types';

const EMPTY_PRIVATE_PATHS: PrivatePathsConfig = { roots: [], rootsReal: [], commands: [] };

interface CopilotHookInput {
  timestamp: number;
  cwd: string;
  toolName: string;
  toolArgs: string;
}

const MAX_STDIN_SIZE = 1024 * 1024; // 1MB

function output(decision: Decision, reason: string): void {
  const result = {
    permissionDecision: decision,
    permissionDecisionReason: reason,
  };
  process.stdout.write(JSON.stringify(result));
}

async function main() {
  const stdin = await readStdin(MAX_STDIN_SIZE);
  if ('tooLarge' in stdin) {
    output('ask', '[warden] Input exceeds size limit');
    process.exit(0);
  }
  const raw = stdin.data;

  let input: CopilotHookInput;
  try {
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  if (input.toolName !== 'bash') {
    process.exit(0);
  }

  let command: string | undefined;
  try {
    const args = JSON.parse(input.toolArgs);
    command = args.command;
  } catch {
    process.exit(0);
  }

  if (!command || typeof command !== 'string') {
    process.exit(0);
  }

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

  const result = denyQuotedBacktick(wardenEvalWithConfig(command, config, input.cwd));

  output(result.decision, `[warden] ${result.reason}`);
  process.exit(0);
}

main().catch(() => process.exit(0));
