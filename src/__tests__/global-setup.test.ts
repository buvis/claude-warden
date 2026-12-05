import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import setup from './global-setup';

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const d of cleanupDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }
});

describe('global-setup', () => {
  it('removes only dirs created during the run, leaving pre-existing ones', () => {
    const preExisting = mkdtempSync(join(tmpdir(), 'warden-test-home-'));
    cleanupDirs.push(preExisting);

    const teardown = setup();

    const createdDuringRun = mkdtempSync(join(tmpdir(), 'warden-test-home-'));
    cleanupDirs.push(createdDuringRun);

    teardown();

    expect(existsSync(createdDuringRun)).toBe(false);
    expect(existsSync(preExisting)).toBe(true);
  });

  it('still sweeps when called with the context object vitest passes', () => {
    const preExisting = mkdtempSync(join(tmpdir(), 'warden-test-home-'));
    cleanupDirs.push(preExisting);

    const teardown = setup({ config: {}, provide: () => {} } as never);

    const createdDuringRun = mkdtempSync(join(tmpdir(), 'warden-test-home-'));
    cleanupDirs.push(createdDuringRun);

    teardown();

    expect(existsSync(createdDuringRun)).toBe(false);
    expect(existsSync(preExisting)).toBe(true);
  });

  it('sweeps warden-pp-throw- dirs created during the run, not pre-existing ones', () => {
    const preExisting = mkdtempSync(join(tmpdir(), 'warden-pp-throw-'));
    cleanupDirs.push(preExisting);

    const teardown = setup();

    const createdDuringRun = mkdtempSync(join(tmpdir(), 'warden-pp-throw-'));
    cleanupDirs.push(createdDuringRun);

    teardown();

    expect(existsSync(createdDuringRun)).toBe(false);
    expect(existsSync(preExisting)).toBe(true);
  });

  it('deletes nothing when the setup-time listing failed', () => {
    const preExisting = mkdtempSync(join(tmpdir(), 'warden-test-home-'));
    cleanupDirs.push(preExisting);

    let calls = 0;
    const teardown = setup(() => {
      if (calls++ === 0) throw new Error('EMFILE');
      return readdirSync(tmpdir());
    });

    const createdDuringRun = mkdtempSync(join(tmpdir(), 'warden-test-home-'));
    cleanupDirs.push(createdDuringRun);

    teardown();

    expect(existsSync(createdDuringRun)).toBe(true);
    expect(existsSync(preExisting)).toBe(true);
  });

  it('does not throw when the teardown-time listing fails', () => {
    let calls = 0;
    const teardown = setup(() => {
      if (calls++ > 0) throw new Error('EMFILE');
      return [];
    });

    expect(() => teardown()).not.toThrow();
  });
});
