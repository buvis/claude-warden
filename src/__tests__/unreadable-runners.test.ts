import { describe, it, expect } from 'vitest';
import { makeCommand } from '../args';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';
import { shellBodyMark } from '../subcommand-runner';
import type { ConfigLayer, WardenConfig } from '../types';

/** Default config with a user layer and the trusted Docker container `box`. */
function configWith(user: Partial<ConfigLayer>): WardenConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    layers: [{ alwaysAllow: [], alwaysDeny: [], rules: [], ...user }, DEFAULT_CONFIG.layers[0]],
    trustedRemotes: [{ name: 'box', context: 'docker' }],
  };
}

const PLAIN = configWith({});
const DENY_SH = configWith({ alwaysDeny: ['sh'] });
const ALLOW_BASH = configWith({ alwaysAllow: ['bash'] });

function judge(cmd: string, config = PLAIN) {
  return evaluate(parseCommand(cmd), config);
}

const DEEP = `${'if true; then '.repeat(10000)}ls${'; fi'.repeat(10000)}`;
const BAD = 'echo "';

/** Bodies as written between single quotes: `'\''` is one literal single quote. */
const BODIES = [
  ['syntax', BAD],
  ['syntax', 'ls "'],
  ['syntax', `echo '\\''`],
  ['too-deep', DEEP],
] as const;

const WRAPPERS = ['xargs', 'command', 'env', 'time', 'timeout 5', 'nohup', 'nice', 'warden probe 5'];
// The parser strips the `time` keyword, so there is no detail for the wrapper.
const WRAPPERS_WITH_DETAIL = WRAPPERS.filter(wrapper => wrapper !== 'time');

/** Runners that judge the shell itself, also when its body is readable. */
const OPAQUE_RUNNERS: [string, (inner: string) => string][] = [
  ['find -exec', inner => `find . -exec ${inner} \\;`],
  ['fd -x', inner => `fd -x ${inner}`],
  ['uv run', inner => `uv run ${inner}`],
];

describe('unreadable shell -c body behind a wrapper', () => {
  describe.each(WRAPPERS)('%s', wrapper => {
    it('denies when the shell is in alwaysDeny, and carries the mark', () => {
      for (const [mark, body] of BODIES) {
        const r = judge(`${wrapper} sh -c '${body}'`, DENY_SH);
        expect(r.decision, mark).toBe('deny');
        expect(r.unreadable).toBe(mark);
      }
    });

    it('asks without that config, and carries the mark', () => {
      for (const [mark, body] of BODIES) {
        const r = judge(`${wrapper} sh -c '${body}'`);
        expect(r.decision, mark).toBe('ask');
        expect(r.unreadable).toBe(mark);
      }
    });

    it('does not deny bash because sh is in alwaysDeny', () => {
      const r = judge(`${wrapper} bash -c '${BAD}'`, DENY_SH);
      expect(r.decision).toBe('ask');
      expect(r.unreadable).toBe('syntax');
    });

    it('asks when the shell is in alwaysAllow', () => {
      for (const [mark, body] of BODIES) {
        const r = judge(`${wrapper} bash -c '${body}'`, ALLOW_BASH);
        expect(r.decision, mark).toBe('ask');
        expect(r.unreadable).toBe(mark);
      }
    });

    it('still judges a readable body by its content, unmarked', () => {
      for (const config of [PLAIN, DENY_SH]) {
        const allowed = judge(`${wrapper} sh -c 'ls'`, config);
        expect(allowed.decision).toBe('allow');
        expect(allowed).not.toHaveProperty('unreadable');
      }
      const denied = judge(`${wrapper} sh -c 'sudo ls'`);
      expect(denied.decision).toBe('deny');
      expect(denied).not.toHaveProperty('unreadable');
    });
  });

  it.each(WRAPPERS_WITH_DETAIL)('puts the mark on the detail: %s', wrapper => {
    for (const config of [PLAIN, DENY_SH]) {
      for (const [mark, body] of BODIES) {
        expect(judge(`${wrapper} sh -c '${body}'`, config).details.map(d => d.unreadable)).toEqual([mark]);
      }
    }
  });

  it.each([
    ['alwaysDeny', { alwaysDeny: ['bash'] }],
    ['a rule with default deny', { rules: [{ command: 'bash', default: 'deny' }] }],
  ] satisfies [string, Partial<ConfigLayer>][])('denies bash and carries the mark: %s', (_name, user) => {
    // The empty wrapper is the baseline: the config denies the shell itself.
    for (const wrapper of ['', 'xargs ', 'env ']) {
      for (const [mark, body] of BODIES) {
        const r = judge(`${wrapper}bash -c '${body}'`, configWith(user));
        expect(r.decision, `${wrapper}bash ${mark}`).toBe('deny');
        expect(r.unreadable).toBe(mark);
        const other = judge(`${wrapper}sh -c '${body}'`, configWith(user));
        expect(other.decision, `${wrapper}sh ${mark}`).toBe('ask');
      }
    }
  });
});

describe('watch -x', () => {
  it.each([
    ['denies when the shell is in alwaysDeny', DENY_SH, 'deny'],
    ['asks without that config', PLAIN, 'ask'],
  ])('%s, and carries the mark of the -c body', (_name, config, decision) => {
    for (const [mark, body] of BODIES) {
      const r = judge(`watch -x sh -c '${body}'`, config);
      expect(r.decision, mark).toBe(decision);
      expect(r.unreadable).toBe(mark);
    }
  });
});

describe('watch without -x', () => {
  it.each([
    ['syntax', `watch '${BAD}'`],
    ['syntax', `watch "echo '"`],
    ['syntax', `watch -n 2 'ls "'`],
    ['too-deep', `watch '${DEEP}'`],
  ])('asks and marks %s when the joined string does not parse', (mark, cmd) => {
    const r = judge(cmd);
    expect(r.decision).toBe('ask');
    expect(r.unreadable).toBe(mark);
    expect(r.details.map(d => d.unreadable)).toEqual([mark]);
  });

  it('leaves a string that parses unmarked', () => {
    const r = judge(`watch 'echo "a"'`);
    expect(r.decision).toBe('allow');
    expect(r).not.toHaveProperty('unreadable');
  });
});

describe('unreadable shell -c body behind a runner that judges the shell itself', () => {
  describe.each(OPAQUE_RUNNERS)('%s', (_name, wrap) => {
    it('asks and marks the result and the detail', () => {
      for (const [mark, body] of BODIES) {
        const r = judge(wrap(`sh -c '${body}'`));
        expect(r.decision, mark).toBe('ask');
        expect(r.unreadable).toBe(mark);
        expect(r.details.map(d => d.unreadable)).toEqual([mark]);
      }
    });

    it('keeps a deny of the shell and adds the mark', () => {
      const r = judge(wrap(`sh -c '${DEEP}'`), DENY_SH);
      expect(r.decision).toBe('deny');
      expect(r.unreadable).toBe('too-deep');
    });

    it('keeps the ask for a readable body, also with a denied command in it, unmarked', () => {
      for (const body of ['ls', 'sudo ls']) {
        const r = judge(wrap(`sh -c '${body}'`));
        expect(r.decision, body).toBe('ask');
        expect(r, body).not.toHaveProperty('unreadable');
      }
    });

    it('asks when the shell is in alwaysAllow, without the reason of the allow', () => {
      const readable = judge(wrap(`bash -c 'ls'`), ALLOW_BASH);
      expect(readable.decision).toBe('allow');
      expect(readable).not.toHaveProperty('unreadable');
      const [allowed] = readable.details;

      for (const [mark, body] of BODIES) {
        const r = judge(wrap(`bash -c '${body}'`), ALLOW_BASH);
        expect(r.decision, mark).toBe('ask');
        expect(r.unreadable).toBe(mark);
        const [detail] = r.details;
        expect(detail.decision).toBe('ask');
        for (const shown of [r.reason, r.rawReason, detail.reason, detail.displayReason ?? detail.reason]) {
          expect(shown).not.toBe('');
          expect(shown).not.toBe(readable.reason);
          expect(shown).not.toContain(allowed.reason);
        }
      }
    });
  });
});

describe('mark of a nested evaluation on the detail of its runner', () => {
  it.each([
    ...WRAPPERS_WITH_DETAIL.map((w): [string, string, string] => [w, `${w} `, '']),
    ['uv run', 'uv run ', ''],
    ['find -exec', 'find . -exec ', ' \\;'],
    ['fd -x', 'fd -x ', ''],
  ])('carries too-deep of 12 nested env, but no mark for 2: %s', (_name, before, after) => {
    const deep = judge(`${before}${'env '.repeat(12)}ls${after}`);
    expect(deep.decision).toBe('ask');
    expect(deep.unreadable).toBe('too-deep');
    expect(deep.details.map(d => d.unreadable)).toEqual(['too-deep']);

    const shallow = judge(`${before}${'env '.repeat(2)}ls${after}`);
    expect(shallow.decision).toBe('allow');
    expect(shallow).not.toHaveProperty('unreadable');
  });
});

describe('a shell that is judged as one opaque command', () => {
  it.each([
    ['docker exec with a bundled flag', (body: string) => `docker exec box bash -lc '${body}'`],
    ['a system path', (body: string) => `/bin/bash -c '${body}'`],
    ['an unknown path behind timeout', (body: string) => `timeout 5 /opt/x/bash -c '${body}'`],
    ['an unknown path behind xargs', (body: string) => `xargs /opt/x/bash -c '${body}'`],
  ])('asks and marks an unreadable body, but not a readable one: %s', (_name, wrap) => {
    for (const config of [PLAIN, ALLOW_BASH]) {
      for (const [mark, body] of BODIES) {
        const r = judge(wrap(body), config);
        expect(r.decision, mark).toBe('ask');
        expect(r.unreadable).toBe(mark);
      }
      expect(judge(wrap('ls'), config)).not.toHaveProperty('unreadable');
    }
  });
});

describe('find with several -exec clauses', () => {
  const find = (...clauses: string[]) => `find . ${clauses.map(c => `-exec ${c} \\;`).join(' ')}`;
  const SYNTAX = `sh -c '${BAD}'`;
  const TOO_DEEP = `sh -c '${DEEP}'`;

  it.each([
    ['the first deny', find('ls', 'sudo ls', 'dd if=a'), 'deny', 'sudo', 'dd'],
    ['the first deny in the other order', find('dd if=a', 'sudo ls'), 'deny', 'dd', 'sudo'],
    ['a deny after an ask', find('frob-a', 'ls', 'sudo ls'), 'deny', 'sudo', 'frob-a'],
    ['the first ask', find('ls', 'frob-a', 'frob-b'), 'ask', 'frob-a', 'frob-b'],
    ['the first ask in the other order', find('frob-b', 'frob-a'), 'ask', 'frob-b', 'frob-a'],
  ])('reports %s', (_name, cmd, decision, named, hidden) => {
    const r = judge(cmd);
    expect(r.decision).toBe(decision);
    expect(r.reason).toContain(named);
    expect(r.reason).not.toContain(hidden);
    expect(r).not.toHaveProperty('unreadable');
  });

  it('allows when every clause is safe and readable', () => {
    const r = judge(find('ls', 'cat {}', 'ls -la'));
    expect(r.decision).toBe('allow');
    expect(r).not.toHaveProperty('unreadable');
  });

  it.each([
    ['only the first clause', find(SYNTAX, 'ls'), 'ask', 'syntax'],
    ['only the last clause', find('ls', 'cat {}', TOO_DEEP), 'ask', 'too-deep'],
    ['syntax before too-deep', find(SYNTAX, TOO_DEEP), 'ask', 'too-deep'],
    ['too-deep before syntax', find(TOO_DEEP, SYNTAX), 'ask', 'too-deep'],
    ['a clause after an ask', find('frob-a', SYNTAX), 'ask', 'syntax'],
    ['a clause after a deny', find('sudo ls', TOO_DEEP), 'deny', 'too-deep'],
    ['a clause before a deny', find(SYNTAX, 'sudo ls'), 'deny', 'syntax'],
  ])('carries the strongest mark: %s', (_name, cmd, decision, mark) => {
    const r = judge(cmd);
    expect(r.decision).toBe(decision);
    expect(r.unreadable).toBe(mark);
    expect(r.details.map(d => d.unreadable)).toEqual([mark]);
  });

  it('asks for a mark when every clause alone is an allow', () => {
    for (const cmd of [find(`bash -c '${DEEP}'`, 'ls'), find('ls', `bash -c '${DEEP}'`)]) {
      const r = judge(cmd, ALLOW_BASH);
      expect(r.decision).toBe('ask');
      expect(r.unreadable).toBe('too-deep');
    }
  });

  it.each([
    ['-delete', '-delete'],
    ['-ok', '-ok ls {} \\;'],
    ['-okdir', '-okdir ls {} \\;'],
  ])('carries the mark on the ask for %s, and none for readable clauses', (_name, action) => {
    for (const [clauses, mark] of [
      [[SYNTAX], 'syntax'],
      [['ls', TOO_DEEP], 'too-deep'],
      [[TOO_DEEP, SYNTAX], 'too-deep'],
    ] as const) {
      const r = judge(`${find(...clauses)} ${action}`);
      expect(r.decision).toBe('ask');
      expect(r.unreadable).toBe(mark);
      expect(r.details.map(d => d.unreadable)).toEqual([mark]);
    }
    const readable = judge(`${find('ls')} ${action}`);
    expect(readable.decision).toBe('ask');
    expect(readable).not.toHaveProperty('unreadable');
  });
});

describe('fd with several -x clauses', () => {
  it('carries the mark of a clause after a readable one', () => {
    const r = judge(`fd -x ls \\; -x sh -c '${DEEP}'`);
    expect(r.decision).toBe('ask');
    expect(r.unreadable).toBe('too-deep');
  });
});

describe('shellBodyMark', () => {
  const mark = (word: string, args: string[], config = PLAIN, depth = 0) =>
    shellBodyMark(makeCommand(word, args), config, depth);

  it.each(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', '/bin/sh', '/opt/x/bash', './tools/bash'])(
    'gives the mark of the -c body: %s', shell => {
      expect(mark(shell, ['-c', BAD])).toBe('syntax');
      expect(mark(shell, ['-c', `echo '`])).toBe('syntax');
      expect(mark(shell, ['-c', DEEP])).toBe('too-deep');
      expect(mark(shell, ['-lc', BAD])).toBe('syntax');
      expect(mark(shell, ['-c', 'ls'])).toBeUndefined();
    });

  it.each([
    ['-e', ['-e']],
    ['-o pipefail', ['-o', 'pipefail']],
  ])('finds the -c body after %s', (_name, before) => {
    // Sanity: the parser reads the same body behind these options.
    expect(judge(`bash ${before.join(' ')} -c '${BAD}'`).unreadable).toBe('syntax');
    expect(mark('bash', [...before, '-c', BAD])).toBe('syntax');
    expect(mark('bash', [...before, '-c', 'ls'])).toBeUndefined();
  });

  it.each(['python3', 'fish', 'rbash', 'bashful', 'shfmt', '/opt/bash/fish'])(
    'gives no mark for a command that is not one of the shells: %s', command => {
      expect(mark(command, ['-c', BAD])).toBeUndefined();
      expect(mark(command, ['-c', DEEP])).toBeUndefined();
    });

  it.each([
    ['no arguments', []],
    ['-c without a body', ['-c']],
    ['an empty body', ['-c', '']],
    ['a flag that is not -c', ['-l', BAD]],
    ['a script with its own -c argument', ['script.sh', '-c', BAD]],
    ['a denied but readable body', ['-c', 'sudo ls']],
  ])('gives no mark for a shell with %s', (_name, args) => {
    expect(mark('bash', args)).toBeUndefined();
  });

  it('gives the strongest mark of all commands in the body', () => {
    expect(mark('bash', ['-c', `ls; bash -c '${BAD}'; ls`])).toBe('syntax');
    expect(mark('bash', ['-c', `bash -c '${BAD}'; bash -c '${DEEP}'; ls`])).toBe('too-deep');
  });

  it('evaluates the body at the given depth', () => {
    expect(mark('bash', ['-c', 'ls'], PLAIN, 11)).toBe('too-deep');
    expect(mark('bash', ['-c', 'ls'], PLAIN, 10)).toBeUndefined();
  });

  it('evaluates the body with the given config', () => {
    // Only the config that trusts `box` makes the evaluation read the inner body.
    const body = `docker exec box bash -lc '${DEEP}'`;
    expect(mark('bash', ['-c', body])).toBe('too-deep');
    expect(mark('bash', ['-c', body], DEFAULT_CONFIG)).toBeUndefined();
  });
});
