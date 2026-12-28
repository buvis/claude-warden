import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import { formatSystemMessage, generateAllowAdvice } from '../suggest';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';
import type { CommandEvalDetail } from '../types';

function denied(
  command: string,
  matchedRule: string,
  matchedLayer?: CommandEvalDetail['matchedLayer'],
): CommandEvalDetail {
  return { command, args: [], decision: 'deny', reason: 'blocked by policy', matchedRule, matchedLayer };
}

const userLine = (cmd: string) =>
  `"${cmd}" is blocked by your own alwaysDeny in ~/.claude/warden.yaml. Remove that entry to allow it.`;
const shortLine = (cmd: string) =>
  `A rule in .claude/warden.yaml of this project stops "${cmd}". Change it there.`;
const projectLine = (cmd: string) =>
  `${shortLine(cmd).slice(0, -1)}, or add ${cmd} to alwaysAllow of a trustedProjects entry in ~/.claude/warden.yaml.`;

const PREAMBLE = /^To allow .*, add to ~\/\.claude\/warden\.yaml:$/m;

describe('formatSystemMessage deny preamble', () => {
  it.each(['git', 'rules:sync', 'alwaysAllow:x'])(
    'prints only the message line for user-blocked command %s',
    (cmd) => {
      const { systemMessage } = formatSystemMessage('deny', cmd, [denied(cmd, 'alwaysDeny', 'user')]);
      expect(systemMessage).toBe(userLine(cmd));
    },
  );

  it.each(['make', 'rules:sync', 'alwaysAllow:x'])(
    'prints only the message line for project-blocked command %s',
    (cmd) => {
      const { systemMessage } = formatSystemMessage('deny', cmd, [denied(cmd, 'alwaysDeny', 'project')]);
      expect(systemMessage).toBe(projectLine(cmd));
    },
  );

  it('joins several own-policy message lines with newlines and no preamble', () => {
    const { systemMessage } = formatSystemMessage('deny', 'rules:sync && alwaysAllow:x', [
      denied('rules:sync', 'alwaysDeny', 'user'),
      denied('alwaysAllow:x', 'alwaysDeny', 'project'),
    ]);
    expect(systemMessage?.split('\n').sort()).toEqual(
      [userLine('rules:sync'), projectLine('alwaysAllow:x')].sort(),
    );
  });

  it.each([
    ['sudo', 'alwaysDeny', 'default'],
    ['rules:sync', 'alwaysDeny', 'default'],
    ['alwaysAllow:x', 'default', undefined],
    ['git', 'git:argPattern', undefined],
  ] as const)('prints the preamble and yaml for pasteable command %s (%s)', (cmd, rule, layer) => {
    const details = [denied(cmd, rule, layer)];
    const { yaml } = generateAllowAdvice(details);
    const { systemMessage } = formatSystemMessage('deny', cmd, details);
    expect(yaml).not.toBe('');
    expect(systemMessage).toMatch(PREAMBLE);
    expect(systemMessage).toContain(yaml);
  });

  it('prints own-policy messages first, then a preamble naming only the pasteable commands, then valid yaml', () => {
    const { systemMessage } = formatSystemMessage('deny', 'sudo a; git b; npm c; make d; sudo e', [
      denied('sudo', 'alwaysDeny', 'default'),
      denied('git', 'alwaysDeny', 'user'),
      denied('npm', 'npm:argPattern'),
      denied('make', 'alwaysDeny', 'project'),
      denied('sudo', 'alwaysDeny', 'default'),
    ]);
    const [first, second, preamble, ...yaml] = systemMessage!.split('\n');
    expect([first, second]).toEqual([userLine('git'), projectLine('make')]);
    expect(preamble).toBe('To allow "sudo", "npm", add to ~/.claude/warden.yaml:');
    expect(parse(yaml.join('\n'))).toEqual({
      alwaysAllow: ['sudo'],
      rules: [{ command: 'npm', default: 'allow', override: true }],
    });
  });

  it('has no systemMessage for an empty details array', () => {
    expect(formatSystemMessage('deny', 'rules:sync', []).systemMessage).toBeUndefined();
  });

  it('has no systemMessage when every detail is allowed', () => {
    const details: CommandEvalDetail[] = [{ ...denied('ls', 'alwaysAllow', 'user'), decision: 'allow' }];
    expect(formatSystemMessage('deny', 'ls', details).systemMessage).toBeUndefined();
  });
});

describe('generateAllowAdvice', () => {
  it('returns one message per own-policy command and nothing to paste', () => {
    const advice = generateAllowAdvice([
      denied('git', 'alwaysDeny', 'user'),
      denied('make', 'alwaysDeny', 'project'),
    ]);
    expect([...advice.messages].sort()).toEqual([userLine('git'), projectLine('make')].sort());
    expect(advice.yaml).toBe('');
    expect(advice.yamlCommands).toEqual([]);
  });

  it('gives built-in and default causes alwaysAllow entries and no messages', () => {
    const advice = generateAllowAdvice([
      denied('sudo', 'alwaysDeny', 'default'),
      denied('shutdown', 'alwaysDeny'),
      denied('my-tool', 'default'),
    ]);
    const parsed = parse(advice.yaml);
    expect(Object.keys(parsed)).toEqual(['alwaysAllow']);
    expect([...parsed.alwaysAllow].sort()).toEqual(['my-tool', 'shutdown', 'sudo']);
    expect([...advice.yamlCommands].sort()).toEqual(['my-tool', 'shutdown', 'sudo']);
    expect(advice.messages).toEqual([]);
  });

  it.each([
    ['git', 'git:default'],
    ['docker', 'docker:argPattern'],
  ])('gives %s matched by %s a rules entry', (cmd, rule) => {
    const advice = generateAllowAdvice([denied(cmd, rule)]);
    const parsed = parse(advice.yaml);
    expect(Object.keys(parsed)).toEqual(['rules']);
    expect(JSON.stringify(parsed.rules)).toContain(`"${cmd}"`);
    expect(advice.yamlCommands).toEqual([cmd]);
    expect(advice.messages).toEqual([]);
  });

  it('does not repeat messages or yaml commands for duplicate details', () => {
    const advice = generateAllowAdvice([
      denied('git', 'alwaysDeny', 'user'),
      denied('sudo', 'alwaysDeny', 'default'),
      denied('git', 'alwaysDeny', 'user'),
      denied('sudo', 'alwaysDeny', 'default'),
    ]);
    expect(advice.messages).toEqual([userLine('git')]);
    expect(advice.yamlCommands).toEqual(['sudo']);
    expect(parse(advice.yaml)).toEqual({ alwaysAllow: ['sudo'] });
  });

  it('ignores allowed details beside denied ones', () => {
    const advice = generateAllowAdvice([
      { ...denied('cat', 'default'), decision: 'allow' },
      denied('curl', 'default'),
      { ...denied('cargo', 'alwaysDeny', 'user'), decision: 'allow' },
    ]);
    expect(parse(advice.yaml)).toEqual({ alwaysAllow: ['curl'] });
    expect(advice.yamlCommands).toEqual(['curl']);
    expect(advice.messages).toEqual([]);
  });

  it('returns empty advice for an empty array', () => {
    expect(generateAllowAdvice([])).toEqual({ messages: [], yaml: '', yamlCommands: [] });
  });
});

// A detail stopped by .claude/warden.yaml, flagged by fromProjectConfig only.
function projectRule(
  command: string,
  matchedRule: string,
  decision: CommandEvalDetail['decision'] = 'ask',
  args: string[] = [],
): CommandEvalDetail {
  return { command, args, decision, reason: 'repo text', matchedRule, fromProjectConfig: true };
}

function asked(command: string, args: string[] = []): CommandEvalDetail {
  return { command, args, decision: 'ask', reason: 'unknown command', matchedRule: 'default' };
}

const HEADER = 'To auto-allow, add to ~/.claude/warden.yaml:';
const YOLO = '- Temporarily allow all → `/warden:yolo`';
const allowAll = (cmd: string) => `- Allow all \`${cmd}\` → \`/warden:allow ${cmd}\``;
const allowOnly = (cmd: string) => `- Allow only \`${cmd}\` → \`/warden:allow ${cmd}\``;

describe('generateAllowAdvice for project-stopped commands', () => {
  it.each([
    ['make', 'alwaysDeny'],
    ['git', 'git:default'],
    ['docker', 'docker:argPattern'],
  ])('gives %s stopped by %s the long line and nothing to paste', (cmd, rule) => {
    for (const decision of ['ask', 'deny'] as const) {
      expect(generateAllowAdvice([projectRule(cmd, rule, decision)])).toEqual({
        messages: [projectLine(cmd)],
        yaml: '',
        yamlCommands: [],
      });
    }
  });

  it.each([
    ['cat', 'targetPolicy:path'],
    ['psql', 'targetPolicy:database'],
    ['xargs', 'xargs:subcommand'],
    ['git', 'gitx:default'],
    ['npm', 'pnpm:argPattern'],
    ['make', 'default'],
  ])('gives %s stopped by %s the short line and nothing to paste', (cmd, rule) => {
    expect(generateAllowAdvice([projectRule(cmd, rule, 'deny')])).toEqual({
      messages: [shortLine(cmd)],
      yaml: '',
      yamlCommands: [],
    });
  });

  it('treats matchedLayer project without fromProjectConfig as project-stopped', () => {
    const advice = generateAllowAdvice([denied('git', 'git:default', 'project')]);
    expect(advice).toEqual({ messages: [projectLine('git')], yaml: '', yamlCommands: [] });
  });

  it('prints one short line when any project detail of a command needs it', () => {
    const long = projectRule('git', 'git:argPattern');
    const short = projectRule('git', 'targetPolicy:path');
    for (const details of [[long, short], [short, long], [short, short]]) {
      expect(generateAllowAdvice(details).messages).toEqual([shortLine('git')]);
    }
    expect(generateAllowAdvice([long, long]).messages).toEqual([projectLine('git')]);
  });

  it('gives a command no yaml when another of its details is project-stopped', () => {
    const advice = generateAllowAdvice([
      asked('make'),
      denied('make', 'alwaysDeny', 'user'),
      projectRule('make', 'make:default'),
      denied('make', 'make:argPattern'),
    ]);
    expect(advice).toEqual({ messages: [projectLine('make')], yaml: '', yamlCommands: [] });
  });

  it('keeps yaml and user text for the other commands in a mix', () => {
    const advice = generateAllowAdvice([
      projectRule('make', 'alwaysDeny', 'deny'),
      denied('git', 'alwaysDeny', 'user'),
      asked('makefile'),
      { ...projectRule('curl', 'alwaysAllow'), decision: 'allow' },
      asked('curl'),
    ]);
    expect([...advice.messages].sort()).toEqual([projectLine('make'), userLine('git')].sort());
    expect(parse(advice.yaml)).toEqual({ alwaysAllow: ['makefile', 'curl'] });
    expect(advice.yamlCommands).toEqual(['makefile', 'curl']);
  });
});

describe('formatSystemMessage ask with a project rule', () => {
  it.each(['make', 'terraform'])('omits the /warden:allow hint when only the project stops %s', (cmd) => {
    const result = formatSystemMessage('ask', cmd, [projectRule(cmd, `${cmd}:default`, 'ask', ['x'])]);
    expect(result).toEqual({
      reason: `[warden] ${cmd}: project rule for ${cmd}`,
      systemMessage: projectLine(cmd),
    });
  });

  it('prints only project lines for several project-stopped commands, unlike empty details', () => {
    const { reason, systemMessage } = formatSystemMessage('ask', 'make | cat x', [
      projectRule('make', 'alwaysDeny'),
      projectRule('cat', 'targetPolicy:path'),
    ]);
    expect(reason).toBe('[warden] make: project rule for make; cat: project rule for cat');
    expect(systemMessage).toBe([projectLine('make'), shortLine('cat')].join('\n'));
    expect(formatSystemMessage('ask', 'x', [], 'why it asks')).toEqual({
      reason: '[warden] why it asks (/warden:allow)',
      systemMessage: [HEADER, YOLO].join('\n'),
    });
  });

  it('names the single command the project does not stop and lists bullets for it alone', () => {
    const { reason, systemMessage } = formatSystemMessage('ask', 'make all && node a.js', [
      projectRule('make', 'make:default', 'ask', ['all']),
      asked('node', ['a.js']),
    ]);
    expect(reason).toBe('[warden] make: project rule for make; node: unknown command (/warden:allow node)');
    expect(systemMessage).toBe(
      [projectLine('make'), HEADER, allowAll('node'), allowOnly('node a.js'), YOLO].join('\n'),
    );
  });

  it('uses the bare hint for several commands the project does not stop', () => {
    const { reason, systemMessage } = formatSystemMessage('ask', 'foo; make; bar', [
      asked('foo'),
      projectRule('make', 'targetPolicy:path'),
      asked('bar'),
    ]);
    expect(reason).toMatch(/ \(\/warden:allow\)$/);
    expect(systemMessage).toBe([shortLine('make'), HEADER, allowAll('foo'), allowAll('bar'), YOLO].join('\n'));
  });
});

describe('formatSystemMessage deny with a project rule', () => {
  it('prints only the short line for a project target policy', () => {
    const { systemMessage } = formatSystemMessage('deny', 'cat /etc/x', [
      projectRule('cat', 'targetPolicy:path', 'deny', ['/etc/x']),
    ]);
    expect(systemMessage).toBe(shortLine('cat'));
  });

  it('prints the project line before the yaml of another command', () => {
    const { systemMessage } = formatSystemMessage('deny', 'sudo ls; make', [
      denied('sudo', 'alwaysDeny', 'default'),
      projectRule('make', 'make:argPattern', 'deny'),
    ]);
    const [first, preamble, ...yaml] = systemMessage!.split('\n');
    expect(first).toBe(projectLine('make'));
    expect(preamble).toBe('To allow "sudo", add to ~/.claude/warden.yaml:');
    expect(parse(yaml.join('\n'))).toEqual({ alwaysAllow: ['sudo'] });
  });

  it('gives xargs terraform plan, stopped by the project, the short line', () => {
    const empty = { alwaysAllow: [], alwaysDeny: [], rules: [] };
    const config = {
      ...DEFAULT_CONFIG,
      layers: [
        { ...empty, rules: [{ command: 'terraform', default: 'deny' as const, override: true }], fromProject: true },
        empty,
        ...DEFAULT_CONFIG.layers,
      ],
    };
    const { decision, details } = evaluate(parseCommand('xargs terraform plan'), config);
    expect(decision).toBe('deny');
    expect(details).toMatchObject([{ matchedRule: 'xargs:subcommand', fromProjectConfig: true }]);
    const { systemMessage } = formatSystemMessage('deny', 'xargs terraform plan', details);
    expect(systemMessage).toBe(shortLine('xargs'));
  });
});
