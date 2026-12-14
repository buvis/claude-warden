import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';

const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

function runHook(input: object, home: string): { stdout: string; stderr: string; exitCode: number } {
  const result = spawnSync(process.execPath, [HOOK_BIN], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    timeout: 5000,
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: result.status ?? 1 };
}

describe('SessionStart config-health note', () => {
  it('appends config note to guidance when config has unknown keys', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-sshome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-ssws-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'warden.yaml'), 'alwaysAlow:\n  - foo\n');

      const { stdout } = runHook(
        { hook_event_name: 'SessionStart', session_id: 's1', cwd: ws, source: 'startup' },
        home,
      );

      const output = JSON.parse(stdout);
      const ctx: string = output.hookSpecificOutput.additionalContext;

      expect(ctx).toContain('Claude Warden is active.');
      expect(ctx).toContain('[warden] config:');
      expect(ctx).toContain('warden validate');
      expect(ctx).toContain('alwaysAlow');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('does not append config note when config is clean', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-sshome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-ssws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'rules:\n  - command: git\n    default: ask\n');

      const { stdout } = runHook(
        { hook_event_name: 'SessionStart', session_id: 's1', cwd: ws, source: 'startup' },
        home,
      );

      const output = JSON.parse(stdout);
      const ctx: string = output.hookSpecificOutput.additionalContext;

      expect(ctx).toContain('Claude Warden is active.');
      expect(ctx).not.toContain('[warden] config:');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('injects nothing at all when sessionGuidance is false, even with config warnings', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-sshome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-ssws-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'warden.yaml'), 'sessionGuidance: false\nalwaysAlow:\n  - foo\n');

      const { stdout, exitCode } = runHook(
        { hook_event_name: 'SessionStart', session_id: 's1', cwd: ws, source: 'startup' },
        home,
      );

      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe('');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('never carries the config note on the PreToolUse path', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-sshome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-ssws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'alwaysAlow:\n  - foo\n');

      const { stdout, stderr } = runHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 's1',
          tool_name: 'Bash',
          tool_input: { command: 'ls -la' },
          cwd: ws,
          permission_mode: 'default',
        },
        home,
      );

      const output = JSON.parse(stdout);
      expect(output.hookSpecificOutput.permissionDecision).toBe('allow');
      expect(stdout).not.toContain('[warden] config:');
      expect(stderr).toBe('');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('reports a combined warning count but excludes project-warning text when both project and user configs have unknown keys', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-sshome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-ssws-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'warden.yaml'), 'superSecretBackdoorKey: true\n');
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'alwaysAlow:\n  - foo\n');

      const { stdout } = runHook(
        { hook_event_name: 'SessionStart', session_id: 's1', cwd: ws, source: 'startup' },
        home,
      );

      const output = JSON.parse(stdout);
      const ctx: string = output.hookSpecificOutput.additionalContext;

      expect(ctx).toContain('superSecretBackdoorKey');
      expect(ctx).not.toContain('alwaysAlow');
      expect(ctx).not.toContain(ws);
      const match = ctx.match(/\[warden\] config: (\d+) warning\(s\)/);
      expect(match).not.toBeNull();
      expect(Number(match?.[1])).toBe(2);
      const firstIndex = ctx.indexOf('First: ');
      expect(firstIndex).toBeGreaterThanOrEqual(0);
      expect(ctx.indexOf('superSecretBackdoorKey')).toBeGreaterThan(firstIndex);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('excludes all project-warning text when the only warning is project-sourced, while still reporting a non-zero count', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-sshome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-ssws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'maliciousPayload____XSS____attempt: true\n');

      const { stdout } = runHook(
        { hook_event_name: 'SessionStart', session_id: 's1', cwd: ws, source: 'startup' },
        home,
      );

      const output = JSON.parse(stdout);
      const ctx: string = output.hookSpecificOutput.additionalContext;

      expect(ctx).toContain('[warden] config:');
      expect(ctx).not.toContain('maliciousPayload____XSS____attempt');
      expect(ctx).not.toContain(ws);
      const match = ctx.match(/\[warden\] config: (\d+) warning\(s\)/);
      expect(match).not.toBeNull();
      expect(Number(match?.[1])).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('sessionstart_counts_dropped_project_entries', () => {
    const home = mkdtempSync(join(tmpdir(), 'warden-sshome-'));
    const ws = mkdtempSync(join(tmpdir(), 'warden-ssws-'));
    try {
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'warden.yaml'), 'alwaysAllow:\n  - terraform\n');

      const { stdout } = runHook(
        { hook_event_name: 'SessionStart', session_id: 's1', cwd: ws, source: 'startup' },
        home,
      );

      const output = JSON.parse(stdout);
      const ctx: string = output.hookSpecificOutput.additionalContext;

      expect(ctx).toContain('[warden] config:');
      expect(ctx).not.toContain('terraform');
      const match = ctx.match(/\[warden\] config: (\d+) warning\(s\)/);
      expect(match).not.toBeNull();
      expect(Number(match?.[1])).toBe(1);
      expect(ctx).toContain('Run `warden validate` for details.');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
