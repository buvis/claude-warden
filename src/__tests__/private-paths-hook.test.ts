import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join, resolve } from 'path';
import { randomUUID } from 'crypto';
import type { HookInput, HookOutput } from '../types';
import { activateYolo, deactivateYolo } from '../yolo';
import { throwIn } from './throw-in';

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

// Short commands that still go past the limit: 65 directories, and one path of 1025 parts.
const SHORT_LIMIT_COMMANDS = [
  `${Array(65).fill('cd a').join(' && ')} && echo ok`,
  `cat p${'/p'.repeat(1024)}`,
];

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

  // bypassPermissions never shows an ask, so a private hit must deny there.
  it('denies a private Read under bypassPermissions', () => {
    const { stdout, stderr, exitCode } = runHook({
      tool_name: 'Read',
      tool_input: { file_path: join(vaultDir, 'secret.md') },
      permission_mode: 'bypassPermissions',
    } as Partial<HookInput> & Pick<HookInput, 'tool_name'>);

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(stderr).toContain('private-path');
    expect(readAuditLines()).toMatchObject([{ host: 'claude', tool: 'Read', decision: 'deny' }]);
  });

  it('denies a private Bash read under bypassPermissions', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Bash',
      tool_input: { command: `cat ${vaultDir}/secret.md` },
      permission_mode: 'bypassPermissions',
    } as Partial<HookInput> & Pick<HookInput, 'tool_name'>);

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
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

  it('asks on Grep with a path inside a private root', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Grep',
      tool_input: { pattern: 'secret', path: vaultDir },
    });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(output.hookSpecificOutput.permissionDecisionReason).toContain('private-path');
  });

  it('denies a private Grep under WARDEN_UNATTENDED', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Grep',
      tool_input: { pattern: 'secret', path: vaultDir },
    }, { WARDEN_UNATTENDED: '1' });

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('gives no opinion on a Grep whose path is outside any private root', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Grep',
      tool_input: { pattern: 'secret', path: projectDir },
    });

    expect(exitCode).toBe(0);
    expect(stdout).toBe('');
  });

  it('asks on Glob with an absolute pattern whose literal prefix reaches a private root', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Glob',
      tool_input: { pattern: join(vaultDir, '**/*.md') },
    });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(output.hookSpecificOutput.permissionDecisionReason).toContain('private-path');
  });

  it('asks on Glob with a relative pattern whose literal prefix reaches a private root', () => {
    // vaultDir and projectDir are sibling tmpdirs, so this walks up from the
    // session cwd (projectDir) and back down into the vault - exercising the
    // relative-pattern resolution fix, not just an already-absolute pattern.
    const { stdout, exitCode } = runHook({
      tool_name: 'Glob',
      tool_input: { pattern: `../${basename(vaultDir)}/**/*.md` },
    });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(output.hookSpecificOutput.permissionDecisionReason).toContain('private-path');
  });

  it('denies a private Glob under WARDEN_UNATTENDED', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Glob',
      tool_input: { pattern: join(vaultDir, '**/*.md') },
    }, { WARDEN_UNATTENDED: '1' });

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('gives no opinion on a Glob pattern outside any private root', () => {
    const { stdout, exitCode } = runHook({
      tool_name: 'Glob',
      tool_input: { pattern: join(projectDir, '**/*.md') },
    });

    expect(exitCode).toBe(0);
    expect(stdout).toBe('');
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

  describe('long command chains stay inside the hook timeout', () => {
    it('answers_a_40000_command_chain_in_under_two_seconds', () => {
      const chain = Array(40000).fill('ls').join(' && ');
      const start = Date.now();
      const { exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: chain },
      });
      const elapsedMs = Date.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(exitCode).toBe(0);
    });

    it('denies_before_a_long_chain_finishes_walking', () => {
      const chain = `sudo rm -rf / ; ${Array(40000).fill('ls').join(' && ')}`;
      const start = Date.now();
      const { stdout, exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: chain },
      });
      const elapsedMs = Date.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(exitCode).toBe(2);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
    });
  });

  describe('a cd chain stays inside the hook timeout', () => {
    it('answers_a_200_cd_chain_in_under_two_seconds', () => {
      // vaultDir is the only root from beforeEach, so ~/.ssh/id_rsa sits
      // outside every root - an ask here would come from the MAX_BASES bound
      // alone, not from the PRD must-have ("a private read is caught"). Add
      // ~/.ssh as a root so this chain's final read is actually private.
      const sshDir = join(homeDir, '.ssh');
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(
        join(homeDir, '.claude', 'warden.yaml'),
        `audit: true\nauditPath: ${JSON.stringify(auditPath)}\nprivatePaths:\n  roots:\n    - ${JSON.stringify(vaultDir)}\n    - ${JSON.stringify(sshDir)}\n`,
      );
      const chain = `${Array(200).fill('cd sub').join(' && ')} && cat ~/.ssh/id_rsa`;
      const start = Date.now();
      const { stdout, exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: chain },
      });
      const elapsedMs = Date.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(exitCode).toBe(0);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    });

    it('asks_past_the_distinct_base_bound', () => {
      // 400 distinct cd bases exceed MAX_BASES (64): the chain fails closed
      // (asks) well before the unbounded cost would blow the timeout.
      const chain = `${Array(400).fill('cd sub').join(' && ')} && echo ok`;
      const start = Date.now();
      const { stdout, exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: chain },
      });
      const elapsedMs = Date.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(exitCode).toBe(0);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    });

    it('answers_a_2000_cd_chain_in_under_two_seconds', () => {
      // Past MAX_BASES (64), cdChainBases must stop resolving new cd targets
      // instead of paying realpath/resolveTarget for every one of 2000 - that
      // unbounded resolution, not the fail-closed check itself, was what blew
      // the hook timeout on a long chain.
      const chain = `${Array(2000).fill('cd sub').join(' && ')} && echo ok`;
      const start = Date.now();
      const { stdout, exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: chain },
      });
      const elapsedMs = Date.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(exitCode).toBe(0);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    });
  });

  describe('too many paths to check', () => {
    const LIMIT_REASON = '[warden] private-path: too many paths to check against the private roots';
    const list = (n: number, make: (i: number) => string, sep = ' ') =>
      Array.from({ length: n }, (_, i) => make(i)).join(sep);
    const names = (n: number) => list(n, i => `n${i}`);
    const cds = (n: number) => list(n, i => `cd d${i}`, ' && ');

    // The same commands as the first four `slowCommands` in private-paths-cd.test.ts.
    const slowCommands: [string, () => string][] = [
      ['63 cd and 60 cat of 60 names', () => `${cds(63)} && ${list(60, () => `cat ${names(60)}`, ' && ')}`],
      ['63 cd and 4000 input redirects', () => `${cds(63)} && cat ${list(4000, i => `< n${i}`)}`],
      ['63 cd and a probe body of 4000 names', () => `${cds(63)} && warden probe 5 sh -c "cat ${names(4000)}"`],
      ['one path of 50000 parts', () => `cat p${'/p'.repeat(49_999)}`],
    ];

    function runTimed(command: string, env: NodeJS.ProcessEnv = {}) {
      const start = Date.now();
      const result = runHook({ tool_name: 'Bash', tool_input: { command } }, env);
      return { ...result, elapsedMs: Date.now() - start };
    }

    function expectLimitAudit(decision: string): void {
      const lines = readAuditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        host: 'claude', tool: 'Bash', call: 'tool-use-private-1', decision, reason: 'private-path',
      });
      expect(lines[0]).not.toHaveProperty('cmd');
    }

    // A limit gets the answer and the audit line of a normal private hit in the same mode.
    it.each([
      { mode: 'attended', input: {}, env: {}, decision: 'ask', code: 0, host: 'claude' },
      { mode: 'WARDEN_UNATTENDED=true', input: {}, env: { WARDEN_UNATTENDED: 'true' }, decision: 'deny', code: 2, host: 'claude' },
      { mode: 'codex', input: { turn_id: 'turn-1' }, env: {}, decision: 'deny', code: 2, host: 'codex' },
      { mode: 'bypassPermissions', input: { permission_mode: 'bypassPermissions' as const }, env: {}, decision: 'deny', code: 2, host: 'claude' },
      { mode: 'WARDEN_YOLO=1', input: {}, env: { WARDEN_YOLO: '1' }, decision: 'ask', code: 0, host: 'claude' },
    ])('answers a short limit command like a private hit: $mode', ({ input, env, decision, code, host }) => {
      const run = (command: string) => {
        const result = runHook({ tool_name: 'Bash', tool_input: { command }, ...input }, env);
        const { hookSpecificOutput } = parseOutput(result.stdout);
        const { ts: _ts, ...audit } = readAuditLines().at(-1)!;
        return { ...result, hookSpecificOutput, audit };
      };
      const normal = run(`cat ${vaultDir}/secret.md`);
      expect(normal.hookSpecificOutput.permissionDecisionReason).toContain('touches a private root');

      for (const command of SHORT_LIMIT_COMMANDS) {
        const label = command.slice(0, 20);
        const limit = run(command);
        expect(limit.exitCode, label).toBe(code);
        expect(limit.hookSpecificOutput.permissionDecision, label).toBe(decision);
        expect(limit.hookSpecificOutput.permissionDecisionReason, label).toBe(LIMIT_REASON);
        if (decision === 'deny') expect(limit.stderr, label).toContain(LIMIT_REASON);
        expect(limit.audit, label).toMatchObject({ host, decision, call: 'tool-use-private-1' });
        expect(limit.audit, label).toEqual(normal.audit);
      }
      expect(readAuditLines()).toHaveLength(3);
    });

    it('does not guess the reason from the length of the command', () => {
      const long = `echo ${'a'.repeat(60_000)}`;
      const harmless = parseOutput(runTimed(long).stdout).hookSpecificOutput;
      expect(harmless.permissionDecision).toBe('allow');
      expect(harmless.permissionDecisionReason).not.toContain('private-path');

      const hit = parseOutput(runTimed(`${long} && cat ${vaultDir}/secret.md`).stdout).hookSpecificOutput;
      expect(hit.permissionDecision).toBe('ask');
      expect(hit.permissionDecisionReason).toMatch(/^\[warden\] private-path: .*touches a private root/);
    });

    it.each(slowCommands)('asks with the too many paths reason in time for %s', (_name, build) => {
      const { stdout, exitCode, elapsedMs } = runTimed(build());

      expect(elapsedMs).toBeLessThan(2000);
      expect(exitCode).toBe(0);
      const { hookSpecificOutput } = parseOutput(stdout);
      expect(hookSpecificOutput.permissionDecision).toBe('ask');
      expect(hookSpecificOutput.permissionDecisionReason).toBe(LIMIT_REASON);
      expectLimitAudit('ask');
    });

    it.each(slowCommands)('denies with the too many paths reason when unattended for %s', (_name, build) => {
      const { stdout, stderr, exitCode, elapsedMs } = runTimed(build(), { WARDEN_UNATTENDED: '1' });

      expect(elapsedMs).toBeLessThan(2000);
      expect(exitCode).toBe(2);
      const { hookSpecificOutput } = parseOutput(stdout);
      expect(hookSpecificOutput.permissionDecision).toBe('deny');
      expect(hookSpecificOutput.permissionDecisionReason).toBe(LIMIT_REASON);
      expect(stderr).toContain(LIMIT_REASON);
      expectLimitAudit('deny');
    });

    function expectAnswer(command: string, decision: string, env: NodeJS.ProcessEnv = {}) {
      const { stdout, elapsedMs } = runTimed(command, env);
      expect(elapsedMs).toBeLessThan(2000);
      expect(parseOutput(stdout).hookSpecificOutput.permissionDecision).toBe(decision);
    }

    it('asks on 25000 redirects around 25000 commands', () => {
      expectAnswer(`{ ${'a;'.repeat(25_000)} } ${'<f '.repeat(25_000)}`, 'ask');
    });

    it('asks, or denies unattended, on a private read behind 150 operands through a long link target', () => {
      symlinkSync(`l1${'/a'.repeat(500)}`, join(projectDir, 'l0'));
      for (let i = 1; i < 39; i++) symlinkSync(`l${i + 1}`, join(projectDir, `l${i}`));
      symlinkSync(join(homeDir, 'missing'), join(projectDir, 'l39'));
      const command = `cat ${list(150, i => `l0/${i}`)} ${vaultDir}/secret.txt`;
      expectAnswer(command, 'ask');
      expectAnswer(command, 'deny', { WARDEN_UNATTENDED: '1' });
    });

    it('allows 16000 missing names through 30 working links', () => {
      mkdirSync(join(projectDir, 'real'));
      for (let i = 0; i < 30; i++) symlinkSync(i === 29 ? 'real' : `l${i + 1}`, join(projectDir, `l${i}`));
      expectAnswer(`cat ${list(16_000, i => `l0/${i}`)}`, 'allow');
    });

    it('asks on a private read redirected into sh -c', () => {
      expectAnswer(`sh -c "wc -l" < ${vaultDir}/secret.txt`, 'ask');
    });

    it('does not give the too many paths reason to a short command or a private read', () => {
      const short = `${cds(3)} && ${list(3, () => `cat ${names(3)}`, ' && ')}`;
      const outside = runTimed(short);
      expect(outside.exitCode).toBe(0);
      expect(outside.stdout).not.toContain('private-path');
      expect(readAuditLines().filter(line => line.reason === 'private-path')).toHaveLength(0);

      const { hookSpecificOutput } = parseOutput(runTimed(`${short} ${vaultDir}/secret.md`).stdout);
      expect(hookSpecificOutput.permissionDecision).toBe('ask');
      expect(hookSpecificOutput.permissionDecisionReason)
        .toMatch(/^\[warden\] private-path: .*touches a private root/);
    });
  });

  describe('a thrown error inside the private-path check', () => {
    const FORCED_REASON = '[warden] private-path: check failed, denying fail-closed';

    function bareHome(): string {
      const dir = mkdtempSync(join(tmpdir(), 'warden-pp-bare-home-'));
      mkdirSync(join(dir, '.claude'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'warden.yaml'), 'audit: false\n');
      return dir;
    }

    it('denies fail-closed when privateHitKind throws and privatePaths is configured', () => {
      const { stdout, stderr, exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      }, throwIn(HOOK_BIN, 'privateHitKind', homeDir));

      expect(exitCode).toBe(2);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(output.hookSpecificOutput.permissionDecisionReason).toBe(FORCED_REASON);
      expect(stderr).toContain(FORCED_REASON);
      expect(readAuditLines()).toMatchObject([{ tool: 'Bash', decision: 'deny' }]);
    });

    it('denies fail-closed when toolPrivateHit throws and privatePaths is configured', () => {
      const { stdout, stderr, exitCode } = runHook({
        tool_name: 'Read',
        tool_input: { file_path: join(projectDir, 'ordinary.md') },
      }, throwIn(HOOK_BIN, 'toolPrivateHit', homeDir));

      expect(exitCode).toBe(2);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(output.hookSpecificOutput.permissionDecisionReason).toBe(FORCED_REASON);
      expect(stderr).toContain(FORCED_REASON);
      expect(readAuditLines()).toMatchObject([{ tool: 'Read', decision: 'deny' }]);
    });

    it('keeps the fatal ask fallback when privateHitKind throws and privatePaths is not configured', () => {
      const home = bareHome();
      const { stdout, exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      }, { HOME: home, ...throwIn(HOOK_BIN, 'privateHitKind', homeDir) });
      rmSync(home, { recursive: true, force: true });

      expect(exitCode).toBe(0);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
      expect(output.hookSpecificOutput.permissionDecisionReason)
        .toBe('[warden] fatal: simulated privateHitKind failure');
    });

    it('keeps the fatal ask fallback when toolPrivateHit throws and privatePaths is not configured', () => {
      // An empty privatePaths block: the config object exists, so the hook
      // still calls toolPrivateHit, but no root or command is configured.
      const home = bareHome();
      writeFileSync(join(home, '.claude', 'warden.yaml'), 'audit: false\nprivatePaths: {}\n');
      const { stdout, exitCode } = runHook({
        tool_name: 'Read',
        tool_input: { file_path: join(projectDir, 'ordinary.md') },
      }, { HOME: home, ...throwIn(HOOK_BIN, 'toolPrivateHit', homeDir) });
      rmSync(home, { recursive: true, force: true });

      expect(exitCode).toBe(0);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
      expect(output.hookSpecificOutput.permissionDecisionReason)
        .toBe('[warden] fatal: simulated toolPrivateHit failure');
    });

    // The hit is already confirmed when the decision is selected, so a throw
    // there must never degrade to the fatal ask.
    describe('while privateDecision selects the decision for a confirmed hit', () => {
      function expectFailClosed(
        result: { stdout: string; stderr: string; exitCode: number },
        tool: string,
      ): void {
        expect(result.exitCode).toBe(2);
        const output = parseOutput(result.stdout);
        expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
        expect(output.hookSpecificOutput.permissionDecisionReason).toBe(FORCED_REASON);
        expect(result.stderr).toContain(FORCED_REASON);
        const lines = readAuditLines();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ tool, decision: 'deny' });
      }

      it('denies fail-closed for a Bash command naming a path in the vault', () => {
        const result = runHook({
          tool_name: 'Bash',
          tool_input: { command: `cat ${vaultDir}/secret.md` },
        }, throwIn(HOOK_BIN, 'privateDecision', homeDir));

        expectFailClosed(result, 'Bash');
      });

      it.each(['privateDecision', 'privateHitKind'] as const)(
        'denies fail-closed for a too many paths command when %s throws',
        fn => {
          const result = runHook({
            tool_name: 'Bash',
            tool_input: { command: SHORT_LIMIT_COMMANDS[0] },
          }, throwIn(HOOK_BIN, fn, homeDir));

          expectFailClosed(result, 'Bash');
        },
      );

      it('denies fail-closed for a Read of a file in the vault', () => {
        const result = runHook({
          tool_name: 'Read',
          tool_input: { file_path: join(vaultDir, 'secret.md') },
        }, throwIn(HOOK_BIN, 'privateDecision', homeDir));

        expectFailClosed(result, 'Read');
      });

      it('denies fail-closed under bypassPermissions where an ask is never shown', () => {
        const result = runHook({
          tool_name: 'Bash',
          tool_input: { command: `cat ${vaultDir}/secret.md` },
          permission_mode: 'bypassPermissions',
        } as Partial<HookInput> & Pick<HookInput, 'tool_name'>, throwIn(HOOK_BIN, 'privateDecision', homeDir));

        expectFailClosed(result, 'Bash');
      });

      it('does not deny a Bash command outside the vault, since no decision is selected', () => {
        const { stdout, stderr, exitCode } = runHook({
          tool_name: 'Bash',
          tool_input: { command: `ls ${projectDir}` },
        }, throwIn(HOOK_BIN, 'privateDecision', homeDir));

        expect(stdout).not.toContain(FORCED_REASON);
        expect(stderr).not.toContain(FORCED_REASON);
        expect(exitCode).toBe(0);
        const output = parseOutput(stdout);
        expect(output.hookSpecificOutput.permissionDecision).toBe('allow');
        expect(output.hookSpecificOutput.permissionDecisionReason).toBe('[warden] ok');
        expect(readAuditLines().filter(line => line.decision === 'deny')).toHaveLength(0);
      });

      it('still asks with the private-root reason for a Bash hit when nothing throws', () => {
        const { stdout, exitCode } = runHook({
          tool_name: 'Bash',
          tool_input: { command: `cat ${vaultDir}/secret.md` },
        });

        expect(exitCode).toBe(0);
        const output = parseOutput(stdout);
        expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
        expect(output.hookSpecificOutput.permissionDecisionReason)
          .toMatch(/^\[warden\] private-path: .*touches a private root/);
      });
    });
  });

  describe('when the rules evaluation throws in a mode that skips the ask', () => {
    const TOO_DEEP_CMD = '('.repeat(201) + 'true' + ')'.repeat(201);
    let sessionId: string;

    beforeEach(() => {
      sessionId = `test-pp-guard-fallback-${randomUUID()}`;
    });

    afterEach(() => {
      deactivateYolo(sessionId);
    });

    function throwingEnv(): NodeJS.ProcessEnv {
      const env = throwIn(HOOK_BIN, 'wardenEvalWithConfig', homeDir);
      // Attended and without a private hit the simulated error reaches the user, so the throw is active.
      const control = runHook({ tool_name: 'Bash', tool_input: { command: 'ls' } }, env);
      expect(parseOutput(control.stdout).hookSpecificOutput.permissionDecisionReason)
        .toBe('[warden] fatal: simulated wardenEvalWithConfig failure');
      return env;
    }

    it.each<[string, NodeJS.ProcessEnv, Record<string, unknown>, boolean]>([
      ['bypassPermissions', {}, { permission_mode: 'bypassPermissions' }, false],
      ['WARDEN_YOLO', { WARDEN_YOLO: '1' }, {}, false],
      ['session yolo', {}, {}, true],
    ])('denies a too-deep command under %s', (_mode, env, input, sessionYolo) => {
      const throwing = throwingEnv();
      if (sessionYolo) activateYolo(sessionId, null);

      const { stdout, exitCode } = runHook(
        { tool_name: 'Bash', tool_input: { command: TOO_DEEP_CMD }, session_id: sessionId, ...input },
        { ...throwing, ...env },
      );

      expect(exitCode).toBe(2);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(output.hookSpecificOutput.permissionDecisionReason).toContain("nests deeper than the parser's depth cap");
    });

    it('still denies a private Bash read under bypassPermissions', () => {
      const { stdout, stderr, exitCode } = runHook({
        tool_name: 'Bash',
        tool_input: { command: `cat ${vaultDir}/secret.md` },
        permission_mode: 'bypassPermissions',
      } as Partial<HookInput> & Pick<HookInput, 'tool_name'>, throwingEnv());

      expect(exitCode).toBe(2);
      const output = parseOutput(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(output.hookSpecificOutput.permissionDecisionReason)
        .toMatch(/^\[warden\] private-path: .*touches a private root/);
      expect(stderr).toContain('private-path');
    });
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

  it('gives no opinion on Read of a 300-character file name outside any private root', () => {
    const longName = 'a'.repeat(300);
    const { stdout, exitCode } = runHook({
      tool_name: 'Read',
      tool_input: { file_path: join(projectDir, longName) },
    });

    expect(exitCode).toBe(0);
    expect(stdout).not.toContain('private-path');
  });

  it('asks on Bash cat of a 300-character file name below a private root', () => {
    const longName = 'a'.repeat(300);
    const { stdout, exitCode } = runHook({
      tool_name: 'Bash',
      tool_input: { command: `cat ${join(vaultDir, longName)}` },
    });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
  });

  it('allows Bash echo of a 300-character argument outside any private root', () => {
    const longArg = 'a'.repeat(300);
    const { stdout, exitCode } = runHook({
      tool_name: 'Bash',
      tool_input: { command: `echo ${longArg}` },
    });

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('allow');
  });

  it('gives no opinion on a home-relative cd when HOME holds no private root', () => {
    // The shared fixture's root (vaultDir) sits outside HOME, so following
    // the cd must not invent a hit. Paired with the two rows below, this is
    // what proves the cd is followed rather than blanket-asked.
    const { stdout, exitCode } = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'cd ~ && rg secret' },
    });

    expect(exitCode).toBe(0);
    expect(stdout).not.toContain('private-path');
  });

  // The original evidence for the home-relative cd bug (R7/N1) was gathered
  // against the built bundle, so two of its rows run through it here too.
  describe('a Bash chain that cds to HOME above a private root', () => {
    beforeEach(() => {
      const homeVault = join(homeDir, 'bim');
      mkdirSync(homeVault, { recursive: true });
      writeFileSync(
        join(homeDir, '.claude', 'warden.yaml'),
        `audit: true\nauditPath: ${JSON.stringify(auditPath)}\nprivatePaths:\n  roots:\n    - ${JSON.stringify(homeVault)}\n`,
      );
    });

    for (const command of ['cd ~ && rg secret', 'cd $HOME && rg secret']) {
      it(`asks for \`${command}\``, () => {
        const { stdout, exitCode } = runHook({
          tool_name: 'Bash',
          tool_input: { command },
        });

        expect(exitCode).toBe(0);
        const output = parseOutput(stdout);
        expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
        expect(output.hookSpecificOutput.permissionDecisionReason).toContain('private-path');
      });
    }
  });

  describe('a rules deny wins over the private-path ask', () => {
    const PRIVATE_ASK = /^\[warden\] private-path: .*Bash touches a private root/;
    let sessionId: string;

    beforeEach(() => {
      sessionId = `test-pp-deny-wins-${randomUUID()}`;
      mkdirSync(join(homeDir, 'vault'));
      writeUserConfig();
    });

    afterEach(() => {
      deactivateYolo(sessionId);
    });

    function writeUserConfig(extraYaml = ''): void {
      writeFileSync(
        join(homeDir, '.claude', 'warden.yaml'),
        `audit: true\nauditPath: ${JSON.stringify(auditPath)}\nprivatePaths:\n  roots:\n    - ~/vault\n${extraYaml}`,
      );
    }

    function runBash(command: string, env: NodeJS.ProcessEnv = {}, input: Partial<HookInput> = {}) {
      const result = runHook(
        { tool_name: 'Bash', tool_input: { command }, session_id: sessionId, ...input },
        { CLAUDE_UNATTENDED: '', ...env },
      );
      const { hookSpecificOutput, systemMessage } = JSON.parse(result.stdout) as HookOutput;
      return {
        ...result,
        decision: hookSpecificOutput?.permissionDecision,
        reason: hookSpecificOutput?.permissionDecisionReason,
        systemMessage,
      };
    }

    // The full answer that the rules give for the same command without private paths.
    function expectRulesDeny(result: ReturnType<typeof runBash>, culprit: string, why = 'blocked by policy'): void {
      const reason = `[warden] blocked ${culprit}: ${why}`;
      expect(result.decision).toBe('deny');
      expect(result.exitCode).toBe(2);
      expect(result.reason).toBe(reason);
      expect(result.stderr).toBe(`${reason}\n`);
      expect(result.systemMessage).toContain(`"${culprit}"`);
      const audit = readAuditLines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ decision: 'deny', reason: `${culprit}: ${why}` });
    }

    function expectPrivateAsk(result: ReturnType<typeof runBash>): void {
      expect(result.decision).toBe('ask');
      expect(result.reason).toMatch(PRIVATE_ASK);
      expect(result.exitCode).toBe(0);
    }

    it.each([
      ['sudo ls ~/vault', 'sudo'],
      ['sudo ls; ls ~/vault', 'sudo'],
      ['ls ~/vault; sudo ls', 'sudo'],
      ['ls ~/vault && shutdown -h now', 'shutdown'],
      ['ls ~/vault; dd if=a of=b', 'dd'],
    ])('denies with the rules reason for `%s`', (command, culprit) => {
      expectRulesDeny(runBash(command), culprit);
    });

    it('denies with the rules reason for a user alwaysDeny entry', () => {
      writeUserConfig('alwaysDeny: [curl]\n');
      expectRulesDeny(runBash('curl http://x; ls ~/vault'), 'curl');
    });

    it('denies with the rules reason for a user rule with default deny', () => {
      writeUserConfig('rules:\n  - command: git\n    default: deny\n');
      expectRulesDeny(runBash('git push --force; ls ~/vault'), 'git', 'blocked by rule');
    });

    it('denies with the rules reason when there are too many paths to check', () => {
      expectRulesDeny(runBash(`${Array(65).fill('cd a').join(' && ')} && dd if=a of=b`), 'dd');
    });

    // The rules ask for `git push --force` and allow the others. A denied name
    // in a string or in a path is not a denied command.
    it.each(['ls ~/vault', 'ls ~/vault; git push --force', 'echo "sudo"; ls ~/vault', 'cat ~/vault/shutdown.md'])(
      'keeps the private-path ask when the rules do not deny `%s`',
      command => {
        expectPrivateAsk(runBash(command));
      },
    );

    it('keeps the private-path ask when the rules evaluation throws', () => {
      const env = throwIn(HOOK_BIN, 'wardenEvalWithConfig', homeDir);
      // Without a private hit the simulated error reaches the user, so the throw is active.
      expect(runBash('ls').reason).toBe('[warden] ok');
      expect(runBash('ls', env).reason).toBe('[warden] fatal: simulated wardenEvalWithConfig failure');
      expectPrivateAsk(runBash('sudo ls ~/vault', env));
    });

    it.each(['1', 'true'])(
      'keeps the private-path ask under WARDEN_YOLO=%s, where the rules do not deny',
      yolo => {
        expectPrivateAsk(runBash('cat ~/vault/secret.txt; sudo ls', { WARDEN_YOLO: yolo }));
      },
    );

    it('denies with the rules reason under session yolo without bypassDeny', () => {
      activateYolo(sessionId, null);
      expectRulesDeny(runBash('sudo ls ~/vault'), 'sudo');
    });

    it('keeps the private-path ask under session yolo when the rules do not deny', () => {
      activateYolo(sessionId, null);
      expectPrivateAsk(runBash('ls ~/vault'));
    });

    it.each(['ls ~/vault', 'sudo ls ~/vault', 'sudo ls; ls ~/vault', 'sudo ls ~/vault; echo "'])(
      'keeps the private-path ask under session yolo with bypassDeny for `%s`',
      command => {
        activateYolo(sessionId, null, true);
        expectPrivateAsk(runBash(command));
      },
    );

    it.each<[string, NodeJS.ProcessEnv, Record<string, unknown>]>([
      ['WARDEN_UNATTENDED=1', { WARDEN_UNATTENDED: '1' }, {}],
      ['codex', {}, { turn_id: 'turn-1' }],
      ['bypassPermissions', {}, { permission_mode: 'bypassPermissions' }],
    ])('keeps the private-path deny and its reason for `sudo ls ~/vault`: %s', (_mode, env, input) => {
      const { decision, reason, exitCode } = runBash('sudo ls ~/vault', env, input as Partial<HookInput>);
      expect(decision).toBe('deny');
      expect(reason).toMatch(PRIVATE_ASK);
      expect(exitCode).toBe(2);
    });
  });
});
