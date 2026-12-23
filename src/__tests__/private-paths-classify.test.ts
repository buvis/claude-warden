import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import {
  parsePrivatePaths,
  classifyPath,
  toolPrivateHit,
  commandPrivateHit,
  type PrivatePathsConfig,
} from '../private-paths';

// On-disk layout (all paths realpath'd):
//   base/work (session cwd, HOME, an ancestor of the root)
//     priv/ (the only root), priv/secret.md
//     pats.txt, plain.txt, note.md, link-in -> priv/secret.md
//   base/outside (outside every root)
//     x.md, link-final -> priv/secret.md
//     dangle-in -> priv/not-yet.md (target never created)
//     dangle-out -> base/outside/not-yet.md (target never created)
//     dangle-dir -> priv/missing-dir (target never created)
interface Fixture {
  base: string;
  work: string;
  priv: string;
  outside: string;
  env: NodeJS.ProcessEnv;
  config: PrivatePathsConfig;
}

function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pp-classify-')));
  const work = join(base, 'work');
  const priv = join(work, 'priv');
  const outside = join(base, 'outside');
  mkdirSync(priv, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(priv, 'secret.md'), 's');
  for (const f of ['pats.txt', 'plain.txt', 'note.md']) writeFileSync(join(work, f), 'p');
  writeFileSync(join(outside, 'x.md'), 'x');
  symlinkSync(join(priv, 'secret.md'), join(work, 'link-in'));
  symlinkSync(join(priv, 'secret.md'), join(outside, 'link-final'));
  symlinkSync(join(priv, 'not-yet.md'), join(outside, 'dangle-in'));
  symlinkSync(join(outside, 'not-yet.md'), join(outside, 'dangle-out'));
  symlinkSync(join(priv, 'missing-dir'), join(outside, 'dangle-dir'));
  const env = { HOME: work } as NodeJS.ProcessEnv;
  const { config } = parsePrivatePaths({ roots: [priv] }, env);
  return { base, work, priv, outside, env, config };
}

let fx: Fixture;

const bash = (cmd: string) => commandPrivateHit(parseCommand(cmd), fx.work, fx.config, fx.env);
const glob = (pattern: string, path?: string) =>
  toolPrivateHit('Glob', path === undefined ? { pattern } : { pattern, path }, fx.work, fx.config, fx.env);

beforeAll(() => {
  fx = buildFixture();
});
afterAll(() => {
  if (fx) rmSync(fx.base, { recursive: true, force: true });
});

describe('privatePaths: -f is a pattern file, never the pattern itself', () => {
  it('asks for rg -f and grep -r -f with no trailing operand', () => {
    expect(bash('rg -f pats.txt')).toBe(true);
    expect(bash('grep -r -f pats.txt')).toBe(true);
  });

  it('a trailing operand after -f is a real root, suppressing the fallback (R18)', () => {
    expect(bash('rg -f pats.txt harmless-pattern')).toBe(false);
    expect(bash('grep -r -f pats.txt harmless-pattern')).toBe(false);
  });

  it('asks for the same -f commands when the pattern file is an absolute path', () => {
    const pats = join(fx.work, 'pats.txt');
    expect(bash(`rg -f ${pats}`)).toBe(true);
  });

  it('a trailing operand after an absolute -f path is still a real root', () => {
    const pats = join(fx.work, 'pats.txt');
    expect(bash(`grep -r -f ${pats} harmless-pattern`)).toBe(false);
  });

  it('lets a genuine explicit root outside every root suppress the cwd fallback', () => {
    expect(bash(`rg -f pats.txt ${fx.outside}`)).toBe(false);
  });

  it('still asks when the explicit root after -f is the private root', () => {
    expect(bash(`rg -f pats.txt ${fx.priv}`)).toBe(true);
  });
});

describe('privatePaths: inline --flag=value form of a root flag', () => {
  it('treats the inline --search-path value as the root', () => {
    expect(bash(`fd --search-path=${fx.outside} pat`)).toBe(false);
    expect(bash(`fd --search-path=${fx.priv} pat`)).toBe(true);
  });

  it('treats the inline --base-directory value as the root', () => {
    expect(bash(`fd --base-directory=${fx.outside} pat`)).toBe(false);
    expect(bash(`fd --base-directory=${fx.priv} pat`)).toBe(true);
  });

  it('keeps the separate-token form working', () => {
    expect(bash(`fd --search-path ${fx.outside} pat`)).toBe(false);
    expect(bash(`fd --search-path ${fx.priv} pat`)).toBe(true);
  });

  it('keeps the positional after an inline root as the pattern, not a second root', () => {
    // plain.txt exists in the cwd; as a second root it would be judged and
    // ask, because the cwd sits above the private root.
    expect(bash(`fd --search-path=${fx.outside} plain.txt`)).toBe(false);
    expect(bash(`fd --base-directory=${fx.outside} note.md`)).toBe(false);
  });

  it('asks for fd with no root at all (control for the rows above)', () => {
    expect(bash('fd plain.txt')).toBe(true);
  });
});

describe('privatePaths: a dangling symlink is still followed', () => {
  it('classifies a path through a dangling link into the root as inside', () => {
    expect(classifyPath(join(fx.outside, 'dangle-in'), fx.outside, fx.config, fx.env)).toBe('inside');
    expect(classifyPath(join(fx.outside, 'dangle-in'), fx.priv, fx.config, fx.env)).toBe('inside');
  });

  it('asks for a Bash write redirect through a dangling link into the root', () => {
    expect(bash(`echo x > ${join(fx.outside, 'dangle-in')}`)).toBe(true);
  });

  it('classifies a dangling link that points outside every root as outside', () => {
    expect(classifyPath(join(fx.outside, 'dangle-out'), fx.work, fx.config, fx.env)).toBe('outside');
    expect(bash(`echo x > ${join(fx.outside, 'dangle-out')}`)).toBe(false);
  });

  it('follows an intermediate dangling link in the middle of the path', () => {
    const p = join(fx.outside, 'dangle-dir', 'tail.txt');
    expect(classifyPath(p, fx.outside, fx.config, fx.env)).toBe('inside');
    expect(bash(`echo x > ${p}`)).toBe(true);
  });

  it('reads a .. in a dangling link target after a symlinked component the way the kernel does', () => {
    // via-sym -> priv/deep, so the kernel reads via-sym/.. as priv, not outside.
    mkdirSync(join(fx.priv, 'deep'), { recursive: true });
    symlinkSync(join(fx.priv, 'deep'), join(fx.outside, 'via-sym'));
    symlinkSync(`${fx.outside}/via-sym/../not-yet.md`, join(fx.outside, 'dangle-dotdot-abs'));
    symlinkSync('via-sym/../not-yet.md', join(fx.outside, 'dangle-dotdot-rel'));
    expect(classifyPath(join(fx.outside, 'dangle-dotdot-abs'), fx.work, fx.config, fx.env)).toBe('inside');
    expect(classifyPath(join(fx.outside, 'dangle-dotdot-rel'), fx.work, fx.config, fx.env)).toBe('inside');
  });

  it.skipIf(process.getuid?.() === 0)('lets an unexpected lookup error escape instead of classifying the path outside', () => {
    const locked = join(fx.outside, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(() => classifyPath(join(locked, 'x.md'), fx.work, fx.config, fx.env)).toThrow(/EACCES/);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('classifies a missing path below an ordinary file as outside (ENOTDIR is a missing component)', () => {
    expect(classifyPath(join(fx.outside, 'x.md', 'below'), fx.work, fx.config, fx.env)).toBe('outside');
  });

  it('classifies an ordinary missing file next to the links as outside (near-miss)', () => {
    expect(classifyPath(join(fx.outside, 'never-made.md'), fx.work, fx.config, fx.env)).toBe('outside');
  });

  it('classifies a path with an overlong final component as outside when it is not below a root', () => {
    const longName = 'a'.repeat(300);
    expect(classifyPath(join(fx.outside, longName), fx.work, fx.config, fx.env)).toBe('outside');
  });

  it('classifies a path with an overlong final component as inside when it is below a root', () => {
    const longName = 'a'.repeat(300);
    expect(classifyPath(join(fx.priv, longName), fx.outside, fx.config, fx.env)).toBe('inside');
  });

  it('asks for a long quoted commit message argument, not a path (allowed)', () => {
    const longArg = 'a'.repeat(260);
    expect(bash(`git commit -m "${longArg}"`)).toBe(false);
  });

  it('lets ENAMETOOLONG escape instead of classifying outside when only the whole path, not the missing component, is too long', () => {
    // ENAMETOOLONG also fires when the full joined path exceeds PATH_MAX,
    // even though the missing component itself is far under the 255-byte
    // NAME_MAX. Build a directory deep enough under the root that joining
    // it with a short-ish missing name overflows PATH_MAX.
    const PATH_MAX = process.platform === 'darwin' ? 1024 : 4096;
    const target = PATH_MAX - 50;
    const segment = 'd'.repeat(40);
    let deepDir = fx.priv;
    while (deepDir.length + 1 + segment.length <= target) {
      deepDir = join(deepDir, segment);
    }
    mkdirSync(deepDir, { recursive: true });
    const missingName = 'a'.repeat(200);
    expect(() => classifyPath(join(deepDir, missingName), fx.work, fx.config, fx.env)).toThrow(/ENAMETOOLONG/);
  });
});

describe('privatePaths: the MCP walk node cap bounds enumeration', () => {
  const mcp = (input: Record<string, unknown>) =>
    toolPrivateHit('mcp__srv__read', input, fx.work, fx.config, fx.env);

  it('returns false for a small input with no private path and true with one', () => {
    expect(mcp({ path: join(fx.outside, 'x.md') })).toBe(false);
    expect(mcp({ path: join(fx.priv, 'secret.md') })).toBe(true);
    expect(mcp({ items: ['harmless', join(fx.priv, 'secret.md')] })).toBe(true);
    expect(mcp({ items: ['harmless', join(fx.outside, 'x.md')] })).toBe(false);
    expect(mcp({})).toBe(false);
  });

  it('fails closed on an input far wider than the budget, without reading every child', () => {
    const width = 1_000_000;
    let reads = 0;
    const wide = new Proxy(new Array<string>(width).fill('harmless'), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(mcp({ items: wide })).toBe(true);
    expect(reads).toBeLessThan(width / 10);
  });

  it('fails closed on a wide plain object without reading every property', () => {
    const width = 300_000;
    let reads = 0;
    const wide: Record<string, string> = {};
    for (let i = 0; i < width; i++) {
      Object.defineProperty(wide, `k${i}`, {
        enumerable: true,
        get() {
          reads++;
          return 'harmless';
        },
      });
    }
    expect(mcp({ wide })).toBe(true);
    expect(reads).toBeLessThan(width / 10);
  });

  it('fails closed on an input nested beyond the depth limit', () => {
    let deep: unknown = 'harmless';
    for (let i = 0; i < 500; i++) deep = { next: deep };
    expect(mcp({ deep })).toBe(true);
  });
});

describe('privatePaths: a wildcard-free Glob classifies its full path', () => {
  // `path` is fx.outside in pattern-only rows so the path guard cannot short-circuit.
  it('asks when the final component is a symlink into the root', () => {
    expect(glob(join(fx.outside, 'link-final'), fx.outside)).toBe(true);
    expect(glob(join(fx.work, 'link-in'), fx.outside)).toBe(true);
  });

  it('does not ask for an ordinary file outside every root under an above-the-root parent', () => {
    expect(glob(join(fx.work, 'plain.txt'), fx.outside)).toBe(false);
    expect(glob(join(fx.work, 'note.md'), fx.outside)).toBe(false);
    // controls: the path guard is still live when path or cwd is above the root
    expect(glob(join(fx.work, 'plain.txt'), fx.work)).toBe(true);
    expect(glob(join(fx.work, 'plain.txt'))).toBe(true);
  });

  it('asks for a wildcard-free pattern naming a file inside the root', () => {
    expect(glob(join(fx.priv, 'secret.md'), fx.outside)).toBe(true);
  });

  it('keeps the literal-prefix behavior for a wildcard pattern', () => {
    expect(glob(join(fx.work, '*.md'), fx.outside)).toBe(true);
    expect(glob(join(fx.outside, '*.md'), fx.outside)).toBe(false);
    expect(glob(join(fx.outside, '**', '*.md'), fx.outside)).toBe(false);
  });

  it('expands ${HOME} once for wildcard-free and wildcard patterns', () => {
    expect(glob('${HOME}/link-in', fx.outside)).toBe(true);
    expect(glob('${HOME}/plain.txt', fx.outside)).toBe(false);
    expect(glob('${HOME}/priv/secret.md', fx.outside)).toBe(true);
    expect(glob('${HOME}/*.md', fx.outside)).toBe(true);
    expect(glob('${HOME}/priv-near-miss/x.md', fx.outside)).toBe(false);
    // control: with no path, cwd (above the root) triggers the path guard
    expect(glob('${HOME}/plain.txt')).toBe(true);
  });
});
