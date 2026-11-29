import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { HookInput, HookOutput } from '../types';

// Pins the private-paths gate wired into dist/index.cjs (task 4): the
// ordering relative to write-scope/bypassPermissions/YOLO, the host
// discriminator, and the audit side effect. Matching/classification logic
// itself is covered by private-paths.test.ts; this file is wire-level only.

const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

let homeDir: string;
let vaultDir: string;
let projectDir: string;
let auditPath: string;

beforeEach(() => {
  // A dedicated temp HOME per test: the real $HOME/.claude/warden.yaml must
  // never be read or overwritten, so a direct test run can't destroy the
  // user's own config, and parallel workers sharing a real HOME can't
  // clobber each other's fixtures.
  homeDir = mkdtempSync(join(tmpdir(), 'warden-pp-home-'));
  vaultDir = mkdtempSync(join(tmpdir(), 'warden-pp-vault-'));
  projectDir = mkdtempSync(join(tmpdir(), 'warden-pp-project-'));
  auditPath = join(mkdtempSync(join(tmpdir(), 'warden-pp-audit-')), 'audit.jsonl');

  // privatePaths is user-scope only (rules.ts), so it must live in
  // <HOME>/.claude/warden.yaml, not the project config.
  const userConfigDir = join(homeDir, '.claude');
  mkdirSync(userConfigDir, { recursive: true });
  writeFileSync(
    join(userConfigDir, 'warden.yaml'),
    `audit: true\nauditPath: ${JSON.stringify(auditPath)}\nprivatePaths:\n  roots:\n    - ${JSON.stringify(vaultDir)}\n`,
  );
});

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
  rmSync(vaultDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function runHook(
  overrides: Partial<HookInput> & Pick<HookInput, 'tool_name'>,
  env: NodeJS.ProcessEnv = {},
): { stdout: string; stderr: string; exitCode: number } {
  const payload: HookInput = {
    session_id: 'private-paths-session-1',
    cwd: projectDir,
    hook_event_name: 'PreToolUse',
    tool_use_id: 'tool-use-private-1',
    ...overrides,
  };

  try {
    const stdout = execFileSync(process.execPath, [HOOK_BIN], {
      input: JSON.stringify(payload),
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Never let an ambient WARDEN_UNATTENDED/WARDEN_YOLO (e.g. this very
      // autopilot loop session) skew the expected ask/deny outcome, and
      // never read the real $HOME config - each test gets its own HOME.
      env: { ...process.env, HOME: homeDir, WARDEN_UNATTENDED: '', WARDEN_YOLO: '', ...env },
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

function parseOutput(stdout: string): Required<Pick<HookOutput, 'hookSpecificOutput'>> {
  return JSON.parse(stdout);
}

function readAuditLines(): Array<Record<string, unknown>> {
  if (!existsSync(auditPath)) return [];
  return readFileSync(auditPath, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

describe('private-paths hook wiring (dist/index.cjs)', () => {
  it('asks on Read before yolo and allow rules', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Read',
      tool_input: { file_path: join(vaultDir, 'secret.md') },
    }, { WARDEN_YOLO: '1' });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(output.hookSpecificOutput.permissionDecisionReason).toContain('private-path');
  });

  it('asks under bypassPermissions', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Read',
      tool_input: { file_path: join(vaultDir, 'secret.md') },
      permission_mode: 'bypassPermissions',
    } as Partial<HookInput> & Pick<HookInput, 'tool_name'>);

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
  });

  it('denies when unattended', () => {
    const { stdout, stderr, exitCode } = runHook({
      tool_name: 'Edit',
      tool_input: { file_path: join(vaultDir, 'secret.md') },
    }, { WARDEN_UNATTENDED: '1' });

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(stderr).toContain('private-path');
  });

  it('denies for a codex payload', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Bash',
      tool_input: { command: `cat ${vaultDir}/secret.md` },
      turn_id: 'turn-1',
    } as Partial<HookInput> & Pick<HookInput, 'tool_name'>);

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');

    const lines = readAuditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ host: 'codex', decision: 'deny' });
  });

  it('writes an audit line without path or command', () => {
    runHook({
      tool_name: 'Read',
      tool_input: { file_path: join(vaultDir, 'secret.md') },
    });

    const lines = readAuditLines();
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line).toMatchObject({
      host: 'claude',
      tool: 'Read',
      call: 'tool-use-private-1',
      decision: 'ask',
      reason: 'private-path',
    });
    expect(line).not.toHaveProperty('path');
    expect(line).not.toHaveProperty('cmd');
    expect(line).not.toHaveProperty('command');
    const serialized = JSON.stringify(line);
    expect(serialized).not.toContain(vaultDir);
  });

  it('gives no opinion on a non-Bash tool without a hit', () => {
    const outsidePath = join(projectDir, 'ordinary.md');
    const { stdout, exitCode } = runHook({
      tool_name: 'Read',
      tool_input: { file_path: outsidePath },
    });

    expect(exitCode).toBe(0);
    expect(stdout).toBe('');
    expect(readAuditLines()).toHaveLength(0);
  });

  it('is a no-op for an unparseable command when no privatePaths is configured', () => {
    // No privatePaths root configured at all - the private-path gate must
    // stay a no-op even for a command the parser cannot handle. The generic
    // evaluator's own "unparseable command" ask (not a private-path one) is
    // what should decide this, not a fail-closed privatePaths hit.
    const bareHomeDir = mkdtempSync(join(tmpdir(), 'warden-pp-bare-home-'));
    mkdirSync(join(bareHomeDir, '.claude'), { recursive: true });
    writeFileSync(join(bareHomeDir, '.claude', 'warden.yaml'), 'audit: false\n');

    const { stdout, exitCode } = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'echo "unterminated' },
    }, { HOME: bareHomeDir });

    rmSync(bareHomeDir, { recursive: true, force: true });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(output.hookSpecificOutput.permissionDecisionReason).not.toContain('private-path');
    expect(output.hookSpecificOutput.permissionDecisionReason).toContain('unparseable command');
  });

  it('leaves bim create to the existing rules', () => {
    // No privatePaths hit (outside the vault) - the existing Bash rules
    // pipeline (not the private gate) decides this, exactly as before.
    const { stdout, exitCode } = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'bim create note' },
    });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecisionReason).not.toContain('private-path');
  });
});
