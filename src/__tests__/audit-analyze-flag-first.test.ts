import { describe, it, expect } from 'vitest';
import { aggregateAsks } from '../audit-analyze';
import type { AuditEntry } from '../audit-analyze';

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    ts: new Date().toISOString(),
    sid: 'session-abc1',
    cmd: 'git status',
    decision: 'ask',
    reason: 'needs review',
    details: [],
    yolo: false,
    elapsed_ms: 10,
    ...overrides,
  };
}

describe('aggregateAsks - flagFirst', () => {
  function detailEntry(command: string, args: string[], decision: 'ask' | 'deny' = 'ask'): AuditEntry {
    return makeEntry({
      decision,
      cmd: [command, ...args].join(' '),
      details: [{ command, args, decision, reason: 'r' }],
    });
  }

  function syntheticEntry(cmd: string): AuditEntry {
    return makeEntry({ decision: 'ask', cmd, details: [] });
  }

  it.each<[string, string[]]>([
    ['foo', ['--delete', 'x']],
    ['bar', ['-r']],
    ['baz', ['-']],
  ])('marks %s %j as flag-first and keeps its argShape empty', (command, args) => {
    const groups = aggregateAsks([detailEntry(command, args)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ command, argShape: '', flagFirst: true });
  });

  it.each<[string, string[]]>([
    ['no args', []],
    ['a flag after the subcommand', ['x', '--delete']],
    ['a dash inside the first arg', ['dry-run']],
    ['an empty first arg', ['', '--delete']],
  ])('leaves the flagFirst property absent for %s', (_label, args) => {
    const groups = aggregateAsks([detailEntry('foo', args)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).not.toHaveProperty('flagFirst');
  });

  it.each(['foo --delete x', 'bar   -r'])('marks the synthetic group of "%s" as flag-first', (cmd) => {
    const groups = aggregateAsks([syntheticEntry(cmd)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ command: cmd.slice(0, 3), argShape: '', flagFirst: true });
  });

  it.each(['foo', 'foo x --delete', 'foo-bar x'])('leaves flagFirst absent for the synthetic group of "%s"', (cmd) => {
    const groups = aggregateAsks([syntheticEntry(cmd)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).not.toHaveProperty('flagFirst');
  });

  it.each<[string, AuditEntry[]]>([
    ['bare then flagged', [detailEntry('foo', []), detailEntry('foo', ['--delete'])]],
    ['flagged then bare', [detailEntry('foo', ['--delete']), detailEntry('foo', [])]],
    ['flagged between two bare', [detailEntry('foo', []), detailEntry('foo', ['-d']), detailEntry('foo', [])]],
    ['synthetic bare then flagged', [syntheticEntry('foo'), syntheticEntry('foo --delete')]],
    ['synthetic flagged then bare', [syntheticEntry('foo --delete'), syntheticEntry('foo')]],
    ['detail bare then synthetic flagged', [detailEntry('foo', []), syntheticEntry('foo --delete')]],
    ['synthetic flagged then detail bare', [syntheticEntry('foo --delete'), detailEntry('foo', [])]],
  ])('keeps one flag-first group for %s', (_label, entries) => {
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ argShape: '', count: entries.length, flagFirst: true });
  });

  it('marks only the group that has the flag-first call', () => {
    const groups = aggregateAsks([
      detailEntry('foo', ['--delete']),
      detailEntry('foo', ['build']),
      detailEntry('foo', [], 'deny'),
      detailEntry('food', []),
    ]);
    expect(groups).toHaveLength(4);
    const flagged = groups.filter((g) => 'flagFirst' in g);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ command: 'foo', argShape: '', decisionSample: 'ask', flagFirst: true });
  });

  it.each<[string, string[]]>([
    ['ls', ['-la']],
    ['rsync', ['-a', 'src', 'dst']],
    ['my-tool', ['--version']],
  ])('marks %s %j as flag-first for a detail and for a synthetic group', (command, args) => {
    for (const entry of [detailEntry(command, args), syntheticEntry([command, ...args].join(' '))]) {
      const groups = aggregateAsks([entry]);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ command, argShape: '', flagFirst: true });
    }
  });

  it('marks the group when only the second ask detail of one entry has a flag first', () => {
    const groups = aggregateAsks([
      makeEntry({
        decision: 'ask',
        cmd: 'tar && tar -x',
        details: [
          { command: 'tar', args: [], decision: 'ask', reason: 'r' },
          { command: 'tar', args: ['-x'], decision: 'ask', reason: 'r' },
        ],
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ command: 'tar', argShape: '', count: 2, flagFirst: true });
  });

  it('marks only the second command of one entry when only that one has a flag first', () => {
    const groups = aggregateAsks([
      makeEntry({
        decision: 'ask',
        cmd: 'make && tar -x',
        details: [
          { command: 'make', args: [], decision: 'ask', reason: 'r' },
          { command: 'tar', args: ['-x'], decision: 'ask', reason: 'r' },
        ],
      }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.command === 'tar')).toMatchObject({ argShape: '', flagFirst: true });
    expect(groups.find((g) => g.command === 'make')).not.toHaveProperty('flagFirst');
  });

  it('marks the group of every command that has a flag-first call', () => {
    const groups = aggregateAsks([
      detailEntry('ls', ['-la']),
      detailEntry('tar', ['-x']),
      syntheticEntry('rsync -a src dst'),
      syntheticEntry('make --jobs 4'),
    ]);
    expect(groups.map((g) => g.command).sort()).toEqual(['ls', 'make', 'rsync', 'tar']);
    for (const group of groups) expect(group).toMatchObject({ argShape: '', flagFirst: true });
  });

  it('ignores the flag of an allowed detail and of the raw command when an ask detail exists', () => {
    const groups = aggregateAsks([
      makeEntry({
        decision: 'ask',
        cmd: 'foo --delete && foo',
        details: [
          { command: 'foo', args: ['--delete'], decision: 'allow', reason: 'ok' },
          { command: 'foo', args: [], decision: 'ask', reason: 'r' },
        ],
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).not.toHaveProperty('flagFirst');
  });
});
