import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';

const CLI_BIN = resolve(__dirname, '../../dist/cli.cjs');
const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

const EM_DASH = '\u2014';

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

function hookWithEnv(env: Record<string, string>, input: unknown): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [HOOK_BIN], {
      encoding: 'utf-8',
      timeout: 5000,
      input: JSON.stringify(input),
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

describe('CLI and hook built output: no em dash', () => {
  let tmpDir: string;
  let fakeHome: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'warden-no-em-dash-'));
    fakeHome = mkdtempSync(join(tmpdir(), 'warden-no-em-dash-home-'));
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

  it('cli validate output has no em dash', () => {
    const { stdout, stderr } = cliWithEnv({ HOME: fakeHome }, 'validate', '--cwd', tmpDir);
    expect(stdout).not.toContain(EM_DASH);
    expect(stderr).not.toContain(EM_DASH);
  });

  it('cli suggest output has no em dash when a report is printed', () => {
    const lines = [
      makeAuditEntry('2026-06-01T10:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
      makeAuditEntry('2026-06-01T11:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
      makeAuditEntry('2026-06-01T12:00:00Z', 'mkdocs build', 'mkdocs', ['build'], 'ask'),
    ];
    writeFileSync(join(tmpDir, 'audit.jsonl'), lines.join('\n') + '\n');
    const { stdout, stderr } = cliWithEnv({ HOME: fakeHome }, 'suggest', '--cwd', tmpDir);
    // Sanity: confirm a real report printed, not the empty-log fallback message.
    expect(stdout).toContain('Top repeated ask/deny entries:');
    expect(stdout).not.toContain(EM_DASH);
    expect(stderr).not.toContain(EM_DASH);
  });

  it('cli diagnose output has no em dash', () => {
    const { stdout, stderr } = cliWithEnv({ HOME: fakeHome }, 'diagnose', '--cwd', tmpDir);
    expect(stdout.length).toBeGreaterThan(0);
    expect(stdout).not.toContain(EM_DASH);
    expect(stderr).not.toContain(EM_DASH);
  });

  it('cli eval output has no em dash', () => {
    const { stdout, stderr } = cliWithEnv({ HOME: fakeHome }, 'eval', 'ls');
    expect(stdout.length).toBeGreaterThan(0);
    expect(stdout).not.toContain(EM_DASH);
    expect(stderr).not.toContain(EM_DASH);
  });

  it('hook deny decision output has no em dash', () => {
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'shutdown -h now' },
      cwd: tmpDir,
      session_id: 'no-em-dash-deny-session',
    };
    const { stdout, stderr, exitCode } = hookWithEnv({ HOME: fakeHome }, input);
    // Sanity: confirm this really resolved to a deny before checking output text.
    expect(exitCode).toBe(2);
    expect(stdout).not.toContain(EM_DASH);
    expect(stderr).not.toContain(EM_DASH);
  });

  it('hook ask decision output has no em dash', () => {
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'zzz-totally-unrecognized-command-12345' },
      cwd: tmpDir,
      session_id: 'no-em-dash-ask-session',
    };
    const { stdout, stderr, exitCode } = hookWithEnv({ HOME: fakeHome }, input);
    // Sanity: confirm this really resolved to an ask before checking output text.
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(stdout).not.toContain(EM_DASH);
    expect(stderr).not.toContain(EM_DASH);
  });

  it('hook SessionStart guidance output has no em dash', () => {
    const input = {
      hook_event_name: 'SessionStart',
      cwd: tmpDir,
      session_id: 'no-em-dash-session-start',
    };
    const { stdout, stderr, exitCode } = hookWithEnv({ HOME: fakeHome }, input);
    expect(exitCode).toBe(0);
    // Sanity: confirm guidance text was actually emitted.
    expect(stdout.length).toBeGreaterThan(0);
    expect(stdout).not.toContain(EM_DASH);
    expect(stderr).not.toContain(EM_DASH);
  });
});

// Strips `//` line comments and `/* ... */` block comments (including
// `/** ... */` JSDoc) from a line of source, tracking block-comment state
// across lines. A line that mixes code with a trailing `//` comment keeps
// its code portion. Comment-marker detection is literal (it does not
// understand string literals), which is an accepted simplification for
// this scan.
function stripCommentCode(lines: string[]): string[] {
  const codeLines: string[] = [];
  let inBlockComment = false;

  for (const line of lines) {
    let code = '';
    let i = 0;
    while (i < line.length) {
      if (inBlockComment) {
        const end = line.indexOf('*/', i);
        if (end === -1) {
          i = line.length;
        } else {
          inBlockComment = false;
          i = end + 2;
        }
        continue;
      }
      const lineCommentIdx = line.indexOf('//', i);
      const blockCommentIdx = line.indexOf('/*', i);
      if (lineCommentIdx === -1 && blockCommentIdx === -1) {
        code += line.slice(i);
        break;
      }
      if (blockCommentIdx === -1 || (lineCommentIdx !== -1 && lineCommentIdx < blockCommentIdx)) {
        code += line.slice(i, lineCommentIdx);
        break;
      }
      code += line.slice(i, blockCommentIdx);
      inBlockComment = true;
      i = blockCommentIdx + 2;
    }
    codeLines.push(code);
  }
  return codeLines;
}

describe('Source files: no em dash in non-comment lines', () => {
  it('every src/*.ts file has no em dash outside of comments', () => {
    const srcDir = resolve(__dirname, '..');
    const files = readdirSync(srcDir).filter(
      f => f.endsWith('.ts') && statSync(join(srcDir, f)).isFile(),
    );
    // Sanity: confirm the scan actually covers files, so an empty directory
    // can't make this test pass by vacuous truth.
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), 'utf-8');
      const lines = content.split('\n');
      const codeLines = stripCommentCode(lines);
      codeLines.forEach((code, idx) => {
        if (code.includes(EM_DASH)) {
          violations.push(`${file}:${idx + 1}: ${code.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });
});
