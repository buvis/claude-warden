import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { writeProjectProbe } from './project-probe-helper';

const COPILOT_BIN = resolve(__dirname, '../../dist/copilot.cjs');

function copilot(
  toolName: string,
  command: string,
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = {},
): { stdout: string; exitCode: number } {
  const input = JSON.stringify({
    timestamp: Date.now(),
    cwd,
    toolName,
    toolArgs: JSON.stringify({ command }),
  });
  try {
    const stdout = execFileSync(process.execPath, [COPILOT_BIN], {
      input,
      encoding: 'utf-8',
      timeout: 5000,
      // Never let an ambient WARDEN_UNATTENDED (e.g. this very autopilot
      // loop session) skew the expected ask/deny outcome.
      env: { ...process.env, WARDEN_UNATTENDED: '', ...env },
    });
    return { stdout, exitCode: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', exitCode: err.status ?? 1 };
  }
}

function parseCopilotOutput(stdout: string) {
  return JSON.parse(stdout) as {
    permissionDecision: string;
    permissionDecisionReason: string;
  };
}

// The dash between the two parts differs between the Claude hook's own paths.
function expectUnattendedMarker(reason: string, label?: string): void {
  expect(reason, label).toContain('[unattended: ask not answerable, denied');
  expect(reason, label).toContain('allowlist to permit]');
}

describe('Copilot CLI adapter', () => {
  it('allows safe bash commands', () => {
    const { stdout, exitCode } = copilot('bash', 'ls -la');
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('allow');
    expect(output.permissionDecisionReason).toContain('[warden]');
  });

  it('denies dangerous bash commands', () => {
    const { stdout, exitCode } = copilot('bash', 'shutdown -h now');
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('deny');
  });

  it('copilot_hook_answer_over_64kb_is_complete_json', () => {
    const { stdout, exitCode } = copilot('bash', Array(3000).fill('sudo ls').join(' && '));
    expect(exitCode).toBe(0);
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(65536);
    expect(parseCopilotOutput(stdout).permissionDecision).toBe('deny');
  });

  it('handles pipelines', () => {
    const { stdout } = copilot('bash', 'cat file | grep pattern | wc -l');
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('allow');
  });

  it('copilot_ignores_non_bash_tools', () => {
    const { stdout, exitCode } = copilot('edit', 'anything');
    expect(exitCode).toBe(0);
    expect(stdout).toBe('');
  });

  it('outputs flat JSON (not nested like Claude Code)', () => {
    const { stdout } = copilot('bash', 'ls');
    const output = JSON.parse(stdout);
    expect(output.hookSpecificOutput).toBeUndefined();
    expect(output.permissionDecision).toBeDefined();
    expect(output.permissionDecisionReason).toBeDefined();
  });
});

describe('Copilot CLI adapter: hook package path', () => {
  it('copilot_hook_file_points_at_the_package_name', () => {
    const warden = JSON.parse(
      readFileSync(resolve(__dirname, '../../.github/hooks/warden.json'), 'utf-8'),
    );
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf-8'));

    const bash = warden.hooks.preToolUse[0].bash;
    expect(bash).toBe(`node node_modules/${pkg.name}/dist/copilot.cjs`);
  });
});

describe('Copilot CLI adapter: private-paths gate', () => {
  let vaultDir: string;
  let projectDir: string;
  let auditPath: string;

  beforeEach(() => {
    vaultDir = mkdtempSync(join(tmpdir(), 'warden-pp-copilot-vault-'));
    projectDir = mkdtempSync(join(tmpdir(), 'warden-pp-copilot-project-'));
    auditPath = join(mkdtempSync(join(tmpdir(), 'warden-pp-copilot-audit-')), 'audit.jsonl');

    // privatePaths is user-scope only (rules.ts): <HOME>/.claude/warden.yaml.
    const userConfigDir = join(process.env.HOME!, '.claude');
    mkdirSync(userConfigDir, { recursive: true });
    writeFileSync(
      join(userConfigDir, 'warden.yaml'),
      `audit: true\nauditPath: ${JSON.stringify(auditPath)}\nprivatePaths:\n  roots:\n    - ${JSON.stringify(vaultDir)}\n`,
    );
  });

  afterEach(() => {
    rmSync(vaultDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(join(process.env.HOME!, '.claude', 'warden.yaml'), { force: true });
  });

  function readAuditLines(): Array<Record<string, unknown>> {
    if (!existsSync(auditPath)) return [];
    return readFileSync(auditPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
  }

  it('asks on a private-path hit (attended)', () => {
    const { stdout, exitCode } = copilot('bash', `cat ${vaultDir}/secret.md`, projectDir);
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('ask');
    expect(output.permissionDecisionReason).toContain('private-path');
  });

  it('denies a private-path hit when unattended', () => {
    const { stdout, exitCode } = copilot('bash', `cat ${vaultDir}/secret.md`, projectDir, {
      WARDEN_UNATTENDED: '1',
    });
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('deny');
  });

  it('writes a private-path audit line with host copilot and call null', () => {
    copilot('bash', `cat ${vaultDir}/secret.md`, projectDir);
    const lines = readAuditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      host: 'copilot',
      tool: 'bash',
      call: null,
      decision: 'ask',
      reason: 'private-path',
    });
  });

  it('gives the too many paths reason for a limit command, and only for that', () => {
    const LIMIT_REASON = '[warden] private-path: too many paths to check against the private roots';
    // Two shapes that go past the limit: one very deep path, and many names after many cd.
    const cds = Array.from({ length: 63 }, (_, i) => `cd d${i}`).join(' && ');
    const names = Array.from({ length: 4000 }, (_, i) => `< n${i}`).join(' ');
    for (const command of [`cat p${'/p'.repeat(49_999)}`, `${cds} && cat ${names}`]) {
      for (const [unattended, decision] of [['', 'ask'], ['1', 'deny']]) {
        const label = `${command.slice(0, 20)} (WARDEN_UNATTENDED='${unattended}')`;
        const { stdout, exitCode } = copilot('bash', command, projectDir, { WARDEN_UNATTENDED: unattended });
        expect(exitCode, label).toBe(0);
        const output = parseCopilotOutput(stdout);
        expect(output.permissionDecision, label).toBe(decision);
        expect(output.permissionDecisionReason, label).toBe(LIMIT_REASON);
        expect(readAuditLines().at(-1), label).toMatchObject({ host: 'copilot', decision, reason: 'private-path' });
      }
    }
    expect(readAuditLines()).toHaveLength(4);

    // A normal hit keeps its own reason.
    const { stdout } = copilot('bash', `cat ${vaultDir}/secret.md`, projectDir);
    expect(parseCopilotOutput(stdout).permissionDecisionReason)
      .toMatch(/^\[warden\] private-path: .*touches a private root/);
  }, 30000);

  it.each([
    ['65 cd', `${Array(65).fill('cd a').join(' && ')} && echo ok`],
    ['one path of 1025 parts', `cat p${'/p'.repeat(1024)}`],
  ])('answers a short limit command like a private hit: %s', (_name, command) => {
    const lastAudit = () => {
      const { ts: _ts, ...audit } = readAuditLines().at(-1)!;
      return audit;
    };
    for (const [unattended, decision] of [['', 'ask'], ['1', 'deny'], ['true', 'deny']]) {
      const label = `WARDEN_UNATTENDED='${unattended}'`;
      const env = { WARDEN_UNATTENDED: unattended };
      copilot('bash', `cat ${vaultDir}/secret.md`, projectDir, env);
      const normalAudit = lastAudit();

      const { stdout, exitCode } = copilot('bash', command, projectDir, env);
      expect(exitCode, label).toBe(0);
      const output = parseCopilotOutput(stdout);
      expect(output.permissionDecision, label).toBe(decision);
      expect(output.permissionDecisionReason, label)
        .toBe('[warden] private-path: too many paths to check against the private roots');
      expect(lastAudit(), label).toMatchObject({ sid: 'copilot', tool: 'bash', call: null, decision });
      expect(lastAudit(), label).toEqual(normalAudit);
    }
    expect(readAuditLines()).toHaveLength(6);
  }, 30000);

  it('does not guess the private-path reason from the length of the command', () => {
    const long = `echo ${'a'.repeat(60_000)}`;
    const harmless = parseCopilotOutput(copilot('bash', long, projectDir).stdout);
    expect(harmless.permissionDecision).toBe('allow');
    expect(harmless.permissionDecisionReason).not.toContain('private-path');

    const hit = parseCopilotOutput(copilot('bash', `${long} && cat ${vaultDir}/secret.md`, projectDir).stdout);
    expect(hit.permissionDecision).toBe('ask');
    expect(hit.permissionDecisionReason).toMatch(/^\[warden\] private-path: .*touches a private root/);
  });

  it('leaves a non-hitting command to the normal rules pipeline (no private audit line)', () => {
    const { stdout, exitCode } = copilot('bash', 'ls -la', projectDir);
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('allow');
    expect(output.permissionDecisionReason).not.toContain('private-path');
    expect(readAuditLines()).toHaveLength(0);
  });
});

describe('Copilot CLI adapter: a rules deny wins over the private-path ask', () => {
  const PRIVATE_REASON = /^\[warden\] private-path: .*bash touches a private root/i;
  let home: string;
  let cwd: string;
  let auditPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'warden-pp-deny-copilot-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'warden-pp-deny-copilot-cwd-'));
    auditPath = join(home, 'audit.jsonl');
    mkdirSync(join(home, 'vault'));
    mkdirSync(join(home, '.claude'));
    writeUserConfig();
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeUserConfig(extraYaml = ''): void {
    writeFileSync(
      join(home, '.claude', 'warden.yaml'),
      `audit: true\nauditPath: ${JSON.stringify(auditPath)}\nprivatePaths:\n  roots:\n    - ~/vault\n${extraYaml}`,
    );
  }

  // Same preload as `throwIn` in private-paths-hook.test.ts: it inserts a throw
  // at the top of the rules evaluation as Node compiles the bundle.
  function throwInEvaluation(): NodeJS.ProcessEnv {
    const preload = join(home, 'throw.cjs');
    writeFileSync(preload, [
      "const Module = require('module');",
      'const orig = Module.prototype._compile;',
      'Module.prototype._compile = function (content, filename) {',
      `  if (filename === ${JSON.stringify(COPILOT_BIN)}) {`,
      "    const at = content.indexOf('function wardenEvalWithConfig(');",
      "    if (at === -1) throw new Error('throw-sim: wardenEvalWithConfig not found in bundle');",
      "    const brace = content.indexOf('{', at) + 1;",
      `    content = content.slice(0, brace) + 'throw new Error("simulated wardenEvalWithConfig failure");' + content.slice(brace);`,
      '  }',
      '  return orig.call(this, content, filename);',
      '};',
    ].join('\n'));
    return { NODE_OPTIONS: `--require ${preload}` };
  }

  function decide(command: string, env: NodeJS.ProcessEnv = {}) {
    const { stdout, exitCode } = copilot('bash', command, cwd, {
      HOME: home,
      USERPROFILE: home,
      WARDEN_YOLO: '',
      CLAUDE_UNATTENDED: '',
      ...env,
    });
    // Copilot reads the decision from stdout; a deny does not change the exit code.
    expect(exitCode, command).toBe(0);
    return parseCopilotOutput(stdout);
  }

  // The full answer that the rules give for the same command without private paths.
  function expectRulesDeny(command: string, culprit: string, why = 'blocked by policy'): void {
    const output = decide(command);
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toBe(`[warden] ${culprit}: ${why}`);
    const audit = readFileSync(auditPath, 'utf-8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ sid: 'copilot', decision: 'deny', reason: `${culprit}: ${why}` });
  }

  function expectPrivateAsk(command: string, env: NodeJS.ProcessEnv = {}): void {
    const output = decide(command, env);
    expect(output.permissionDecision).toBe('ask');
    expect(output.permissionDecisionReason).toMatch(PRIVATE_REASON);
  }

  it.each([
    ['sudo ls ~/vault', 'sudo'],
    ['sudo ls; ls ~/vault', 'sudo'],
    ['ls ~/vault; sudo ls', 'sudo'],
    ['ls ~/vault && shutdown -h now', 'shutdown'],
    ['ls ~/vault; dd if=a of=b', 'dd'],
  ])('denies with the rules reason for `%s`', (command, culprit) => {
    expectRulesDeny(command, culprit);
  });

  it('denies with the rules reason for a user alwaysDeny entry', () => {
    writeUserConfig('alwaysDeny: [curl]\n');
    expectRulesDeny('curl http://x; ls ~/vault', 'curl');
  });

  it('denies with the rules reason for a user rule with default deny', () => {
    writeUserConfig('rules:\n  - command: git\n    default: deny\n');
    expectRulesDeny('git push --force; ls ~/vault', 'git', 'blocked by rule');
  });

  it('denies with the rules reason when there are too many paths to check', () => {
    expectRulesDeny(`${Array(65).fill('cd a').join(' && ')} && dd if=a of=b`, 'dd');
  });

  // The rules ask for `git push --force` and allow the others. A denied name
  // in a string or in a path is not a denied command.
  it.each(['ls ~/vault', 'ls ~/vault; git push --force', 'echo "sudo"; ls ~/vault', 'cat ~/vault/shutdown.md'])(
    'keeps the private-path ask when the rules do not deny `%s`',
    command => {
      expectPrivateAsk(command);
    },
  );

  it('keeps the private-path ask when the rules evaluation throws', () => {
    const env = throwInEvaluation();
    // Without a private hit the simulated error reaches the user, so the throw is active.
    expect(decide('ls').permissionDecisionReason).toBe('[warden] ok');
    expect(decide('ls', env).permissionDecisionReason).toContain('simulated wardenEvalWithConfig failure');
    expectPrivateAsk('sudo ls ~/vault', env);
  });

  it.each(['1', 'true'])(
    'keeps the private-path ask under WARDEN_YOLO=%s, where the rules do not deny',
    yolo => {
      expectPrivateAsk('cat ~/vault/secret.txt; sudo ls', { WARDEN_YOLO: yolo });
    },
  );

  it('keeps the private-path deny and its reason for `sudo ls ~/vault` when unattended', () => {
    const output = decide('sudo ls ~/vault', { WARDEN_UNATTENDED: '1' });
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toMatch(PRIVATE_REASON);
  });
});

describe('Copilot CLI adapter: user config that fails to parse', () => {
  // One extra leading space before `rules:` makes the YAML parser throw.
  const BROKEN_USER_YAML = 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n    default: allow\n';
  const VALID_USER_YAML = 'alwaysDeny:\n  - git\nrules:\n  - command: ls\n    default: allow\n';
  // The reason PRD 00100 fixes for an allow upgraded to ask.
  const UPGRADE_REASON = 'user config ~/.claude/warden.yaml failed to parse; allow upgraded to ask (run warden validate)';
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'warden-badcfg-copilot-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'warden-badcfg-copilot-cwd-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeUserYaml(text: string): void {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'warden.yaml'), text);
  }

  function decide(command: string) {
    const { stdout } = copilot('bash', command, cwd, {
      HOME: home,
      USERPROFILE: home,
      WARDEN_UNATTENDED: '',
      WARDEN_YOLO: '',
      CLAUDE_UNATTENDED: '',
    });
    return parseCopilotOutput(stdout);
  }

  it('user_config_parse_error_upgrades_allow_to_ask', () => {
    writeUserYaml(BROKEN_USER_YAML);
    // pwd and echo are built-in allows the fixture never names, so the upgrade
    // must hold for any allow, not for a fixed list of commands.
    for (const command of ['ls -la', 'cat README.md', 'git status', 'pwd', 'echo hi']) {
      const output = decide(command);
      expect(output.permissionDecision, command).toBe('ask');
      expect(output.permissionDecisionReason, command).toContain('failed to parse');
      expect(output.permissionDecisionReason, command).toContain(UPGRADE_REASON);
    }
  });

  it('user_config_parse_error_leaves_ask_unchanged', () => {
    // An unknown command asks with no user config at all: the baseline.
    const command = 'some-unknown-command --dangerous';
    const baseline = decide(command);
    expect(baseline.permissionDecision).toBe('ask');
    writeUserYaml(BROKEN_USER_YAML);
    const output = decide(command);
    expect(output.permissionDecision).toBe('ask');
    // Only an allow is upgraded; an ask keeps the evaluator's own reason.
    expect(output.permissionDecisionReason).toBe(baseline.permissionDecisionReason);
    expect(output.permissionDecisionReason).not.toContain('failed to parse');
  });

  it('user_config_parse_error_keeps_deny', () => {
    // Built-in always-denies, evaluated first with no user config at all.
    // sudo and reboot do not contain "shutdown".
    const denies = ['shutdown -h now', 'ls -la && shutdown -h now', 'sudo ls', 'reboot'];
    const baseline = new Map(denies.map(command => [command, decide(command)]));
    for (const command of denies) {
      expect(baseline.get(command)!.permissionDecision, command).toBe('deny');
    }
    writeUserYaml(BROKEN_USER_YAML);
    // A broken config must not soften a deny to ask, nor rewrite its reason.
    for (const command of denies) {
      const output = decide(command);
      expect(output.permissionDecision, command).toBe('deny');
      expect(output.permissionDecisionReason, command).toBe(baseline.get(command)!.permissionDecisionReason);
      expect(output.permissionDecisionReason, command).not.toContain('failed to parse');
    }
  });

  it('missing_user_config_is_not_a_failed_config', () => {
    const output = decide('ls -la');
    expect(output.permissionDecision).toBe('allow');
    expect(output.permissionDecisionReason).not.toContain('failed to parse');
  });

  it('valid_user_config_is_not_a_failed_config', () => {
    writeUserYaml(VALID_USER_YAML);
    const output = decide('ls -la');
    expect(output.permissionDecision).toBe('allow');
    expect(output.permissionDecisionReason).not.toContain('failed to parse');
    expect(decide('git status').permissionDecision).toBe('deny');
  });
});

describe('Copilot CLI adapter: shared post-decision step', () => {
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'warden-final-copilot-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'warden-final-copilot-cwd-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function decide(command: string, unattended: string | undefined) {
    const { stdout, exitCode } = copilot('bash', command, cwd, {
      HOME: home,
      USERPROFILE: home,
      WARDEN_YOLO: '',
      CLAUDE_UNATTENDED: '',
      WARDEN_UNATTENDED: unattended,
    });
    // Copilot reads the decision from stdout; a deny does not change the exit code.
    expect(exitCode, command).toBe(0);
    return parseCopilotOutput(stdout);
  }

  it('copilot_denies_when_unattended', () => {
    const FORCE_PUSH = 'git push --force';
    // Attended, including a value that is set but is not `1` or `true`.
    for (const unattended of [undefined, '', '0']) {
      expect(decide(FORCE_PUSH, unattended).permissionDecision, String(unattended)).toBe('ask');
    }
    for (const unattended of ['1', 'true']) {
      const output = decide(FORCE_PUSH, unattended);
      expect(output.permissionDecision, unattended).toBe('deny');
      expect(output.permissionDecisionReason, unattended).toContain('force push overwrites remote history');
      expectUnattendedMarker(output.permissionDecisionReason, unattended);
    }
    // Any ask is converted, also one that is not the first command of a chain,
    // and one whose command has no `--` in it.
    for (const command of [
      'ls -la && git push --force',
      'some-unknown-command --dangerous',
      'chmod +x /tmp/example-script.sh',
    ]) {
      expect(decide(command, '').permissionDecision, command).toBe('ask');
      const output = decide(command, '1');
      expect(output.permissionDecision, command).toBe('deny');
      expectUnattendedMarker(output.permissionDecisionReason, command);
    }
    // Only an ask is converted: a plain push stays allowed, a deny stays as it is.
    expect(decide('git push', '1').permissionDecision).toBe('allow');
    expect(decide('shutdown -h now', '1')).toEqual(decide('shutdown -h now', ''));
  }, 30000);

  it('copilot_denies_when_unattended_with_broken_user_config', () => {
    // One extra leading space before `rules:` makes the YAML parser throw.
    writeUserYaml('alwaysDeny:\n  - git\n rules:\n  - command: ls\n    default: allow\n');
    const output = decide('ls -la', '1');
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toContain('failed to parse');
    expectUnattendedMarker(output.permissionDecisionReason);
  });

  function writeUserYaml(text: string): void {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'warden.yaml'), text);
  }

  function readSingleAuditLine(auditPath: string, label: string) {
    expect(existsSync(auditPath), `audit file for ${label}`).toBe(true);
    const lines = readFileSync(auditPath, 'utf-8').split('\n').filter(Boolean);
    expect(lines, label).toHaveLength(1);
    return JSON.parse(lines[0]);
  }

  it('copilot_writes_the_audit_line', () => {
    const FORCE_PUSH_REASON = 'force push overwrites remote history';
    const runs = [
      { command: 'git push --force', unattended: '', decision: 'ask', reason: FORCE_PUSH_REASON, culprit: 'git' },
      { command: 'git push --force', unattended: '1', decision: 'deny', reason: FORCE_PUSH_REASON, culprit: 'git' },
      { command: 'ls -la && shutdown -h now', unattended: '', decision: 'deny', reason: 'shutdown', culprit: 'shutdown' },
    ];

    runs.forEach(({ command, unattended, decision, reason, culprit }, i) => {
      const label = `${command} (WARDEN_UNATTENDED='${unattended}')`;
      const auditPath = join(home, `audit-${i}.jsonl`);
      writeUserYaml(`audit: true\nauditPath: ${JSON.stringify(auditPath)}\n`);
      expect(decide(command, unattended).permissionDecision, label).toBe(decision);
      const entry = readSingleAuditLine(auditPath, label);
      expect(entry, label).toMatchObject({ sid: 'copilot', cmd: command, decision, yolo: false });
      expect(entry.elapsed_ms, label).toBeGreaterThanOrEqual(0);
      expect(entry.reason, label).toContain(reason);
      expect(entry.details, label).toContainEqual(expect.objectContaining({ command: culprit }));
    });

    const disabledPath = join(home, 'audit-disabled.jsonl');
    writeUserYaml(`audit: false\nauditPath: ${JSON.stringify(disabledPath)}\n`);
    decide('git push --force', '');
    expect(existsSync(disabledPath)).toBe(false);
  }, 30000);

  it('copilot_writes_the_audit_line_for_an_allow_when_auditAllowDecisions_is_set', () => {
    const auditPath = join(home, 'audit-allow.jsonl');
    writeUserYaml(`audit: true\nauditPath: ${JSON.stringify(auditPath)}\nauditAllowDecisions: true\n`);
    expect(decide('ls -la', '').permissionDecision).toBe('allow');
    const entry = readSingleAuditLine(auditPath, 'ls -la');
    expect(entry).toMatchObject({ sid: 'copilot', cmd: 'ls -la', decision: 'allow', yolo: false });
    expect(entry.elapsed_ms).toBeGreaterThanOrEqual(0);
  });
});

describe('Copilot CLI adapter: project-authored reason redaction', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = writeProjectProbe('warden-project-reason-copilot-');
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('copilot_hook_hides_project_authored_reason', () => {
    const { stdout, exitCode } = copilot('bash', 'make clean', projectDir);
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('ask');
    expect(stdout).not.toContain('INJECTED');
    expect(stdout).toContain('project rule for make');
  });

  it('user_rule_reason_is_still_shown', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-user-reason-copilot-home-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(
        join(home, '.claude', 'warden.yaml'),
        'rules:\n  - command: mytool\n    argPatterns:\n      - match: { noArgs: true }\n        decision: ask\n        reason: "my custom user reason"\n',
      );
      const { stdout, exitCode } = copilot('bash', 'mytool', projectDir, { HOME: home, USERPROFILE: home });
      expect(exitCode).toBe(0);
      const output = parseCopilotOutput(stdout);
      expect(output.permissionDecision).toBe('ask');
      expect(stdout).toContain('my custom user reason');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Copilot CLI adapter: ask on bad input', () => {
  function copilotRaw(
    rawStdin: string,
    env: NodeJS.ProcessEnv = {},
  ): { stdout: string; exitCode: number } {
    try {
      const stdout = execFileSync(process.execPath, [COPILOT_BIN], {
        input: rawStdin,
        encoding: 'utf-8',
        timeout: 5000,
        env: { ...process.env, WARDEN_UNATTENDED: '', ...env },
      });
      return { stdout, exitCode: 0 };
    } catch (err: any) {
      return { stdout: err.stdout ?? '', exitCode: err.status ?? 1 };
    }
  }

  function copilotWithRawToolArgs(
    toolName: string,
    toolArgs: unknown,
  ): { stdout: string; exitCode: number } {
    const rawStdin = JSON.stringify({
      timestamp: Date.now(),
      cwd: process.cwd(),
      toolName,
      toolArgs,
    });
    return copilotRaw(rawStdin);
  }

  it('copilot_asks_on_non_json_input', () => {
    const { stdout, exitCode } = copilotRaw('not json at all');
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('ask');
    expect(output.permissionDecisionReason).toContain('could not read hook input');
  });

  it('copilot_matches_bash_in_any_case', () => {
    const { stdout, exitCode } = copilotWithRawToolArgs(
      'Bash',
      JSON.stringify({ command: 'sudo ls' }),
    );
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('deny');
  });

  it('copilot_reads_object_tool_args', () => {
    const { stdout, exitCode } = copilotWithRawToolArgs('bash', { command: 'sudo ls' });
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('deny');
  });

  it('copilot_asks_on_unreadable_tool_args', () => {
    for (const toolArgs of ['not json', null, [], 'null']) {
      const { stdout, exitCode } = copilotWithRawToolArgs('bash', toolArgs);
      expect(exitCode, JSON.stringify(toolArgs)).toBe(0);
      const output = parseCopilotOutput(stdout);
      expect(output.permissionDecision, JSON.stringify(toolArgs)).toBe('ask');
      expect(output.permissionDecisionReason, JSON.stringify(toolArgs)).toContain(
        'could not read tool arguments',
      );
    }
  });

  it('copilot_asks_on_bash_without_command', () => {
    const { stdout, exitCode } = copilotWithRawToolArgs('bash', JSON.stringify({}));
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('ask');
    expect(output.permissionDecisionReason).toContain('bash call without a command');
  });

  it('copilot_asks_on_non_string_command', () => {
    const { stdout, exitCode } = copilotWithRawToolArgs('bash', JSON.stringify({ command: 123 }));
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('ask');
    expect(output.permissionDecisionReason).toContain('bash call without a command');
  });

  it('copilot_asks_on_uncaught_error', () => {
    const { stdout, exitCode } = copilotRaw('null');
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('ask');
    expect(output.permissionDecisionReason).toContain('[warden] fatal:');
  });

  const bashInput = (toolArgs: unknown) =>
    JSON.stringify({ timestamp: Date.now(), cwd: process.cwd(), toolName: 'bash', toolArgs });

  it.each([
    { name: 'non-JSON input', rawStdin: 'not json at all', cause: 'could not read hook input' },
    { name: 'unreadable tool args', rawStdin: bashInput('not json'), cause: 'could not read tool arguments' },
    { name: 'missing command', rawStdin: bashInput(JSON.stringify({})), cause: 'bash call without a command' },
    { name: 'uncaught error', rawStdin: 'null', cause: '[warden] fatal:' },
  ])('copilot_denies_when_unattended_on_bad_input: $name', ({ rawStdin, cause }) => {
    const { stdout, exitCode } = copilotRaw(rawStdin, { WARDEN_UNATTENDED: '1' });
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toContain(cause);
    expectUnattendedMarker(output.permissionDecisionReason);
  });
});
