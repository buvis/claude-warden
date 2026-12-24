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

const COMMAND_ARGS: Record<string, string[]> = {
  eval: ['eval'],
  validate: ['validate'],
  diagnose: ['diagnose'],
  suggest: ['suggest'],
};

const TRAILING_ARGS: Record<string, string[]> = {
  eval: ['ls'],
  validate: [],
  diagnose: [],
  suggest: [],
};

const INVALID_CWD_CASES: Array<{ label: string; cwdArgs: string[] }> = [
  { label: 'no value at all', cwdArgs: ['--cwd'] },
  { label: 'an empty string value', cwdArgs: ['--cwd', ''] },
  { label: 'the --json flag, not a path', cwdArgs: ['--cwd', '--json'] },
];

describe('every_command_rejects_cwd_without_a_value', () => {
  for (const command of Object.keys(COMMAND_ARGS)) {
    for (const { label, cwdArgs } of INVALID_CWD_CASES) {
      it(`${command} rejects --cwd with ${label}`, () => {
        withTempHome(home => {
          // A bare trailing --cwd with no value swallows the next token as its
          // value, so only append the command's trailing args when --cwd is
          // followed by something (an empty string or --json) to reject.
          const trailing = cwdArgs.length > 1 ? TRAILING_ARGS[command] : [];
          const args = [...COMMAND_ARGS[command], ...cwdArgs, ...trailing];
          const { stdout, stderr, exitCode } = run(args, home);
          expect(stderr).toBe('Error: --cwd requires a value\n');
          expect(stdout).toBe('');
          expect(exitCode).toBe(1);
        });
      });
    }
  }

  it('eval still evaluates in the given directory when --cwd has a real value', () => {
    withTempHome(home => {
      const { stdout, exitCode } = run(['eval', '--cwd', '/tmp', 'ls'], home);
      expect(exitCode).toBe(0);
      expect(stdout).toContain('allow');
    });
  });
});
