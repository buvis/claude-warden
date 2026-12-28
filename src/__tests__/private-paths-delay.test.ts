import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { randomUUID } from 'crypto';
import type { HookInput } from '../types';
import { activateYolo, deactivateYolo } from '../yolo';
import { throwIn } from './throw-in';

// The private-path deny is given before the rules run, and a heavy command line
// gets its answer within the 5 s hook timeout. A hook killed at the timeout has
// no decision, so asserting the decision also proves the time limit.

const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');
const SLOW = 20000;
const TOO_DEEP = "nests deeper than the parser's depth cap";
const FAILED = 'BLOCKED: warden failed to check this command, so yolo and skip-permissions cannot allow it.';
const D = `timeout 5 bash -c "${'if true; then '.repeat(2000)}echo hi${'; fi'.repeat(2000)}"`;

type Mode = 'bypassPermissions' | 'WARDEN_YOLO' | 'session yolo' | 'attended';

let homeDir: string;
let vaultDir: string;
let projectDir: string;
let sessionId: string;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'warden-ppd-home-'));
  vaultDir = mkdtempSync(join(tmpdir(), 'warden-ppd-vault-'));
  projectDir = mkdtempSync(join(tmpdir(), 'warden-ppd-project-'));
  sessionId = `test-ppd-${randomUUID()}`;
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  writeFileSync(
    join(homeDir, '.claude', 'warden.yaml'),
    `privatePaths:\n  roots:\n    - ${JSON.stringify(vaultDir)}\n`,
  );
});

afterEach(() => {
  deactivateYolo(sessionId);
  rmSync(homeDir, { recursive: true, force: true });
  rmSync(vaultDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function runHook(command: string, mode: Mode, env: NodeJS.ProcessEnv = {}) {
  if (mode === 'session yolo') activateYolo(sessionId, null);
  const payload: HookInput = {
    session_id: sessionId,
    cwd: projectDir,
    hook_event_name: 'PreToolUse',
    tool_use_id: 'tool-use-private-delay-1',
    tool_name: 'Bash',
    tool_input: { command },
    ...(mode === 'bypassPermissions' ? { permission_mode: 'bypassPermissions' as const } : {}),
  };
  const proc = spawnSync(process.execPath, [HOOK_BIN], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: homeDir, USERPROFILE: homeDir, WARDEN_UNATTENDED: '', CLAUDE_UNATTENDED: '',
      WARDEN_YOLO: mode === 'WARDEN_YOLO' ? '1' : '',
      ...env,
    },
  });
  const stdout = proc.stdout ?? '';
  const out = stdout ? JSON.parse(stdout).hookSpecificOutput : undefined;
  return {
    stdout,
    exitCode: proc.status,
    decision: out?.permissionDecision as string | undefined,
    reason: (out?.permissionDecisionReason ?? '') as string,
  };
}

describe('a heavy command line that reads a private root', () => {
  const assignments = Array.from({ length: 20000 }, (_, i) => `a${i}=1;`).join('');

  it.each<[Mode, string, number]>([
    ['bypassPermissions', 'deny', 2],
    ['session yolo', 'ask', 0],
    ['attended', 'ask', 0],
  ])('is answered within the hook timeout under %s with %s', (mode, decision, exitCode) => {
    const command = `${assignments}${'true;'.repeat(20000)}cat ${vaultDir}/x`;

    const result = runHook(command, mode);

    expect(result.decision).toBe(decision);
    expect(result.exitCode).toBe(exitCode);
    expect(result.reason).toMatch(/private-path/);
  }, SLOW);
});

describe('when the rules evaluation throws in a mode that skips the rules', () => {
  function throwingEnv(): NodeJS.ProcessEnv {
    const env = throwIn(HOOK_BIN, 'wardenEvalWithConfig', homeDir);
    // Attended, the simulated error reaches the user, so the throw is active.
    expect(runHook('ls', 'attended', env).reason)
      .toBe('[warden] fatal: simulated wardenEvalWithConfig failure');
    return env;
  }

  it.each<[Mode, string, string]>([
    ['bypassPermissions', 'a wrapped deeply nested command', D],
    ['WARDEN_YOLO', 'a wrapped deeply nested command', D],
    ['session yolo', 'a wrapped deeply nested command', D],
    ['bypassPermissions', 'a plain ls', 'ls'],
    ['WARDEN_YOLO', 'a plain ls', 'ls'],
    ['session yolo', 'a plain ls', 'ls'],
  ])('denies under %s: %s', (mode, _label, command) => {
    const env = throwingEnv();

    const result = runHook(command, mode, env);

    expect(result.decision).toBe('deny');
    expect(result.exitCode).toBe(2);
    expect(result.reason).toContain(FAILED);
  }, SLOW);
});

describe('order of the private-path check and the too-deep check', () => {
  it.each<[string, Mode, boolean, string, number, RegExp]>([
    ['a private read then a too-deep body', 'bypassPermissions', true, 'deny', 2, /private-path/],
    ['a private read then a too-deep body', 'session yolo', true, 'deny', 2, new RegExp(TOO_DEEP)],
    ['a private read alone', 'session yolo', false, 'ask', 0, /private-path/],
  ])('answers %s under %s', (_label, mode, deepTail, decision, exitCode, reason) => {
    const result = runHook(`cat ${vaultDir}/x${deepTail ? `; ${D}` : ''}`, mode);

    expect(result.decision).toBe(decision);
    expect(result.exitCode).toBe(exitCode);
    expect(result.reason).toMatch(reason);
  }, SLOW);
});

describe('a heavy prefix before a wrapped too-deep body under bypassPermissions', () => {
  const rmHeavy = () => 'rm -rf $a;'.repeat(40000) + 'a=1;'.repeat(100000);

  // The rm prefix is past the private-path limit per call, so with a private
  // root that deny comes first; without one the rules run and find the body.
  it.each<[string, () => string, boolean, boolean, string]>([
    ['230000 short commands in a git directory', () => 'zz1;'.repeat(230000), true, true, TOO_DEEP],
    ['40000 rm commands and 100000 assignments', rmHeavy, false, false, TOO_DEEP],
    ['the same rm prefix with a private root', rmHeavy, false, true, 'private-path: too many paths'],
  ])('denies within the hook timeout after %s', (_label, prefix, gitDir, privateRoot, reason) => {
    if (gitDir) mkdirSync(join(projectDir, '.git'));
    if (!privateRoot) rmSync(join(homeDir, '.claude', 'warden.yaml'));

    const result = runHook(`${prefix()}${D}`, 'bypassPermissions');

    expect(result.decision).toBe('deny');
    expect(result.exitCode).toBe(2);
    expect(result.reason).toContain(reason);
  }, SLOW);
});

describe('harmless commands under bypassPermissions', () => {
  it.each<[string, () => string]>([
    ['ls', () => 'ls'],
    ['a read of a sibling that shares the private root prefix', () => `cat ${vaultDir}-notes/x`],
  ])('gives no decision for %s', (_label, command) => {
    const result = runHook(command(), 'bypassPermissions');

    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  }, SLOW);
});
