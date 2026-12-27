import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import { parsePrivatePaths, privateHitKind } from '../private-paths';
import { cdChainBases, realpathLenient, writeScopeBreach } from '../write-scope';

/**
 * The write fence judges each distinct target once and ends on link chains that
 * branch. Every call passes its roots, so the temp dir is no implicit root.
 */
const HEAVY_TIMEOUT = 60000;
const LIMIT_MS = 2000;

let base: string;
let repo: string;
let outside: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-scope-repeat-')));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  outside = join(base, 'other-repo');
  mkdirSync(outside);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function timed<T>(run: () => T): { value: T; elapsed: number } {
  const start = performance.now();
  const value = run();
  return { value, elapsed: performance.now() - start };
}

function breach(command: string, cwd: string = repo, extraEnv: Record<string, string> = {}) {
  const parsed = parseCommand(command);
  expect(parsed.parseError).toBe(false);
  return writeScopeBreach(parsed.commands, [repo], cwd, { HOME: base, ...extraEnv }, parsed.chainAssignments);
}

/** l0 -> l1/l1, l1 -> l2/l2, ... and the last link -> '.'. */
function branchingChain(dir: string, levels: number): void {
  for (let i = 0; i < levels; i++) symlinkSync(`l${i + 1}/l${i + 1}`, join(dir, `l${i}`));
  symlinkSync('.', join(dir, `l${levels}`));
}

describe('write fence: many copies of the same work', () => {
  /** An inside path of about 900 characters, with no component over 255. */
  function longTarget(i: number): string {
    let path = join(repo, 'src', `t${i}`);
    while (path.length < 900) path += `/${'d'.repeat(Math.min(200, Math.max(1, 899 - path.length)))}`;
    return path;
  }

  it('judges 130 long targets on 120 commands quickly', () => {
    const targets = Array.from({ length: 130 }, (_, i) => longTarget(i));
    const judge = (list: string[]) => {
      const parsed = parseCommand(`{ ${'a; '.repeat(120)}} ${list.map(t => `> ${t}`).join(' ')}`);
      expect(parsed.commands).toHaveLength(120);
      return timed(() => writeScopeBreach(parsed.commands, [repo], repo, { HOME: base }, parsed.chainAssignments));
    };

    const inside = judge(targets);
    expect(inside.value).toBeNull();
    expect(inside.elapsed).toBeLessThan(LIMIT_MS);

    const escape = join(outside, 'escape.txt');
    const mixed = judge([...targets.slice(0, 129), escape]);
    expect(mixed.value).toContain(escape);
    expect(mixed.elapsed).toBeLessThan(LIMIT_MS);
  }, HEAVY_TIMEOUT);

  it('judges a variable target on 16000 commands after 50000 assignments quickly', () => {
    const noise = Array.from({ length: 50000 }, (_, i) => `V${i + 1}=1`).join('; ');
    const judge = (target: string) => {
      const parsed = parseCommand(`${noise}; X=${target}; { ${'a; '.repeat(16000)}} > "$X"`);
      expect(parsed.parseError).toBe(false);
      expect(parsed.commands.filter(c => c.command === 'a')).toHaveLength(16000);
      return timed(() => writeScopeBreach(parsed.commands, [repo], repo, { HOME: base }, parsed.chainAssignments));
    };

    const escape = judge(join(outside, 'out.txt'));
    expect(escape.value).toContain(join(outside, 'out.txt'));
    expect(escape.elapsed).toBeLessThan(LIMIT_MS);

    const inside = judge(join(repo, 'src', 'out.txt'));
    expect(inside.value).toBeNull();
    expect(inside.elapsed).toBeLessThan(LIMIT_MS);
  }, HEAVY_TIMEOUT);
});

describe('write fence: the same word in a different context', () => {
  it('judges a repeated relative target from the directory of each command', () => {
    expect(breach('echo a > f && cd src && echo b > f')).toBeNull();
    // Inside before the cd, outside after it.
    expect(breach(`echo a > f && cd ${outside} && echo b > f`)).toContain(join(outside, 'f'));
    // Outside before the cd, inside after it.
    expect(breach(`echo a > f && cd ${repo} && echo b > f`, outside)).toContain(join(outside, 'f'));
    expect(breach(`cd ${repo} && echo b > f`, outside)).toBeNull();
  });

  it('judges a reassigned variable by the value in force at each command', () => {
    const [inA, inB] = [join(repo, 'a.txt'), join(repo, 'src', 'b.txt')];
    const [outA, outB] = [join(outside, 'a.txt'), join(outside, 'b.txt')];
    const twice = (first: string, second: string) => breach(`X=${first}; echo a > $X; X=${second}; echo b > $X`);
    expect(twice(inA, inB)).toBeNull();
    expect(twice(inA, outB)).toContain(outB);
    expect(twice(outA, inB)).toContain(outA);
  });

  it('refuses an inherited value that holds a variable reference', () => {
    expect(breach('echo a > $X', repo, { X: join(repo, 'f') })).toBeNull();
    expect(breach('echo a > $X', repo, { X: join(outside, 'f') })).toContain(join(outside, 'f'));
    expect(breach('echo a > $X', repo, { X: '$Y' })).toMatch(/cannot resolve/i);
    expect(breach('echo a > $X', repo, { X: '$Y', Y: join(repo, 'f') })).toMatch(/cannot resolve/i);
    expect(breach(`Y=${join(repo, 'f')}; echo a > $X`, repo, { X: '$Y' })).toMatch(/cannot resolve/i);
  });

  it('refuses a dynamic value', () => {
    expect(breach('X=$(date); echo a > $X')).toMatch(/cannot resolve/i);
    expect(breach(`X=${join(repo, 'f')}; echo a > $X; X=$(date); echo b > $X`)).toMatch(/cannot resolve/i);
  });
});

describe('write fence: a link chain that branches at each level', () => {
  it('ends for a redirect into a 30-level chain inside the roots', () => {
    branchingChain(repo, 30);
    expect(timed(() => breach('echo a > l0')).elapsed).toBeLessThan(LIMIT_MS);
  }, HEAVY_TIMEOUT);

  it('ends and refuses a redirect into a 30-level chain outside the roots', () => {
    branchingChain(outside, 30);
    const { value, elapsed } = timed(() => breach(`echo a > ${join(outside, 'l0')}`));
    expect(value).not.toBeNull();
    expect(elapsed).toBeLessThan(LIMIT_MS);
  }, HEAVY_TIMEOUT);

  it('ends when it resolves a 30-level chain', () => {
    branchingChain(repo, 30);
    expect(timed(() => realpathLenient(join(repo, 'l0'))).elapsed).toBeLessThan(LIMIT_MS);
  }, HEAVY_TIMEOUT);

  it('ends when a cd enters a 30-level chain', () => {
    branchingChain(repo, 30);
    const { commands, chainAssignments } = parseCommand('cd l0');
    const run = timed(() => cdChainBases(commands, repo, { HOME: base }, chainAssignments));
    expect(run.elapsed).toBeLessThan(LIMIT_MS);
  }, HEAVY_TIMEOUT);

  it('ends when the private-path check follows a cd into a 30-level chain', () => {
    branchingChain(repo, 30);
    mkdirSync(join(base, 'private'));
    const env = { HOME: base };
    const { config } = parsePrivatePaths({ roots: [join(base, 'private')] }, env);
    const parsed = parseCommand('cd l0 && echo hi');
    const run = timed(() => privateHitKind(parsed, repo, config!, env));
    expect(run.elapsed).toBeLessThan(LIMIT_MS);
  }, HEAVY_TIMEOUT);
});

describe('realpathLenient: links that still resolve', () => {
  it('follows a chain of 10 links to its end and counts each one', () => {
    writeFileSync(join(repo, 'end.txt'), '');
    for (let i = 0; i < 9; i++) symlinkSync(`c${i + 1}`, join(repo, `c${i}`));
    symlinkSync('end.txt', join(repo, 'c9'));

    const links = { followed: 0 };
    expect(realpathLenient(join(repo, 'c0'), links)).toBe(join(repo, 'end.txt'));
    expect(links.followed).toBe(10);
    // The count continues in the same object.
    expect(realpathLenient(join(repo, 'c7'), links)).toBe(join(repo, 'end.txt'));
    expect(links.followed).toBe(13);
  });

  it('counts no link for a path without links', () => {
    const links = { followed: 0 };
    expect(realpathLenient(join(repo, 'src', 'new.txt'), links)).toBe(join(repo, 'src', 'new.txt'));
    expect(links.followed).toBe(0);
  });

  it('resolves a dangling leaf link to its target', () => {
    symlinkSync(join(outside, 'missing.txt'), join(repo, 'dangling'));
    const links = { followed: 0 };
    expect(realpathLenient(join(repo, 'dangling'), links)).toBe(join(outside, 'missing.txt'));
    expect(links.followed).toBe(1);
  });

  it('passes the same ancestor link twice in one path', () => {
    mkdirSync(join(repo, 'real'));
    symlinkSync('real', join(repo, 'a'));
    symlinkSync(join(repo, 'a', 'y'), join(repo, 'real', 'x'));
    expect(realpathLenient(join(repo, 'a', 'x'))).toBe(join(repo, 'real', 'y'));
  });

  it('resolves a branching chain of 3 levels', () => {
    branchingChain(repo, 3);
    expect(realpathLenient(join(repo, 'l0'))).toBe(repo);
    expect(realpathLenient(join(repo, 'l0', 'src'))).toBe(join(repo, 'src'));
  });
});
