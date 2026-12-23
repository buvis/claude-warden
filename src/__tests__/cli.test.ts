import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';

const CLI_BIN = resolve(__dirname, '../../dist/cli.cjs');
const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

function cli(...args: string[]): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
      exitCode: err.status ?? 1,
    };
  }
}

function cliWithEnv(env: Record<string, string>, ...args: string[]): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
      exitCode: err.status ?? 1,
    };
  }
}

describe('CLI: warden eval', () => {
  it('allows safe commands (exit 0)', () => {
    const { stdout, exitCode } = cli('eval', 'ls -la');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('allow');
  });

  it('denies dangerous commands (exit 2)', () => {
    const { exitCode, stdout } = cli('eval', 'shutdown -h now');
    expect(exitCode).toBe(2);
    expect(stdout).toContain('deny');
  });

  it('returns ask for unknown commands (exit 1)', () => {
    const { exitCode, stdout } = cli('eval', 'some-unknown-command --dangerous');
    expect(exitCode).toBe(1);
    expect(stdout).toContain('ask');
  });

  it('supports --json flag', () => {
    const { stdout, exitCode } = cli('eval', '--json', 'ls -la');
    expect(exitCode).toBe(0);
    const output = JSON.parse(stdout);
    expect(output.decision).toBe('allow');
    expect(output.reason).toBeDefined();
    expect(output.details).toBeInstanceOf(Array);
  });

  it('supports --cwd flag', () => {
    const { stdout, exitCode } = cli('eval', '--cwd', '/tmp', 'ls');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('allow');
  });

  it('shows help with --help', () => {
    const { stdout, exitCode } = cli('--help');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Usage');
    expect(stdout).toContain('warden eval');
  });

  it('errors on missing command', () => {
    const { stderr, exitCode } = cli('eval');
    expect(exitCode).toBe(1);
    expect(stderr).toContain('no command provided');
  });

  it('errors on unknown subcommand', () => {
    const { stderr, exitCode } = cli('unknown');
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Unknown subcommand');
  });
});

// --- helpers for warden suggest tests ---

function makeAuditEntry(ts: string, cmd: string, command: string, args: string[], decision: 'ask' | 'deny'): string {
  return JSON.stringify({
    ts,
    sid: 's1',
    cmd,
    decision,
    reason: 'unknown command',
    details: [{ command, args, decision, reason: 'unknown command', matchedRule: 'default' }],
    yolo: false,
    elapsed_ms: 1,
  });
}

describe('CLI: warden suggest', () => {
  let tmpDir: string;
  let fakeHome: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'warden-suggest-'));
    fakeHome = mkdtempSync(join(tmpdir(), 'warden-suggest-home-'));
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    const auditPath = join(tmpDir, 'audit.jsonl');
    writeFileSync(
      join(fakeHome, '.claude', 'warden.yaml'),
      `auditPath: ${auditPath}\n`,
    );
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it('exits 0 on an empty audit log', () => {
    writeFileSync(join(tmpDir, 'audit.jsonl'), '');
    const { exitCode, stdout } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--cwd', tmpDir);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe('No recurring ask/deny entries found.');
  });

  it('exits 0 when the audit log file is absent', () => {
    // auditPath is configured but the file does not exist
    const { exitCode, stdout } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--cwd', tmpDir);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe('No recurring ask/deny entries found.');
  });

  it('prints a human report with recurring asks and a snippet section', () => {
    const lines = [
      makeAuditEntry('2026-06-01T10:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
      makeAuditEntry('2026-06-01T11:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
      makeAuditEntry('2026-06-01T12:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
    ];
    writeFileSync(join(tmpDir, 'audit.jsonl'), lines.join('\n') + '\n');
    const { exitCode, stdout } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--cwd', tmpDir);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Top repeated ask/deny entries:');
    expect(stdout).toContain('mkdocs');
    expect(stdout).toContain('build');
    expect(stdout).toContain('3');
    expect(stdout).toContain('Suggested warden.yaml additions:');
  });

  it('emits JSON with the stable report shape under --json', () => {
    const lines = [
      makeAuditEntry('2026-06-01T10:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
      makeAuditEntry('2026-06-01T11:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
    ];
    writeFileSync(join(tmpDir, 'audit.jsonl'), lines.join('\n') + '\n');
    const { exitCode, stdout } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--json', '--cwd', tmpDir);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout);
    // stable required shape
    expect(result).toHaveProperty('period');
    expect(result.period).toHaveProperty('from');
    expect(result.period).toHaveProperty('to');
    expect(result).toHaveProperty('totalAskDeny');
    expect(result).toHaveProperty('distinctGroups');
    expect(result).toHaveProperty('top');
    expect(result).toHaveProperty('snippet');
    expect(Array.isArray(result.top)).toBe(true);
    // non-empty log: snippet should be a non-empty string
    expect(typeof result.snippet).toBe('string');
    expect(result.snippet.length).toBeGreaterThan(0);
    // count must reflect the fixture
    expect(result.totalAskDeny).toBeGreaterThanOrEqual(2);
  });

  it('--top N limits the number of entries in the top list', () => {
    // 3 distinct command groups, each asked once
    const lines = [
      makeAuditEntry('2026-06-01T10:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
      makeAuditEntry('2026-06-01T11:00:00Z', 'poetry install', 'poetry', ['install'], 'ask'),
      makeAuditEntry('2026-06-01T12:00:00Z', 'pre-commit run', 'pre-commit', ['run'], 'ask'),
    ];
    writeFileSync(join(tmpDir, 'audit.jsonl'), lines.join('\n') + '\n');
    const { exitCode, stdout } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--json', '--top', '2', '--cwd', tmpDir);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.top.length).toBeLessThanOrEqual(2);
  });

  it('--since filters out entries older than the duration', () => {
    // Timestamps are now-relative so the test binds to the filter intent
    // (a 7d window) rather than to fixed calendar dates that rot over time.
    const HOUR = 3_600_000;
    const DAY = 86_400_000;
    const tsAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
    const lines = [
      makeAuditEntry(tsAgo(365 * DAY), 'mkdocs build', 'mkdocs', ['build'], 'ask'), // ~1y ago, outside 7d
      makeAuditEntry(tsAgo(2 * HOUR), 'mkdocs build', 'mkdocs', ['build'], 'ask'), // recent
      makeAuditEntry(tsAgo(1 * HOUR), 'mkdocs build', 'mkdocs', ['build'], 'ask'), // recent
    ];
    writeFileSync(join(tmpDir, 'audit.jsonl'), lines.join('\n') + '\n');
    const { exitCode, stdout } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--json', '--since', '7d', '--cwd', tmpDir);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout);
    // only the 2 recent entries should be counted (the ~1y-old one is excluded)
    expect(result.totalAskDeny).toBe(2);
    const group = result.top.find((g: any) => g.command === 'mkdocs');
    expect(group).toBeDefined();
    expect(group.count).toBe(2);
  });

  it('exits 1 with a stderr error on an invalid --since value', () => {
    const { exitCode, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--since', '7day', '--cwd', tmpDir);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Error: invalid --since value');
  });

  it('exits 1 with a stderr error on a non-numeric --top value', () => {
    const { exitCode, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--top', 'abc', '--cwd', tmpDir);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Error: invalid --top value');
  });

  it('exits 1 with a stderr error on --top 0 (non-positive)', () => {
    const { exitCode, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--top', '0', '--cwd', tmpDir);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Error: invalid --top value');
  });

  it('exits 1 with a stderr error when --top is the last arg with no value', () => {
    const { exitCode, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--top');
    expect(exitCode).toBe(1);
    expect(stderr).toBe('Error: --top requires a value\n');
  });

  it('exits 1 with a stderr error when --since is the last arg with no value', () => {
    const { exitCode, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--since');
    expect(exitCode).toBe(1);
    expect(stderr).toBe('Error: --since requires a value\n');
  });

  it('exits 1 with a stderr error when --cwd is the last arg with no value', () => {
    const { exitCode, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--cwd');
    expect(exitCode).toBe(1);
    expect(stderr).toBe('Error: --cwd requires a value\n');
  });

  it('produces byte-identical output on repeated runs (determinism)', () => {
    const lines = [
      makeAuditEntry('2026-06-01T10:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
      makeAuditEntry('2026-06-01T11:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
    ];
    writeFileSync(join(tmpDir, 'audit.jsonl'), lines.join('\n') + '\n');
    const first = cliWithEnv({ HOME: fakeHome }, 'suggest', '--json', '--cwd', tmpDir);
    const second = cliWithEnv({ HOME: fakeHome }, 'suggest', '--json', '--cwd', tmpDir);
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(first.stdout).toBe(second.stdout);
  });
});

// --- helpers for warden validate tests ---

function runValidate(args: string[], home: string): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, 'validate', ...args], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: err.status ?? 1 };
  }
}

describe('CLI: warden validate', () => {
  it('exits 0 for a clean project config', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-vhome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-vws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(
        join(ws, '.claude', 'warden.yaml'),
        'rules:\n  - command: git\n    default: ask\n',
      );
      const { exitCode } = runValidate(['--cwd', ws], home);
      expect(exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('exits 0 and returns an empty JSON array for a clean config under --json', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-vhome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-vws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(
        join(ws, '.claude', 'warden.yaml'),
        'rules:\n  - command: git\n    default: ask\n',
      );
      const { exitCode, stdout } = runValidate(['--cwd', ws, '--json'], home);
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('exits 1 and names the typo and its suggestion for a top-level unknown key', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-vhome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-vws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'alwaysAlow:\n  - foo\n');
      const { exitCode, stdout } = runValidate(['--cwd', ws], home);
      expect(exitCode).toBe(1);
      expect(stdout).toContain('alwaysAlow');
      expect(stdout).toContain('alwaysAllow');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('exits 1 and emits stable ConfigWarning shape under --json for a top-level typo', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-vhome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-vws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'alwaysAlow:\n  - foo\n');
      const { exitCode, stdout } = runValidate(['--cwd', ws, '--json'], home);
      expect(exitCode).toBe(1);
      const warnings = JSON.parse(stdout);
      expect(Array.isArray(warnings)).toBe(true);
      const entry = warnings.find((w: any) => w.path === 'alwaysAlow');
      expect(entry).toBeDefined();
      expect(entry.suggestion).toBe('alwaysAllow');
      expect(entry.message).toContain('unknown key');
      expect(typeof entry.file).toBe('string');
      expect(entry.file.length).toBeGreaterThan(0);
      expect(entry.file).toMatch(/warden\.yaml$/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('exits 1 and names the rule-field typo and suggests the correct key', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-vhome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-vws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(
        join(ws, '.claude', 'warden.yaml'),
        'rules:\n  - command: git\n    defualt: deny\n',
      );
      const { exitCode, stdout } = runValidate(['--cwd', ws], home);
      expect(exitCode).toBe(1);
      expect(stdout).toContain('defualt');
      expect(stdout).toContain('default');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('exits 0 when there is no project config and home is empty', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-vhome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-vws-'));
    try {
      // no warden.yaml written anywhere — both home and ws are empty
      const { exitCode } = runValidate(['--cwd', ws], home);
      expect(exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('finds the project config by walking up from a subdirectory, same as from the root', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-vhome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-vws-'));
    try {
      mkdirSync(join(ws, '.git'), { recursive: true });
      mkdirSync(join(ws, '.claude'), { recursive: true });
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'alwaysAlow:\n  - foo\n');

      const fromRoot = runValidate(['--cwd', ws], home);
      const fromSub = runValidate(['--cwd', join(ws, 'src')], home);

      expect(fromSub.exitCode).toBe(1);
      expect(fromSub.exitCode).toBe(fromRoot.exitCode);
      expect(fromSub.stdout).toBe(fromRoot.stdout);
      expect(fromSub.stdout).toContain('alwaysAlow');
      expect(fromSub.stdout).toContain('alwaysAllow');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

// --- helpers for warden diagnose tests ---

function runDiagnose(
  subcommand: 'diagnose' | 'doctor',
  args: string[],
  home: string,
): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, subcommand, ...args], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: err.status ?? 1 };
  }
}

describe('CLI: warden diagnose', () => {
  const ALLOWED_STATUSES = new Set(['pass', 'fail', 'warn', 'info', 'skip', 'unknown']);

  it('exits 0 on a healthy env with no shadowed permissions', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      const { exitCode } = runDiagnose('diagnose', ['--cwd', cwd], home);
      expect(exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('exits 1 and names the offending Bash deny entry when native permissions shadow warden', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { deny: ['Bash(git push:*)'] } }),
      );
      const { exitCode, stdout } = runDiagnose('diagnose', ['--cwd', cwd], home);
      expect(exitCode).toBe(1);
      expect(stdout).toContain('Bash(git push:*)');
      // remediation hint must mention removal or the deny list or single authority
      expect(stdout).toMatch(/remov|deny|single authority/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('--json emits the stable check shape with required ids and valid statuses', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      const { exitCode, stdout } = runDiagnose('diagnose', ['--cwd', cwd, '--json'], home);
      expect(exitCode).toBe(0);
      const result = JSON.parse(stdout);
      expect(Array.isArray(result.checks)).toBe(true);
      for (const check of result.checks) {
        expect(typeof check.id).toBe('string');
        expect(typeof check.status).toBe('string');
        expect(typeof check.detail).toBe('string');
        expect(ALLOWED_STATUSES.has(check.status)).toBe(true);
      }
      const ids = result.checks.map((c: any) => c.id);
      expect(ids).toContain('native-permissions');
      expect(ids).toContain('version-sync');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('--json reports native-permissions as fail with a fix when settings.json has a Bash deny entry', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { deny: ['Bash(git push:*)'] } }),
      );
      const { exitCode, stdout } = runDiagnose('diagnose', ['--cwd', cwd, '--json'], home);
      expect(exitCode).toBe(1);
      const result = JSON.parse(stdout);
      const check = result.checks.find((c: any) => c.id === 'native-permissions');
      expect(check).toBeDefined();
      expect(check.status).toBe('fail');
      expect(typeof check.fix).toBe('string');
      expect(check.fix.length).toBeGreaterThan(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('doctor alias produces the same check ids as diagnose on a clean env', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      const diagnoseResult = runDiagnose('diagnose', ['--cwd', cwd, '--json'], home);
      const doctorResult = runDiagnose('doctor', ['--cwd', cwd, '--json'], home);
      expect(diagnoseResult.exitCode).toBe(0);
      expect(doctorResult.exitCode).toBe(0);
      const diagnoseIds = JSON.parse(diagnoseResult.stdout).checks.map((c: any) => c.id).sort();
      const doctorIds = JSON.parse(doctorResult.stdout).checks.map((c: any) => c.id).sort();
      expect(doctorIds).toEqual(diagnoseIds);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('warn does not trigger exit 1 (warn is advisory, not a failure)', () => {
    // config-health returns warn when warden.yaml has an unknown key.
    // Exit code must be 0 because warn is not fail/unknown.
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      writeFileSync(join(cwd, '.claude', 'warden.yaml'), 'notAKey: true\n');
      const { exitCode, stdout } = runDiagnose('diagnose', ['--cwd', cwd, '--json'], home);
      const result = JSON.parse(stdout);
      const configHealth = result.checks.find((c: any) => c.id === 'config-health');
      expect(configHealth).toBeDefined();
      expect(configHealth.status).toBe('warn');
      // No fail or unknown checks → exit 0
      const hasBlocker = result.checks.some((c: any) => c.status === 'fail' || c.status === 'unknown');
      expect(hasBlocker).toBe(false);
      expect(exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('--cwd is wired through to config-health: unknown key in cwd warden.yaml appears in detail', () => {
    // Verifies that --cwd flows into runDiagnostics({cwd}) and into checkConfigHealth's loadConfig call.
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      writeFileSync(join(cwd, '.claude', 'warden.yaml'), 'notAKey: true\n');
      const { stdout } = runDiagnose('diagnose', ['--cwd', cwd, '--json'], home);
      const result = JSON.parse(stdout);
      const configHealth = result.checks.find((c: any) => c.id === 'config-health');
      expect(configHealth).toBeDefined();
      expect(configHealth.status).toBe('warn');
      expect(configHealth.detail).toContain('notAKey');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('unknown check triggers exit 1', () => {
    // An unparseable settings.json causes native-permissions to return unknown.
    // Exit code must be 1.
    const home = mkdtempSync(join(tmpdir(), 'warden-dhome-'));
    const cwd = mkdtempSync(join(tmpdir(), 'warden-dcwd-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), 'not valid json {{{');
      const { exitCode, stdout } = runDiagnose('diagnose', ['--cwd', cwd, '--json'], home);
      const result = JSON.parse(stdout);
      const nativePerms = result.checks.find((c: any) => c.id === 'native-permissions');
      expect(nativePerms).toBeDefined();
      expect(nativePerms.status).toBe('unknown');
      expect(exitCode).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// --- broken user config: a parse failure must not leave allow decisions silent ---

// Same keys as BROKEN_USER_YAML, correctly indented: the near-miss that must parse.
const VALID_USER_YAML = 'alwaysDeny:\n  - git\nrules:\n  - command: ls\n    default: allow\n';
// One extra leading space before `rules:` makes the YAML parser throw.
const BROKEN_USER_YAML = 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n    default: allow\n';
// The reason PRD 00100 fixes for an allow upgraded to ask.
const UPGRADE_REASON = 'user config ~/.claude/warden.yaml failed to parse; allow upgraded to ask (run warden validate)';

describe('CLI: warden eval with a user config that fails to parse', () => {
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'warden-badcfg-home-'));
    // Separate cwd, so the user file is never also read as the project config.
    cwd = mkdtempSync(join(tmpdir(), 'warden-badcfg-cwd-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeUserYaml(text: string): void {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'warden.yaml'), text);
  }

  type EvalOut = {
    decision: string;
    reason: string;
    details: Array<{ command: string; decision: string }>;
    exitCode: number;
  };

  function evalIn(command: string): EvalOut {
    const { stdout, exitCode } = cliWithEnv(
      { HOME: home, USERPROFILE: home, WARDEN_UNATTENDED: '', WARDEN_YOLO: '', CLAUDE_UNATTENDED: '' },
      'eval', '--json', '--cwd', cwd, command,
    );
    const output = JSON.parse(stdout);
    return { decision: output.decision, reason: output.reason, details: output.details, exitCode };
  }

  it('user_config_parse_error_upgrades_allow_to_ask', () => {
    writeUserYaml(BROKEN_USER_YAML);
    // pwd and echo are built-in allows the fixture never names, so the upgrade
    // must hold for any allow, not for a fixed list of commands.
    const cases: Array<[string, string]> = [
      ['ls -la', 'ls'],
      ['cat README.md', 'cat'],
      ['ls -la | wc -l', 'wc'],
      ['pwd', 'pwd'],
      ['echo hi', 'echo'],
    ];
    for (const [command, binary] of cases) {
      const result = evalIn(command);
      expect(result.decision, command).toBe('ask');
      expect(result.exitCode, command).toBe(1);
      expect(result.reason, command).toContain('failed to parse');
      expect(result.reason, command).toContain(UPGRADE_REASON);
      // The real evaluator ran: its per-command details name this command.
      expect(result.details.map(d => d.command), command).toContain(binary);
    }
  });

  it('user_config_parse_error_leaves_ask_unchanged', () => {
    // An unknown command asks with no user config at all: the baseline.
    const command = 'some-unknown-command --dangerous';
    const baseline = evalIn(command);
    expect(baseline.decision).toBe('ask');
    writeUserYaml(BROKEN_USER_YAML);
    const result = evalIn(command);
    expect(result.decision).toBe('ask');
    expect(result.exitCode).toBe(1);
    // Only an allow is upgraded; an ask keeps the evaluator's own reason.
    expect(result.reason).toBe(baseline.reason);
    expect(result.reason).not.toContain('failed to parse');
  });

  it('user_config_parse_error_keeps_deny', () => {
    // Built-in always-denies, evaluated first with no user config at all.
    // sudo and reboot do not contain "shutdown".
    const denies = ['shutdown -h now', 'ls -la && shutdown -h now', 'sudo ls', 'reboot'];
    const baseline = new Map(denies.map(command => [command, evalIn(command)]));
    for (const command of denies) {
      expect(baseline.get(command)!.decision, command).toBe('deny');
    }
    writeUserYaml(BROKEN_USER_YAML);
    // A broken config must not soften a deny to ask, nor rewrite its reason.
    for (const command of denies) {
      const result = evalIn(command);
      expect(result.decision, command).toBe('deny');
      expect(result.exitCode, command).toBe(2);
      expect(result.reason, command).toBe(baseline.get(command)!.reason);
      expect(result.reason, command).not.toContain('failed to parse');
    }
    // The user's `alwaysDeny: [git]` is lost with the parse failure. git status
    // falls back to the built-in allow, which the broken config upgrades to ask.
    const git = evalIn('git status');
    expect(git.decision).toBe('ask');
    expect(git.reason).toContain('failed to parse');
    expect(git.reason).toContain(UPGRADE_REASON);
  });

  it('user_config_parse_error_upgrades_allow_to_ask_with_a_valid_project_config', () => {
    // A valid project config can narrow (deny whoami) but cannot grant allow.
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'warden.yaml'), 'alwaysDeny:\n  - whoami\n');
    // Baseline: project config alone, no user config.
    const lsAlone = evalIn('ls -la');
    expect(lsAlone.decision).toBe('allow');
    const whoamiAlone = evalIn('whoami');
    expect(whoamiAlone.decision).toBe('deny');

    writeUserYaml(BROKEN_USER_YAML);
    // The project config must not clear the upgrade for the broken user config.
    const ls = evalIn('ls -la');
    expect(ls.decision).toBe('ask');
    expect(ls.exitCode).toBe(1);
    expect(ls.reason).toContain(UPGRADE_REASON);
    // The project deny still applies, with its reason unchanged.
    const whoami = evalIn('whoami');
    expect(whoami.decision).toBe('deny');
    expect(whoami.reason).toBe(whoamiAlone.reason);
  });

  it('user_config_that_parses_to_a_list_upgrades_allow_to_ask', () => {
    writeUserYaml('- git\n- ls\n');
    const result = evalIn('ls -la');
    expect(result.decision).toBe('ask');
    expect(result.reason).toContain('failed to parse');
    expect(result.reason).toContain(UPGRADE_REASON);
  });

  it('missing_user_config_is_not_a_failed_config', () => {
    // No <home>/.claude at all: built-in defaults apply unchanged.
    const ls = evalIn('ls -la');
    expect(ls.decision).toBe('allow');
    expect(ls.exitCode).toBe(0);
    expect(ls.reason).not.toContain('failed to parse');
    expect(evalIn('git status').decision).toBe('allow');
    expect(evalIn('shutdown -h now').decision).toBe('deny');
  });

  it('valid_user_config_is_not_a_failed_config', () => {
    writeUserYaml(VALID_USER_YAML);
    const ls = evalIn('ls -la');
    expect(ls.decision).toBe('allow');
    expect(ls.reason).not.toContain('failed to parse');
    // Proves the uncorrupted fixture loads: its alwaysDeny now applies.
    expect(evalIn('git status').decision).toBe('deny');
  });
});

// --- an answer larger than the 64 KB pipe buffer must arrive whole ---

describe('Claude hook: answers over 64 KB', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'warden-bigout-home-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  // Distinct names: identical commands would be deduplicated below 64 KB.
  const command = Array.from({ length: 3000 }, (_, i) => `unkcmd${i + 1}`).join(' && ');

  function hookInput(): string {
    return JSON.stringify({
      session_id: 's1',
      hook_event_name: 'PreToolUse',
      cwd: home,
      tool_name: 'Bash',
      tool_input: { command },
    });
  }

  function hookEnv(): NodeJS.ProcessEnv {
    return { ...process.env, HOME: home, USERPROFILE: home, WARDEN_UNATTENDED: '', WARDEN_YOLO: '', CLAUDE_UNATTENDED: '' };
  }

  function expectWholeAskAnswer(stdout: string): void {
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(65536);
    expect(JSON.parse(stdout).hookSpecificOutput.permissionDecision).toBe('ask');
  }

  it('claude_hook_answer_over_64kb_is_complete_json', () => {
    const stdout = execFileSync(process.execPath, [HOOK_BIN], {
      input: hookInput(),
      encoding: 'utf-8',
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
      env: hookEnv(),
    });
    expectWholeAskAnswer(stdout);
  });

  it('claude_hook_answer_over_64kb_reaches_a_slow_reader', async () => {
    const child = spawn(process.execPath, [HOOK_BIN], { env: hookEnv(), timeout: 5000 });
    const closed = new Promise<number | null>((done, fail) => {
      child.on('error', fail);
      child.on('close', done);
    });
    child.stdin.end(hookInput());
    await new Promise(done => setTimeout(done, 200));
    let stdout = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    expect(await closed).toBe(0);
    expectWholeAskAnswer(stdout);
  });
});
