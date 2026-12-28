import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, resolve, join } from 'path';
import { randomUUID } from 'crypto';
import { activateYolo } from '../yolo';

/**
 * WARDEN_UNATTENDED: in an unattended run (e.g. the autopilot loop) there is no
 * human to answer an interactive permission prompt, so an `ask` decision blocks
 * the run forever. (Observed 2026-06-30: a subagent's `chmod +x` sat on the
 * prompt 1h51m before being denied, stranding the whole loop.) When
 * WARDEN_UNATTENDED is set, the hook converts `ask` -> `deny` so the run fails
 * fast instead of hanging. `allow` and `deny` are unchanged, so warden's catch
 * (and its allowlist escape hatch) are preserved.
 *
 * These spawn the built hook (dist/index.cjs) end-to-end with a sandboxed HOME
 * so the developer's real warden.yaml / audit log cannot skew the result.
 */
const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

let sandboxHome: string;

beforeEach(() => {
  sandboxHome = mkdtempSync(join(tmpdir(), 'warden-unattended-'));
});

afterEach(() => {
  rmSync(sandboxHome, { recursive: true, force: true });
});

function runHook(
  command: string,
  extraEnv: Record<string, string>,
  cwd: string = sandboxHome,
  sessionId: string = 'test-unattended',
): { decision: string | undefined; reason: string | undefined; exitCode: number; systemMessage: string | undefined } {
  const input = JSON.stringify({
    session_id: sessionId,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    cwd,
    permission_mode: 'default',
  });
  const env = {
    ...process.env,
    HOME: sandboxHome,
    USERPROFILE: sandboxHome,
    WARDEN_YOLO: '', // never let an ambient yolo skew the test
    ...extraEnv,
  };
  let stdout = '';
  let exitCode = 0;
  try {
    stdout = execFileSync(process.execPath, [HOOK_BIN], {
      input,
      env,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err: any) {
    stdout = err.stdout ?? '';
    exitCode = err.status ?? 1;
  }
  let decision: string | undefined;
  let reason: string | undefined;
  let systemMessage: string | undefined;
  try {
    const parsed = JSON.parse(stdout);
    const output = parsed?.hookSpecificOutput;
    decision = output?.permissionDecision;
    reason = output?.permissionDecisionReason;
    systemMessage = parsed?.systemMessage;
  } catch {
    decision = undefined;
  }
  return { decision, reason, exitCode, systemMessage };
}

describe('WARDEN_UNATTENDED ask->deny gate', () => {
  // chmod +x is the exact command that deadlocked the autopilot loop.
  const ASK_CMD = 'chmod +x /tmp/example-script.sh';

  it('precondition: chmod +x asks when attended', () => {
    const { decision, exitCode } = runHook(ASK_CMD, {});
    expect(decision).toBe('ask');
    expect(exitCode).toBe(0);
  });

  it('converts ask -> deny when WARDEN_UNATTENDED=1', () => {
    const { decision, exitCode } = runHook(ASK_CMD, { WARDEN_UNATTENDED: '1' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  });

  it('accepts WARDEN_UNATTENDED=true as well', () => {
    const { decision, exitCode } = runHook(ASK_CMD, { WARDEN_UNATTENDED: 'true' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  });

  it('leaves allow untouched under WARDEN_UNATTENDED', () => {
    const { decision, exitCode } = runHook('ls -la', { WARDEN_UNATTENDED: '1' });
    expect(decision).toBe('allow');
    expect(exitCode).toBe(0);
  });

  it('leaves deny untouched under WARDEN_UNATTENDED', () => {
    const { decision, exitCode } = runHook('shutdown -h now', { WARDEN_UNATTENDED: '1' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  });
});

describe('deep_nesting_denies_when_unattended', () => {
  // Depth exactly 500, matching the PRD's own depth-500 example - deep
  // enough to trip the depth cap (MAX_NESTING_DEPTH=200) without relying on
  // an arbitrarily huge (50,000-bracket) input that could itself cause
  // problems unrelated to the depth-cap behavior under test.
  const DEEP_CMD = `${'{'.repeat(500)}:${'}'.repeat(500)}`;

  it('gives ask quickly, with no fatal text, when attended', () => {
    const { decision, exitCode, reason } = runHook(DEEP_CMD, {});
    expect(decision).toBe('ask');
    expect(reason).toContain('unparseable command');
    expect(exitCode).toBe(0);
    expect(reason ?? '').not.toContain('fatal');
  }, 5000);

  it('gives deny, exit code 2 when WARDEN_UNATTENDED=1, with no fatal/uncaught-exception text in stderr', () => {
    const input = JSON.stringify({
      session_id: 'test-unattended',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: DEEP_CMD },
      cwd: sandboxHome,
      permission_mode: 'default',
    });
    const env = {
      ...process.env,
      HOME: sandboxHome,
      USERPROFILE: sandboxHome,
      WARDEN_YOLO: '',
      WARDEN_UNATTENDED: '1',
    };
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    try {
      stdout = execFileSync(process.execPath, [HOOK_BIN], {
        input,
        env,
        encoding: 'utf-8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      stdout = err.stdout ?? '';
      stderr = err.stderr ?? '';
      exitCode = err.status ?? 1;
    }
    const output = JSON.parse(stdout)?.hookSpecificOutput;
    expect(output?.permissionDecision).toBe('deny');
    expect(exitCode).toBe(2);
    expect(output?.permissionDecisionReason).toContain('unparseable command');
    expect(output?.permissionDecisionReason).toContain('[unattended: ask not answerable, denied');
    expect(output?.permissionDecisionReason).toContain('allowlist to permit]');
    expect(stderr).not.toMatch(/fatal|uncaught exception/i);
  }, 5000);
});

describe('fatal_error_denies_when_unattended', () => {
  // Raw stdin `null` throws at `input.hook_event_name`, reaching the
  // main().catch fatal handler - no test hook needed.
  function runRawHook(
    rawStdin: string,
    extraEnv: Record<string, string>,
  ): { decision: string | undefined; reason: string | undefined; exitCode: number } {
    const env = {
      ...process.env,
      HOME: sandboxHome,
      USERPROFILE: sandboxHome,
      WARDEN_YOLO: '',
      ...extraEnv,
    };
    let stdout = '';
    let exitCode = 0;
    try {
      stdout = execFileSync(process.execPath, [HOOK_BIN], {
        input: rawStdin,
        env,
        encoding: 'utf-8',
        timeout: 5000,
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

  it('gives ask, exit code 0 when attended (today)', () => {
    const { decision, exitCode } = runRawHook('null', {});
    expect(decision).toBe('ask');
    expect(exitCode).toBe(0);
  });

  it('gives deny, exit code 2 when WARDEN_UNATTENDED=1, with the required unattended reason suffix', () => {
    const { decision, reason, exitCode } = runRawHook('null', { WARDEN_UNATTENDED: '1' });
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
    expect(reason).toContain('[unattended: ask not answerable, denied - allowlist to permit]');
  });
});

describe('user config that fails to parse (attended hook)', () => {
  // One extra leading space before `rules:` makes the YAML parser throw.
  const BROKEN_USER_YAML = 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n    default: allow\n';
  const VALID_USER_YAML = 'alwaysDeny:\n  - git\nrules:\n  - command: ls\n    default: allow\n';
  const ATTENDED = { WARDEN_UNATTENDED: '', CLAUDE_UNATTENDED: '' };
  // The reason PRD 00100 fixes for an allow upgraded to ask.
  const UPGRADE_REASON = 'user config ~/.claude/warden.yaml failed to parse; allow upgraded to ask (run warden validate)';
  let cwd: string;

  beforeEach(() => {
    // Separate cwd, so the user file is never also read as the project config.
    cwd = mkdtempSync(join(tmpdir(), 'warden-badcfg-hook-cwd-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeUserYaml(text: string): void {
    mkdirSync(join(sandboxHome, '.claude'), { recursive: true });
    writeFileSync(join(sandboxHome, '.claude', 'warden.yaml'), text);
  }

  it('user_config_parse_error_upgrades_allow_to_ask', () => {
    writeUserYaml(BROKEN_USER_YAML);
    // pwd and echo are built-in allows the fixture never names, so the upgrade
    // must hold for any allow, not for a fixed list of commands.
    for (const command of ['ls -la', 'cat README.md', 'git status', 'pwd', 'echo hi']) {
      const { decision, reason, exitCode } = runHook(command, ATTENDED, cwd);
      expect(decision, command).toBe('ask');
      expect(exitCode, command).toBe(0);
      expect(reason, command).toContain('failed to parse');
      expect(reason, command).toContain(UPGRADE_REASON);
    }
  });

  it('upgrade reason also appears in the hook systemMessage', () => {
    writeUserYaml(BROKEN_USER_YAML);
    const { systemMessage } = runHook('ls -la', ATTENDED, cwd);
    expect(systemMessage).toContain(UPGRADE_REASON);
  });

  it('user_config_parse_error_leaves_ask_unchanged', () => {
    // An unknown command asks with no user config at all: the baseline.
    const command = 'some-unknown-command --dangerous';
    const baseline = runHook(command, ATTENDED, cwd);
    expect(baseline.decision).toBe('ask');
    writeUserYaml(BROKEN_USER_YAML);
    const result = runHook(command, ATTENDED, cwd);
    expect(result.decision).toBe('ask');
    expect(result.exitCode).toBe(0);
    // Only an allow is upgraded; an ask keeps the evaluator's own reason.
    expect(result.reason).toBe(baseline.reason);
    expect(result.reason ?? '').not.toContain('failed to parse');
  });

  it('user_config_parse_error_keeps_deny', () => {
    // Built-in always-denies, evaluated first with no user config at all.
    // sudo and reboot do not contain "shutdown".
    const denies = ['shutdown -h now', 'ls -la && shutdown -h now', 'sudo ls', 'reboot'];
    const baseline = new Map(denies.map(command => [command, runHook(command, ATTENDED, cwd)]));
    for (const command of denies) {
      expect(baseline.get(command)!.decision, command).toBe('deny');
    }
    writeUserYaml(BROKEN_USER_YAML);
    // A broken config must not soften a deny to ask, nor rewrite its reason.
    for (const command of denies) {
      const { decision, reason, exitCode } = runHook(command, ATTENDED, cwd);
      expect(decision, command).toBe('deny');
      expect(exitCode, command).toBe(2);
      expect(reason, command).toBe(baseline.get(command)!.reason);
      expect(reason ?? '', command).not.toContain('failed to parse');
    }
  });

  it('missing_user_config_is_not_a_failed_config', () => {
    const { decision, reason, exitCode } = runHook('ls -la', ATTENDED, cwd);
    expect(decision).toBe('allow');
    expect(exitCode).toBe(0);
    expect(reason ?? '').not.toContain('failed to parse');
  });

  it('valid_user_config_is_not_a_failed_config', () => {
    writeUserYaml(VALID_USER_YAML);
    const ls = runHook('ls -la', ATTENDED, cwd);
    expect(ls.decision).toBe('allow');
    expect(ls.reason ?? '').not.toContain('failed to parse');
    expect(runHook('git status', ATTENDED, cwd).decision).toBe('deny');
  });

  // An ordinary ask (one the evaluator itself produced, not the allow->ask
  // upgrade) must keep its plain systemMessage even while userConfigFailed is
  // set - the upgrade help text ("your rules are gone") would be misleading
  // for a reason the broken config never caused.
  it('ordinary_ask_keeps_plain_systemMessage_despite_failed_user_config', () => {
    const command = 'some-unknown-command --dangerous';
    const baseline = runHook(command, ATTENDED, cwd);
    expect(baseline.decision).toBe('ask');
    writeUserYaml(BROKEN_USER_YAML);
    const broken = runHook(command, ATTENDED, cwd);
    expect(broken.decision).toBe('ask');
    expect(broken.systemMessage).toBe(baseline.systemMessage);
    expect(broken.systemMessage ?? '').not.toContain(UPGRADE_REASON);
  });

  // WARDEN_UNATTENDED converts ask->deny regardless of why the decision is
  // ask - including an allow the broken-config upgrade turned into ask. An
  // unattended run with no usable user config must deny, not hang on an ask
  // it can never upgrade to (PRD 00100: unattended still turns ask into deny).
  it('unattended_denies_when_broken_user_config_upgraded_allow_to_ask', () => {
    writeUserYaml(BROKEN_USER_YAML);
    const { decision, reason, exitCode } = runHook('ls -la', { WARDEN_UNATTENDED: '1' }, cwd);
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
    expect(reason ?? '').toContain(UPGRADE_REASON);
  });

  // A session YOLO activation must still allow despite a broken user config:
  // the allow->ask upgrade happens before the YOLO check, but YOLO allows
  // anything that is not a deny, so the ask it produces is still let through.
  it('session_yolo_still_allows_despite_failed_user_config', () => {
    writeUserYaml(BROKEN_USER_YAML);
    const sessionId = `test-yolo-badcfg-${randomUUID()}`;
    activateYolo(sessionId, null);
    try {
      const { decision, exitCode } = runHook('ls -la', ATTENDED, cwd, sessionId);
      expect(decision).toBe('allow');
      expect(exitCode).toBe(0);
    } finally {
      try { unlinkSync(join(tmpdir(), `claude-warden-yolo-${sessionId}`)); } catch { /* best-effort */ }
    }
  });
});

describe('Claude hook output bytes', () => {
  const ASK_CMD = 'chmod +x /tmp/example-script.sh';
  const DEEP_CMD = `${'{'.repeat(500)}:${'}'.repeat(500)}`;
  const BROKEN_USER_YAML = 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n    default: allow\n';
  const UPGRADE_REASON = 'user config ~/.claude/warden.yaml failed to parse; allow upgraded to ask (run warden validate)';
  const FATAL = "[warden] fatal: Cannot read properties of null (reading 'hook_event_name')";
  const SUFFIX = ' [unattended: ask not answerable, denied - allowlist to permit]';
  const ASK_HELP = 'To auto-allow, add to ~/.claude/warden.yaml:\n';
  const YOLO_HELP = '- Temporarily allow all → `/warden:yolo`';
  const allowRuleHelp = (name: string) =>
    `To allow "${name}", add to ~/.claude/warden.yaml:\nrules:\n`
    + '  # override: true also drops the built-in argument checks for this command.\n'
    + `  - command: "${name}"\n    default: allow\n    override: true`;

  interface Probe {
    name: string;
    command: string | null; // null sends a raw `null` payload, the fatal-error probe
    unattended: string;
    userYaml?: string;
    decision: string;
    reason: string;
    systemMessage?: string;
    stderr: string;
    status: number;
  }

  const ask = { decision: 'ask', stderr: '', status: 0 };
  const deny = (reason: string) => ({ decision: 'deny', reason, stderr: `${reason}\n`, status: 2 });

  const PROBES: Probe[] = [
    {
      name: 'ask, attended', command: ASK_CMD, unattended: '', ...ask,
      reason: '[warden] chmod: needs review (/warden:allow chmod)',
      systemMessage: `${ASK_HELP}- Allow all \`chmod\` → \`/warden:allow chmod\`\n`
        + `- Allow only \`chmod +x\` → \`/warden:allow chmod +x\`\n${YOLO_HELP}`,
    },
    {
      name: 'ask, WARDEN_UNATTENDED=1', command: ASK_CMD, unattended: '1',
      ...deny('[warden] blocked chmod: needs review'), systemMessage: allowRuleHelp('chmod'),
    },
    {
      name: 'ask, WARDEN_UNATTENDED=true', command: ASK_CMD, unattended: 'true',
      ...deny('[warden] blocked chmod: needs review'), systemMessage: allowRuleHelp('chmod'),
    },
    {
      name: 'ask in a chain, WARDEN_UNATTENDED=1', command: 'ls -la && git push --force', unattended: '1',
      ...deny('[warden] blocked git: force push overwrites remote history'), systemMessage: allowRuleHelp('git'),
    },
    {
      name: 'allow, WARDEN_UNATTENDED=1', command: 'ls -la', unattended: '1',
      decision: 'allow', reason: '[warden] ok', stderr: '', status: 0,
    },
    {
      name: 'deny, WARDEN_UNATTENDED=1', command: 'shutdown -h now', unattended: '1',
      ...deny('[warden] blocked shutdown: blocked by policy'),
      systemMessage: 'To allow "shutdown", add to ~/.claude/warden.yaml:\nalwaysAllow:\n  - "shutdown"',
    },
    {
      name: 'deep nesting, attended', command: DEEP_CMD, unattended: '', ...ask,
      reason: '[warden] unparseable command (/warden:allow)', systemMessage: `${ASK_HELP}${YOLO_HELP}`,
    },
    {
      name: 'deep nesting, WARDEN_UNATTENDED=1', command: DEEP_CMD, unattended: '1',
      ...deny(`[warden] blocked unparseable command${SUFFIX}`),
    },
    {
      name: 'broken user config, attended', command: 'ls -la', unattended: '', userYaml: BROKEN_USER_YAML, ...ask,
      reason: `[warden] ${UPGRADE_REASON} (/warden:allow)`,
      systemMessage: `${UPGRADE_REASON}\n\n${ASK_HELP}${YOLO_HELP}`,
    },
    {
      name: 'broken user config, WARDEN_UNATTENDED=1', command: 'ls -la', unattended: '1', userYaml: BROKEN_USER_YAML,
      ...deny(`[warden] blocked ${UPGRADE_REASON}${SUFFIX}`),
    },
    {
      name: 'fatal error, attended', command: null, unattended: '',
      decision: 'ask', reason: FATAL, stderr: `${FATAL}\n`, status: 0,
    },
    {
      name: 'fatal error, WARDEN_UNATTENDED=1', command: null, unattended: '1',
      ...deny(`${FATAL} [unattended: ask not answerable, denied - allowlist to permit]`),
    },
  ];

  let cwd: string;

  beforeEach(() => {
    // Separate cwd, so the user file is never also read as the project config.
    cwd = mkdtempSync(join(tmpdir(), 'warden-bytes-hook-cwd-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  // spawnSync, unlike the execFileSync in runHook, also returns the stderr of
  // a run that exits 0.
  function runProbe({ command, unattended, userYaml }: Probe, extraEnv: Record<string, string> = {}) {
    const userDir = join(sandboxHome, '.claude');
    rmSync(userDir, { recursive: true, force: true });
    if (userYaml !== undefined) {
      mkdirSync(userDir, { recursive: true });
      writeFileSync(join(userDir, 'warden.yaml'), userYaml);
    }
    const input = command === null ? null : {
      session_id: 'test-unattended',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      cwd,
      permission_mode: 'default',
    };
    const { stdout, stderr, status } = spawnSync(process.execPath, [HOOK_BIN], {
      input: JSON.stringify(input),
      env: {
        ...process.env,
        HOME: sandboxHome,
        USERPROFILE: sandboxHome,
        WARDEN_YOLO: '',
        CLAUDE_UNATTENDED: '',
        WARDEN_UNATTENDED: unattended,
        ...extraEnv,
      },
      encoding: 'utf-8',
      timeout: 5000,
    });
    return { stdout, stderr, status };
  }

  function expectedOutput(probe: Probe) {
    const stdout = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: probe.decision,
        permissionDecisionReason: probe.reason,
      },
      systemMessage: probe.systemMessage,
    });
    return { stdout, stderr: probe.stderr, status: probe.status };
  }

  it('claude_output_is_unchanged_by_the_shared_step', () => {
    for (const probe of PROBES) {
      expect(runProbe(probe), probe.name).toEqual(expectedOutput(probe));
    }
  }, 30000);

  it('claude_output_is_unchanged_by_the_shared_step: one audit line per decision', () => {
    // A broken user config cannot turn auditing on, and a fatal error never
    // reaches a decision, so those probes have no audit line to check.
    const audited = PROBES.filter(probe => probe.command !== null && probe.userYaml === undefined);
    expect(new Set(audited.map(probe => probe.decision))).toEqual(new Set(['ask', 'deny', 'allow']));

    audited.forEach((probe, i) => {
      const auditPath = join(sandboxHome, `audit-${i}.jsonl`);
      const userYaml = `audit: true\nauditPath: ${JSON.stringify(auditPath)}\nauditAllowDecisions: true\n`
        + 'notifyOnAsk: false\nnotifyOnDeny: false\n';
      expect(runProbe({ ...probe, userYaml }), probe.name).toEqual(expectedOutput(probe));
      expect(existsSync(auditPath), `audit file for ${probe.name}`).toBe(true);
      const lines = readFileSync(auditPath, 'utf-8').split('\n').filter(Boolean);
      expect(lines, probe.name).toHaveLength(1);
      expect(JSON.parse(lines[0]), probe.name).toMatchObject({
        sid: 'test-unatten', // session_id, cut to 12 characters
        cmd: probe.command!.slice(0, 500),
        decision: probe.decision,
        yolo: false,
      });
    });
  }, 30000);

  // Fake notifiers, first on PATH, record their arguments: no real OS
  // notification. src/notify.ts launches one only on these two platforms.
  it.runIf(['darwin', 'linux'].includes(process.platform))(
    'claude_output_is_unchanged_by_the_shared_step: notifies on ask and deny',
    async () => {
      const binDir = join(sandboxHome, 'fake-bin');
      const notifyLog = join(sandboxHome, 'notifications.log');
      mkdirSync(binDir);
      for (const notifier of ['terminal-notifier', 'notify-send']) {
        writeFileSync(join(binDir, notifier), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${notifyLog}'\n`, { mode: 0o755 });
      }
      const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };
      const run = (command: string, unattended: string, enabled: boolean) => runProbe({
        name: command, command, unattended, decision: '', reason: '', stderr: '', status: 0,
        userYaml: `notifyOnAsk: ${enabled}\nnotifyOnDeny: ${enabled}\n`,
      }, env);
      const readNotifications = () =>
        existsSync(notifyLog) ? readFileSync(notifyLog, 'utf-8').split('\n').filter(Boolean).sort() : [];

      // The silent runs go first, so a stray notification from one is on record
      // by the time the expected ones arrive.
      run(ASK_CMD, '', false);
      run('shutdown -h now', '', false);
      run('ls -la', '', true);
      run(ASK_CMD, '', true);
      run(ASK_CMD, '1', true);
      run('shutdown -h now', '', true);

      // The notifier is a detached child, so it can outlive the hook.
      await vi.waitFor(() => expect(readNotifications().length).toBeGreaterThanOrEqual(3), { timeout: 5000 });
      const messages = readNotifications().map(line => line.replace(/^.*(?=Permission needed:|Blocked:)/, ''));
      expect(messages.map(m => m.replace(/ -activate .*$/, '')).sort()).toEqual([
        `Blocked: ${ASK_CMD}`,
        'Blocked: shutdown -h now',
        `Permission needed: ${ASK_CMD}`,
      ]);
    },
    30000,
  );
});

describe('hook input size limit', () => {
  const LIMIT = 1024 * 1024;
  const SIZE_REASON = '[warden] Input exceeds size limit';
  const SUFFIX = '[unattended: ask not answerable, denied - allowlist to permit]';
  const ASK_CMD = 'chmod +x /tmp/example-script.sh';

  // A valid payload for `command`, padded to exactly `size` characters.
  function payloadOfSize(command: string, size: number): string {
    const build = (description: string) => JSON.stringify({
      session_id: 'test-unattended',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command, description },
      cwd: sandboxHome,
      permission_mode: 'default',
    });
    const payload = build('x'.repeat(size - build('').length));
    expect(payload).toHaveLength(size);
    return payload;
  }

  // spawnSync, because the hook may exit before the whole payload is written:
  // it still returns status, stdout and stderr when the write ends with EPIPE.
  function runRaw(input: string, extraEnv: Record<string, string>) {
    const { stdout, stderr, status } = spawnSync(process.execPath, [HOOK_BIN], {
      input,
      env: {
        ...process.env,
        HOME: sandboxHome,
        USERPROFILE: sandboxHome,
        WARDEN_YOLO: '',
        CLAUDE_UNATTENDED: '',
        WARDEN_UNATTENDED: '',
        ...extraEnv,
      },
      encoding: 'utf-8',
      timeout: 5000,
    });
    // No output at all leaves output, decision and reason undefined.
    const output = stdout === '' ? undefined : JSON.parse(stdout);
    return {
      output,
      decision: output?.hookSpecificOutput?.permissionDecision as string | undefined,
      reason: output?.hookSpecificOutput?.permissionDecisionReason as string | undefined,
      stderr,
      status,
    };
  }

  // The complete size answer: the whole stdout JSON, stderr and the exit code.
  function expectSizeAnswer(result: ReturnType<typeof runRaw>, decision: 'ask' | 'deny', name: string): void {
    const denied = decision === 'deny';
    const reason = denied ? `${SIZE_REASON} ${SUFFIX}` : SIZE_REASON;
    expect(result.output, name).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    });
    expect(result.stderr, name).toBe(denied ? `${reason}\n` : '');
    expect(result.status, name).toBe(denied ? 2 : 0);
  }

  // Commands that are allowed, asked and denied when small, one character over
  // the limit and far over it, plus input that is not JSON at all.
  const oversizedInputs = (): [string, string][] => [
    ['allowed command, 1 over', payloadOfSize('ls -la', LIMIT + 1)],
    ['asked command, 1 over', payloadOfSize(ASK_CMD, LIMIT + 1)],
    ['denied command, 3x', payloadOfSize('shutdown -h now', LIMIT * 3)],
    ['not JSON', 'x'.repeat(LIMIT + 1)],
  ];

  it('asks with the plain size reason when attended', () => {
    for (const [name, input] of oversizedInputs()) {
      expectSizeAnswer(runRaw(input, {}), 'ask', name);
    }
  }, 30000);

  it.each(['1', 'true'])('denies with exit code 2 and the reason on stderr when WARDEN_UNATTENDED=%s', (value) => {
    for (const [name, input] of oversizedInputs()) {
      expectSizeAnswer(runRaw(input, { WARDEN_UNATTENDED: value }), 'deny', name);
    }
  }, 30000);

  it.each(['1', 'true'])('gives the size answer, never an allow, when WARDEN_YOLO=%s', (yolo) => {
    for (const [name, input] of oversizedInputs()) {
      expectSizeAnswer(runRaw(input, { WARDEN_YOLO: yolo }), 'ask', `${name}, attended`);
      expectSizeAnswer(runRaw(input, { WARDEN_YOLO: yolo, WARDEN_UNATTENDED: '1' }), 'deny', `${name}, unattended`);
    }
  }, 30000);

  it('gives the same decision and exit code as an ordinary ask for every unattended setting', () => {
    const oversized = payloadOfSize('ls -la', LIMIT + 1);
    const ordinaryAsk = payloadOfSize(ASK_CMD, 1000);
    const settings: Record<string, string>[] = [
      ...['', '0', 'false', '10', 'true1', 'TRUE', 'yes', 'on', ' 1', '1', 'true']
        .map(value => ({ WARDEN_UNATTENDED: value })),
      { CLAUDE_UNATTENDED: '1' },
      { CLAUDE_UNATTENDED: 'true' },
      { CLAUDE_UNATTENDED: '1', WARDEN_UNATTENDED: '1' },
    ];
    for (const env of settings) {
      const name = JSON.stringify(env);
      const ordinary = runRaw(ordinaryAsk, env);
      const size = runRaw(oversized, env);
      // Only these two exact values mean unattended.
      const expected = ['1', 'true'].includes(env.WARDEN_UNATTENDED) ? 'deny' : 'ask';
      expect(ordinary.decision, name).toBe(expected);
      expect([size.decision, size.status], name).toEqual([ordinary.decision, ordinary.status]);
      expectSizeAnswer(size, expected, name);
    }
  }, 30000);

  it.each([LIMIT - 1, LIMIT])('judges input of %i characters by its command, not by its size', (length) => {
    const cases: [string, string, string, number][] = [
      ['ls -la', '', 'allow', 0],
      ['ls -la', '1', 'allow', 0],
      [ASK_CMD, '', 'ask', 0],
      [ASK_CMD, '1', 'deny', 2],
      ['shutdown -h now', '', 'deny', 2],
    ];
    for (const [command, unattended, decision, status] of cases) {
      const name = `${command}, WARDEN_UNATTENDED=${unattended}`;
      const result = runRaw(payloadOfSize(command, length), { WARDEN_UNATTENDED: unattended });
      expect(result.decision, name).toBe(decision);
      expect(result.status, name).toBe(status);
      expect(result.reason, name).not.toContain('size limit');
      // The verdict and its reason match those of the same command in a small payload.
      expect(result, name).toEqual(runRaw(payloadOfSize(command, 1000), { WARDEN_UNATTENDED: unattended }));
    }
  }, 30000);

  it('does not give the size answer for empty input', () => {
    for (const unattended of ['', '1']) {
      const { reason, stderr } = runRaw('', { WARDEN_UNATTENDED: unattended });
      expect(reason ?? '').not.toContain('size limit');
      expect(stderr).not.toContain('size limit');
    }
  });
});
