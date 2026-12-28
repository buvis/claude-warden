import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import { formatSuggestionReport } from '../suggest';
import { aggregateAsks } from '../audit-analyze';
import type { AskGroup, AuditEntry } from '../audit-analyze';

describe('formatSuggestionReport', () => {
  // Helpers to build AskGroup fixtures
  function makeGroup(overrides: Partial<AskGroup> & Pick<AskGroup, 'command' | 'argShape' | 'count'>): AskGroup {
    return {
      firstSeen: '2024-01-01T00:00:00.000Z',
      lastSeen: '2024-01-02T00:00:00.000Z',
      sampleReason: 'needs review',
      decisionSample: 'ask',
      ...overrides,
    };
  }

  // A command seen with a flag first gets a comment, never an allow-all rule.
  const flagComment = (cmd: string) =>
    `# review manually: ${cmd} asked with a flag first; allow it by hand if all its flags are safe`;

  function snippetLines(groups: AskGroup[]): string[] {
    const { snippet } = JSON.parse(formatSuggestionReport(groups, { json: true }));
    return snippet.split('\n').filter((line: string) => line.trim() !== '');
  }

  it('gives only the flag-first comment for a logged `foo --delete x`, and the full rule for a logged bare `foo`', () => {
    const snippetFor = (args: string[]): string => {
      const entry: AuditEntry = {
        ts: '2024-01-01T00:00:00.000Z',
        sid: 'session-abc1',
        cmd: ['foo', ...args].join(' '),
        decision: 'ask',
        reason: 'no rule',
        details: [{ command: 'foo', args, decision: 'ask', reason: 'no rule', matchedRule: 'default' }],
        yolo: false,
        elapsed_ms: 10,
      };
      return JSON.parse(formatSuggestionReport(aggregateAsks([entry]), { json: true })).snippet;
    };

    const flagged = snippetFor(['--delete', 'x']);
    expect(flagged.split('\n')[0]).toBe(flagComment('foo'));
    expect(flagged).not.toContain('command: "foo"');
    expect(flagged).not.toMatch(/default: allow|decision: allow|alwaysAllow/);

    const bare = snippetFor([]);
    expect(bare).not.toContain('# review manually');
    expect(parse(bare).rules).toEqual([{ command: 'foo', default: 'allow' }]);
  });

  it('gives each flag-first command its own comment and keeps the full rule of a bare command with a similar name', () => {
    const lines = snippetLines([
      makeGroup({ command: 'foo', argShape: '', count: 5, matchedRuleSample: 'default', flagFirst: true }),
      makeGroup({ command: 'food', argShape: '', count: 4, matchedRuleSample: 'default' }),
      makeGroup({ command: 'bar', argShape: '', count: 3, matchedRuleSample: 'default', flagFirst: true }),
    ]);
    expect(lines.filter((line) => line.startsWith('# review manually'))).toEqual([flagComment('foo'), flagComment('bar')]);
    expect(parse(lines.join('\n')).rules).toEqual([{ command: 'food', default: 'allow' }]);
  });

  it('gives a scoped rule for the subcommand when the command was also seen with a flag first', () => {
    const lines = snippetLines([
      makeGroup({ command: 'foo', argShape: '', count: 5, matchedRuleSample: 'default', flagFirst: true }),
      makeGroup({ command: 'foo', argShape: 'build', count: 3, matchedRuleSample: 'default' }),
    ]);
    expect(lines.filter((line) => line.startsWith('# review manually'))).toEqual([flagComment('foo')]);
    const snippet = lines.join('\n');
    expect(snippet).toContain('command: "foo"');
    expect(snippet).toContain("argsMatch: ['^build( |$)']");
    expect(snippet).not.toContain('default: allow');
  });

  // The remaining groups decide everything else: the flag-first group adds its comment
  // on top and changes nothing below it, wherever it is in the input.
  it('puts the flag-first comment above the unchanged advice for two free subcommands', () => {
    const flagged = makeGroup({ command: 'foo', argShape: '', count: 3, matchedRuleSample: 'default', flagFirst: true });
    const remaining = ['build', 'test'].map((argShape) => makeGroup({ command: 'foo', argShape, count: 3, matchedRuleSample: 'default' }));
    const expected = [flagComment('foo'), ...snippetLines(remaining)];
    expect(expected.length).toBeGreaterThan(1);
    expect(snippetLines([flagged, ...remaining])).toEqual(expected);
    expect(snippetLines([...remaining, flagged])).toEqual(expected);
  });

  // The comment of a rule-gated or denied group may come before the flag-first comment:
  // the comment lines are compared as a set, the rules in order.
  it.each<[string, Partial<AskGroup>[]]>([
    ['a rule-gated subcommand', [{ argShape: 'push', matchedRuleSample: 'foo:argPattern' }]],
    ['a bare deny', [{ matchedRuleSample: 'alwaysDeny', decisionSample: 'deny' }]],
    ['a bare deny and a subcommand, both rule-gated', [
      { matchedRuleSample: 'foo:default', decisionSample: 'deny' },
      { argShape: 'build', matchedRuleSample: 'foo:default' },
    ]],
  ])('adds only the flag-first comment to the advice for %s', (_label, rest) => {
    const commentsThenRules = (lines: string[]): string[] => {
      const firstRule = lines.findIndex((line) => !line.startsWith('#'));
      const split = firstRule === -1 ? lines.length : firstRule;
      return [...lines.slice(0, split).sort(), ...lines.slice(split)];
    };
    const flagged = makeGroup({ command: 'foo', argShape: '', count: 3, matchedRuleSample: 'default', flagFirst: true });
    const remaining = rest.map((group) => makeGroup({ command: 'foo', argShape: '', count: 3, ...group }));
    const expected = commentsThenRules([flagComment('foo'), ...snippetLines(remaining)]);
    expect(expected.length).toBeGreaterThan(1);
    expect(commentsThenRules(snippetLines([flagged, ...remaining]))).toEqual(expected);
    expect(commentsThenRules(snippetLines([...remaining, flagged]))).toEqual(expected);
  });

  it('shows the flag-first comment and no rule in the text report', () => {
    const result = formatSuggestionReport([
      makeGroup({ command: 'bar', argShape: '', count: 2, matchedRuleSample: 'default', flagFirst: true }),
    ]);
    expect(result).toContain(flagComment('bar'));
    expect(result).not.toContain('command: "bar"');
    expect(result).not.toContain('default: allow');
  });

  it('gives only the flag-first comment for a logged flag-first command that has no details', () => {
    const entry: AuditEntry = {
      ts: '2024-01-01T00:00:00.000Z',
      sid: 'session-abc1',
      cmd: 'qux -r x',
      decision: 'ask',
      reason: 'no rule',
      details: [],
      yolo: false,
      elapsed_ms: 10,
    };
    const groups = aggregateAsks([entry]);
    expect(groups).toHaveLength(1);
    expect(groups[0].matchedRuleSample).toBeUndefined();
    expect(snippetLines(groups)).toEqual([flagComment('qux')]);
  });

  it.each<[string, string | undefined]>([
    ['qux', undefined],
    ['my-tool', 'default'],
    ['foo', 'foo:default'],
    ['ls', 'ls:default'],
  ])('gives only the flag-first comment for a lone flag-first %s asked by rule %s', (command, matchedRuleSample) => {
    const group = makeGroup({ command, argShape: '', count: 2, matchedRuleSample, flagFirst: true });
    expect(snippetLines([group])).toEqual([flagComment(command)]);
  });

  // A group that a rule gates or denies is never a candidate for an allow rule, so
  // the flag-first mark must not change its advice or free the command.
  it.each<[string, AskGroup['decisionSample'], string | undefined]>([
    ['foo', 'ask', 'foo:argPattern'],
    ['ssh', 'ask', 'trustedRemotes:prod'],
    ['foo', 'deny', undefined],
    ['qux', 'deny', 'default'],
    ['foo', 'deny', 'foo:default'],
    ['sudo', 'deny', 'alwaysDeny'],
  ])('keeps the plain manual-review comment and gives no rule for a flag-first %s with decision %s by rule %s', (command, decisionSample, matchedRuleSample) => {
    const group = makeGroup({ command, argShape: '', count: 2, decisionSample, matchedRuleSample, flagFirst: true });
    expect(snippetLines([group])).toEqual([`# review manually: ${command} (needs review)`]);
  });

  it.each<[string, Partial<AskGroup>, Partial<AskGroup>]>([
    ['a rule-gated group beside a free subcommand', { matchedRuleSample: 'foo:argPattern' }, { argShape: 'build', matchedRuleSample: 'default' }],
    ['a denied group beside a free bare call', { decisionSample: 'deny', matchedRuleSample: 'default' }, { matchedRuleSample: 'default' }],
    ['a project-cli group beside a free subcommand', { matchedRuleSample: 'project-cli' }, { argShape: 'build', matchedRuleSample: 'default' }],
  ])('gives the same advice with and without the flag-first mark for %s', (_label, marked, other) => {
    const plain = makeGroup({ command: 'foo', argShape: '', count: 3, ...marked });
    const rest = makeGroup({ command: 'foo', argShape: '', count: 2, ...other });
    const expected = snippetLines([plain, rest]);
    expect(expected).toContain('  - command: "foo"');
    expect(snippetLines([{ ...plain, flagFirst: true }, rest])).toEqual(expected);
  });

  it('gives only the project-cli hint for a flag-first project-cli group, as without the mark', () => {
    const plain = makeGroup({ command: 'ccli', argShape: '', count: 4, matchedRuleSample: 'project-cli' });
    const lines = snippetLines([{ ...plain, flagFirst: true }]);
    expect(lines).toEqual(snippetLines([plain]));
    expect(lines[0]).toBe('# 1 command(s) classified project-cli (ccli):');
    expect(lines.join('\n')).not.toMatch(/flag first|command:/);
  });

  it('still lists and counts flag-first groups in the text and JSON reports', () => {
    const flagged = makeGroup({ command: 'bar', argShape: '', count: 2, matchedRuleSample: 'default', flagFirst: true });
    const other = makeGroup({ command: 'mkdocs', argShape: 'build', count: 5, matchedRuleSample: 'default' });
    expect(formatSuggestionReport([other, flagged])).toMatch(/2x\s+bar\s+\[ask\]/);
    const data = JSON.parse(formatSuggestionReport([other, flagged], { json: true }));
    expect(data.top).toEqual([other, flagged]);
    expect(data).toMatchObject({ totalAskDeny: 7, distinctGroups: 2 });
  });
});
