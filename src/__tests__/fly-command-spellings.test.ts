import { describe, it, expect } from 'vitest';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';
import type { ConfigLayer, TrustedTarget, WardenConfig } from '../types';

const S = '"sudo ls"';
const BOX = 'fly ssh console -a box';
// --app is left out: its value is the app name
const LONG_VALUE_FLAGS = [
  '--access-token',
  '--address',
  '--config',
  '--container',
  '--group',
  '--machine',
  '--org',
  '--process-group',
  '--region',
  '--user',
];

function flyConfig(target: Partial<TrustedTarget> = {}): WardenConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    trustedRemotes: [{ context: 'fly', name: 'box', ...target }],
  };
}

function judge(command: string, target: Partial<TrustedTarget> = {}) {
  return evaluate(parseCommand(command), flyConfig(target));
}

function expectReadable(command: string, decision: 'allow' | 'deny') {
  const r = judge(command);
  expect(r.decision, command).toBe(decision);
  expect(r.unreadable, command).toBeUndefined();
}

describe('fly ssh console judges every spelling of the command flag on a trusted app', () => {
  describe('denies a forbidden command', () => {
    it.each([
      // attached, equals and grouped spellings
      `${BOX} --command=${S}`,
      `${BOX} -C${S}`,
      `${BOX} -C=${S}`,
      `${BOX} -sC${S}`,
      `${BOX} -sC ${S}`,
      `${BOX} -s=t -C${S}`,
      // a second forbidden command, so the string itself must be judged
      `${BOX} --command="shutdown now"`,
      `${BOX} -C"shutdown now"`,
      // the value is a whole shell line, not a list of words
      `${BOX} --command="ls && sudo ls"`,
      // the last command flag wins
      `${BOX} -C ls --command=${S}`,
      `${BOX} -Cls -C${S}`,
      `${BOX} --command=ls --command=${S}`,
      // the C in -gCls is part of the value of -g
      `${BOX} -C${S} -gCls`,
      // boolean flags take no value, alone or in a group
      `${BOX} --pty --command=${S}`,
      `${BOX} --select --command=${S}`,
      `${BOX} -ssC${S}`,
      `${BOX} -qC${S}`,
      // the -- is the value of -g, so it does not end the flags
      `${BOX} -C ls -g -- --command=${S}`,
      `${BOX} -C ls -g -- -C${S}`,
      `${BOX} -C ls -g -- -C ${S}`,
      `${BOX} -C ls -sg -- --command ${S}`,
      // the -u is the value of -g, so it does not take the command flag
      `${BOX} -g -u -C ${S}`,
      `${BOX} -g -u --command ${S}`,
      // the flag stands before the subcommand
      `fly --command=${S} ssh console -a box`,
      `fly --command ${S} ssh console -a box`,
      `fly ssh --command ${S} console -a box`,
      `fly ssh -C${S} console -a box`,
      // regression guards: the spaced spelling is judged, also when a later flag wins
      `${BOX} -C ${S} --command=ls`,
      `${BOX} -C ${S} -Cls`,
      `${BOX} -C ${S} -sC`,
      `${BOX} -C ${S} -sg -Cls`,
      `${BOX} -g -C ${S}`,
      `${BOX} -sg -C ${S}`,
      `${BOX} -s=t -C ${S}`,
      `${BOX} -aother -C ${S}`,
    ])('denies %s', (command) => {
      expectReadable(command, 'deny');
    });

    it.each(LONG_VALUE_FLAGS)('reads the argument after %s as its value, not as a flag', (flag) => {
      expectReadable(`${BOX} ${flag} -u -C ${S}`, 'deny');
    });

    it.each(LONG_VALUE_FLAGS)('reads the command flag after %s=x', (flag) => {
      expectReadable(`${BOX} ${flag}=x --command=${S}`, 'deny');
    });

    // -a is left out: its value is the app name
    it.each(['-A', '-c', '-g', '-o', '-r', '-t', '-u'])(
      'reads the -- after %s as its value, not as the end of the flags',
      (flag) => {
        expectReadable(`${BOX} -C ls ${flag} -- --command=${S}`, 'deny');
      },
    );
  });

  describe('allows a safe command or no command', () => {
    it.each([
      // flyctl runs the last command
      `${BOX} -C ${S} -C ls`,
      `${BOX} --command=${S} -C ls`,
      `${BOX} -C${S} -Cls`,
      `${BOX} -C'echo "' -C ls`,
      `fly --command ${S} ssh console -a box -C ls`,
      // the value of -u is a user name, not a command
      `${BOX} -u -C${S}`,
      `${BOX} -u -Cmy-tool -C ls`,
      // every spelling of a safe or empty command
      `${BOX} -Cls`,
      `${BOX} -C=ls`,
      `${BOX} --command=ls`,
      `${BOX} -sC ls`,
      `${BOX} --command=`,
      // no command flag, or other flags beside it
      BOX,
      `${BOX} -s`,
      `${BOX} -s=false -C ls`,
      `${BOX} -gCache -C ls`,
      // a real -- ends the flags
      `${BOX} -- git -C /repo status`,
      `${BOX} -- git -C/repo status`,
      `${BOX} -C ls -u -g -- git -C ${S} status`,
      // kept as today on purpose
      `fly -C ${S} ssh console -a box`,
      `fly ssh -C ${S} console -a box`,
    ])('allows %s', (command) => {
      expectReadable(command, 'allow');
    });
  });

  describe('asks about a command that it cannot allow', () => {
    it.each([
      `${BOX} -C my-tool`,
      `${BOX} -Cmy-tool`,
      // a later command flag counts also when it only asks
      `${BOX} -C ls --command=my-tool`,
      // pflag reads the value "="
      `${BOX} -C=`,
      'fly ssh console -abox -C ls',
      `fly ssh console -abox -C${S}`,
    ])('asks for %s', (command) => {
      expect(judge(command).decision, command).toBe('ask');
    });
  });

  describe('keeps the unreadable mark of a command string', () => {
    it.each([
      [`${BOX} -C'echo "'`, 'ask'],
      [`${BOX} --command='echo "'`, 'ask'],
      [`${BOX} -C ls --command='echo "'`, 'ask'],
      [`${BOX} -C 'echo "' --command=${S}`, 'deny'],
    ])('marks %s and gives %s', (command, decision) => {
      const r = judge(command);
      expect(r.decision, command).toBe(decision);
      expect(r.unreadable, command).toBe('syntax');
    });
  });

  describe('applies the settings of the app', () => {
    it.each([`${BOX} --command=${S}`, `${BOX} -C${S}`])(
      'allows %s on an allowAll app',
      (command) => {
        expect(judge(command, { allowAll: true }).decision, command).toBe('allow');
      },
    );

    it.each([
      `fly ssh console -a other --command=${S}`,
      'fly ssh console -a other --command=ls',
    ])('asks for %s because the app is not trusted', (command) => {
      expect(judge(command).decision, command).toBe('ask');
    });

    it('allows an attached -Cunknowncmd that the app override allows', () => {
      const command = `${BOX} -Cunknowncmd`;
      const overrides = { alwaysAllow: ['unknowncmd'], alwaysDeny: [], rules: [] };
      expect(judge(command, { overrides }).decision, command).toBe('allow');
    });

    it('asks for an attached -Cunknowncmd without the override', () => {
      const command = `${BOX} -Cunknowncmd`;
      expect(judge(command).decision, command).toBe('ask');
    });
  });
});

describe('nested fly ssh console commands cost the same work at each level', () => {
  // one double-quoted shell word that reads back as s
  const quote = (s: string) => `"${s.replace(/[\\"$`]/g, '\\$&')}"`;
  const plain = (inner: string) => `${BOX} -C ${quote(inner)}`;
  // the two readers of this argv get different command strings, both with inner
  const withG = (inner: string) => `${BOX} -g -C ${quote(`--command=ls; ${inner}`)}`;
  const SHAPES = {
    plain: [plain],
    g: [withG],
    alternating: [plain, withG],
  };
  const OVERRIDES: ConfigLayer = { alwaysAllow: [], alwaysDeny: [], rules: [] };
  const CASES = (Object.keys(SHAPES) as (keyof typeof SHAPES)[]).flatMap((shape) => [
    { shape, app: 'without overrides', target: {} },
    { shape, app: 'with overrides', target: { overrides: OVERRIDES } },
  ]);

  function nest(shape: keyof typeof SHAPES, levels: number, core = 'sudo ls') {
    const wraps = SHAPES[shape];
    let command = core;
    for (let i = 0; i < levels; i++) command = wraps[i % wraps.length](command);
    return command;
  }

  // every read of the deny list of the first layer is one unit of work
  function countingConfig(target: Partial<TrustedTarget> = {}) {
    const deny = ['sudo'];
    let reads = 0;
    const config = flyConfig(target);
    config.layers.unshift({
      alwaysAllow: [],
      get alwaysDeny() {
        reads++;
        return deny;
      },
      rules: [],
    });
    const run = (command: string) => {
      const before = reads;
      const result = evaluate(parseCommand(command), config);
      return { result, count: reads - before };
    };
    return { deny, run };
  }

  it.each(CASES)(
    'grows the work linearly for the $shape shape $app',
    ({ shape, target }) => {
      const [two, eight] = [2, 8].map((levels) => {
        const { result, count } = countingConfig(target).run(nest(shape, levels));
        expect(result.decision, `${levels} levels`).toBe('deny');
        expect(result.unreadable, `${levels} levels`).toBeUndefined();
        expect(count, `${levels} levels`).toBeGreaterThan(0);
        return count;
      });
      expect(eight, `2 levels: ${two}, 8 levels: ${eight}`).toBeLessThanOrEqual(5 * two);
    },
  );

  it.each([1, 2, 4, 8])('judges each equal command string once at %i levels', (levels) => {
    const { result, count } = countingConfig().run(nest('plain', levels));
    expect(result.decision).toBe('deny');
    expect(count).toBe(levels + 1);
  });

  it.each(CASES)(
    'does the same work again on a second evaluation of the $shape shape $app',
    ({ shape, target }) => {
      const { run } = countingConfig(target);
      const first = run(nest(shape, 3));
      const second = run(nest(shape, 3));
      expect(first.result.decision).toBe('deny');
      expect(second.result.decision).toBe('deny');
      expect(first.count).toBeGreaterThan(0);
      expect(second.count).toBe(first.count);
    },
  );

  it.each(CASES)(
    'follows a changed deny list for the $shape shape $app',
    ({ shape, target }) => {
      const { deny, run } = countingConfig(target);
      const command = nest(shape, 3, 'my-tool');
      expect(run(command).result.decision).toBe('ask');
      deny.push('my-tool');
      expect(run(command).result.decision).toBe('deny');
      deny.pop();
      expect(run(command).result.decision).toBe('ask');
    },
  );
});

describe('a fly command string that sets PATH', () => {
  it('asks for a lone kill -0 1 after the PATH assignment', () => {
    const command = `${BOX} -C "PATH=/tmp/evil; kill -0 1"`;
    expect(judge(command).decision, command).toBe('ask');
  });

  it('allows kill -0 1 without the PATH assignment', () => {
    expectReadable(`${BOX} -C "kill -0 1"`, 'allow');
  });

  it.each(['PATH=/x; ls', 'PATH=/x; echo $(ls)'])(
    'is not more lenient than the local decision for %s',
    (line) => {
      const rank = { allow: 0, ask: 1, deny: 2 };
      const local = evaluate(parseCommand(line), flyConfig()).decision;
      const remote = judge(`${BOX} -C '${line}'`).decision;
      expect(rank[remote], `remote ${remote}, local ${local}`).toBeGreaterThanOrEqual(rank[local]);
    },
  );
});
