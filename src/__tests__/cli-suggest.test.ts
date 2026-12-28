import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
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

// --- helpers for warden snippet tests ---

const SNIPPET_USAGE = 'Usage: warden snippet <command> [<subcommand>]';

function fullRuleYaml(command: string): string {
  return `rules:\n  - command: "${command}"\n    default: allow\n`;
}

function overrideRuleYaml(command: string): string {
  return [
    'rules:',
    '  # override: true also drops the built-in argument checks for this command.',
    `  - command: "${command}"`,
    '    default: allow',
    '    override: true',
    '',
  ].join('\n');
}

function subcommandRuleYaml(
  command: string,
  subcommand: string,
  defaultLine: string[] = [],
  pattern: string = subcommand,
): string {
  return [
    'rules:',
    `  - command: "${command}"`,
    ...defaultLine,
    '    argPatterns:',
    '      - match:',
    `          argsMatch: ['^${pattern}( |$)']`,
    '        decision: allow',
    `        description: Allow ${command} ${subcommand}`,
    '',
  ].join('\n');
}

describe('CLI: warden snippet', () => {
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'warden-snippet-home-'));
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  function snippet(...words: string[]) {
    return cliWithEnv({ HOME: fakeHome }, 'snippet', ...words);
  }

  function writeUserConfig(yaml: string): void {
    writeFileSync(join(fakeHome, '.claude', 'warden.yaml'), yaml);
  }

  // eval exit codes: 0 = allow, 1 = ask, 2 = deny
  function evalExit(command: string): number {
    return cliWithEnv({ HOME: fakeHome }, 'eval', '--cwd', fakeHome, command).exitCode;
  }

  it.each([
    { words: ['npx'], yaml: overrideRuleYaml('npx'), line: 'npx clawhub', before: 1, other: 'npm publish', otherExit: 1 },
    { words: ['docker'], yaml: overrideRuleYaml('docker'), line: 'docker run x', before: 1, other: 'kubectl delete x', otherExit: 1 },
    { words: ['frobnicate'], yaml: fullRuleYaml('frobnicate'), line: 'frobnicate sync', before: 1, other: 'frobnicatex sync', otherExit: 1 },
    { words: ['sudo'], yaml: 'alwaysAllow:\n  - "sudo"\n', line: 'sudo ls', before: 2, other: 'shutdown now', otherExit: 2 },
    { words: ['shutdown'], yaml: 'alwaysAllow:\n  - "shutdown"\n', line: 'shutdown now', before: 2, other: 'sudo ls', otherExit: 2 },
    { words: ['dd'], yaml: 'alwaysAllow:\n  - "dd"\n', line: 'dd if=a', before: 2, other: 'sudo ls', otherExit: 2 },
    { words: ['mkfs.ext4'], yaml: 'alwaysAllow:\n  - "mkfs.ext4"\n', line: 'mkfs.ext4 x', before: 2, other: 'mkfs.xfs x', otherExit: 2 },
    // shares a prefix with the denied sudo, but no built-in deny entry matches it
    { words: ['sudoku'], yaml: fullRuleYaml('sudoku'), line: 'sudoku play', before: 1, other: 'sudo ls', otherExit: 2 },
    { words: ['npx', 'clawhub'], yaml: subcommandRuleYaml('npx', 'clawhub'), line: 'npx clawhub', before: 1, other: 'npx clawhubx', otherExit: 1 },
    // same shape as the refused `docker run`, but no built-in rule covers it
    { words: ['docker', 'runx'], yaml: subcommandRuleYaml('docker', 'runx'), line: 'docker runx', before: 1, other: 'docker run', otherExit: 1 },
    { words: ['frobnicate', 'sync'], yaml: subcommandRuleYaml('frobnicate', 'sync', ['    default: ask']), line: 'frobnicate sync all', before: 1, other: 'frobnicate drop', otherExit: 1 },
    // the dot is a literal dot, not a regex wildcard
    { words: ['frobnicate', 'foo.js'], yaml: subcommandRuleYaml('frobnicate', 'foo.js', ['    default: ask'], 'foo\\.js'), line: 'frobnicate foo.js', before: 1, other: 'frobnicate fooxjs', otherExit: 1 },
  ])('prints yaml for $words that allows $line and not $other', ({ words, yaml, line, before, other, otherExit }) => {
    expect(evalExit(line)).toBe(before);

    const { exitCode, stdout } = snippet(...words);
    expect(stdout).toBe(yaml);
    expect(exitCode).toBe(0);

    writeUserConfig(stdout);
    expect(evalExit(line)).toBe(0);
    expect(evalExit(other)).toBe(otherExit);
  });

  it('prints no default for a subcommand of git, so its other subcommands stay allowed', () => {
    const { exitCode, stdout } = snippet('git', 'status');
    expect(stdout).toBe(subcommandRuleYaml('git', 'status'));
    expect(exitCode).toBe(0);

    writeUserConfig(stdout);
    expect(evalExit('git status')).toBe(0);
    expect(evalExit('git log')).toBe(0);
    expect(evalExit('git clean -fd')).toBe(1);
  });

  it.each([
    ['sudo', 'ls'],
    ['shutdown', 'now'],
    ['docker', 'run'],
    ['docker', 'build'],
    ['npm', 'publish'],
    ['kubectl', 'delete'],
    ['git', 'clean'],
    ['git', '--no-verify'],
  ])('refuses a subcommand rule for "%s %s", which a built-in rule covers', (command, subcommand) => {
    const { exitCode, stdout, stderr } = snippet(command, subcommand);
    expect(stderr).toBe(
      `a built-in rule covers ${command} ${subcommand}; only the full command can be allowed\n`,
    );
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
  });

  it.each([
    { words: ['/usr/local/bin/npx'], yaml: overrideRuleYaml('npx') },
    { words: ['/usr/bin/sudo'], yaml: 'alwaysAllow:\n  - "sudo"\n' },
    { words: ['./tools/frobnicate'], yaml: fullRuleYaml('frobnicate') },
    { words: ['/usr/local/bin/npx', 'clawhub'], yaml: subcommandRuleYaml('npx', 'clawhub') },
  ])('reduces the command path in $words to its basename', ({ words, yaml }) => {
    const { exitCode, stdout } = snippet(...words);
    expect(stdout).toBe(yaml);
    expect(exitCode).toBe(0);
  });

  it('refuses a covered subcommand when the command is a path', () => {
    const { exitCode, stdout, stderr } = snippet('/usr/bin/docker', 'run');
    expect(stderr).toContain('a built-in rule covers');
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
  });

  it.each(['--help', '-h', 'mode=fast', 'sync:all', '@scope/pkg'])('accepts %s as a subcommand', (subcommand) => {
    const { exitCode, stdout } = snippet('frobnicate', subcommand);
    expect(stdout).toBe(subcommandRuleYaml('frobnicate', subcommand, ['    default: ask']));
    expect(exitCode).toBe(0);

    writeUserConfig(stdout);
    expect(evalExit(`frobnicate ${subcommand}`)).toBe(0);
    expect(evalExit('frobnicate drop')).toBe(1);
  });

  it.each([
    { why: 'no word', words: [] },
    { why: 'three words', words: ['npx', 'clawhub', 'install'] },
    { why: 'an empty command', words: [''] },
    { why: 'an empty subcommand', words: ['npx', ''] },
    { why: 'a space in the command', words: ['npx clawhub'] },
    { why: 'a quote in the command', words: ['npx"'] },
    { why: 'a line break in the command', words: ['npx\nsudo'] },
    { why: 'a shell separator in the subcommand', words: ['npx', 'clawhub;ls'] },
    { why: 'a regex wildcard in the subcommand', words: ['npx', 'claw*'] },
    { why: 'a command that ends in a colon', words: ['npx:'] },
    { why: 'a path whose name ends in a colon', words: ['/tmp/foo:/'] },
    { why: 'a path whose name ends in a colon, with a subcommand', words: ['/tmp/foo:/', 'bar'] },
    { why: 'a subcommand that ends in a colon', words: ['npx', 'clawhub:'] },
    { why: 'a command path without a name', words: ['/'] },
    { why: 'an assignment as the command', words: ['MODE=fast'] },
    { why: 'an assignment before a command', words: ['MODE=fast', 'npx'] },
  ])('rejects $why with the usage error', ({ words }) => {
    const { exitCode, stdout, stderr } = snippet(...words);
    expect(stderr).toBe(`${SNIPPET_USAGE}\n`);
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
  });

  it.each(["'", '|', '$', '(', ')', '`', '\\', '&', '#'])('rejects the character %s in either word', (char) => {
    for (const words of [[`npx${char}x`], ['npx', `claw${char}hub`]]) {
      const { exitCode, stdout, stderr } = snippet(...words);
      expect(stderr).toBe(`${SNIPPET_USAGE}\n`);
      expect(exitCode).toBe(1);
      expect(stdout).toBe('');
    }
  });

  it.each(['-h', '--help'])('prints help that documents snippet for %s as the first argument', (flag) => {
    const { exitCode, stdout } = snippet(flag);
    expect(exitCode).toBe(0);
    const lines = stdout.split('\n').map((line) => line.trim());
    expect(lines).toContain('warden snippet <command> [<subcommand>]');
    expect(lines).toContain('snippet    Print the yaml that allows a command');
    expect(lines).toContain('snippet:      0 = yaml printed, 1 = usage error or no subcommand rule possible');
  });

  it('ignores the user config file', () => {
    // This config allows docker run, so a snippet that read it would not refuse.
    writeUserConfig(overrideRuleYaml('docker'));
    expect(evalExit('docker run')).toBe(0);
    expect(snippet('docker', 'run').exitCode).toBe(1);

    // This config denies frobnicate, so a snippet that read it would refuse.
    writeUserConfig('alwaysDeny:\n  - "frobnicate"\n');
    expect(evalExit('frobnicate sync')).toBe(2);
    expect(snippet('frobnicate', 'sync').stdout).toBe(
      subcommandRuleYaml('frobnicate', 'sync', ['    default: ask']),
    );

    // A broken config would put a warning on stderr.
    writeUserConfig('rules: [unclosed\n');
    expect(snippet('docker', 'run').stderr).toBe(
      'a built-in rule covers docker run; only the full command can be allowed\n',
    );
  });

  it('ignores the config file of the project it runs in', () => {
    const projectDir = join(fakeHome, 'project');
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    writeFileSync(join(projectDir, '.claude', 'warden.yaml'), 'alwaysDeny:\n  - "frobnicate"\n');
    const runInProject = (...args: string[]) => spawnSync(process.execPath, [CLI_BIN, ...args], {
      cwd: projectDir,
      encoding: 'utf-8',
      timeout: 5000,
      env: { ...process.env, HOME: fakeHome },
    });

    // The project config is live: eval denies the command there.
    expect(runInProject('eval', 'frobnicate sync').status).toBe(2);

    const { status, stdout, stderr } = runInProject('snippet', 'frobnicate', 'sync');
    expect(stdout).toBe(subcommandRuleYaml('frobnicate', 'sync', ['    default: ask']));
    expect(stderr).toBe('');
    expect(status).toBe(0);
  });
});
