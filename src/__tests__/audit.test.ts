import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { logDecision, rotateIfNeeded } from '../audit';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Worker } from 'worker_threads';
import type { WardenConfig, HookInput, EvalResult } from '../types';
import { DEFAULT_CONFIG } from '../defaults';

const AUDIT_TS_PATH = join(__dirname, '..', 'audit.ts');

// Worker threads start far faster than forked processes (sub-millisecond vs
// tens of ms), so the real OS-level race window inside rotateIfNeeded's
// statSync-then-renameSync pair is far more likely to be hit by 16 threads
// signaled to start at once than by 16 separately-forked processes.
const workerScriptPath = join(tmpdir(), 'warden-audit-race-worker.cjs');
writeFileSync(
  workerScriptPath,
  `
  const { parentPort, workerData } = require('worker_threads');
  const fs = require('fs');
  // Widen the real statSync-then-renameSync race window so 16 threads that
  // all observed the over-limit size collide on the rename, instead of
  // relying on this host's scheduler to interleave two sub-millisecond
  // syscalls by chance. This patches only this disposable worker's 'fs'
  // module reference, never production code or its own require of 'fs'.
  const origStatSync = fs.statSync;
  fs.statSync = (...args) => {
    const result = origStatSync(...args);
    if (result.size >= 5 * 1024 * 1024) {
      const until = Date.now() + 20;
      while (Date.now() < until) {}
    }
    return result;
  };
  const { rotateIfNeeded } = require(workerData.auditPath);
  parentPort.once('message', msg => {
    if (msg === 'go') {
      rotateIfNeeded(workerData.logPath);
      try {
        fs.appendFileSync(workerData.logPath, 'x\\n');
      } catch {}
      parentPort.postMessage('done');
    }
  });
  parentPort.postMessage('ready');
  `,
);

function spawnAllAtOnce(logPath: string, count: number): Promise<void[]> {
  const workers = Array.from(
    { length: count },
    () => new Worker(workerScriptPath, { workerData: { auditPath: AUDIT_TS_PATH, logPath } }),
  );
  const ready: Promise<void>[] = workers.map(
    w =>
      new Promise(resolve => {
        const onMsg = (msg: string) => {
          if (msg === 'ready') {
            w.off('message', onMsg);
            resolve();
          }
        };
        w.on('message', onMsg);
      }),
  );
  const done: Promise<void>[] = workers.map(
    w =>
      new Promise((resolve, reject) => {
        const onMsg = (msg: string) => {
          if (msg === 'done') {
            w.off('message', onMsg);
            w.terminate().then(() => resolve());
          }
        };
        w.on('message', onMsg);
        w.once('error', reject);
      }),
  );
  return Promise.all(ready).then(() => {
    workers.forEach(w => w.postMessage('go'));
    return Promise.all(done);
  });
}

const tmpDir = join(tmpdir(), 'warden-audit-test-' + Date.now());
const logPath = join(tmpDir, 'warden-audit.jsonl');

function makeConfig(overrides: Partial<WardenConfig> = {}): WardenConfig {
  return { ...structuredClone(DEFAULT_CONFIG), auditPath: logPath, ...overrides };
}

function makeInput(cmd: string = 'ls -la'): HookInput {
  return {
    session_id: 'session-abc1234567890xyz',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: cmd },
    cwd: '/tmp',
    permission_mode: 'default',
  };
}

function makeResult(decision: 'allow' | 'deny' | 'ask' = 'allow', reason: string = 'ok'): EvalResult {
  return {
    decision,
    reason,
    rawReason: reason,
    details: decision !== 'allow' ? [{ command: 'test', args: [], decision, reason, matchedRule: 'test:rule' }] : [],
  };
}

function readLog(): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf-8').trim().split('\n').filter(Boolean);
}

beforeEach(() => {
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('logDecision', () => {
  it('writes a valid JSONL entry', () => {
    logDecision(makeConfig(), makeInput(), makeResult('ask', 'needs review'), 12, false);
    const lines = readLog();
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]);
    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(entry.sid).toBe('session-abc1');
    expect(entry.cmd).toBe('ls -la');
    expect(entry.decision).toBe('ask');
    expect(entry.reason).toBe('needs review');
    expect(entry.yolo).toBe(false);
    expect(entry.elapsed_ms).toBe(12);
  });

  it('truncates sid to 12 chars', () => {
    logDecision(makeConfig(), makeInput(), makeResult('ask'), 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.sid).toHaveLength(12);
  });

  it('truncates cmd to 500 chars', () => {
    const longCmd = 'x'.repeat(600);
    logDecision(makeConfig(), makeInput(longCmd), makeResult('ask'), 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.cmd).toHaveLength(500);
  });

  it('includes details for ask decisions', () => {
    logDecision(makeConfig(), makeInput(), makeResult('ask', 'blocked'), 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.details).toHaveLength(1);
    expect(entry.details[0].command).toBe('test');
  });

  it('includes details for deny decisions', () => {
    logDecision(makeConfig(), makeInput(), makeResult('deny', 'blocked'), 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.details).toHaveLength(1);
  });

  it('has empty details for allow decisions', () => {
    logDecision(makeConfig({ auditAllowDecisions: true }), makeInput(), makeResult('allow'), 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.details).toEqual([]);
  });

  it('records yolo flag', () => {
    logDecision(makeConfig(), makeInput(), makeResult('ask'), 5, true);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.yolo).toBe(true);
  });

  // The project-cli classification and its resolved real path must reach the
  // audit entry under the ask default - the path lives only inside reason
  // text there, never stamped as a structured field before this fix.
  it('stamps classification and path for a project-cli ask decision', () => {
    const result: EvalResult = {
      decision: 'ask',
      reason: 'project CLI: /repo/bin/arm (repo-built tool)',
      rawReason: 'project CLI: /repo/bin/arm (repo-built tool)',
      details: [{
        command: 'arm', args: [], decision: 'ask',
        reason: 'project CLI: /repo/bin/arm (repo-built tool)',
        matchedRule: 'project-cli', realPath: '/repo/bin/arm',
      }],
    };
    logDecision(makeConfig(), makeInput('arm'), result, 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.classification).toBe('project-cli');
    expect(entry.path).toBe('/repo/bin/arm');
  });

  // Under projectCliDefault: allow the top-level reason is the bare string
  // "project-cli" with no path in it at all - the classification/path must
  // still reach the entry even though `details` itself is wiped to [] below
  // for an allow decision (auditAllowDecisions must be on to log it at all).
  it('stamps classification and path for a project-cli allow decision even though details is wiped', () => {
    const result: EvalResult = {
      decision: 'allow',
      reason: 'project-cli',
      rawReason: 'project-cli',
      details: [{
        command: 'arm', args: [], decision: 'allow',
        reason: 'project-cli', matchedRule: 'project-cli', realPath: '/repo/bin/arm',
      }],
    };
    logDecision(makeConfig({ auditAllowDecisions: true }), makeInput('arm'), result, 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.details).toEqual([]);
    expect(entry.classification).toBe('project-cli');
    expect(entry.path).toBe('/repo/bin/arm');
  });

  it('omits classification and path for a non-project-cli decision', () => {
    logDecision(makeConfig(), makeInput(), makeResult('ask', 'blocked'), 5, false);
    const entry = JSON.parse(readLog()[0]);
    expect(entry.classification).toBeUndefined();
    expect(entry.path).toBeUndefined();
  });
});

describe('config control', () => {
  it('does not log when audit is false', () => {
    logDecision(makeConfig({ audit: false }), makeInput(), makeResult('ask'), 5, false);
    expect(existsSync(logPath)).toBe(false);
  });

  it('does not log allow decisions when auditAllowDecisions is false', () => {
    logDecision(makeConfig({ auditAllowDecisions: false }), makeInput(), makeResult('allow'), 5, false);
    expect(existsSync(logPath)).toBe(false);
  });

  it('logs allow decisions when auditAllowDecisions is true', () => {
    logDecision(makeConfig({ auditAllowDecisions: true }), makeInput(), makeResult('allow'), 5, false);
    const lines = readLog();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).decision).toBe('allow');
  });

  it('always logs ask decisions regardless of auditAllowDecisions', () => {
    logDecision(makeConfig({ auditAllowDecisions: false }), makeInput(), makeResult('ask'), 5, false);
    expect(readLog()).toHaveLength(1);
  });

  it('always logs deny decisions regardless of auditAllowDecisions', () => {
    logDecision(makeConfig({ auditAllowDecisions: false }), makeInput(), makeResult('deny'), 5, false);
    expect(readLog()).toHaveLength(1);
  });
});

describe('rotation', () => {
  it('does not rotate when file is under 5MB', () => {
    writeFileSync(logPath, 'x'.repeat(1000));
    logDecision(makeConfig(), makeInput(), makeResult('ask'), 5, false);
    expect(existsSync(logPath + '.1')).toBe(false);
    const content = readFileSync(logPath, 'utf-8');
    expect(content.startsWith('x'.repeat(1000))).toBe(true);
  });

  it('rotates when file is at 5MB', () => {
    writeFileSync(logPath, 'x'.repeat(5 * 1024 * 1024));
    logDecision(makeConfig(), makeInput(), makeResult('ask'), 5, false);
    expect(existsSync(logPath + '.1')).toBe(true);
    const rotated = readFileSync(logPath + '.1', 'utf-8');
    expect(rotated).toHaveLength(5 * 1024 * 1024);
    const current = readFileSync(logPath, 'utf-8');
    expect(current.length).toBeLessThan(1000);
  });

  it('overwrites existing .1 file on rotation', () => {
    writeFileSync(logPath + '.1', 'old backup');
    writeFileSync(logPath, 'x'.repeat(5 * 1024 * 1024));
    logDecision(makeConfig(), makeInput(), makeResult('ask'), 5, false);
    const rotated = readFileSync(logPath + '.1', 'utf-8');
    expect(rotated).not.toBe('old backup');
  });
});

describe('bounded details', () => {
  it('audit_line_for_a_huge_chain_stays_small', () => {
    const chain = 'ls && '.repeat(87000) + 'sudo ls';
    const details = Array.from({ length: 87001 }, (_, i) =>
      i === 87000
        ? { command: 'sudo ls', args: [], decision: 'deny' as const, reason: 'denied', matchedRule: 'sudo:rule' }
        : { command: 'ls', args: [], decision: 'allow' as const, reason: 'ok', matchedRule: 'ls:rule' },
    );
    const result: EvalResult = {
      decision: 'deny',
      reason: 'blocked',
      rawReason: 'blocked',
      details,
    };
    logDecision(makeConfig(), makeInput(chain), result, 5, false);
    const lines = readLog();
    expect(lines).toHaveLength(1);
    const lineBytes = Buffer.byteLength(lines[0], 'utf-8');
    expect(lineBytes).toBeLessThan(100 * 1024);
    const entry = JSON.parse(lines[0]);
    expect(entry.details.some((d: { command: string }) => d.command === 'sudo ls')).toBe(true);
  });
});

describe('safe rotation under lock', () => {
  it('rotation_under_parallel_hooks_keeps_the_history', async () => {
    const lineCount = 90000;
    const line = JSON.stringify({ ts: '2026-01-01', sid: 'abc', cmd: 'ls', decision: 'ask' });
    const content = (line + '\n').repeat(lineCount);
    expect(Buffer.byteLength(content, 'utf-8')).toBeGreaterThanOrEqual(5 * 1024 * 1024);

    const trials = 5;
    for (let trial = 0; trial < trials; trial++) {
      if (existsSync(logPath + '.1')) rmSync(logPath + '.1');
      writeFileSync(logPath, content);
      const originalLines = content.trim().split('\n').length;

      await spawnAllAtOnce(logPath, 16);

      expect(existsSync(logPath + '.1')).toBe(true);
      const rotatedLines = readFileSync(logPath + '.1', 'utf-8').trim().split('\n').filter(Boolean).length;
      expect(rotatedLines).toBeGreaterThanOrEqual(originalLines);
    }
  }, 60000);

  it('stale_lock_does_not_block_rotation', () => {
    writeFileSync(logPath, 'x'.repeat(5 * 1024 * 1024));
    const lockPath = logPath + '.lock';
    writeFileSync(lockPath, '');
    const old = new Date(Date.now() - 20000);
    utimesSync(lockPath, old, old);

    rotateIfNeeded(logPath);

    expect(existsSync(logPath + '.1')).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('unwritable_lock_does_not_block_the_hook', () => {
    writeFileSync(logPath, 'x'.repeat(5 * 1024 * 1024));
    const lockPath = logPath + '.lock';
    mkdirSync(lockPath);

    expect(() => logDecision(makeConfig(), makeInput(), makeResult('ask'), 5, false)).not.toThrow();
    const content = readFileSync(logPath, 'utf-8');
    expect(content.length).toBeGreaterThan(5 * 1024 * 1024);
  });
});

describe('error handling', () => {
  it('does not crash on invalid path', () => {
    const config = makeConfig({ auditPath: '/nonexistent/deeply/nested/path/audit.jsonl' });
    expect(() => logDecision(config, makeInput(), makeResult('ask'), 5, false)).not.toThrow();
  });
});
