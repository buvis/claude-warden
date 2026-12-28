import { writeSync } from 'fs';
import { wardenEvalWithConfig, deniedByRules, USER_CONFIG_FAILED_REASON } from './core';
import { loadConfig } from './rules';
import { formatSystemMessage } from './suggest';
import { hasSignalTarget } from './process-signals';
import { sendNotification } from './notify';
import { logDecision, logPrivateDecision } from './audit';
import { getYoloState, activateYolo, deactivateYolo, parseYoloCommand } from './yolo';
import { buildDefaultSessionGuidance, DEFAULT_TEMP_SCRIPT_DIR } from './defaults';
import { readStdin } from './stdin';
import { writeStdout } from './stdout';
import { writeScopeState, writeScopeDeny, DISARM_LINE } from './write-scope';
import { parseCommand } from './parser';
import { finalizeDecision, isUnattended } from './post-decision';
import { toolPrivateHit, privateHitKind, privateDecision, LIMIT_REASON } from './private-paths';
import type { PrivatePathsConfig } from './private-paths';
import type { ConfigWarning, HookInput, HookOutput, Unreadable, WardenConfig } from './types';

const EMPTY_PRIVATE_PATHS: PrivatePathsConfig = { roots: [], rootsReal: [], commands: [] };

function buildConfigHealthNote(warnings: ConfigWarning[]): string {
  const userWarnings = warnings.filter(w => !w.isProject);
  if (userWarnings.length === 0) {
    return `[warden] config: ${warnings.length} warning(s) (project config). `
      + `Run \`warden validate\` for details.`;
  }
  const counts = new Map<string, number>();
  for (const w of userWarnings) counts.set(w.file, (counts.get(w.file) ?? 0) + 1);
  const perFile = [...counts].map(([file, n]) => `${n} in ${file}`).join(', ');
  const first = userWarnings[0];
  return `[warden] config: ${warnings.length} warning(s) (${perFile}). `
    + `First: ${first.message} [${first.path}]. Run \`warden validate\` for details.`;
}

// Emits a deny decision: write stdout, then always (even if that write
// throws, e.g. EPIPE from a closed reader) write the reason to stderr and
// exit 2. Without the finally, a thrown write reaches main().catch, which
// exits 0/1 and silently drops the deny.
function emitDeny(reason: string, output: HookOutput): never {
  try {
    writeStdout(JSON.stringify(output));
  } finally {
    try {
      writeSync(2, `${reason}\n`);
    } finally {
      process.exit(2);
    }
  }
}

function tooDeepDenyReason(command: string): string {
  const truncated = command.length > 80 ? command.slice(0, 77) + '...' : command;
  return `BLOCKED: '${truncated}' nests deeper than the parser's depth cap; it cannot be evaluated, so yolo and skip-permissions cannot allow it.`;
}

function denyUnread(reason: string): never {
  emitDeny(reason, {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

/** True when a private-path hit is denied, not asked. A failed check counts: emitPrivateDecision fails closed. */
function privateHitDenies(input: HookInput, host: 'claude' | 'codex'): boolean {
  try {
    return privateDecision(host, process.env, input.permission_mode === 'bypassPermissions') === 'deny';
  } catch {
    return true;
  }
}

// Emits the ask/deny decision for a private-path hit and exits. Pulled out
// of main() to keep it under the line-count limit - main() had grown ~75
// lines with this inline. A forcedReason (the check itself failed) skips
// privateDecision and always denies with that reason. `limit` changes only the
// reason text: the command had too many paths to check.
// Returns without an answer only when the rules deny a Bash command that would
// ask here, so that the rules pipeline in main() gives its deny. Session yolo
// with bypassDeny turns that deny into an allow, so there the ask stays.
function emitPrivateDecision(
  config: WardenConfig,
  input: HookInput,
  host: 'claude' | 'codex',
  forcedReason?: string,
  limit?: boolean,
): void {
  const toolName = input.tool_name ?? '';
  const command = input.tool_input?.command;
  let decision: 'ask' | 'deny';
  if (forcedReason !== undefined) {
    decision = 'deny';
  } else {
    try {
      decision = privateDecision(host, process.env, input.permission_mode === 'bypassPermissions');
    } catch (err) {
      return failPrivateCheck(config, input, host, err);
    }
  }
  if (
    decision === 'ask'
    && toolName === 'Bash'
    && typeof command === 'string'
    && !getYoloState(input.session_id)?.bypassDeny
    && deniedByRules(command, config, input.cwd, process.env)
  ) {
    return;
  }
  logPrivateDecision(config, {
    sid: input.session_id.slice(0, 12),
    host,
    tool: toolName,
    call: input.tool_use_id ?? null,
    decision,
  });
  const reason = forcedReason ?? (limit
    ? LIMIT_REASON
    : `[warden] private-path: ${toolName} touches a private root`);
  if (decision === 'deny') {
    if (config.notifyOnDeny) {
      sendNotification('Claude Warden', `Private path: ${input.tool_name}`, config);
    }
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
    emitDeny(reason, output);
  }
  if (config.notifyOnAsk) {
    sendNotification('Claude Warden', `Private path: ${input.tool_name}`, config);
  }
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason,
    },
  };
  writeStdout(JSON.stringify(output));
  process.exit(0);
}

// A private-path check threw. With privatePaths configured, deny fail-closed;
// otherwise re-throw so main().catch keeps its ask fallback unchanged.
function failPrivateCheck(config: WardenConfig, input: HookInput, host: 'claude' | 'codex', err: unknown): never {
  if ((config.privatePaths?.roots.length ?? 0) > 0 || (config.privatePaths?.commands.length ?? 0) > 0) {
    emitPrivateDecision(config, input, host, '[warden] private-path: check failed, denying fail-closed');
  }
  throw err;
}

function handleSessionStart(config: WardenConfig): never {
  if (config.sessionGuidance === false) process.exit(0);
  const warnings = config.warnings ?? [];
  let text = config.sessionGuidance
    ?? buildDefaultSessionGuidance(config.tempScriptDir ?? DEFAULT_TEMP_SCRIPT_DIR);
  if (warnings.length > 0) {
    text += '\n\n' + buildConfigHealthNote(warnings);
  }
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: text,
    },
  };
  writeStdout(JSON.stringify(output));
  process.exit(0);
}

// Note: rules.ts defaults to quiet mode, which is what we want in a
// hook. Any stderr output would be surfaced by Claude Code as a
// "hook error" line even with exit code 0. Only real denies (exit 2)
// should reach stderr.

const MAX_STDIN_SIZE = 1024 * 1024; // 1MB

async function main() {
  const startTime = Date.now();
  const stdin = await readStdin(MAX_STDIN_SIZE);
  if ('tooLarge' in stdin) {
    const sizeReason = '[warden] Input exceeds size limit';
    const result = finalizeDecision(
      { decision: 'ask', reason: sizeReason, rawReason: sizeReason, details: [] },
      process.env,
    );
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: result.decision,
        permissionDecisionReason: result.reason,
      },
    };
    if (result.decision === 'deny') emitDeny(result.reason, output);
    writeStdout(JSON.stringify(output));
    process.exit(0);
  }
  const raw = stdin.data;

  let input: HookInput;
  try {
    input = JSON.parse(raw);
  } catch {
    // Can't parse input - don't interfere
    process.exit(0);
  }

  if (input.hook_event_name === 'SessionStart') {
    const config = loadConfig(input.cwd);
    handleSessionStart(config);
  }

  const config = loadConfig(input.cwd);
  const command = input.tool_input?.command;
  // Present only on a Codex payload; its presence is the host discriminator.
  const host: 'claude' | 'codex' = 'turn_id' in input ? 'codex' : 'claude';
  let privateHit = false;
  let limitHit = false;

  if (input.tool_name === 'Bash' && typeof command === 'string' && command) {
    // Autopilot write-scope fence (write-scope.ts), FIRST — ahead of
    // bypassPermissions, WARDEN_YOLO, the yolo-command/state paths, and the
    // private-path check below. It is a scope bound, not a permission, so
    // nothing may lift it for the session: a disarmed batch says so on
    // stderr; an armed out-of-scope write is denied here before any of
    // those short-circuits can allow it.
    const scope = writeScopeState(input.cwd);
    // writeSync: process.stderr on a macOS pipe is async and process.exit() would drop it.
    if (!scope.armed && scope.disarmed) writeSync(2, `${DISARM_LINE}\n`);
    const breach = writeScopeDeny(command, input.cwd);
    if (breach) {
      const output: HookOutput = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: breach,
        },
      };
      emitDeny(breach, output);
    }

    // Private-paths gate, after write-scope and before bypassPermissions /
    // WARDEN_YOLO / yolo-command / the rules pipeline below.
    // `privateHitKind` has its own no-op fast path (no roots/commands
    // configured) ahead of its own parseError fail-closed check - a
    // caller-side parseError pre-check here would short-circuit past that
    // fast path and flag every unparseable command even with privatePaths
    // unconfigured.
    const parsed = parseCommand(command);

    // A too-deep command cannot be evaluated, so the three auto-allow
    // short-circuits below would hand it to the host unchecked. Deny instead:
    // PRD 00113 - "neither session yolo nor skip-permissions may turn it into
    // allow". The attended, non-yolo path keeps today's ask -> unattended deny.
    // Above the private-path ask on purpose: that gate fails closed to `ask`
    // on a parse error and exits, which would leave this guard unreachable.
    // The full evaluation decides, because only it sees a too-deep body behind
    // a wrapper (`timeout 5 bash -c "..."`). A private-path deny goes first:
    // both answers are deny, and the evaluation can outlast the hook timeout.
    const skipsRules =
      input.permission_mode === 'bypassPermissions'
      || process.env.WARDEN_YOLO === 'true'
      || process.env.WARDEN_YOLO === '1'
      || getYoloState(input.session_id) !== null;
    if (skipsRules && parsed.tooDeep) denyUnread(tooDeepDenyReason(command));

    try {
      const kind = privateHitKind(parsed, input.cwd, config.privatePaths ?? EMPTY_PRIVATE_PATHS, process.env);
      privateHit = kind !== 'none';
      limitHit = kind === 'limit';
    } catch (err) {
      failPrivateCheck(config, input, host, err);
    }

    if (privateHit && privateHitDenies(input, host)) emitPrivateDecision(config, input, host, undefined, limitHit);

    if (skipsRules) {
      let mark: Unreadable | undefined;
      try {
        // No cwd: the mark does not depend on it, and the file lookups that need it are slow.
        mark = wardenEvalWithConfig(command, config).unreadable;
      } catch {
        denyUnread('BLOCKED: warden failed to check this command, so yolo and skip-permissions cannot allow it.');
      }
      if (mark === 'too-deep') denyUnread(tooDeepDenyReason(command));
    }
  } else if (input.tool_name !== 'Bash' && input.tool_name) {
    try {
      privateHit = config.privatePaths
        ? toolPrivateHit(
          input.tool_name,
          (input.tool_input ?? {}) as Record<string, unknown>,
          input.cwd,
          config.privatePaths,
          process.env,
        )
        : false;
    } catch (err) {
      failPrivateCheck(config, input, host, err);
    }
  }

  if (privateHit) emitPrivateDecision(config, input, host, undefined, limitHit);

  if (input.tool_name !== 'Bash') {
    process.exit(0);
  }

  // Claude Code sends the internal enum value, not the CLI flag name.
  if (input.permission_mode === 'bypassPermissions') {
    process.exit(0);
  }

  // Auto-allow when WARDEN_YOLO env var is set
  if (process.env.WARDEN_YOLO === 'true' || process.env.WARDEN_YOLO === '1') {
    process.exit(0);
  }

  if (!command || typeof command !== 'string') {
    process.exit(0);
  }

  // Handle YOLO activation/deactivation commands
  const yoloCmd = parseYoloCommand(command);
  if (yoloCmd) {
    if (yoloCmd.action === 'invalid') {
      const reason = `[warden] yolo: ${yoloCmd.error}`;
      emitDeny(reason, {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      });
    }
    let msg: string;
    if (yoloCmd.action === 'activate') {
      const state = activateYolo(input.session_id, yoloCmd.durationMinutes);
      const expiryInfo = state.expiresAt
        ? `until ${new Date(state.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
        : 'full session';
      msg = `[warden] yolo on (${expiryInfo}). Blocked commands still denied.`;
    } else if (yoloCmd.action === 'deactivate') {
      deactivateYolo(input.session_id);
      msg = '[warden] yolo off';
    } else {
      const state = getYoloState(input.session_id);
      if (state) {
        const expiryInfo = state.expiresAt
          ? `until ${new Date(state.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
          : 'full session';
        msg = `[warden] yolo on (${expiryInfo})`;
      } else {
        msg = '[warden] yolo off';
      }
    }
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: msg,
      },
    };
    writeStdout(JSON.stringify(output));
    process.exit(0);
  }

  let result = wardenEvalWithConfig(command, config, input.cwd);
  const elapsed = Date.now() - startTime;

  // Check YOLO mode
  const yoloState = getYoloState(input.session_id);
  if (yoloState) {
    // In YOLO mode, only block alwaysDeny commands (unless bypassDeny is set)
    // and commands warden could not read (always). Those fall through to the
    // normal handling below.
    if (!result.unreadable && (result.decision !== 'deny' || yoloState.bypassDeny)) {
      logDecision(config, input, result, elapsed, true);
      const expiryInfo = yoloState.expiresAt
        ? `until ${new Date(yoloState.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
        : 'full session';
      const output: HookOutput = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          permissionDecisionReason: `[warden] yolo (${expiryInfo})`,
        },
      };
      writeStdout(JSON.stringify(output));
      process.exit(0);
    }
  }

  result = finalizeDecision(result, process.env);

  if (result.decision === 'allow') {
    logDecision(config, input, result, elapsed, false);
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: '[warden] ok',
      },
    };
    writeStdout(JSON.stringify(output));
    process.exit(0);
  }

  if (result.decision === 'deny') {
    logDecision(config, input, result, elapsed, false);
    if (config.notifyOnDeny) {
      const truncated = command.length > 80 ? command.slice(0, 77) + '...' : command;
      sendNotification('Claude Warden', `Blocked: ${truncated}`, config);
    }
    const { reason, systemMessage } = formatSystemMessage('deny', command, result.details, result.reason);
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
      systemMessage,
    };
    emitDeny(reason, output);
  }

  // decision === 'ask' - provide feedback via systemMessage
  logDecision(config, input, result, elapsed, false);
  if (config.notifyOnAsk) {
    const target = result.details.find(d => d.decision === 'ask' && hasSignalTarget(d));
    const message = target?.displayReason ?? command;
    const truncated = message.length > 80 ? message.slice(0, 77) + '...' : message;
    sendNotification('Claude Warden', `Permission needed: ${truncated}`, config);
  }
  const { reason, systemMessage } = formatSystemMessage('ask', command, result.details, result.reason);
  // The upgrade from allow to ask (src/core.ts) carries no per-detail finding,
  // so formatSystemMessage's generic "add an allow rule" help would be
  // misleading here - the real cause is that the user's own rules are gone.
  const finalSystemMessage = result.reason === USER_CONFIG_FAILED_REASON
    ? `${result.reason}\n\n${systemMessage}`
    : systemMessage;
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason,
    },
    systemMessage: finalSystemMessage,
  };
  writeStdout(JSON.stringify(output));
  process.exit(0);
}

main().catch((err) => {
  const msg = `[warden] fatal: ${err?.message ?? err}`;
  if (isUnattended(process.env)) {
    const reason = `${msg} [unattended: ask not answerable, denied - allowlist to permit]`;
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
    emitDeny(reason, output);
  }
  process.stderr.write(`${msg}\n`);
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask' as const,
      permissionDecisionReason: msg,
    },
  };
  writeStdout(JSON.stringify(output));
  process.exit(0);
});
