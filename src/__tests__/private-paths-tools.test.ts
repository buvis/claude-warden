import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parsePrivatePaths, toolPrivateHit, type PrivatePathsConfig } from '../private-paths';

// On-disk layout (all paths realpath'd):
//   base/work (session cwd, HOME, an ancestor of the root)
//     priv/ (the only root), priv/secret.md
//     plain.txt
//   base/outside (outside every root)
//     x.md, y.txt
interface Fixture {
  base: string;
  work: string;
  priv: string;
  outside: string;
  env: NodeJS.ProcessEnv;
  config: PrivatePathsConfig;
}

function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pp-tools-')));
  const work = join(base, 'work');
  const priv = join(work, 'priv');
  const outside = join(base, 'outside');
  mkdirSync(priv, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(priv, 'secret.md'), 's');
  writeFileSync(join(work, 'plain.txt'), 'p');
  writeFileSync(join(outside, 'x.md'), 'x');
  writeFileSync(join(outside, 'y.txt'), 'y');
  const env = { HOME: work } as NodeJS.ProcessEnv;
  const { config } = parsePrivatePaths({ roots: [priv] }, env);
  return { base, work, priv, outside, env, config };
}

let fx: Fixture;

// No `path` key: the only directory the guard can fall back to is the cwd.
const globFrom = (cwd: string, pattern: string) =>
  toolPrivateHit('Glob', { pattern }, cwd, fx.config, fx.env);

beforeAll(() => {
  fx = buildFixture();
});
afterAll(() => {
  if (fx) rmSync(fx.base, { recursive: true, force: true });
});

describe('privatePaths: a Glob with no path judges the cwd only for a relative pattern', () => {
  it('absolute_glob_pattern_ignores_the_implicit_cwd', () => {
    expect(globFrom(fx.work, join(fx.outside, 'x.md'))).toBe(false);
    expect(globFrom(fx.work, join(fx.outside, 'y.txt'))).toBe(false);
    // control: an absolute pattern into the root is still a hit
    expect(globFrom(fx.work, join(fx.priv, 'secret.md'))).toBe(true);
    // the root decides, not the file name
    expect(globFrom(fx.work, join(fx.priv, 'other.md'))).toBe(true);
    expect(globFrom(fx.work, join(fx.outside, 'secret.md'))).toBe(false);
    // a different configured root flips both answers
    const { config: moved } = parsePrivatePaths({ roots: [fx.outside] }, fx.env);
    expect(toolPrivateHit('Glob', { pattern: join(fx.outside, 'x.md') }, fx.work, moved, fx.env)).toBe(true);
    expect(toolPrivateHit('Glob', { pattern: join(fx.priv, 'secret.md') }, fx.work, moved, fx.env)).toBe(false);
    // a home-prefixed pattern is absolute after expansion (HOME is the work dir)
    for (const home of ['~', '$HOME', '${HOME}']) {
      expect(globFrom(fx.work, `${home}/priv/*.md`), home).toBe(true);
      expect(globFrom(fx.work, `${home}/plain.txt`), home).toBe(false);
    }
    // an explicit `path` is still judged, whatever the pattern
    expect(toolPrivateHit(
      'Glob', { path: fx.priv, pattern: join(fx.outside, 'x.md') }, fx.outside, fx.config, fx.env,
    )).toBe(true);
    // a Grep pattern is a regex, not a path, so it never skips the cwd
    expect(toolPrivateHit('Grep', { pattern: '/etc/.*' }, fx.work, fx.config, fx.env)).toBe(true);
  });

  it('wildcard_glob_from_above_a_root_still_asks', () => {
    expect(globFrom(fx.work, '/**/id_rsa')).toBe(true);
    // the literal prefix is the root itself
    expect(globFrom(fx.work, join(fx.priv, '*.md'))).toBe(true);
    // control: a literal prefix outside every root is no hit
    expect(globFrom(fx.work, join(fx.outside, '*.md'))).toBe(false);
  });

  it('relative_glob_keeps_the_cwd_check', () => {
    expect(globFrom(fx.work, '*.txt')).toBe(true);
    expect(globFrom(fx.priv, '*.md')).toBe(true);
    // control: the same pattern is no hit from a cwd outside every root
    expect(globFrom(fx.outside, '*.txt')).toBe(false);
    // a `..` segment can leave the literal prefix, so the cwd still counts
    expect(globFrom(fx.priv, join('..', 'outside', 'x.md'))).toBe(true);
    // a relative pattern can climb from an outside cwd into the root
    expect(globFrom(fx.outside, join('..', 'work', 'priv', '*.md'))).toBe(true);
    // template, not join(): join() would collapse the `..`
    expect(globFrom(fx.priv, `${fx.outside}/*/../x.md`)).toBe(true);
    // the `..` counts anywhere: as the last segment, and after a `**`
    expect(globFrom(fx.priv, `${fx.outside}/*/..`)).toBe(true);
    expect(globFrom(fx.priv, `${fx.outside}/**/../x.md`)).toBe(true);
  });
});
