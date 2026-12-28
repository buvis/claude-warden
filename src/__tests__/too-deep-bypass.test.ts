import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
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

describe('unreadable command: decision per mode and per mark', () => {
  type Mode =
    | 'normal'
    | 'unattended'
    | 'session yolo'
    | 'timed yolo'
    | 'bypassDeny yolo'
    | 'session yolo, unattended'
    | 'bypassPermissions'
    | 'WARDEN_YOLO'
    | 'WARDEN_YOLO=true';
  type Outcome = { decision: string | undefined; exitCode: number };

  const ASK: Outcome = { decision: 'ask', exitCode: 0 };
  const DENY: Outcome = { decision: 'deny', exitCode: 2 };
  const NO_ANSWER: Outcome = { decision: undefined, exitCode: 0 };
  const ALLOW: Outcome = { decision: 'allow', exitCode: 0 };

  const TOO_DEEP = `timeout 5 bash -c "${nestedIfThenFi(2000)}"`;
  const TOO_DEEP_SHELL = `bash -c "${nestedIfThenFi(2000)}"`;
  const TOO_DEEP_NOHUP = `nohup bash -c "${nestedIfThenFi(2000)}"`;
  const TOO_DEEP_ENV_CHAIN = `${'env '.repeat(12)}ls`;
  const SYNTAX = 'echo "';
  const SYNTAX_IN_SHELL = `bash -c '${SYNTAX}'`;

  let sessionId: string | undefined;

  afterEach(() => {
    if (sessionId) deactivateYolo(sessionId);
    sessionId = undefined;
  });

  function runHookInMode(mode: Mode, command: string): ReturnType<typeof runHook> {
    if (mode.includes('yolo')) {
      sessionId = `test-unreadable-yolo-${randomUUID()}`;
      if (mode === 'timed yolo') activateYolo(sessionId, 10);
      else if (mode === 'bypassDeny yolo') activateYolo(sessionId, null, true);
      else activateYolo(sessionId, null);
    }
    const env: Record<string, string> =
      mode === 'unattended' || mode === 'session yolo, unattended' ? { WARDEN_UNATTENDED: '1' }
      : mode === 'WARDEN_YOLO' ? { WARDEN_YOLO: '1' }
      : mode === 'WARDEN_YOLO=true' ? { WARDEN_YOLO: 'true' }
      : {};
    return runHook(command, env, {
      sessionId,
      permissionMode: mode === 'bypassPermissions' ? 'bypassPermissions' : undefined,
    });
  }

  function runInMode(mode: Mode, command: string): Outcome {
    const { decision, exitCode } = runHookInMode(mode, command);
    return { decision, exitCode };
  }

  describe('the mark alone', () => {
    it.each<[Mode, string, Outcome]>([
      ['normal', 'ask', ASK],
      ['unattended', 'deny', DENY],
      ['session yolo', 'deny', DENY],
      ['bypassPermissions', 'deny', DENY],
      ['WARDEN_YOLO', 'deny', DENY],
      ['WARDEN_YOLO=true', 'deny', DENY],
      ['timed yolo', 'deny', DENY],
      ['bypassDeny yolo', 'deny', DENY],
    ])('too-deep, %s: %s', (mode, _label, expected) => {
      expect(runInMode(mode, TOO_DEEP)).toEqual(expected);
    }, 15000);

    describe.each<[Mode]>([['session yolo'], ['bypassPermissions'], ['WARDEN_YOLO']])(
      'too-deep in other wrappers, %s',
      (mode) => {
        it.each([
          ['a nohup shell body', TOO_DEEP_NOHUP],
          ['a chain of 12 env wrappers', TOO_DEEP_ENV_CHAIN],
        ])('%s: deny', (_label, command) => {
          expect(runInMode(mode, command)).toEqual(DENY);
        }, 15000);
      },
    );

    it.each<[Mode]>([['bypassPermissions'], ['WARDEN_YOLO']])(
      'too-deep, %s: the deny reason names the nesting',
      (mode) => {
        const { decision, reason } = runHookInMode(mode, TOO_DEEP);
        expect(decision).toBe('deny');
        expect(reason).toContain('nests deeper');
      },
      15000,
    );

    it.each<[Mode, string, Outcome]>([
      ['normal', 'ask', ASK],
      ['unattended', 'deny', DENY],
      ['session yolo', 'ask', ASK],
      ['timed yolo', 'ask', ASK],
      ['bypassDeny yolo', 'ask', ASK],
      ['session yolo, unattended', 'deny', DENY],
      ['bypassPermissions', 'no answer', NO_ANSWER],
      ['WARDEN_YOLO', 'no answer', NO_ANSWER],
    ])('syntax, %s: %s', (mode, _label, expected) => {
      expect(runInMode(mode, SYNTAX)).toEqual(expected);
    }, 15000);

    it.each<[Mode, string, string, Outcome]>([
      ['session yolo', SYNTAX_IN_SHELL, 'ask', ASK],
      ['session yolo', `timeout 5 ${SYNTAX_IN_SHELL}`, 'ask', ASK],
      ['bypassPermissions', SYNTAX_IN_SHELL, 'no answer', NO_ANSWER],
      ['WARDEN_YOLO', SYNTAX_IN_SHELL, 'no answer', NO_ANSWER],
    ])('syntax in a shell body, %s, %s: %s', (mode, command, _label, expected) => {
      expect(runInMode(mode, command)).toEqual(expected);
    }, 15000);
  });

  describe('the mark next to a denied command', () => {
    it.each<[Mode, string, Outcome]>([
      ['normal', 'deny', DENY],
      ['unattended', 'deny', DENY],
      ['session yolo', 'deny', DENY],
      ['bypassPermissions', 'deny', DENY],
      ['WARDEN_YOLO', 'deny', DENY],
    ])('sudo plus too-deep, %s: %s', (mode, _label, expected) => {
      expect(runInMode(mode, `sudo ls; ${TOO_DEEP}`)).toEqual(expected);
    }, 15000);

    // The whole line does not parse, so there is no sudo to deny: only the mark counts.
    it.each<[Mode, string, Outcome]>([
      ['normal', 'ask', ASK],
      ['unattended', 'deny', DENY],
      ['session yolo', 'ask', ASK],
      ['bypassPermissions', 'no answer', NO_ANSWER],
      ['WARDEN_YOLO', 'no answer', NO_ANSWER],
    ])('sudo plus an unparseable line, %s: %s',(mode, _label, expected) => {
      expect(runInMode(mode, `sudo ls; ${SYNTAX}`)).toEqual(expected);
    }, 15000);

    // Here the outer line parses and only the shell body does not, so sudo is
    // visible to the evaluator beside the mark.
    it.each<[Mode, string, Outcome]>([
      ['normal', 'deny', DENY],
      ['session yolo', 'deny', DENY],
      ['bypassPermissions', 'no answer', NO_ANSWER],
      ['WARDEN_YOLO', 'no answer', NO_ANSWER],
    ])('sudo plus a shell body with a syntax error, %s: %s', (mode, _label, expected) => {
      expect(runInMode(mode, `sudo ls; ${SYNTAX_IN_SHELL}`)).toEqual(expected);
    }, 15000);
  });

  describe('a readable denied command, no mark', () => {
    it.each<[Mode, string, Outcome]>([
      ['bypassPermissions', 'no answer', NO_ANSWER],
      ['WARDEN_YOLO', 'no answer', NO_ANSWER],
      ['bypassDeny yolo', 'allow', ALLOW],
    ])('sudo, %s: %s', (mode, _label, expected) => {
      expect(runInMode(mode, 'sudo ls')).toEqual(expected);
    }, 15000);
  });

  describe('the mark behind an early answer for the wrapper', () => {
    type Row = { config?: string; name: string; command: string; expected: Partial<Record<Mode, Outcome>> };

    const ALLOW_TIMEOUT = 'alwaysAllow:\n  - timeout\n';
    const DENY_TIMEOUT = 'alwaysDeny:\n  - timeout\n';
    const DENY_SH = 'alwaysDeny:\n  - sh\n';
    const BAD_SH = `sh -c '${SYNTAX}'`;
    const NO_ANSWER_ON_BYPASS = { bypassPermissions: NO_ANSWER, WARDEN_YOLO: NO_ANSWER };
    const DENY_UNLESS_ATTENDED = {
      normal: ASK, unattended: DENY, 'session yolo': DENY, bypassPermissions: DENY, WARDEN_YOLO: DENY,
    };

    const rows: Row[] = [
      { name: 'too-deep >> ~/.bashrc', command: `${TOO_DEEP} >> ~/.bashrc`, expected: DENY_UNLESS_ATTENDED },
      {
        name: 'syntax >> ~/.bashrc', command: `xargs ${BAD_SH} >> ~/.bashrc`,
        expected: { normal: ASK, 'session yolo': ASK, ...NO_ANSWER_ON_BYPASS },
      },
      { config: ALLOW_TIMEOUT, name: 'too-deep, timeout allowed', command: TOO_DEEP, expected: DENY_UNLESS_ATTENDED },
      {
        config: ALLOW_TIMEOUT, name: 'syntax, timeout allowed', command: `timeout 5 ${SYNTAX_IN_SHELL}`,
        expected: { normal: ASK, unattended: DENY, 'session yolo': ASK },
      },
      {
        config: DENY_TIMEOUT, name: 'too-deep, timeout denied', command: TOO_DEEP,
        expected: { ...DENY_UNLESS_ATTENDED, normal: DENY, 'bypassDeny yolo': DENY },
      },
      {
        config: DENY_SH, name: 'syntax >> ~/.bashrc, sh denied', command: `xargs ${BAD_SH} >> ~/.bashrc`,
        expected: { normal: DENY, 'session yolo': DENY, ...NO_ANSWER_ON_BYPASS },
      },
      {
        config: ALLOW_TIMEOUT + DENY_SH, name: 'syntax, timeout allowed, sh denied', command: `timeout 5 ${BAD_SH}`,
        expected: { normal: DENY, 'session yolo': DENY, ...NO_ANSWER_ON_BYPASS },
      },
      {
        name: 'sudo >> ~/.bashrc', command: 'timeout 5 sudo ls >> ~/.bashrc',
        expected: { normal: DENY, 'session yolo': DENY, ...NO_ANSWER_ON_BYPASS },
      },
      { name: 'too-deep in ./fd', command: `./fd -x ${TOO_DEEP_SHELL}`, expected: DENY_UNLESS_ATTENDED },
      { name: 'too-deep in $T', command: `T=fd; $T -x ${TOO_DEEP_SHELL}`, expected: DENY_UNLESS_ATTENDED },
      { config: ALLOW_TIMEOUT, name: 'ls, timeout allowed', command: 'timeout 5 ls', expected: { normal: ALLOW } },
      { config: ALLOW_TIMEOUT, name: 'sudo, timeout allowed', command: 'timeout 5 sudo ls', expected: { normal: ALLOW } },
      {
        name: 'readable body >> ~/.bashrc', command: 'timeout 5 bash -c "ls" >> ~/.bashrc',
        expected: { normal: ASK, 'session yolo': ALLOW },
      },
      {
        name: 'echo >> ~/.bashrc', command: 'echo x >> ~/.bashrc',
        expected: { normal: ASK, 'session yolo': ALLOW },
      },
    ];
    const cases = rows.flatMap(({ expected, ...row }) =>
      (Object.entries(expected) as [Mode, Outcome][]).map(([mode, outcome]) => ({
        ...row, mode, outcome, label: outcome.decision ?? 'no answer',
      })));

    it.each(cases)('$name, $mode: $label', ({ config, command, mode, outcome }) => {
      if (config) {
        mkdirSync(join(sandboxHome, '.claude'));
        writeFileSync(join(sandboxHome, '.claude', 'warden.yaml'), config);
      }
      expect(runInMode(mode, command)).toEqual(outcome);
    }, 15000);
  });

  describe('readable commands under session yolo', () => {
    it('denies a denied command next to an unknown command substitution', () => {
      expect(runInMode('session yolo', 'sudo ls; echo $(unknowncmd)')).toEqual(DENY);
    }, 15000);

    it('allows a safe command', () => {
      expect(runInMode('session yolo', 'echo hi')).toEqual(ALLOW);
    }, 15000);

    it('allows an unknown command', () => {
      expect(runInMode('session yolo', 'frobnicate x')).toEqual(ALLOW);
    }, 15000);
  });
});
