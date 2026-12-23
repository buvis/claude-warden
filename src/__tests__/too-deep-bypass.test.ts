import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { parseCommand } from '../parser';
import { activateYolo, deactivateYolo } from '../yolo';

/**
 * [D1]: a too-deep command (bracket nesting past MAX_NESTING_DEPTH=200, or a
 * RangeError from deep AST recursion) cannot be safely parsed/evaluated.
 * Today it only ever asks (attended) or denies via the WARDEN_UNATTENDED
 * ask->deny gate. This adds: deny (not allow, not pass-through) when a
 * bypass is active (bypassPermissions, WARDEN_YOLO, session yolo); the
 * too-deep status must survive a nested `<shell> -c "..."` parse; and an
 * unquoted `#` comment's bracket characters must never count toward the
 * nesting-depth scan.
 */
const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

function parens(depth: number): string {
  return `${'('.repeat(depth)}true${')'.repeat(depth)}`;
}

// Matches the nesting shape already used by the committed
// refuses_nesting_past_the_depth_cap suite in parser.test.ts: a nested
// compound group, with the probe command chained AFTER it (not textually
// inside it) - a command's own subshell body is not recursed into for
// command extraction, so embedding sudo inside the parens themselves would
// hide it from the evaluator regardless of nesting.
function braceThenChain(depth: number, chained: string): string {
  return `${'{'.repeat(depth)}:${'}'.repeat(depth)} && ${chained}`;
}

function nestedIfThenFi(depth: number): string {
  return `${'if true; then '.repeat(depth)}echo hi${'; fi'.repeat(depth)}`;
}

let sandboxHome: string;

beforeEach(() => {
  sandboxHome = mkdtempSync(join(tmpdir(), 'warden-too-deep-'));
});

afterEach(() => {
  rmSync(sandboxHome, { recursive: true, force: true });
});

function runHook(
  command: string,
  extraEnv: Record<string, string> = {},
  opts: { sessionId?: string; permissionMode?: string } = {},
): { decision: string | undefined; reason: string | undefined; exitCode: number } {
  const input = JSON.stringify({
    session_id: opts.sessionId ?? 'test-too-deep',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    cwd: sandboxHome,
    permission_mode: opts.permissionMode ?? 'default',
  });
  const env = {
    ...process.env,
    HOME: sandboxHome,
    USERPROFILE: sandboxHome,
    WARDEN_YOLO: '',
    WARDEN_UNATTENDED: '',
    CLAUDE_UNATTENDED: '',
    ...extraEnv,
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

describe('too-deep command, no bypass active (unchanged baseline)', () => {
  const TOO_DEEP_CMD = parens(201);

  it('asks with a reason mentioning "unparseable command" when attended', () => {
    const { decision, reason, exitCode } = runHook(TOO_DEEP_CMD);
    expect(decision).toBe('ask');
    expect(reason).toContain('unparseable command');
    expect(exitCode).toBe(0);
  }, 10000);

  it('denies with exit code 2 when WARDEN_UNATTENDED=1', () => {
    const { decision, exitCode } = runHook(TOO_DEEP_CMD, { WARDEN_UNATTENDED: '1' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('denies with exit code 2 when WARDEN_UNATTENDED=true', () => {
    const { decision, exitCode } = runHook(TOO_DEEP_CMD, { WARDEN_UNATTENDED: 'true' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);
});

describe('too-deep command under an active bypass: deny, not allow', () => {
  const TOO_DEEP_CMD = parens(201);
  let sessionId: string;

  afterEach(() => {
    if (sessionId) deactivateYolo(sessionId);
  });

  it('denies under permission_mode bypassPermissions', () => {
    const { decision, exitCode } = runHook(TOO_DEEP_CMD, {}, { permissionMode: 'bypassPermissions' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('denies under WARDEN_YOLO=true and WARDEN_YOLO=1', () => {
    for (const value of ['true', '1']) {
      const { decision, exitCode } = runHook(TOO_DEEP_CMD, { WARDEN_YOLO: value });
      expect(decision, `WARDEN_YOLO=${value}`).toBe('deny');
      expect(exitCode, `WARDEN_YOLO=${value}`).toBe(2);
    }
  }, 10000);

  it('denies under an active session-yolo state', () => {
    sessionId = `test-too-deep-yolo-${randomUUID()}`;
    activateYolo(sessionId, null);
    const { decision, exitCode } = runHook(TOO_DEEP_CMD, {}, { sessionId });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  // Contrast: the identical command with no bypass active still only asks
  // (see previous describe block) - the deny above is caused by the bypass,
  // not by the command itself always denying.
  it('the same bypass does not deny an ordinary safe command', () => {
    const { decision, exitCode } = runHook('echo hi', {}, { permissionMode: 'bypassPermissions' });
    expect(decision).not.toBe('deny');
    expect(exitCode).toBe(0);
  }, 10000);
});

describe('too-deep command under an active bypass, write-scope fence armed', () => {
  // CLAUDE_UNATTENDED=1 arms the autopilot write-scope fence (src/write-scope.ts).
  // Its own tooDeep check must also deny under bypass, same as the core evaluator.
  const TOO_DEEP_CMD = parens(201);
  let sessionId: string;

  afterEach(() => {
    if (sessionId) deactivateYolo(sessionId);
  });

  it('denies under bypassPermissions with the fence armed', () => {
    const { decision, exitCode } = runHook(
      TOO_DEEP_CMD,
      { CLAUDE_UNATTENDED: '1' },
      { permissionMode: 'bypassPermissions' },
    );
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('denies under WARDEN_YOLO=1 with the fence armed', () => {
    const { decision, exitCode } = runHook(TOO_DEEP_CMD, { CLAUDE_UNATTENDED: '1', WARDEN_YOLO: '1' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('denies under an active session-yolo state with the fence armed', () => {
    sessionId = `test-too-deep-writescope-${randomUUID()}`;
    activateYolo(sessionId, null);
    const { decision, exitCode } = runHook(TOO_DEEP_CMD, { CLAUDE_UNATTENDED: '1' }, { sessionId });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);
});

describe('tooDeep survives a nested `<shell> -c "..."` parse', () => {
  // The outer `bash -c "..."` string carries zero ()[]{} characters, so the
  // top-level bracket scan on the wrapper itself would not flag it. Only the
  // recursive parse of the -c body (deep enough to overflow AST recursion)
  // can discover this is too-deep. 2000 is comfortably past the overflow
  // threshold measured directly against unbash.parse() (1000 still parses
  // cleanly, 2000+ reliably throws RangeError on Node 20-26).
  const INNER_TOO_DEEP = nestedIfThenFi(2000);
  const WRAPPED = `bash -c "${INNER_TOO_DEEP}"`;

  it('the outer wrapper itself has no bracket characters', () => {
    expect(WRAPPED).not.toMatch(/[()[\]{}]/);
  });

  it('denies the whole command under bypassPermissions', () => {
    const { decision, exitCode } = runHook(WRAPPED, {}, { permissionMode: 'bypassPermissions' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);
});

describe('nesting-depth scan ignores an unquoted shell comment', () => {
  it('does not count bracket characters after an unquoted # toward depth', () => {
    const command = `echo hi # ${'('.repeat(260)}`;
    const { decision, exitCode } = runHook(command);
    // echo is a built-in always-allow; if the comment's parens were
    // (incorrectly) counted, this would instead ask/deny as too-deep.
    expect(decision).toBe('allow');
    expect(exitCode).toBe(0);
  }, 10000);

  it('parser result: visible depth 5 with a 260-paren comment is not tooDeep', () => {
    const result = parseCommand(`echo hi # ${'('.repeat(260)}`);
    expect(result.tooDeep).toBeFalsy();
    expect(result.parseError).toBe(false);
  });

  it('parser result: the same bracket count, unquoted (not a comment), is tooDeep', () => {
    const result = parseCommand(parens(201));
    expect(result.tooDeep).toBe(true);
    expect(result.parseError).toBe(true);
  });

  it('brackets inside a quoted string still count toward depth', () => {
    // Quotes suppress shell expansion but must not hide the characters from
    // the raw depth-cap scan - this is a deliberate design choice (brackets
    // counted "everywhere, including inside quotes and heredocs").
    const quoted = `echo '${'('.repeat(201)}x${')'.repeat(201)}'`;
    const { decision, reason } = runHook(quoted);
    expect(decision).toBe('ask');
    expect(reason).toContain('unparseable command');
  }, 10000);
});

describe('nesting depth alone never suppresses the unrelated sudo always-deny rule', () => {
  it('depth 150 (comfortably under the cap), sudo chained alongside it, still denies', () => {
    const { decision, exitCode } = runHook(braceThenChain(150, 'sudo id'));
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('depth 200 (boundary: not too-deep), sudo chained alongside it, still denies', () => {
    const { decision, exitCode } = runHook(braceThenChain(200, 'sudo id'));
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  // At 201 the whole command is too-deep, so sudo itself is unreachable by
  // the evaluator - the safe outcome is still deny, not a silent allow,
  // which is exactly the new bypass behavior under test above.
  it('depth 201 (boundary: too-deep), sudo chained alongside it, still denies under bypass', () => {
    const { decision, exitCode } = runHook(
      braceThenChain(201, 'sudo id'),
      {},
      { permissionMode: 'bypassPermissions' },
    );
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('parser result: depth 200 parses cleanly and finds sudo; depth 201 is tooDeep', () => {
    const at200 = parseCommand(braceThenChain(200, 'sudo id'));
    expect(at200.tooDeep).toBeFalsy();
    expect(at200.parseError).toBe(false);
    expect(at200.commands.some(c => c.command === 'sudo')).toBe(true);

    const at201 = parseCommand(braceThenChain(201, 'sudo id'));
    expect(at201.tooDeep).toBe(true);
    expect(at201.parseError).toBe(true);
  });
});
