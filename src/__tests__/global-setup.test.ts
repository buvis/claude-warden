import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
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
});
