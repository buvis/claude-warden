import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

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

  it('handles pipelines', () => {
    const { stdout } = copilot('bash', 'cat file | grep pattern | wc -l');
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('allow');
  });

  it('ignores non-bash tools', () => {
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

  it('leaves a non-hitting command to the normal rules pipeline (no private audit line)', () => {
    const { stdout, exitCode } = copilot('bash', 'ls -la', projectDir);
    expect(exitCode).toBe(0);
    const output = parseCopilotOutput(stdout);
    expect(output.permissionDecision).toBe('allow');
    expect(output.permissionDecisionReason).not.toContain('private-path');
    expect(readAuditLines()).toHaveLength(0);
  });
});

describe('Copilot CLI adapter: user config that fails to parse', () => {
  // One extra leading space before `rules:` makes the YAML parser throw.
  const BROKEN_USER_YAML = 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n    default: allow\n';
  const VALID_USER_YAML = 'alwaysDeny:\n  - git\nrules:\n  - command: ls\n    default: allow\n';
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
    for (const command of ['ls -la', 'cat README.md', 'git status']) {
      const output = decide(command);
      expect(output.permissionDecision, command).toBe('ask');
      expect(output.permissionDecisionReason, command).toContain('failed to parse');
    }
  });

  it('user_config_parse_error_keeps_deny', () => {
    writeUserYaml(BROKEN_USER_YAML);
    for (const command of ['shutdown -h now', 'ls -la && shutdown -h now']) {
      expect(decide(command).permissionDecision, command).toBe('deny');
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
