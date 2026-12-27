import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import { evaluate } from '../evaluator';
import { DEFAULT_CONFIG } from '../defaults';
import { parsePrivatePaths, privateHitKind } from '../private-paths';
import { writeScopeBreach } from '../write-scope';

/**
 * A shell opens the redirects of `<shell> -c "..."` before the body runs, so the
 * parser emits them as a nameless command in front of the body's commands.
 */
function nameless(writes: string[], reads: string[] = []) {
  return {
    command: '',
    originalCommand: '',
    args: [],
    envPrefixes: [],
    shellRedirect: true,
    raw: [...writes, ...reads].join(' '),
    ...(writes.length ? { writeRedirects: writes } : {}),
    ...(reads.length ? { readRedirects: reads } : {}),
  };
}

const summary = (input: string) =>
  parseCommand(input).commands.map(c => [c.command, c.writeRedirects, c.readRedirects]);

describe.each(['sh', 'bash', 'zsh'])('redirects of %s -c', shell => {
  it('come first as a nameless command and stay off the body commands', () => {
    const { commands } = parseCommand(`${shell} -c "a; cd d; b" < f > g`);
    expect(commands).toHaveLength(4);
    expect(commands[0]).toStrictEqual(nameless(['g'], ['f']));
    expect(commands.slice(1).map(c => [c.command, c.args, c.writeRedirects, c.readRedirects])).toEqual([
      ['a', [], undefined, undefined],
      ['cd', ['d'], undefined, undefined],
      ['b', [], undefined, undefined],
    ]);
  });

  it.each([
    ['< in.txt', nameless([], ['in.txt'])],
    ['> out.log', nameless(['out.log'])],
    ['< r1 > w1 > w2 < r2', nameless(['w1', 'w2'], ['r1', 'r2'])],
  ])('lists only the targets of %s', (redirects, expected) => {
    const { commands } = parseCommand(`${shell} -c "a; b" ${redirects}`);
    expect(commands.map(c => c.command)).toEqual(['', 'a', 'b']);
    expect(commands[0]).toStrictEqual(expected);
  });
});

describe('a shell body that is empty, or a shell with no redirect', () => {
  it('leaves only the nameless command for an empty body', () => {
    expect(parseCommand('sh -c "" > f').commands).toStrictEqual([nameless(['f'])]);
  });

  it('keeps a prefixed wrapper of an empty body and adds no nameless command', () => {
    const { commands } = parseCommand('A=1 sh -c "" > f');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ command: 'sh', envPrefixes: ['A=1'], writeRedirects: ['f'] });
  });

  it('adds no nameless command without a redirect', () => {
    expect(summary('sh -c "date"')).toEqual([['date', undefined, undefined]]);
  });
});

describe('variable prefixes of a redirected shell', () => {
  it.each([
    ['A=1', ['A=1']],
    ['B=2 C=3', ['B=2', 'C=3']],
  ])('gives %s to the body commands and not to the nameless one', (prefix, expected) => {
    const { commands } = parseCommand(`${prefix} sh -c "x; y" > f`);
    expect(commands).toHaveLength(3);
    expect(commands[0]).toStrictEqual(nameless(['f']));
    expect(commands.slice(1).map(c => [c.command, c.envPrefixes])).toEqual([
      ['x', expected],
      ['y', expected],
    ]);
  });
});

describe('substitutions of a redirected shell', () => {
  it('gives a single-quoted substitution to the inner command after the nameless one', () => {
    const result = parseCommand(`sh -c 'echo $(x)' > f`);
    expect(result.commands.map(c => c.command)).toEqual(['', 'echo']);
    expect(result.subshellCommands).toEqual(['x']);
    expect(result.subshellIndexes).toEqual([1]);
  });

  it('gives a double-quoted substitution to the first command', () => {
    const result = parseCommand('sh -c "echo $(x)" > f');
    const owned = result.subshellCommands.map((text, i) => [text, result.subshellIndexes?.[i]]);
    expect(owned).toContainEqual(['x', 0]);
  });
});

describe('redirects inside a redirected body', () => {
  it('keeps a write inside the body on its own command', () => {
    expect(summary('sh -c "a > in; b" > out')).toEqual([
      ['', ['out'], undefined],
      ['a', ['in'], undefined],
      ['b', undefined, undefined],
    ]);
  });

  it('keeps a read inside the body on its own command', () => {
    expect(summary('sh -c "a; b < in" < out')).toEqual([
      ['', undefined, ['out']],
      ['a', undefined, undefined],
      ['b', undefined, ['in']],
    ]);
  });
});

describe('a redirected shell whose body is not parsed', () => {
  const refused = `{ ${'a; '.repeat(129)}} ${'>g '.repeat(128)}`;

  it.each([
    ['unparseable', "echo 'unterminated"],
    ['refused', refused],
  ])('keeps the wrapper with its redirects for an %s body', (_label, body) => {
    expect(summary(`sh -c "${body}" > f`)).toEqual([['sh', ['f'], undefined]]);
  });

  it('still reports the refused body', () => {
    expect(parseCommand(`sh -c "${refused}" > f`).tooDeep).toBe(true);
  });
});

describe('redirects of a shell and the path checks', () => {
  let base: string;
  let work: string;
  let vault: string;
  let other: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-shell-redirect-')));
    work = join(base, 'work');
    vault = join(base, 'vault');
    other = join(base, 'work-other');
    for (const dir of [work, vault, other, join(base, 'vaultx')]) mkdirSync(dir);
    writeFileSync(join(vault, 'secret.txt'), 'secret');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function hit(command: string, cwd: string = work) {
    const env = { HOME: base };
    const { config } = parsePrivatePaths({ roots: ['~/vault'] }, env);
    return privateHitKind(parseCommand(command), cwd, config!, env);
  }

  const breach = (command: string, cwd: string = work) =>
    writeScopeBreach(parseCommand(command).commands, [work], cwd, { HOME: base });

  it.each([
    ['sh -c "wc -l" < ~/VAULT/secret.txt'],
    ['cd ~ && bash -c "wc -l" < VAULT/secret.txt'],
    ['sh -c "date" > ~/VAULT/x'],
  ])('private check judges %s by the redirect target', template => {
    expect(hit(template.replace('VAULT', 'vault'))).toBe('touch');
    expect(hit(template.replace('VAULT', 'vaultx'))).toBe('none');
  });

  it('private check judges the redirect from the session directory, not the body cd', () => {
    expect(hit('sh -c "cd /tmp && date" < secret.txt', vault)).toBe('touch');
    expect(hit('sh -c "cd /tmp && date" < secret.txt', work)).toBe('none');
  });

  it('opens a relative redirect before the cd of the body', () => {
    expect(summary('sh -c "cd ~/vault && ls" < notes.txt')).toEqual([
      ['', undefined, ['notes.txt']],
      ['cd', undefined, undefined],
      ['ls', undefined, undefined],
    ]);
  });

  it('write fence refuses a redirect outside the roots', () => {
    expect(breach(`sh -c "date" > ${join(other, 'f')}`)).toEqual(expect.any(String));
    expect(breach(`bash -c "cd ${work} && cat x" > ${join(other, 'f')}`)).toEqual(expect.any(String));
    expect(breach(`sh -c "date" > ${join(work, 'f')}`)).toBeNull();
  });

  it('write fence allows an inside target although the body leaves the roots', () => {
    expect(breach(`bash -c "cd /usr && cat x" > ${join(work, 'f')}`)).toBeNull();
  });

  it('write fence judges a relative target from the session directory', () => {
    expect(breach(`bash -c "cd ${other} && cat x" > out.txt`, work)).toBeNull();
    expect(breach(`bash -c "cd ${work} && cat x" > out.txt`, other)).toEqual(expect.any(String));
  });
});

describe('evaluator on a redirected shell', () => {
  it.each([
    ['sh -c "date" > /dev/null', 'allow'],
    ['sh -c "sudo ls" > /dev/null', 'deny'],
    ['sh -c "date" >> ~/.bashrc', 'ask'],
    ['> /dev/null', 'ask'],
  ])('keeps the decision for %s as %s', (command, decision) => {
    expect(evaluate(parseCommand(command), DEFAULT_CONFIG).decision).toBe(decision);
  });
});
