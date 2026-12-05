import { describe, it, expect, afterEach, vi } from 'vitest';

// os.homedir must NOT be the expansion source: parsePrivatePaths takes env.HOME.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pp-os-home-should-not-be-used' };
});

import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parsePrivatePaths } from '../private-paths';

// The parsePrivatePaths config-parsing tests, split out of
// private-paths.test.ts to keep that file under the 800-line limit. Matching
// and classification stay there, with the on-disk fixture they share.

const envA = { HOME: '/home/alpha' } as NodeJS.ProcessEnv;
const envB = { HOME: '/srv/beta' } as NodeJS.ProcessEnv;

function mentionsIndex(warning: string, index: number): boolean {
  return new RegExp(`\\b${index}\\b`).test(warning);
}

// A bare index digit is not a usable warning: it must say it is about a root.
function namesRoot(warning: string): boolean {
  return /root/i.test(warning);
}

describe('privatePaths: parsePrivatePaths absent and empty input', () => {
  it('returns a no-op config with no warnings when the privatePaths key is absent', () => {
    const { config, warnings } = parsePrivatePaths(undefined, envA);
    expect(config).toEqual({ roots: [], rootsReal: [], commands: [] });
    expect(warnings).toEqual([]);
  });

  it('returns empty roots, rootsReal and commands for empty arrays', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: [], commands: [] },
      envA,
    );
    expect(config).toEqual({ roots: [], rootsReal: [], commands: [] });
    expect(warnings).toEqual([]);
  });
});

describe('privatePaths: parsePrivatePaths home expansion', () => {
  const roots = ['~', '~/notes', '$HOME/keys', '${HOME}/vault', '/opt/shared/vault'];

  it('expands ~, ~/, $HOME/ and ${HOME}/ with env.HOME', () => {
    const { config, warnings } = parsePrivatePaths({ roots }, envA);
    expect(warnings).toEqual([]);
    expect(config.roots).toEqual([
      '/home/alpha',
      '/home/alpha/notes',
      '/home/alpha/keys',
      '/home/alpha/vault',
      '/opt/shared/vault',
    ]);
    expect(config.rootsReal).toHaveLength(5);
  });

  it('expansion follows the passed env.HOME, not a fixed or os home', () => {
    const { config } = parsePrivatePaths({ roots }, envB);
    expect(config.roots).toEqual([
      '/srv/beta',
      '/srv/beta/notes',
      '/srv/beta/keys',
      '/srv/beta/vault',
      '/opt/shared/vault',
    ]);
    expect(config.roots.join(' ')).not.toContain('should-not-be-used');
  });

  it('does not expand near-miss home forms; they are relative and skipped with a warning', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['/opt/keep', '~other/x', '$HOMEDIR/x', 'home/alpha'] },
      envA,
    );
    expect(config.roots).toEqual(['/opt/keep']);
    expect(config.rootsReal).toHaveLength(1);
    expect(warnings).toHaveLength(3);
    for (const idx of [1, 2, 3]) {
      expect(warnings.some(w => mentionsIndex(w, idx))).toBe(true);
    }
    expect(warnings.every(namesRoot)).toBe(true);
  });
});

describe('privatePaths: parsePrivatePaths root validation', () => {
  it('rejects a relative root with a warning', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['/abs/one', 'relative/two', '/abs/three'] },
      envA,
    );
    expect(config.roots).toEqual(['/abs/one', '/abs/three']);
    expect(config.rootsReal).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(mentionsIndex(warnings[0], 1)).toBe(true);
    expect(mentionsIndex(warnings[0], 0)).toBe(false);
    expect(mentionsIndex(warnings[0], 2)).toBe(false);
    expect(namesRoot(warnings[0])).toBe(true);
  });

  it('rejects relative roots at first and last index, each with its own warning', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['first/rel', '/abs/mid', './last'] },
      envA,
    );
    expect(config.roots).toEqual(['/abs/mid']);
    expect(warnings).toHaveLength(2);
    expect(warnings.some(w => mentionsIndex(w, 0))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 2))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 1))).toBe(false);
    expect(warnings.every(namesRoot)).toBe(true);
  });

  it('rejects non-string roots with a warning naming each index', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['/abs/one', true, { p: 'x' }, '/abs/two'] },
      envA,
    );
    expect(config.roots).toEqual(['/abs/one', '/abs/two']);
    expect(config.rootsReal).toHaveLength(2);
    expect(warnings).toHaveLength(2);
    expect(warnings.some(w => mentionsIndex(w, 1))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 2))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 3))).toBe(false);
    expect(warnings.every(namesRoot)).toBe(true);
  });

  it('treats a non-array roots value as no roots, without throwing', () => {
    const { config } = parsePrivatePaths({ roots: '/abs/one' }, envA);
    expect(config.roots).toEqual([]);
    expect(config.rootsReal).toEqual([]);
  });
});

describe('privatePaths: parsePrivatePaths rootsReal', () => {
  let tmp = '';
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  });

  it('rootsReal holds the resolved real path of each kept root, index-aligned with roots', () => {
    tmp = mkdtempSync(join(tmpdir(), 'warden-pp-real-'));
    const realA = join(tmp, 'real-a');
    const realB = join(tmp, 'real-b');
    const link = join(tmp, 'link-to-a');
    mkdirSync(realA);
    mkdirSync(realB);
    symlinkSync(realA, link);

    const { config } = parsePrivatePaths(
      { roots: [link, 'skip/me', realB] },
      envA,
    );
    // roots stay lexical: the symlink path is kept as written.
    expect(config.roots).toEqual([link, realB]);
    expect(config.rootsReal).toEqual([realpathSync(realA), realpathSync(realB)]);
    expect(config.rootsReal[0]).not.toBe(link);
  });

  it('rootsReal resolves a non-existent root leniently: real existing prefix plus the missing tail', () => {
    tmp = mkdtempSync(join(tmpdir(), 'warden-pp-real-'));
    const realA = join(tmp, 'real-a');
    const link = join(tmp, 'link-to-a');
    mkdirSync(realA);
    symlinkSync(realA, link);
    const missingUnderTmp = join(tmp, 'no-such-dir', 'deeper');
    const missingUnderLink = join(link, 'gone', 'leaf');

    const { config } = parsePrivatePaths(
      { roots: [missingUnderTmp, missingUnderLink] },
      envA,
    );
    expect(config.roots).toEqual([missingUnderTmp, missingUnderLink]);
    expect(config.rootsReal).toEqual([
      join(realpathSync(tmp), 'no-such-dir', 'deeper'),
      join(realpathSync(realA), 'gone', 'leaf'),
    ]);
  });
});

describe('privatePaths: parsePrivatePaths commands', () => {
  it('keeps valid command rules and defaults allowSubcommands/valueFlags to []', () => {
    const { config } = parsePrivatePaths(
      {
        roots: ['/abs/one'],
        commands: [
          'git',
          null,
          { command: '' },
          { command: 5 },
          { allowSubcommands: ['status'] },
          { command: 'gitx' },
          { command: 'git', allowSubcommands: ['status', 'log'], valueFlags: ['-C', '--git-dir'] },
          { command: 'rg', allowSubcommands: 'status', valueFlags: null },
        ],
      },
      envA,
    );
    expect(config.commands).toEqual([
      { command: 'gitx', allowSubcommands: [], valueFlags: [] },
      { command: 'git', allowSubcommands: ['status', 'log'], valueFlags: ['-C', '--git-dir'] },
      { command: 'rg', allowSubcommands: [], valueFlags: [] },
    ]);
    expect(config.roots).toEqual(['/abs/one']);
  });

  it('returns empty commands when the commands key is absent', () => {
    const { config } = parsePrivatePaths({ roots: ['/abs/one'] }, envA);
    expect(config.commands).toEqual([]);
  });

  it('treats a non-array commands value as no commands, without throwing', () => {
    const { config } = parsePrivatePaths({ roots: [], commands: {} }, envA);
    expect(config.commands).toEqual([]);
    expect(config.roots).toEqual([]);
  });
});
