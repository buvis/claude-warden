import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import { parsePrivatePaths, privateHitKind } from '../private-paths';

/**
 * A redirect on a compound statement and a variable prefix on `<shell> -c` are
 * copied onto each inner command. One parse may copy 16384 entries; more than
 * that refuses the input instead of exhausting memory.
 */
const CAP = 16384;
const HEAVY_TIMEOUT = 60000;

const repeat = (count: number, text: string) => Array.from({ length: count }, () => text).join(' ');

/** `{ a; a; } <f <f`, with `commands` inner commands and `redirects` redirects. */
function group(commands: number, redirects: number, inner = 'a', redirect = '>f'): string {
  return `{ ${repeat(commands, `${inner};`)} } ${repeat(redirects, redirect)}`;
}

const loop = (commands: number, redirects: number) =>
  `for i in 1 2; do ${repeat(commands, 'a;')} done ${repeat(redirects, '>f')}`;

const names = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}=1`);

/** Flags and command count only: a failed match on whole commands prints every copy. */
const outcome = (r: ReturnType<typeof parseCommand>) => [r.parseError, r.tooDeep, r.commands.length];
const REFUSED = [true, true, 0];

function parseTimed(input: string) {
  const start = performance.now();
  const result = parseCommand(input);
  return { result, elapsed: performance.now() - start };
}

describe('parser copies: input that would exhaust memory', () => {
  it.each([
    ['read redirects', 'a', '<f'],
    ['write redirects', 'a', '>f'],
    ['write redirects over own redirects', 'a >g', '>f'],
  ])('refuses 25000 commands under 25000 %s quickly', (_label, inner, redirect) => {
    const { result, elapsed } = parseTimed(group(25000, 25000, inner, redirect));
    expect(outcome(result)).toEqual(REFUSED);
    expect(elapsed).toBeLessThan(2000);
  }, HEAVY_TIMEOUT);
});

describe('parser copies: the redirect cap', () => {
  it.each([
    ['write', '>f', 'writeRedirects'],
    ['read', '<f', 'readRedirects'],
  ] as const)('accepts exactly 16384 %s copies and keeps every one', (_label, redirect, field) => {
    const input = group(128, 128, 'a', redirect);
    // The second parse proves that each call starts its own count.
    for (const result of [parseCommand(input), parseCommand(input)]) {
      expect(result.parseError).toBe(false);
      expect(result.tooDeep).toBeUndefined();
      expect(result.commands).toHaveLength(128);
      for (const cmd of result.commands) expect(cmd[field]).toEqual(Array(128).fill('f'));
    }
  });

  it.each([
    ['a second write statement', `${group(128, 128)}; { a; } >f`],
    ['a second read statement', `${group(128, 128)}; { a; } <f`],
    ['one more command', group(129, 128)],
    ['one more redirect', group(128, 129)],
    ['a read on top of the writes', `${group(128, 128)} <f`],
  ])('refuses 16384 copies plus %s', (_label, input) => {
    expect(outcome(parseCommand(input))).toEqual(REFUSED);
  });

  it('applies the same boundary to a loop', () => {
    const accepted = parseCommand(loop(128, 128));
    expect(accepted.parseError).toBe(false);
    expect(accepted.tooDeep).toBeUndefined();
    expect(accepted.commands.map(c => c.writeRedirects?.length)).toEqual(Array(128).fill(128));
    expect(outcome(parseCommand(loop(129, 128)))).toEqual(REFUSED);
  });

  it('counts the redirects that the inner commands already have', () => {
    const without = parseCommand(group(128, 127));
    expect(without.parseError).toBe(false);
    expect(without.commands).toHaveLength(128);

    const atCap = parseCommand(group(128, 127, 'a >g'));
    expect(atCap.parseError).toBe(false);
    expect(atCap.commands[127].writeRedirects).toEqual(['g', ...Array(127).fill('f')]);

    expect(outcome(parseCommand(group(128, 127, 'a >g >h')))).toEqual(REFUSED);
  });

  it('puts own read redirects first and keeps own writes under an outer read', () => {
    const redirects = (input: string) =>
      parseCommand(input).commands.map(c => [c.command, c.readRedirects, c.writeRedirects]);
    expect(redirects('{ a; b <g; } < f')).toEqual([
      ['a', ['f'], undefined],
      ['b', ['g', 'f'], undefined],
    ]);
    expect(redirects('{ a >out; b; } < f')).toEqual([
      ['a', ['f'], ['out']],
      ['b', ['f'], undefined],
    ]);
  });

  it('parses 10000 commands under one redirect in order, own redirects first', () => {
    const own = (i: number) => (i % 10 === 9 ? [`own${i}`] : []);
    const inner = Array.from({ length: 10000 }, (_, i) => [`c${i}`, ...own(i).map(t => `>${t}`)].join(' '));
    const result = parseCommand(`{ ${inner.join('; ')}; } > shared`);
    expect(result.parseError).toBe(false);
    expect(result.tooDeep).toBeUndefined();
    expect(result.commands.map(c => [c.command, c.writeRedirects])).toEqual(
      inner.map((_, i) => [`c${i}`, [...own(i), 'shared']]),
    );
  }, HEAVY_TIMEOUT);
});

describe('parser copies: variable prefixes of a shell wrapper', () => {
  it('copies the wrapper prefixes to each inner command, wrapper prefixes first', () => {
    const result = parseCommand('A=1 B=2 sh -c "a; C=3 b"');
    expect(result.tooDeep).toBeUndefined();
    const inner = result.commands.filter(c => c.command !== 'sh');
    expect(inner.map(c => [c.command, c.envPrefixes])).toEqual([
      ['a', ['A=1', 'B=2']],
      ['b', ['A=1', 'B=2', 'C=3']],
    ]);
  });

  it('limits wrapper prefixes times inner commands to 16384', () => {
    const wrapped = (commands: number) => `${names(128, 'P').join(' ')} sh -c "${repeat(commands, 'a;')}"`;
    const accepted = parseCommand(wrapped(128));
    expect(accepted.parseError).toBe(false);
    expect(accepted.tooDeep).toBeUndefined();
    expect(accepted.commands.at(-1)?.envPrefixes).toEqual(names(128, 'P'));
    expect(outcome(parseCommand(wrapped(129)))).toEqual(REFUSED);
  });

  it('counts the prefixes that the inner commands already have', () => {
    const inner = `${names(127, 'X').join(' ')} a;`;
    const wrapped = (commands: number) => `W=1 sh -c "${repeat(commands, inner)}"`;
    const accepted = parseCommand(wrapped(128));
    expect(accepted.parseError).toBe(false);
    expect(accepted.tooDeep).toBeUndefined();
    expect(accepted.commands.at(-1)?.envPrefixes).toEqual(['W=1', ...names(127, 'X')]);
    expect(outcome(parseCommand(wrapped(129)))).toEqual(REFUSED);
  });

  it('refuses two wrappers whose prefix copies pass the cap only together', () => {
    const wrapper = `${names(100, 'P').join(' ')} sh -c "${repeat(100, 'a;')}"`;
    const alone = parseCommand(wrapper);
    expect(alone.parseError).toBe(false);
    expect(alone.tooDeep).toBeUndefined();
    expect(outcome(parseCommand(`${wrapper}; ${wrapper}`))).toEqual(REFUSED);
  });

  it('adds prefix copies to the counter that the caller passes', () => {
    const copies = { used: CAP - 2 };
    const accepted = parseCommand('A=1 sh -c "a; b"', copies);
    expect(accepted.parseError).toBe(false);
    expect(accepted.tooDeep).toBeUndefined();
    expect(copies.used).toBe(CAP);
    expect(outcome(parseCommand('A=1 sh -c "a; b"', { used: CAP - 1 }))).toEqual(REFUSED);
  });
});

describe('parser copies: one count for all shell bodies', () => {
  const tooMany = group(129, 128);

  it('keeps the shell wrapper of a refused body', () => {
    const result = parseCommand(`sh -c "${tooMany}"`);
    expect(result.parseError).toBe(false);
    expect(result.tooDeep).toBe(true);
    expect(result.commands[0].command).toBe('sh');
  });

  it('refuses the second of two bodies that pass the cap only together', () => {
    const body = `sh -c "${group(100, 100)}"`;
    const alone = parseCommand(body);
    expect(alone.parseError).toBe(false);
    expect(alone.tooDeep).toBeUndefined();

    const both = parseCommand(`${body}; ${body}`);
    expect(both.parseError).toBe(false);
    expect(both.tooDeep).toBe(true);
    expect(both.commands.map(c => c.command)).toEqual([...Array(100).fill('a'), 'sh']);
  });

  it('keeps the commands before a refused body', () => {
    const result = parseCommand(`sudo reboot; sh -c "${tooMany}"`);
    expect(result.parseError).toBe(false);
    expect(result.tooDeep).toBe(true);
    expect(result.commands.map(c => c.command)).toEqual(['sudo', 'sh']);
  });

  it('refuses a small copy after a refused body', () => {
    // The same small copy after a small body stays accepted.
    const small = parseCommand(`sh -c "${group(2, 2)}"; { a; } > f`);
    expect(small.parseError).toBe(false);
    expect(small.tooDeep).toBeUndefined();
    expect(outcome(parseCommand(`sh -c "${tooMany}"; { a; } > f`))).toEqual(REFUSED);
  });

  it('reports a refused body through two shell wrappers', () => {
    const nested = (body: string) => parseCommand(`bash -c 'sh -c "${body}"'`);
    const small = nested(group(2, 2));
    expect(small.parseError).toBe(false);
    expect(small.tooDeep).toBeUndefined();
    const result = nested(tooMany);
    expect(result.parseError).toBe(false);
    expect(result.tooDeep).toBe(true);
  });
});

describe('parser copies: a counter passed by the caller', () => {
  it.each([
    ['', 0],
    ['a > f', 0],
    ['{ a; b; }', 0],
    ['sh -c "a; b"', 0],
    ['{ a; b; } > f', 2],
    ['{ a; b >g; } > f', 3],
    ['{ a; b <g; } < f', 3],
    ['{ a; b; } > f < g', 4],
    ['{ { a; } > f; } > g', 3],
    ['sh -c "{ a; b; } > f"', 2],
    ['A=1 B=2 sh -c "a; C=3 b"', 5],
  ])('counts the copies of %j as %i', (input, used) => {
    const copies = { used: 0 };
    expect(parseCommand(input, copies).tooDeep).toBeUndefined();
    expect(copies.used).toBe(used);
  });

  it('continues from the value that the counter already has', () => {
    const copies = { used: CAP - 2 };
    expect(parseCommand('{ a; b; } > f', copies).commands).toHaveLength(2);
    expect(copies.used).toBe(CAP);
    expect(outcome(parseCommand('{ a; b; } > f', { used: CAP - 1 }))).toEqual(REFUSED);
  });
});

describe('parser copies: the private-path check on a refused body', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-parser-copies-')));
    mkdirSync(join(base, 'private'));
    mkdirSync(join(base, 'work'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('treats a refused body as a touch and a small body as none', () => {
    const env = { HOME: base };
    const { config } = parsePrivatePaths({ roots: [join(base, 'private')] }, env);
    const check = (size: number) => {
      const parsed = parseCommand(`sh -c "${group(size, size, 'a', '<f')}"`);
      return [parsed.tooDeep, privateHitKind(parsed, join(base, 'work'), config!, env)];
    };
    expect(check(4)).toEqual([undefined, 'none']);
    expect(check(400)).toEqual([true, 'touch']);
  });
});
