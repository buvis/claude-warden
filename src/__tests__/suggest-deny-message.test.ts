import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import { formatSystemMessage, generateAllowAdvice } from '../suggest';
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
const projectLine = (cmd: string) =>
  `"${cmd}" is blocked by .claude/warden.yaml in this project. Remove that entry to allow it.`;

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
