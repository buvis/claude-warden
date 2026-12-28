import { describe, it, expect, vi } from 'vitest';
import { applyMark, evaluate, strongerMark } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';
import type { CommandEvalDetail, EvalResult, WardenConfig } from '../types';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

function eval_(cmd: string) {
  return evaluate(parseCommand(cmd), DEFAULT_CONFIG);
}

/** Evaluates with `alwaysAllow: ['bash']` in the user layer. */
function evalBashAllowed(cmd: string) {
  const config: WardenConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    layers: [{ alwaysAllow: ['bash'], alwaysDeny: [], rules: [] }, DEFAULT_CONFIG.layers[0]],
  };
  return evaluate(parseCommand(cmd), config);
}

/** Evaluates with the given alwaysAllow/alwaysDeny lists in the user layer, and optional global settings. */
function evalUser(
  cmd: string,
  user: { alwaysAllow?: string[]; alwaysDeny?: string[] },
  settings: Partial<WardenConfig> = {},
  cwd?: string,
) {
  const config: WardenConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    ...settings,
    layers: [{ alwaysAllow: [], alwaysDeny: [], rules: [], ...user }, DEFAULT_CONFIG.layers[0]],
  };
  return evaluate(parseCommand(cmd), config, 0, cwd);
}

function nestedIf(depth: number) {
  return `${'if true; then '.repeat(depth)}ls${'; fi'.repeat(depth)}`;
}

/** One group with `commands` commands that share `redirects` redirects. */
function sharedRedirects(commands: number, redirects: number) {
  return `sudo ls; { ${'a; '.repeat(commands)}} ${'>g '.repeat(redirects)}`;
}

// 2000 levels still fit into the larger stack of the test process.
const DEEP = nestedIf(10000);
const BAD_BODY = `bash -c 'echo "'`;

describe('strongerMark', () => {
  it('ranks too-deep over syntax over no mark, in any order', () => {
    expect(strongerMark('too-deep', 'syntax')).toBe('too-deep');
    expect(strongerMark('syntax', 'too-deep')).toBe('too-deep');
    expect(strongerMark(undefined, 'syntax', undefined)).toBe('syntax');
    expect(strongerMark('syntax', undefined, 'too-deep', 'syntax')).toBe('too-deep');
  });

  it('gives no mark when there is none', () => {
    expect(strongerMark()).toBeUndefined();
    expect(strongerMark(undefined, undefined)).toBeUndefined();
  });
});

describe('applyMark', () => {
  const detail: CommandEvalDetail = {
    command: 'foo', args: ['x'], decision: 'allow', reason: 'fine',
    displayReason: 'shown', fromProjectConfig: true,
  };
  const result: EvalResult = {
    decision: 'allow', reason: 'fine', rawReason: 'raw fine', details: [detail], fromProjectConfig: true,
  };

  it('returns the same object when there is no mark at all', () => {
    expect(applyMark(result, undefined)).toBe(result);
    expect(applyMark(detail, undefined)).toBe(detail);
  });

  it.each([
    ['too-deep', 'nested too deep to check'],
    ['syntax', 'unparseable command'],
  ] as const)('turns an allow marked %s into an ask with a fixed reason', (mark, reason) => {
    const before = structuredClone(result);
    expect(applyMark(result, mark)).toEqual({
      decision: 'ask', reason, rawReason: reason, details: [detail], unreadable: mark,
    });
    expect(result).toEqual(before);

    const marked = applyMark(detail, mark);
    expect(marked).toEqual({ command: 'foo', args: ['x'], decision: 'ask', reason, unreadable: mark });
    expect(marked).not.toHaveProperty('rawReason');
    expect(detail).toMatchObject({ decision: 'allow', reason: 'fine', displayReason: 'shown' });
    expect(detail).not.toHaveProperty('unreadable');
  });

  it.each(['deny', 'ask'] as const)('keeps the decision and the reasons of a marked %s', (decision) => {
    const input: EvalResult = { decision, reason: `why ${decision}`, rawReason: `raw ${decision}`, details: [] };
    const marked = applyMark(input, 'too-deep');
    expect(marked).toEqual({ ...input, unreadable: 'too-deep' });
    expect(input).not.toHaveProperty('unreadable');
  });

  it.each(['deny', 'ask'] as const)('keeps the project and display fields of a marked %s', (decision) => {
    const project: EvalResult = { ...result, decision };
    expect(applyMark(project, 'syntax')).toEqual({ ...project, unreadable: 'syntax' });
    expect(project).not.toHaveProperty('unreadable');

    const shown: CommandEvalDetail = { ...detail, decision };
    expect(applyMark(shown, 'syntax')).toEqual({ ...shown, unreadable: 'syntax' });
    expect(shown).not.toHaveProperty('unreadable');
  });

  it('keeps the stronger of the mark on the result and the given mark', () => {
    expect(applyMark({ ...result, unreadable: 'syntax' }, 'too-deep').unreadable).toBe('too-deep');
    expect(applyMark({ ...result, unreadable: 'too-deep' }, 'syntax').unreadable).toBe('too-deep');
    expect(applyMark({ ...result, unreadable: 'syntax' }, undefined)).toMatchObject({
      decision: 'ask', reason: 'unparseable command', unreadable: 'syntax',
    });
  });
});

describe('unreadable commands', () => {
  it.each([
    ['as the whole command', DEEP],
    ['in bash -c', `bash -c '${DEEP}'`],
    ['in bash -c in bash -c', `bash -c 'bash -c "${DEEP}"'`],
    ['in bash -c in a substitution', `echo $(bash -c '${DEEP}')`],
    ['in bash -c behind a wrapper', `timeout 5 bash -c '${DEEP}'`],
    ['in bash -c behind env', `env bash -c '${DEEP}'`],
  ])('asks and marks too-deep: nested ifs %s', (_name, cmd) => {
    const r = eval_(cmd);
    expect(r.decision).toBe('ask');
    expect(r.unreadable).toBe('too-deep');
  });

  it('marks 12 nested env too-deep, but not 2', () => {
    const deep = eval_(`${'env '.repeat(12)}ls`);
    expect(deep.decision).toBe('ask');
    expect(deep.unreadable).toBe('too-deep');

    const shallow = eval_(`${'env '.repeat(2)}ls`);
    expect(shallow.decision).toBe('allow');
    expect(shallow).not.toHaveProperty('unreadable');
  });

  it('marks an evaluation past the depth limit too-deep, but not one within it', () => {
    const past = evaluate(parseCommand('echo hello'), DEFAULT_CONFIG, 11);
    expect(past.decision).toBe('ask');
    expect(past.reason).toContain('too many nested commands');
    expect(past.unreadable).toBe('too-deep');

    const within = evaluate(parseCommand('echo hello'), DEFAULT_CONFIG, 5);
    expect(within.decision).toBe('allow');
    expect(within).not.toHaveProperty('unreadable');
  });

  it.each([
    ['too-deep', DEEP],
    ['syntax', 'echo "'],
  ])('asks with "unparseable command" when the whole command fails to parse: %s', (mark, cmd) => {
    const r = eval_(cmd);
    expect(r.decision).toBe('ask');
    expect(r.reason).toContain('unparseable command');
    expect(r.unreadable).toBe(mark);
  });

  it.each([
    ['a -c body', BAD_BODY],
    ['a -c body in a substitution', `echo $(${BAD_BODY})`],
    ['a -c body behind a wrapper', `timeout 5 ${BAD_BODY}`],
    ['a -c body behind env', `env ${BAD_BODY}`],
    ['a node the parser cannot extract', 'echo $(( $(ls) ))'],
    ['a substitution in an arithmetic command', '(( $(ls) ))'],
    ['a substitution in an arithmetic for', 'for (( i=0; i<$(ls); i++ )); do ls; done'],
  ])('asks and marks syntax: %s', (_name, cmd) => {
    const r = eval_(cmd);
    expect(r.decision).toBe('ask');
    expect(r.unreadable).toBe('syntax');
  });

  it.each([
    ['syntax first', `${BAD_BODY}; bash -c '${DEEP}'`],
    ['too-deep first', `bash -c '${DEEP}'; ${BAD_BODY}`],
    ['too-deep in a substitution', `echo $(bash -c '${DEEP}'); ${BAD_BODY}`],
    ['syntax in a substitution', `echo $(${BAD_BODY}); bash -c '${DEEP}'`],
    ['both in substitutions', `echo $(${BAD_BODY}) $(bash -c '${DEEP}')`],
  ])('reports too-deep when both marks occur: %s', (_name, cmd) => {
    expect(eval_(cmd).unreadable).toBe('too-deep');
  });

  it.each([
    ['ls -la'],
    [`bash -c 'ls'`],
    ['echo $(date)'],
    ['timeout 5 ls'],
    [nestedIf(3)],
    [''],
  ])('leaves a readable command unmarked: %s', (cmd) => {
    expect(eval_(cmd)).not.toHaveProperty('unreadable');
  });
});

describe('unreadable commands and alwaysAllow bash', () => {
  it('asks for a body that is nested too deep', () => {
    const r = evalBashAllowed(`bash -c '${DEEP}'`);
    expect(r.decision).toBe('ask');
    expect(r.unreadable).toBe('too-deep');
    expect(r.reason).toBe('nested too deep to check');
    expect(r.rawReason).toBe('nested too deep to check');
  });

  it('asks for a body that does not parse', () => {
    const r = evalBashAllowed(BAD_BODY);
    expect(r.decision).toBe('ask');
    expect(r.unreadable).toBe('syntax');
  });

  it('asks for a body that copies more than 16384 redirects', () => {
    const body = sharedRedirects(129, 128);
    // Sanity: the parser refuses this body, and accepts one at the limit.
    expect(parseCommand(body).tooDeep).toBe(true);
    expect(parseCommand(sharedRedirects(128, 128)).tooDeep).toBeFalsy();

    const r = evalBashAllowed(`bash -c "${body}"`);
    expect(r.decision).toBe('ask');
    expect(r.unreadable).toBe('too-deep');
    expect(r.reason).toBe('nested too deep to check');
    expect(r.rawReason).toBe('nested too deep to check');
  });

  it('still allows a readable body, unmarked', () => {
    const r = evalBashAllowed(`bash -c 'ls'`);
    expect(r.decision).toBe('allow');
    expect(r).not.toHaveProperty('unreadable');
  });
});

describe('unreadable commands and deny', () => {
  it.each([
    ['too-deep', `sudo ls; bash -c '${DEEP}'`],
    ['syntax', `${BAD_BODY}; sudo ls`],
  ])('a deny stays a deny with its reason and carries the mark %s', (mark, cmd) => {
    const plain = eval_('sudo ls');
    expect(plain.decision).toBe('deny');
    expect(plain).not.toHaveProperty('unreadable');

    const r = eval_(cmd);
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe(plain.reason);
    expect(r.unreadable).toBe(mark);
  });

  it('a deny in a substitution carries the mark of a later command', () => {
    const plain = eval_('echo $(sudo ls)');
    expect(plain.decision).toBe('deny');
    expect(plain).not.toHaveProperty('unreadable');

    const r = eval_(`echo $(sudo ls); ${BAD_BODY}`);
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe(plain.reason);
    expect(r.unreadable).toBe('syntax');
  });

  it('a write-scope fence deny carries the mark', () => {
    // Outside /tmp, which the fence allows (see write-scope.test.ts).
    const realTmp = realpathSync('/tmp');
    const parent = `${realpathSync(tmpdir())}/`.startsWith(`${realTmp}/`) ? '/var/tmp' : tmpdir();
    const base = realpathSync(mkdtempSync(join(parent, 'warden-unreadable-')));
    const [repo, tmp, home, outside] = ['repo', 'tmproot', 'home', 'other-repo'].map(d => join(base, d));
    try {
      for (const dir of [join(repo, 'docs', 'dev', 'project-management', 'autopilot'), tmp, home, outside]) {
        mkdirSync(dir, { recursive: true });
      }
      vi.stubEnv('HOME', home);
      vi.stubEnv('TMPDIR', tmp);
      vi.stubEnv('CLAUDE_UNATTENDED', '1');
      vi.stubEnv('_AUTOPILOT_WRITE_SCOPE', '');
      vi.stubEnv('_AUTOPILOT_WRITE_SCOPE_EXTRA', '');
      vi.stubEnv('WARDEN_YOLO', '');
      const judge = (cmd: string) => evaluate(parseCommand(cmd), DEFAULT_CONFIG, 0, repo);
      const target = join(outside, 'x');

      for (const [cmd, mark] of [
        [`bash -c '${DEEP}'`, 'too-deep'],
        [`timeout 5 bash -c '${DEEP}'`, 'too-deep'],
        [`timeout 5 ${BAD_BODY}`, 'syntax'],
        [`echo $(${BAD_BODY})`, 'syntax'],
      ]) {
        const label = cmd.slice(0, 30);
        const denied = judge(`${cmd}; echo hi > ${target}`);
        expect(denied.decision, label).toBe('deny');
        expect(denied.reason, label).toContain('BLOCKED: autopilot write-scope fence:');
        expect(denied.unreadable, label).toBe(mark);
        const inScope = judge(`${cmd}; echo hi > in-scope.txt`);
        expect(inScope.decision, label).toBe('ask');
        expect(inScope.unreadable, label).toBe(mark);
      }

      const readable = judge(`timeout 5 bash -c 'ls'; echo hi > ${target}`);
      expect(readable.decision).toBe('deny');
      expect(readable).not.toHaveProperty('unreadable');
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('an early answer for a wrapper around an unreadable or denied command', () => {
  const STARTUP = 'writes to a shell startup/auth file';
  const NESTED = 'nested too deep to check';
  const UNPARSED = 'unparseable command';
  const POLICY = 'blocked by policy';
  const DEEP_BODY = `bash -c '${DEEP}'`;
  const BAD_SH = `sh -c 'echo "'`;
  const DEEP_SH = `sh -c '${DEEP}'`;
  const allowTimeout = { alwaysAllow: ['timeout'] };
  const denySh = { alwaysDeny: ['sh'] };

  it.each([
    ['too-deep, startup file write', {}, `timeout 5 ${DEEP_BODY} >> ~/.bashrc`, 'ask', 'too-deep', STARTUP],
    ['syntax, startup file write', {}, `xargs ${BAD_SH} >> ~/.bashrc`, 'ask', 'syntax', STARTUP],
    ['too-deep, allowed wrapper', allowTimeout, `timeout 5 ${DEEP_BODY}`, 'ask', 'too-deep', NESTED],
    ['too-deep, two wrappers', allowTimeout, `timeout 5 nohup ${DEEP_BODY}`, 'ask', 'too-deep', NESTED],
    ['syntax, allowed wrapper', allowTimeout, `timeout 5 ${BAD_BODY}`, 'ask', 'syntax', UNPARSED],
    ['too-deep, relative-path binary', {}, `./fd -x ${DEEP_BODY}`, 'ask', 'too-deep', NESTED],
    ['syntax, relative-path binary', {}, `./fd -x ${BAD_BODY}`, 'ask', 'syntax', UNPARSED],
    ['too-deep, chain-resolved binary', {}, `T=fd; $T -x ${DEEP_BODY}`, 'ask', 'too-deep', NESTED],
    ['denied shell, startup file write', denySh, `xargs ${BAD_SH} >> ~/.bashrc`, 'deny', 'syntax', POLICY],
    ['denied shell, allowed wrapper', { ...allowTimeout, ...denySh }, `timeout 5 ${BAD_SH}`, 'deny', 'syntax', POLICY],
    ['denied shell too-deep, startup file write', denySh, `xargs ${DEEP_SH} >> ~/.bashrc`, 'deny', 'too-deep', POLICY],
    ['denied shell too-deep, allowed wrapper', { ...allowTimeout, ...denySh }, `timeout 5 ${DEEP_SH}`, 'deny', 'too-deep', POLICY],
    ['too-deep, 12 allowed wrappers', allowTimeout, `${'timeout 5 '.repeat(12)}ls`, 'ask', 'too-deep', NESTED],
    ['too-deep, allowed wrapper in a wrapper', allowTimeout, `nohup timeout 5 ${DEEP_BODY}`, 'ask', 'too-deep', NESTED],
    ['too-deep, allowed wrapper in a substitution', allowTimeout, `echo $(timeout 5 ${DEEP_BODY})`, 'ask', 'too-deep', NESTED],
  ])('keeps the mark and the stricter decision: %s', (_name, user, cmd, decision, mark, reason) => {
    const r = evalUser(cmd, user);
    expect(r.decision).toBe(decision);
    expect(r.unreadable).toBe(mark);
    expect(r.reason).toContain(reason);
  });

  it('a readable inner deny beats the ask for a startup file write, with its own reason', () => {
    const inner = eval_('timeout 5 sudo ls');
    expect(inner.decision).toBe('deny');

    const r = eval_('timeout 5 sudo ls >> ~/.bashrc');
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain(inner.reason);
    expect(r).not.toHaveProperty('unreadable');
  });

  it.each([
    ['too-deep', `timeout 5 ${DEEP_BODY}`, 'too-deep'],
    ['syntax', `timeout 5 ${BAD_BODY}`, 'syntax'],
    ['a readable denied command', 'timeout 5 sudo ls', undefined],
  ])('an outer deny keeps its own reason and carries the inner mark: %s', (_name, cmd, mark) => {
    const plain = evalUser('timeout 5 ls', { alwaysDeny: ['timeout'] });
    expect(plain.decision).toBe('deny');
    expect(plain).not.toHaveProperty('unreadable');

    const r = evalUser(cmd, { alwaysDeny: ['timeout'] });
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain(plain.reason);
    expect(r.unreadable).toBe(mark);
  });

  it.each([
    ['timeout 5 ls', allowTimeout],
    ['timeout 5 sudo ls', allowTimeout],
    ['timeout', allowTimeout],
    ['timeout 5 timeout 5 ls', allowTimeout],
    ['./timeout 5 ls', {}],
  ])('keeps an early allow for a readable or absent inner command: %s', (cmd, user) => {
    const r = evalUser(cmd, user);
    expect(r.decision).toBe('allow');
    expect(r).not.toHaveProperty('unreadable');
  });

  it.each([
    ['timeout 5 bash -c "ls" >> ~/.bashrc'],
    ['echo x >> ~/.bashrc'],
  ])('keeps the ask for a startup file write by a readable or absent inner command: %s', (cmd) => {
    const r = eval_(cmd);
    expect(r.decision).toBe('ask');
    expect(r.reason).toContain(STARTUP);
    expect(r).not.toHaveProperty('unreadable');
  });

  it('asks for a too-deep body in an allowed wrapper when the default decision is deny', () => {
    const settings: Partial<WardenConfig> = { defaultDecision: 'deny' };
    const plain = evalUser('timeout 5 ls', allowTimeout, settings);
    expect(plain.decision).toBe('allow');
    expect(plain).not.toHaveProperty('unreadable');

    const r = evalUser(`timeout 5 ${DEEP_BODY}`, allowTimeout, settings);
    expect(r.decision).toBe('ask');
    expect(r.reason).toContain(NESTED);
    expect(r.unreadable).toBe('too-deep');
  });

  describe('around a command on a trusted ssh host', () => {
    const settings: Partial<WardenConfig> = { trustedRemotes: [{ context: 'ssh', name: 'box' }] };

    it('a denied remote command beats the ask for a startup file write, with its own reason', () => {
      const inner = evalUser('ssh box sudo ls', {}, settings);
      expect(inner.decision).toBe('deny');

      const r = evalUser('ssh box sudo ls >> ~/.bashrc', {}, settings);
      expect(r.decision).toBe('deny');
      expect(r.reason).toContain(inner.reason);
      expect(r).not.toHaveProperty('unreadable');
    });

    it.each([
      ['too-deep', `ssh box ${DEEP_BODY}`, NESTED],
      ['syntax', `ssh box ${BAD_BODY}`, UNPARSED],
    ])('asks for an unreadable remote command behind an allowed ssh: %s', (mark, cmd, reason) => {
      expect(evalUser('ssh box ls', { alwaysAllow: ['ssh'] }, settings).decision).toBe('allow');

      expect(evalUser(cmd, {}, settings).unreadable).toBe(mark);

      const r = evalUser(cmd, { alwaysAllow: ['ssh'] }, settings);
      expect(r.decision).toBe('ask');
      expect(r.reason).toContain(reason);
      expect(r.unreadable).toBe(mark);
    });
  });

  it('an inner deny that depends on cwd beats the ask for a startup file write', () => {
    const reason = 'no copies here';
    const settings: Partial<WardenConfig> = {
      targetPolicies: [{ type: 'path', path: '/some/dir', decision: 'deny', reason, commands: ['cp'], recursive: true }],
    };
    const cmd = 'timeout 5 cp a ./x >> ~/.bashrc';
    const elsewhere = evalUser(cmd, {}, settings, '/elsewhere');
    expect(elsewhere.decision).toBe('ask');
    expect(elsewhere.reason).toContain(STARTUP);

    const r = evalUser(cmd, {}, settings, '/some/dir');
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain(reason);
    expect(r).not.toHaveProperty('unreadable');
  });

  it.each([
    ['allow', 'ask', NESTED],
    ['deny', 'deny', 'my own reason'],
  ] as const)('a target policy %s for a wrapper around a too-deep body gives a marked %s', (policy, decision, reason) => {
    const settings: Partial<WardenConfig> = {
      targetPolicies: [
        { type: 'path', path: '/some/dir', decision: policy, reason: 'my own reason', commands: ['timeout'], recursive: true },
      ],
    };
    const plain = evalUser('timeout 5 ls /some/dir/x', {}, settings, '/elsewhere');
    expect(plain.decision).toBe(policy);
    // The top-level reason of an allow is generic, so the detail shows that the policy answered.
    expect(plain.details[0].reason).toContain('my own reason');
    expect(plain).not.toHaveProperty('unreadable');

    const r = evalUser(`timeout 5 ${DEEP_BODY} /some/dir/x`, {}, settings, '/elsewhere');
    expect(r.decision).toBe(decision);
    expect(r.reason).toContain(reason);
    expect(r.unreadable).toBe('too-deep');
  });

  describe('behind a target policy ask', () => {
    const OWN = 'my own reason';
    const config: WardenConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      targetPolicies: [
        { type: 'path', path: '/some/dir', decision: 'ask', reason: OWN, commands: ['timeout'], recursive: true },
      ],
    };
    const judge = (cmd: string, cwd = '/elsewhere') => evaluate(parseCommand(cmd), config, 0, cwd);

    it('gives the policy reason for a readable command, only under the policy path', () => {
      const r = judge('timeout 5 ls /some/dir/x');
      expect(r.decision).toBe('ask');
      expect(r.reason).toContain(OWN);
      expect(r).not.toHaveProperty('unreadable');

      expect(judge('timeout 5 ls /some/dir-other/x').decision).toBe('allow');
    });

    it.each([
      ['too-deep', 'absolute path', `timeout 5 ${DEEP_BODY} /some/dir/x`, '/elsewhere'],
      ['syntax', 'absolute path', `timeout 5 ${BAD_BODY} /some/dir/x`, '/elsewhere'],
      ['syntax', 'path relative to cwd', `timeout 5 ${BAD_BODY} ./x`, '/some/dir'],
    ])('keeps the ask and the policy reason and carries the mark %s: %s', (mark, _name, cmd, cwd) => {
      const r = judge(cmd, cwd);
      expect(r.decision).toBe('ask');
      expect(r.reason).toContain(OWN);
      expect(r.unreadable).toBe(mark);
    });

    it('an inner deny beats the policy ask, with its own reason', () => {
      const inner = judge('timeout 5 sudo ls');
      expect(inner.decision).toBe('deny');

      const r = judge('timeout 5 sudo ls /some/dir/x');
      expect(r.decision).toBe('deny');
      expect(r.reason).toContain(inner.reason);
      expect(r.reason).not.toContain(OWN);
      expect(r).not.toHaveProperty('unreadable');
    });
  });
});

describe('parseCommand on an unreadable shell -c body', () => {
  const bodyMarks = (cmd: string) =>
    (parseCommand(cmd).incompleteNodeTypes ?? []).filter(t => t === 'shell -c body');

  it.each([
    ['one body', BAD_BODY],
    ['another shell', `sh -c 'ls "'`],
    ...['zsh', 'dash', 'ksh', 'mksh', 'ash'].map(shell => [shell, `${shell} -c 'echo "'`]),
    ['two bodies', `${BAD_BODY}; sh -c 'ls "'`],
  ])('is incomplete and names the body once when it does not parse: %s', (_name, cmd) => {
    const parsed = parseCommand(cmd);
    expect(parsed.parseError).toBe(false);
    expect(parsed.incomplete).toBe(true);
    expect(parsed.tooDeep).toBeFalsy();
    expect(bodyMarks(cmd)).toEqual(['shell -c body']);
  });

  it('sets tooDeep, not the syntax marker, when the body is too deep', () => {
    const cmd = `bash -c '${DEEP}'`;
    expect(parseCommand(cmd).tooDeep).toBe(true);
    expect(bodyMarks(cmd)).toEqual([]);
  });

  it('is complete when the body parses', () => {
    const parsed = parseCommand(`bash -c 'echo "a"'`);
    expect(parsed.incomplete).toBeFalsy();
    expect(parsed.tooDeep).toBeFalsy();
    expect(bodyMarks(`bash -c 'echo "a"'`)).toEqual([]);
  });
});
