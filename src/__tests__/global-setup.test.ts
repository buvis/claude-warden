import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import setup from './global-setup';

const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

afterEach(() => {
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
    delete savedEnv[key];
  }
  for (const d of cleanupDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }
});

function saveEnv(): void {
  savedEnv.TMPDIR = process.env.TMPDIR;
  savedEnv.TMP = process.env.TMP;
  savedEnv.TEMP = process.env.TEMP;
}

describe('global-setup', () => {
  it('points TMPDIR/TMP/TEMP at a fresh private directory under the base tmpdir', () => {
    saveEnv();
    const base = mkdtempSync(join(tmpdir(), 'warden-test-base-'));
    cleanupDirs.push(base);

    const teardown = setup(undefined, () => base);

    expect(process.env.TMPDIR).toBeDefined();
    expect(process.env.TMPDIR).toBe(process.env.TMP);
    expect(process.env.TMPDIR).toBe(process.env.TEMP);
    expect(process.env.TMPDIR!.startsWith(base)).toBe(true);
    expect(existsSync(process.env.TMPDIR!)).toBe(true);

    teardown();
  });

  it('removes the private directory and everything inside it at teardown', () => {
    saveEnv();
    const base = mkdtempSync(join(tmpdir(), 'warden-test-base-'));
    cleanupDirs.push(base);

    const teardown = setup(undefined, () => base);
    const privateRoot = process.env.TMPDIR!;
    const auditDir = mkdtempSync(join(privateRoot, 'warden-pp-audit-'));
    writeFileSync(join(auditDir, 'audit.jsonl'), '{}\n');

    teardown();

    expect(existsSync(privateRoot)).toBe(false);
  });

  it('never touches anything outside the private directory', () => {
    saveEnv();
    const base = mkdtempSync(join(tmpdir(), 'warden-test-base-'));
    cleanupDirs.push(base);
    const outsideDir = mkdtempSync(join(base, 'warden-pp-audit-'));

    const teardown = setup(undefined, () => base);
    teardown();

    expect(existsSync(outsideDir)).toBe(true);
    expect(existsSync(base)).toBe(true);
  });

  it('still works when called with the context object vitest passes', () => {
    saveEnv();
    const base = mkdtempSync(join(tmpdir(), 'warden-test-base-'));
    cleanupDirs.push(base);

    const teardown = setup({ config: {}, provide: () => {} } as never, () => base);

    expect(existsSync(process.env.TMPDIR!)).toBe(true);
    teardown();
    expect(existsSync(process.env.TMPDIR!)).toBe(false);
  });

  it('disables itself with a no-op teardown when creating the private directory fails', () => {
    saveEnv();
    const failingBase: () => string = () => {
      throw new Error('ENOSPC');
    };

    const teardown = setup(undefined, failingBase);

    expect(() => teardown()).not.toThrow();
  });
});
