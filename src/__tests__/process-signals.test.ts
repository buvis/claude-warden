import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { resolve } from 'path';
import { wardenEvalWithConfig } from '../core';
import { describeSignals } from '../process-signals';
import { DEFAULT_CONFIG } from '../defaults';
import type { CommandRule } from '../types';

function judge(command: string, rules: CommandRule[] = []) {
  return wardenEvalWithConfig(command, {
    ...DEFAULT_CONFIG,
    layers: [{ rules, alwaysAllow: [], alwaysDeny: [] }, ...DEFAULT_CONFIG.layers],
  });
}

describe('process signals', () => {
  it('allows literal existence checks only', () => {
    expect(judge('kill -0 152 153').decision).toBe('allow');
    expect(judge('kill -0 152', [{ command: 'kill', default: 'allow' }]).decision).toBe('allow');
    expect(judge('/bin/kill -0 152').decision).toBe('allow');
    for (const cmd of ['kill 152', 'kill -0', 'kill -0 0', 'kill -0 -1', 'kill -0 "$pid"',
      'kill "-0 152"', 'kill -0 152; kill 152', './kill -0 152', 'kill -9 152']) {
      expect(judge(cmd).decision, cmd).toBe('ask');
    }
  });

  it('respects explicit restrictions even for signal zero', () => {
    for (const decision of ['deny', 'ask'] as const) {
      expect(judge('kill -0 152', [{ command: 'kill', default: decision }]).decision).toBe(decision);
    }
    expect(wardenEvalWithConfig('kill -0 152', { ...DEFAULT_CONFIG, defaultDecision: 'deny' }).decision).not.toBe('allow');
    expect(judge('kill -0 152', [{ command: 'kill', argPatterns: [
      { match: { anyArgMatches: ['152'] }, decision: 'deny' },
    ] }]).decision).toBe('deny');
  });

  it('explains broad, dynamic and forced signals without guessing the targets', () => {
    expect(judge('kill -9 123').reason).toContain('SIGKILL');
    expect(judge('kill -s TERM 123').reason).toContain('SIGTERM');
    expect(judge('kill -TERM -- -123').reason).toContain('group');
    expect(judge('kill 0').reason).toContain('group');
    expect(judge('kill "$pid"').reason).toContain('unknown');
    for (const cmd of ['killall node', 'pkill -TERM -P 42']) {
      expect(judge(cmd).reason).toContain('multiple');
    }
  });

  it('recognizes a live target without signaling it or granting permission', () => {
    const result = judge(`kill ${process.pid}`);
    expect(result.decision).toBe('ask');
    expect(result.reason).toMatch(/age [\d:-]+, parent /);
  });

  it('identifies the parent selector without claiming a fixed set of children', () => {
    expect(judge('pkill -TERM -P 42').reason).toContain('SIGTERM to potentially multiple children of PID 42');
  });

  it('never narrows an inverted or unknown selector to children', () => {
    for (const opt of ['-v', '--inverse', '-x']) {
      const result = judge(`pkill ${opt} -P 42`);
      expect(result.decision).toBe('ask');
      expect(result.reason).not.toContain('children of');
    }
  });

  it('keeps target context for local launchers and labels input-driven targets', () => {
    for (const prefix of ['warden probe 5', 'timeout 5', 'env']) {
      const result = judge(`${prefix} kill -9 42`);
      expect(result.decision).toBe('ask');
      expect(result.reason).toMatch(/SIGKILL.*PID 42/);
    }
    expect(judge('xargs kill').reason).toContain('input');
  });

  it('warns about a broad target even after twelve PIDs', () => {
    const result = judge('kill 1 2 3 4 5 6 7 8 9 10 11 12 -1 0');
    expect(result.reason).toContain('all permitted processes');
    expect(result.reason).toContain('current process group');
  });

  it('shows a bounded local snapshot and keeps the decision independent of names', () => {
    const calls: string[][] = [];
    const result = judge('kill 42 43; kill -9 44');
    const summaries = describeSignals(result.details, pids => {
      calls.push(pids);
      return calls.length === 1
        ? '  42 1 1-05:04:03 /bin/postgres\n 43 2 00:01 probe\x1b[0m\n'
        : '1 0 05:04:03 launchd\n';
    });
    expect(calls).toEqual([['42', '43', '44'], ['1', '2']]);
    expect(summaries.get(result.details[0])).toContain('PID 42 postgres (age 1-05:04:03, parent launchd 1)');
    expect(summaries.get(result.details[0])).not.toContain('\x1b');
    expect(summaries.get(result.details[1])).toContain('PID 44 (details unavailable)');
    expect(result.decision).toBe('ask');
  });

  it('bounds lookups and marks omitted targets', () => {
    const result = judge('kill ' + Array.from({ length: 100 }, (_, i) => i + 1).join(' '));
    const summaries = describeSignals(result.details, pids => {
      expect(pids).toHaveLength(12);
      return '';
    });
    expect(summaries.get(result.details[0])).toContain('+88 more');
  });

  it('puts all targets in the hook prompt instead of suggesting a blanket allow', () => {
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash',
      session_id: 'process-test', cwd: process.cwd(), tool_input: { command: 'kill 123 456' } });
    const output = spawnSync(process.execPath, [resolve('dist/index.cjs')], { input, encoding: 'utf8' });
    const { hookSpecificOutput, systemMessage } = JSON.parse(output.stdout);
    expect(hookSpecificOutput.permissionDecision).toBe('ask');
    expect(hookSpecificOutput.permissionDecisionReason).toMatch(/SIGTERM.*PID 123.*PID 456/);
    expect(systemMessage).toContain('PID 123');
    expect(JSON.stringify({ hookSpecificOutput, systemMessage })).not.toContain('/warden:allow');
  });
});
