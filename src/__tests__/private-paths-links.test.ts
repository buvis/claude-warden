import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chmodSync, mkdirSync,mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import {
  parsePrivatePaths,
  privateHitKind,
  toolPrivateHit,
  type PrivatePathsConfig,
} from '../private-paths';

// Many operands behind symlinks: the exact kind, and the time of the check
// alone (never the parse or the fixture).
//
// On-disk layout (all paths realpath'd):
//   base/h (HOME, an ancestor of the root)
//     vault/secret.txt (vault is the only root), vaultx/secret.txt (near-miss)
//     file, to-file -> file, to-file-slash -> file/
//   base/<name> (one directory of links for each describe block)
interface Fixture {
  base: string;
  home: string;
  env: NodeJS.ProcessEnv;
  config: PrivatePathsConfig;
  otherRoot: PrivatePathsConfig;
}

function buildFixture(): Fixture {
  // A short prefix: one test needs almost all of the macOS PATH_MAX of 1024.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'w-')));
  const home = join(base, 'h');
  for (const d of ['vault', 'vaultx']) {
    mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, d, 'secret.txt'), 's');
  }
  writeFileSync(join(home, 'file'), 'x');
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const { config } = parsePrivatePaths({ roots: ['~/vault'] }, env);
  const otherRoot = parsePrivatePaths({ roots: ['~/vault-other'] }, env).config;
  return { base, home, env, config, otherRoot };
}

const SLOW = 120_000;
const MAX_MS = 2000;

let fx: Fixture;

const makeDir = (name: string) => {
  const dir = join(fx.base, name);
  mkdirSync(dir);
  return dir;
};
const list = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i)).join(' ');

const timed = <T>(run: () => T): T => {
  const start = performance.now();
  const result = run();
  expect(performance.now() - start).toBeLessThan(MAX_MS);
  return result;
};
const timedKind = (cmd: string, cwd: string, config = fx.config) => {
  const parsed = parseCommand(cmd);
  return timed(() => privateHitKind(parsed, cwd, config, fx.env));
};

beforeAll(() => {
  fx = buildFixture();
});
afterAll(() => {
  if (fx) rmSync(fx.base, { recursive: true, force: true });
}, SLOW);

describe('privatePaths: many operands below a link that leads to itself', () => {
  let dir: string;
  beforeAll(() => {
    dir = makeDir('loops');
    mkdirSync(join(dir, 'd'));
    symlinkSync('s', join(dir, 's'));
    // About 900 characters that end at the link itself.
    symlinkSync(`${'d/../'.repeat(180)}l`, join(dir, 'l'));
  });

  it.each([
    ['first', (i: number) => `s/${i}${'/a'.repeat(499)}`],
    ['last', (i: number) => `s${'/a'.repeat(499)}/${i}`],
  ])('gives none for 155 operands of 500 parts with a distinct %s part', (_name, operand) => {
    expect(timedKind(`cat ${list(155, operand)}`, dir)).toBe('none');
  }, SLOW);

  it('gives none for 8000 names below a loop with a long target', () => {
    expect(timedKind(`cat ${list(8000, i => `l/${i}`)}`, dir)).toBe('none');
  }, SLOW);
});

describe('privatePaths: 400 operands behind 40 links, the first with a long target', () => {
  let dir: string;
  let command: string;
  beforeAll(() => {
    dir = makeDir('long-target');
    symlinkSync(`l1${'/a'.repeat(500)}`, join(dir, 'l0'));
    for (let i = 1; i < 39; i++) symlinkSync(`l${i + 1}`, join(dir, `l${i}`));
    symlinkSync(join(fx.home, 'vaultx', 'missing'), join(dir, 'l39'));
    command = `cat ${list(400, i => `l0/${i}`)}`;
  });

  it('gives none when the chain ends outside every root', () => {
    expect(timedKind(command, dir)).toBe('none');
  }, SLOW);

  it('still finds a private read after the 400 operands', () => {
    expect(timedKind(`${command} ~/vault/secret.txt`, dir)).toBe('touch');
  }, SLOW);

  it('gives none for the same command when the root is another directory', () => {
    expect(timedKind(`${command} ~/vault/secret.txt`, dir, fx.otherRoot)).toBe('none');
  }, SLOW);
});

describe('privatePaths: existing names in a very deep directory', () => {
  let dir: string;
  beforeAll(() => {
    dir = makeDir('deep');
    // Room for `/3999` and the end of the string below PATH_MAX.
    const depth = dir.length + 2 * 440 + 6 < 1024 ? 440 : 400;
    const target = Array(depth).fill('d').join('/');
    mkdirSync(join(dir, target), { recursive: true });
    for (let i = 0; i < 4000; i++) writeFileSync(join(dir, target, `${i}`), '');
    symlinkSync(target, join(dir, 'l'));
  }, SLOW);

  it('gives limit for 4000 names behind one link', () => {
    expect(timedKind(`cat ${list(4000, i => `l/${i}`)}`, dir)).toBe('limit');
  }, SLOW);

  it('gives none for a few of the same names', () => {
    expect(timedKind(`cat ${list(5, i => `l/${i}`)}`, dir)).toBe('none');
  }, SLOW);
});

describe('privatePaths: a tool path through 15 links to deep directories', () => {
  let dir: string;
  let viaDeep: string;
  beforeAll(() => {
    dir = makeDir('tool');
    // k0 -> 400 parts deep, k1 (in that directory) -> 399 parts deep, ...
    const deepDir = (i: number) => join(dir, ...Array<string>(400 - i).fill('d'));
    mkdirSync(deepDir(0), { recursive: true });
    for (let i = 0; i < 14; i++) symlinkSync(deepDir(i), join(i === 0 ? dir : deepDir(i - 1), `k${i}`));
    symlinkSync(join(fx.home, 'vault'), join(deepDir(13), 'in'));
    symlinkSync(join(fx.home, 'vaultx'), join(deepDir(13), 'out'));
    viaDeep = Array.from({ length: 14 }, (_, i) => `k${i}`).join('/');
  }, SLOW);

  it.each([
    ['in the root', 'in', true],
    ['outside every root', 'out', false],
  ])('answers in time when the path ends %s', (_name, last, expected) => {
    const file_path = join(dir, viaDeep, last, 'secret.txt');
    expect(timed(() => toolPrivateHit('Read', { file_path }, dir, fx.config, fx.env))).toBe(expected);
  }, SLOW);
});

describe('privatePaths: many working links with long targets', () => {
  let dir: string;
  beforeAll(() => {
    dir = makeDir('working');
    const target = Array(320).fill('d').join('/');
    mkdirSync(join(dir, target), { recursive: true });
    for (let i = 0; i < 600; i++) symlinkSync(target, join(dir, `w${i}`));
  });

  it('gives limit for 600 links, because every followed link is charged', () => {
    // One operand costs at least 1 + (1 + 320 / 16 + 320 * 639 / 16384) = 34 units,
    // so 482 links already pass the 16384 units.
    expect(timedKind(`cat ${list(600, i => `w${i}`)}`, dir)).toBe('limit');
  }, SLOW);

  it('gives none for a few of the same links', () => {
    expect(timedKind(`cat ${list(5, i => `w${i}`)}`, dir)).toBe('none');
  }, SLOW);
});

describe('privatePaths: many missing names behind a chain of working links', () => {
  let dir: string;
  beforeAll(() => {
    dir = makeDir('chain');
    mkdirSync(join(dir, 'real'));
    for (let i = 0; i < 30; i++) symlinkSync(i === 29 ? 'real' : `l${i + 1}`, join(dir, `l${i}`));
  });

  it('gives none for 16000 missing names through 30 working links', () => {
    expect(timedKind(`cat ${list(16000, i => `l0/${i}`)}`, dir)).toBe('none');
  }, SLOW);
});

describe('privatePaths: a search through a link to a directory above the root', () => {
  it('judges the directory that the link leads to', () => {
    const dir = makeDir('above');
    symlinkSync(fx.home, join(dir, 'up'));
    symlinkSync(join(fx.home, 'vaultx'), join(dir, 'side'));
    expect(timedKind('rg x up', dir)).toBe('touch');
    expect(timedKind('rg x side', dir)).toBe('none');
  });
});

describe('privatePaths: a path that cannot be judged never passes as harmless', () => {
  let dir: string;
  const read = (name: string) =>
    toolPrivateHit('Read', { file_path: join(dir, name) }, dir, fx.config, fx.env);
  beforeAll(() => {
    dir = makeDir('fail-closed');
    symlinkSync('b', join(dir, 'a'));
    symlinkSync('a', join(dir, 'b'));
    symlinkSync('missing', join(dir, 'fine'));
    mkdirSync(join(dir, 'locked'));
  });

  it('gives limit for an operand in a cycle of two links, also before a private read', () => {
    expect(timedKind('cat a', dir)).toBe('limit');
    expect(timedKind('cat a ~/vault/secret.txt', dir)).toBe('limit');
    expect(timedKind('cat fine', dir)).toBe('none');
  });

  it('throws from a tool check of a cycle of two links', () => {
    expect(() => read('a')).toThrow();
    expect(() => read('b')).toThrow();
    expect(read('fine')).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('lets EACCES escape from the tool check and from the command check', () => {
    const parsed = parseCommand('cat locked/x');
    const kind = () => privateHitKind(parsed, dir, fx.config, fx.env);
    expect(read('locked/x')).toBe(false);
    expect(kind()).toBe('none');
    chmodSync(join(dir, 'locked'), 0o000);
    try {
      expect(() => read('locked/x')).toThrow(/EACCES/);
      expect(kind).toThrow(/EACCES/);
    } finally {
      chmodSync(join(dir, 'locked'), 0o755);
    }
  });
});

describe('privatePaths: find with a link to a file and a trailing slash', () => {
  beforeAll(() => {
    symlinkSync('file/', join(fx.home, 'to-file-slash'));
    symlinkSync('file', join(fx.home, 'to-file'));
  });

  it('falls back to the cwd above the root, because the operand does not exist', () => {
    expect(timedKind('find to-file-slash', fx.home)).toBe('touch');
  }, SLOW);

  it('searches only the operand when the link works', () => {
    expect(timedKind('find to-file', fx.home)).toBe('none');
  }, SLOW);

  it('gives none when the cwd of the fallback is not above a root', () => {
    expect(timedKind('find ../to-file-slash', join(fx.home, 'vaultx'))).toBe('none');
  }, SLOW);
});
