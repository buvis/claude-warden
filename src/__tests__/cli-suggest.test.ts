import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';

const CLI_BIN = resolve(__dirname, '../../dist/cli.cjs');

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

  it('suggest_reports_an_audit_path_that_is_a_directory', () => {
    const auditDir = mkdtempSync(join(tmpDir, 'audit-dir-'));
    writeFileSync(
      join(fakeHome, '.claude', 'warden.yaml'),
      `auditPath: ${auditDir}\n`,
    );
    const { exitCode, stdout, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--cwd', tmpDir);
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toBe(
      `warden suggest: cannot read the audit log at ${auditDir} (EISDIR). Run "warden diagnose" to check the audit settings.\n`,
    );
  });

  it.skipIf(process.getuid?.() === 0)('suggest_reports_an_unreadable_audit_file', () => {
    const unreadableFile = join(tmpDir, 'unreadable-audit.jsonl');
    writeFileSync(unreadableFile, 'some content\n');
    chmodSync(unreadableFile, 0o000);
    writeFileSync(
      join(fakeHome, '.claude', 'warden.yaml'),
      `auditPath: ${unreadableFile}\n`,
    );
    const { exitCode, stdout, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--cwd', tmpDir);
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toBe(
      `warden suggest: cannot read the audit log at ${unreadableFile} (EACCES). Run "warden diagnose" to check the audit settings.\n`,
    );
  });

  it('suggest_json_names_the_audit_path_it_read', () => {
    const userAuditPath = join(tmpDir, 'audit.jsonl');
    writeFileSync(join(tmpDir, 'audit.jsonl'), '');
    const projectDir = mkdtempSync(join(tmpDir, 'project-'));
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    const projectAuditPath = join(tmpDir, 'project-audit.jsonl');
    writeFileSync(
      join(projectDir, '.claude', 'warden.yaml'),
      `auditPath: ${projectAuditPath}\n`,
    );
    const { exitCode, stdout } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--json', '--cwd', projectDir);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.auditPath).toBe(userAuditPath);

    // Second case: a populated user-level audit log must still report the
    // user-level auditPath (not the project-level one), tied to the log
    // actually read (non-zero totalAskDeny), not a coincidentally-matching default.
    const lines = [
      makeAuditEntry('2026-06-01T10:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
    ];
    writeFileSync(userAuditPath, lines.join('\n') + '\n');
    const { exitCode: exitCode2, stdout: stdout2 } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--json', '--cwd', projectDir);
    expect(exitCode2).toBe(0);
    const result2 = JSON.parse(stdout2);
    expect(result2.auditPath).toBe(userAuditPath);
    expect(result2.totalAskDeny).toBeGreaterThan(0);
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
