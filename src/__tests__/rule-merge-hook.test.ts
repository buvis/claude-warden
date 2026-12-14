import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { HookInput, HookOutput } from '../types';

// Hook-level regression test, through the COMPILED dist/index.cjs, for two
// HIGH-severity bugs fixed in evaluator.ts/rules.ts:
//
// (a) collectMergedRule/anyRuleDenies used to stop at the first matching
//     layer instead of merging most-restrictively across all layers, so a
//     stricter rule in a lower-priority layer (here: the user config's own
//     argPattern) could be shadowed by a looser rule in a higher layer (the
//     project config's bare `default: ask`).
// (b) evaluateRule used to iterate every argPattern without checking that it
//     had a `match` object, so a pattern with no `match` key crashed
//     evaluation; main().catch turned that into a fail-open `ask`.
//
// This file builds dist/ itself in beforeAll, but only when dist/index.cjs
// is missing, so it is self-sufficient when run standalone (CI runs
// `pnpm run test` against the already-committed dist/, with no build step,
// but this file cannot assume a prior build ran). Building unconditionally
// would instead be actively harmful: vitest runs test files in parallel
// workers, and tsup's build step deletes and recreates the whole dist/
// directory - racing every other file in this suite that spawns a dist/*.cjs
// binary (cli.test.ts, private-paths-hook.test.ts, unattended.test.ts, ...)
// and intermittently making dist/cli.cjs or dist/index.cjs briefly
// unreadable mid-rebuild.
const REPO_ROOT = resolve(__dirname, '../..');
const HOOK_BIN = resolve(REPO_ROOT, 'dist/index.cjs');

beforeAll(() => {
  if (existsSync(HOOK_BIN)) return;
  execFileSync('pnpm', ['run', 'build'], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
    timeout: 120_000,
  });
}, 150_000);

function runHook(
  overrides: Partial<HookInput> & Pick<HookInput, 'tool_name' | 'cwd'>,
  env: NodeJS.ProcessEnv,
): { stdout: string; stderr: string; exitCode: number } {
  const payload: HookInput = {
    session_id: 'rule-merge-hook-session-1',
    hook_event_name: 'PreToolUse',
    tool_use_id: 'tool-use-rule-merge-1',
    ...overrides,
  };

  try {
    const stdout = execFileSync(process.execPath, [HOOK_BIN], {
      input: JSON.stringify(payload),
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Never let an ambient WARDEN_UNATTENDED/WARDEN_YOLO skew the outcome,
      // and never read the real $HOME config - each test gets its own HOME.
      env: { ...process.env, WARDEN_UNATTENDED: '', WARDEN_YOLO: '', ...env },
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

describe('rule-merge regression (dist/index.cjs)', () => {
  let homeDir: string;
  let projectDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'warden-rmh-home-'));
    projectDir = mkdtempSync(join(tmpdir(), 'warden-rmh-proj-'));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('(a) a stricter user-layer argPattern for rm is not shadowed by a looser project-layer default (most-restrictive merge across layers)', () => {
    // Project config: a bare, looser `default: ask` for rm.
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    writeFileSync(
      join(projectDir, '.claude', 'warden.yaml'),
      'rules:\n  - command: rm\n    default: ask\n',
    );

    // User config: a stricter default plus an argPattern that denies this
    // exact `-rf $TMP` shape.
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'rules:',
        '  - command: rm',
        '    default: deny',
        '    argPatterns:',
        '      - match:',
        '          argsMatch: ["-rf \\\\$TMP"]',
        '        decision: deny',
        '',
      ].join('\n'),
    );

    const { stdout, exitCode } = runHook(
      {
        tool_name: 'Bash',
        cwd: projectDir,
        tool_input: { command: 'rm -rf $TMP/somefile' },
      },
      { HOME: homeDir },
    );

    // deny -> exit code 2, per index.ts's deny handling.
    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('(c) the same project/user rm layering still auto-allows a chain-local rm invocation the deny argPattern does not match', () => {
    // Same project config as fixture (a): a bare, looser `default: ask` for rm.
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    writeFileSync(
      join(projectDir, '.claude', 'warden.yaml'),
      'rules:\n  - command: rm\n    default: ask\n',
    );

    // Same argPattern-based deny as fixture (a), but WITHOUT a bare
    // `default: deny` on the rule: per this repo's documented auto-allow
    // invariant (CLAUDE.md, "Safety invariant for auto-allow features"), a
    // bare `default: deny` is an absolute veto on the rm auto-allow layers
    // regardless of whether any argPattern matches the specific invocation -
    // that is intentional, not the bug under test. This fixture isolates the
    // argPattern-only case, so a non-matching invocation can still reach the
    // auto-allow layer, proving fixture (a)'s `deny` result comes from the
    // argPattern actually matching rather than the auto-allow layer being
    // structurally unreachable under this project/user layering.
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'rules:',
        '  - command: rm',
        '    argPatterns:',
        '      - match:',
        '          argsMatch: ["-rf \\\\$TMP"]',
        '        decision: deny',
        '',
      ].join('\n'),
    );

    // `D=build && rm -rf $D` is a chain-local variable assignment distinct
    // from `$TMP`, so the deny argPattern above does not match it, and the
    // chain-local-rm auto-allow layer should be reached instead.
    const { stdout, exitCode } = runHook(
      {
        tool_name: 'Bash',
        cwd: projectDir,
        tool_input: { command: 'D=build && rm -rf $D' },
      },
      { HOME: homeDir },
    );

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('allow');
  });

  it('(b) an argPattern with no "match" key does not crash evaluation into a fail-open ask; the rule\'s own default applies', () => {
    // A synthetic command absent from DEFAULT_CONFIG's alwaysDeny/alwaysAllow
    // lists, so scopedAlwaysPolicy never short-circuits before the rule
    // pipeline reaches the crash site in either buggy or fixed code.
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'rules:',
        '  - command: my-custom-tool',
        '    default: deny',
        '    argPatterns:',
        '      - decision: allow',
        '',
      ].join('\n'),
    );

    const { stdout, exitCode } = runHook(
      {
        tool_name: 'Bash',
        cwd: projectDir,
        tool_input: { command: 'my-custom-tool --danger' },
      },
      { HOME: homeDir },
    );

    // deny -> exit code 2. Pre-fix, the match-less pattern crashed
    // evaluateRule, main().catch caught it, and the hook fell open to `ask`
    // (exit 0) instead of honoring the rule's own `default: deny`.
    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('(d) alwaysDeny beats a broken argPattern on the same command (R7)', () => {
    // The command is both alwaysDeny'd AND carries a rules[] entry whose
    // argPattern has no "match" key - extractLayer drops the broken pattern
    // at load time, but scopedAlwaysPolicy's alwaysDeny short-circuit must
    // never become reachable through a broken rule either way: it runs
    // before any rule evaluation, so the alwaysDeny entry alone decides.
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'alwaysDeny:',
        '  - my-custom-tool',
        'rules:',
        '  - command: my-custom-tool',
        '    default: allow',
        '    argPatterns:',
        '      - decision: allow',
        '',
      ].join('\n'),
    );

    const { stdout, exitCode } = runHook(
      {
        tool_name: 'Bash',
        cwd: projectDir,
        tool_input: { command: 'my-custom-tool --anything' },
      },
      { HOME: homeDir },
    );

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  // R8/R14: hook-level fixtures that reach the rm auto-allow layers, with the
  // SAME command and SAME base config in the allow and deny cases - only the
  // argPattern's match condition differs. Covers both tempDirRm and
  // chainLocalRm, which fixture (a)/(c) above do not pair (a) never reaches
  // the auto-allow layer at all, and (c) uses a different command/config
  // than any deny fixture in this file.
  it('(e) tempDirRm: same command and config, non-matching deny argPattern still auto-allows', () => {
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'rules:',
        '  - command: rm',
        '    default: ask',
        '    argPatterns:',
        '      - match:',
        '          argsMatch: ["-rf other-target"]',
        '        decision: deny',
        '',
      ].join('\n'),
    );

    const { stdout, exitCode } = runHook(
      { tool_name: 'Bash', cwd: homeDir, tool_input: { command: `cd ${homeDir} && rm -rf foo` } },
      { HOME: homeDir },
    );

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('allow');
  });

  it('(f) tempDirRm: same command and config, matching deny argPattern blocks the auto-allow', () => {
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'rules:',
        '  - command: rm',
        '    default: ask',
        '    argPatterns:',
        '      - match:',
        '          argsMatch: ["-rf foo"]',
        '        decision: deny',
        '',
      ].join('\n'),
    );

    const { stdout, exitCode } = runHook(
      { tool_name: 'Bash', cwd: homeDir, tool_input: { command: `cd ${homeDir} && rm -rf foo` } },
      { HOME: homeDir },
    );

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('(g) chainLocalRm: same command and config, non-matching deny argPattern still auto-allows', () => {
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'rules:',
        '  - command: rm',
        '    argPatterns:',
        '      - match:',
        '          argsMatch: ["-rf \\\\$OTHER"]',
        '        decision: deny',
        '',
      ].join('\n'),
    );

    const { stdout, exitCode } = runHook(
      { tool_name: 'Bash', cwd: projectDir, tool_input: { command: 'D=build && rm -rf $D' } },
      { HOME: homeDir },
    );

    expect(exitCode).toBe(0);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('allow');
  });

  it('(h) chainLocalRm: same command and config, matching deny argPattern blocks the auto-allow', () => {
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'warden.yaml'),
      [
        'rules:',
        '  - command: rm',
        '    argPatterns:',
        '      - match:',
        '          argsMatch: ["-rf \\\\$D"]',
        '        decision: deny',
        '',
      ].join('\n'),
    );

    const { stdout, exitCode } = runHook(
      { tool_name: 'Bash', cwd: projectDir, tool_input: { command: 'D=build && rm -rf $D' } },
      { HOME: homeDir },
    );

    expect(exitCode).toBe(2);
    const output = parseOutput(stdout);
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });
});
