import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';

const CLI_BIN = resolve(__dirname, '../../dist/cli.cjs');

function run(args: string[], home: string): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, USERPROFILE: home },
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

function withTempHome(fn: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'warden-cwdflag-home-'));
  try {
    fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('every_command_rejects_cwd_without_a_value', () => {
  it('eval rejects --cwd with no value at all', () => {
    withTempHome(home => {
      const { stdout, stderr, exitCode } = run(['eval', '--cwd'], home);
      expect(stderr).toBe('Error: --cwd requires a value\n');
      expect(stdout).toBe('');
      expect(exitCode).toBe(1);
    });
  });

  it('eval rejects --cwd when the next token is the --json flag, not a path', () => {
    withTempHome(home => {
      const { stdout, stderr, exitCode } = run(['eval', '--cwd', '--json', 'ls'], home);
      expect(stderr).toBe('Error: --cwd requires a value\n');
      expect(stdout).toBe('');
      expect(exitCode).toBe(1);
    });
  });

  it('validate rejects --cwd with no value at all', () => {
    withTempHome(home => {
      const { stdout, stderr, exitCode } = run(['validate', '--cwd'], home);
      expect(stderr).toBe('Error: --cwd requires a value\n');
      expect(stdout).toBe('');
      expect(exitCode).toBe(1);
    });
  });

  it('diagnose rejects --cwd with no value at all', () => {
    withTempHome(home => {
      const { stdout, stderr, exitCode } = run(['diagnose', '--cwd'], home);
      expect(stderr).toBe('Error: --cwd requires a value\n');
      expect(stdout).toBe('');
      expect(exitCode).toBe(1);
    });
  });

  it('suggest rejects --cwd with no value at all (existing behavior, positive control)', () => {
    withTempHome(home => {
      const { stdout, stderr, exitCode } = run(['suggest', '--cwd'], home);
      expect(stderr).toBe('Error: --cwd requires a value\n');
      expect(stdout).toBe('');
      expect(exitCode).toBe(1);
    });
  });

  it('eval still evaluates in the given directory when --cwd has a real value', () => {
    withTempHome(home => {
      const { stdout, exitCode } = run(['eval', '--cwd', '/tmp', 'ls'], home);
      expect(exitCode).toBe(0);
      expect(stdout).toContain('allow');
    });
  });
});
