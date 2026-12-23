import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, unlinkSync, readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { getYoloState, activateYolo, deactivateYolo, parseYoloCommand } from '../yolo';

const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');

function runHook(sessionId: string, command: string): { stdout: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [HOOK_BIN], {
      input: JSON.stringify({
        session_id: sessionId,
        hook_event_name: 'PreToolUse',
        cwd: tmpdir(),
        tool_name: 'Bash',
        tool_input: { command },
      }),
      encoding: 'utf-8',
      timeout: 5000,
      env: { ...process.env, HOME: tmpdir(), USERPROFILE: tmpdir(), WARDEN_UNATTENDED: '', WARDEN_YOLO: '', CLAUDE_UNATTENDED: '' },
    });
    return { stdout, exitCode: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', exitCode: err.status ?? 1 };
  }
}

let testSession: string;

function yoloFile() {
  return join(tmpdir(), `claude-warden-yolo-${testSession}`);
}

function cleanup() {
  try { unlinkSync(yoloFile()); } catch {}
}

describe('yolo', () => {
  beforeEach(() => {
    testSession = `test-yolo-${randomUUID()}`;
  });
  afterEach(cleanup);

  describe('getYoloState', () => {
    it('returns null when no state file exists', () => {
      expect(getYoloState(testSession)).toBeNull();
    });

    it('returns state for active full-session YOLO', () => {
      activateYolo(testSession, null);
      const state = getYoloState(testSession);
      expect(state).not.toBeNull();
      expect(state!.expiresAt).toBeNull();
      expect(state!.activatedAt).toBeTruthy();
    });

    it('returns state for active time-limited YOLO', () => {
      activateYolo(testSession, 15);
      const state = getYoloState(testSession);
      expect(state).not.toBeNull();
      expect(state!.expiresAt).toBeTruthy();
      const expiry = new Date(state!.expiresAt!);
      expect(expiry.getTime()).toBeGreaterThan(Date.now());
    });

    it('returns null and cleans up for expired YOLO', () => {
      activateYolo(testSession, -1); // already expired
      const state = getYoloState(testSession);
      expect(state).toBeNull();
      expect(existsSync(yoloFile())).toBe(false);
    });

    it('returns null for corrupted state file', () => {
      const { writeFileSync } = require('fs');
      writeFileSync(yoloFile(), 'not json', 'utf-8');
      expect(getYoloState(testSession)).toBeNull();
    });
  });

  describe('activateYolo', () => {
    it('creates state file for full session', () => {
      const state = activateYolo(testSession, null);
      expect(state.expiresAt).toBeNull();
      expect(existsSync(yoloFile())).toBe(true);

      const raw = JSON.parse(readFileSync(yoloFile(), 'utf-8'));
      expect(raw.expiresAt).toBeNull();
    });

    it('creates state file with expiry for time-limited', () => {
      const state = activateYolo(testSession, 5);
      expect(state.expiresAt).toBeTruthy();
      const expiry = new Date(state.expiresAt!);
      const expectedMin = Date.now() + 4 * 60_000;
      const expectedMax = Date.now() + 6 * 60_000;
      expect(expiry.getTime()).toBeGreaterThan(expectedMin);
      expect(expiry.getTime()).toBeLessThan(expectedMax);
    });

    it('supports bypassDeny flag', () => {
      const state = activateYolo(testSession, null, true);
      expect(state.bypassDeny).toBe(true);
    });

    it('overwrites existing state', () => {
      activateYolo(testSession, 5);
      activateYolo(testSession, null);
      const state = getYoloState(testSession);
      expect(state!.expiresAt).toBeNull();
    });
  });

  describe('deactivateYolo', () => {
    it('removes state file and returns true', () => {
      activateYolo(testSession, null);
      expect(deactivateYolo(testSession)).toBe(true);
      expect(existsSync(yoloFile())).toBe(false);
    });

    it('returns false when no state file exists', () => {
      expect(deactivateYolo(testSession)).toBe(false);
    });
  });

  describe('parseYoloCommand', () => {
    it('parses full session activation', () => {
      const cmd = parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__:session');
      expect(cmd).toEqual({ action: 'activate', durationMinutes: null });
    });

    it('parses time-limited activation with m suffix', () => {
      const cmd = parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__:5m');
      expect(cmd).toEqual({ action: 'activate', durationMinutes: 5 });
    });

    it('parses time-limited activation without m suffix', () => {
      const cmd = parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__:15');
      expect(cmd).toEqual({ action: 'activate', durationMinutes: 15 });
    });

    it('parses deactivation', () => {
      const cmd = parseYoloCommand('echo __WARDEN_YOLO_DEACTIVATE__');
      expect(cmd).toEqual({ action: 'deactivate', durationMinutes: null });
      // weak point 7: a trailing param must not turn deactivate into activate
      const withParam = parseYoloCommand('echo __WARDEN_YOLO_DEACTIVATE__:5m');
      expect(withParam).not.toBeNull();
      expect(withParam!.action).toBe('deactivate');
      expect(withParam!.durationMinutes).toBeNull();
    });

    it('parses status check', () => {
      const cmd = parseYoloCommand('echo __WARDEN_YOLO_STATUS__');
      expect(cmd).toEqual({ action: 'status', durationMinutes: null });
      // weak point 7: a trailing param must not turn status into activate
      const withParam = parseYoloCommand('echo __WARDEN_YOLO_STATUS__:x');
      expect(withParam).not.toBeNull();
      expect(withParam!.action).toBe('status');
      expect(withParam!.durationMinutes).toBeNull();
    });

    it('returns null for non-yolo commands', () => {
      expect(parseYoloCommand('echo hello')).toBeNull();
      expect(parseYoloCommand('ls -la')).toBeNull();
      expect(parseYoloCommand('npm test')).toBeNull();
      // weak point 3: the marker must anchor the command, not just appear anywhere in it
      expect(parseYoloCommand('reboot; echo __WARDEN_YOLO_ACTIVATE__:session')).toBeNull();
      expect(parseYoloCommand('xecho __WARDEN_YOLO_ACTIVATE__')).toBeNull();
    });

    it('rejects_zero_duration', () => {
      for (const param of [':0m', ':0']) {
        const cmd = parseYoloCommand(`echo __WARDEN_YOLO_ACTIVATE__${param}`);
        expect(cmd).toEqual({
          action: 'invalid',
          durationMinutes: null,
          error: 'duration must be a whole number of minutes from 1 to 1440, or "session"',
        });
      }
    });

    it('rejects_unparseable_durations_with_a_reason', () => {
      for (const param of [
        ':abc', ':5h', ':-5m', ':1.5m', ':1441m', ':999999999999m',
        // weak point 4: upper bound must be enforced without the 'm' suffix too
        ':1441', ':999999999999',
        // weak point 5: other wrong units must not be silently treated as minutes
        ':5s', ':5d', ':5mm', ':5mxyz',
        // weak point 8: additional invalid keyword-ish params
        ':forever', ':SESSION', ':sessionx', ':m',
      ]) {
        const cmd = parseYoloCommand(`echo __WARDEN_YOLO_ACTIVATE__${param}`);
        expect(cmd).toEqual({
          action: 'invalid',
          durationMinutes: null,
          error: 'duration must be a whole number of minutes from 1 to 1440, or "session"',
        });
      }
    });

    it('accepts_bounded_durations_and_session', () => {
      const cases: [string, number | null][] = [
        [':1m', 1],
        [':30', 30],
        [':30m', 30],
        [':1440m', 1440],
        [':session', null],
      ];
      for (const [param, expected] of cases) {
        const cmd = parseYoloCommand(`echo __WARDEN_YOLO_ACTIVATE__${param}`);
        expect(cmd).toEqual({ action: 'activate', durationMinutes: expected });
      }
      // weak point 1: every minute value in the valid range must parse, with and without the 'm' suffix
      for (let n = 1; n <= 1440; n++) {
        const withSuffix = parseYoloCommand(`echo __WARDEN_YOLO_ACTIVATE__:${n}m`);
        expect(withSuffix).toEqual({ action: 'activate', durationMinutes: n });
        const withoutSuffix = parseYoloCommand(`echo __WARDEN_YOLO_ACTIVATE__:${n}`);
        expect(withoutSuffix).toEqual({ action: 'activate', durationMinutes: n });
      }
    });

    it('rejects shell metacharacters in parameter as non-yolo command', () => {
      expect(parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__:;reboot')).toBeNull();
      expect(parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__:$(reboot)')).toBeNull();
      // weak point 2: metacharacters after a valid or missing param must still be rejected
      const metacharSuffixes = [';', '&&', '||', '|', '&', '>', '`', '$(x)', '\n'];
      const params = ['', ':session', ':5m'];
      for (const suffix of metacharSuffixes) {
        for (const param of params) {
          const cmd = `echo __WARDEN_YOLO_ACTIVATE__${param}${suffix}reboot`;
          expect(parseYoloCommand(cmd)).toBeNull();
        }
      }
    });

    it('handles extra whitespace', () => {
      const cmd = parseYoloCommand('  echo __WARDEN_YOLO_ACTIVATE__:session  ');
      expect(cmd).toEqual({ action: 'activate', durationMinutes: null });
    });

    it('rejects activation with no parameter instead of granting a full session', () => {
      const cmd = parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__');
      expect(cmd).toEqual({
        action: 'invalid',
        durationMinutes: null,
        error: 'duration must be a whole number of minutes from 1 to 1440, or "session"',
      });
    });

    it('only the explicit session parameter grants an unlimited duration', () => {
      expect(parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__:session')).toEqual({
        action: 'activate',
        durationMinutes: null,
      });
      expect(parseYoloCommand('echo __WARDEN_YOLO_ACTIVATE__')?.action).toBe('invalid');
    });
  });

  describe('invalid duration deny branch (dist/index.cjs)', () => {
    it('denies an invalid duration then leaves yolo off', () => {
      const { stdout: activateOut, exitCode: activateExit } = runHook(testSession, 'echo __WARDEN_YOLO_ACTIVATE__:0m');
      expect(activateExit).toBe(2);
      expect(JSON.parse(activateOut).hookSpecificOutput.permissionDecision).toBe('deny');

      const { stdout: statusOut } = runHook(testSession, 'echo __WARDEN_YOLO_STATUS__');
      expect(JSON.parse(statusOut).hookSpecificOutput.permissionDecisionReason).toContain('yolo off');
    });
  });
});
