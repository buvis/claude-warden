import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

/**
 * [D1]: a wrapped runner (xargs, and the transparent command/env/time/
 * timeout/nohup/nice/watch runners) that unwraps a `<shell> -c "<inner>"`
 * subcommand must fail safe to `ask` when the inner body cannot be parsed
 * (too deep to parse), instead of silently falling back to judging the
 * outer shell invocation (e.g. bare `sh`) as an ordinary command.
 */
const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

function nestedIfThenFi(depth: number): string {
  return `${'if true; then '.repeat(depth)}echo hi${'; fi'.repeat(depth)}`;
}

let sandboxHome: string;

beforeEach(() => {
  sandboxHome = mkdtempSync(join(tmpdir(), 'warden-too-deep-subrunner-'));
});

afterEach(() => {
  rmSync(sandboxHome, { recursive: true, force: true });
});

function runHook(command: string): { decision: string | undefined; reason: string | undefined; exitCode: number } {
  const input = JSON.stringify({
    session_id: 'test-too-deep-subrunner',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    cwd: sandboxHome,
    permission_mode: 'default',
  });
  const env = {
    ...process.env,
    HOME: sandboxHome,
    USERPROFILE: sandboxHome,
    WARDEN_YOLO: '',
    WARDEN_UNATTENDED: '',
    CLAUDE_UNATTENDED: '',
  };
  let stdout = '';
  let exitCode = 0;
  try {
    stdout = execFileSync(process.execPath, [HOOK_BIN], {
      input,
      env,
      encoding: 'utf-8',
      timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err: any) {
    stdout = err.stdout ?? '';
    exitCode = err.status ?? 1;
  }
  let decision: string | undefined;
  let reason: string | undefined;
  try {
    const output = JSON.parse(stdout)?.hookSpecificOutput;
    decision = output?.permissionDecision;
    reason = output?.permissionDecisionReason;
  } catch {
    decision = undefined;
  }
  return { decision, reason, exitCode };
}

describe('wrapped-runner too-deep inner shell body fails safe at the hook level (D1)', () => {
  const TOO_DEEP_INNER = nestedIfThenFi(2000);

  it('asks on xargs sh -c "<too-deep inner>", mentioning the subcommand could not be resolved safely', () => {
    const { decision, reason, exitCode } = runHook(`xargs sh -c "${TOO_DEEP_INNER}"`);
    expect(decision).toBe('ask');
    expect(reason).toContain('could not be resolved safely');
    expect(exitCode).toBe(0);
  }, 10000);

  it('the same too-deep body wrapped by bare sh alone (no xargs) does not produce this reason', () => {
    // Contrast: without the xargs wrapper, `sh -c "<too-deep inner>"` is
    // itself a too-deep top-level command and asks via the unrelated
    // "unparseable command" path, never the xargs-subcommand wording -
    // proving the xargs test above is pinned to the wrapper's own
    // fail-safe behavior, not to the generic too-deep-command path.
    const { decision, reason } = runHook(`sh -c "${TOO_DEEP_INNER}"`);
    expect(decision).toBe('ask');
    expect(reason).not.toContain('could not be resolved safely');
  }, 10000);

  it('allows xargs sh -c "echo hi" (safe inner), no regression from the fix', () => {
    const { decision, exitCode } = runHook('xargs sh -c "echo hi"');
    expect(decision).toBe('allow');
    expect(exitCode).toBe(0);
  }, 10000);
});
