import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readAuditLog, aggregateAsks, parseDurationMs } from '../audit-analyze';
import { writeFileSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { AuditEntry } from '../audit-analyze';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

const tmpDir = join(tmpdir(), 'warden-audit-analyze-test-' + Date.now());
const auditPath = join(tmpDir, 'warden-audit.jsonl');
const rotatedPath = auditPath + '.1';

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

function toJsonl(entries: Partial<AuditEntry>[]): string {
  return entries.map((e) => JSON.stringify(makeEntry(e))).join('\n') + '\n';
}

function tsAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

beforeEach(() => {
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// readAuditLog
// ---------------------------------------------------------------------------

describe('readAuditLog', () => {
  it('returns [] when both files are missing', () => {
    const result = readAuditLog(auditPath);
    expect(result).toEqual([]);
  });

  it('returns entries from live file when .1 is missing', () => {
    writeFileSync(auditPath, toJsonl([{ cmd: 'ls', decision: 'allow' }]));
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(1);
    expect(result[0].cmd).toBe('ls');
  });

  it('returns entries from .1 when live file is missing', () => {
    writeFileSync(rotatedPath, toJsonl([{ cmd: 'rm foo', decision: 'deny' }]));
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(1);
    expect(result[0].cmd).toBe('rm foo');
  });

  it('places .1 entries before live-file entries', () => {
    writeFileSync(rotatedPath, toJsonl([{ cmd: 'old-cmd', decision: 'ask' }]));
    writeFileSync(auditPath, toJsonl([{ cmd: 'new-cmd', decision: 'ask' }]));
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(2);
    expect(result[0].cmd).toBe('old-cmd');
    expect(result[1].cmd).toBe('new-cmd');
  });

  it('skips malformed lines and returns valid entries', () => {
    const content =
      'this is not json\n' +
      JSON.stringify(makeEntry({ cmd: 'valid-cmd', decision: 'allow' })) +
      '\n' +
      '{"partial": true}\n' +
      JSON.stringify(makeEntry({ cmd: 'another-cmd', decision: 'deny' })) +
      '\n';
    writeFileSync(auditPath, content);
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(2);
    expect(result.map((e) => e.cmd)).toEqual(['valid-cmd', 'another-cmd']);
  });

  it('skips lines missing required ts field', () => {
    const bad = JSON.stringify({ sid: 'x', decision: 'allow' });
    const good = JSON.stringify(makeEntry({ cmd: 'good', decision: 'allow' }));
    writeFileSync(auditPath, bad + '\n' + good + '\n');
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(1);
    expect(result[0].cmd).toBe('good');
  });

  it('skips lines with invalid decision value', () => {
    const bad = JSON.stringify({ ...makeEntry(), decision: 'unknown-value' });
    const good = JSON.stringify(makeEntry({ cmd: 'good', decision: 'ask' }));
    writeFileSync(auditPath, bad + '\n' + good + '\n');
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(1);
    expect(result[0].cmd).toBe('good');
  });

  it('defaults missing details field to []', () => {
    const entry = makeEntry({ cmd: 'no-details', decision: 'ask' });
    const raw = JSON.parse(JSON.stringify(entry));
    delete raw.details;
    writeFileSync(auditPath, JSON.stringify(raw) + '\n');
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(1);
    expect(result[0].details).toEqual([]);
  });

  it('sinceMs keeps only recent entries and drops old ones', () => {
    const recentTs = tsAgo(60_000);   // 1 minute ago
    const oldTs = tsAgo(7_200_000);   // 2 hours ago
    writeFileSync(
      auditPath,
      JSON.stringify(makeEntry({ cmd: 'old', ts: oldTs, decision: 'ask' })) +
        '\n' +
        JSON.stringify(makeEntry({ cmd: 'recent', ts: recentTs, decision: 'ask' })) +
        '\n',
    );
    const result = readAuditLog(auditPath, { sinceMs: 3_600_000 }); // last hour
    expect(result).toHaveLength(1);
    expect(result[0].cmd).toBe('recent');
  });

  it('sinceMs filter spans both files', () => {
    const recentTs = tsAgo(30_000);
    const oldTs = tsAgo(7_200_000);
    writeFileSync(
      rotatedPath,
      JSON.stringify(makeEntry({ cmd: 'old-in-rotated', ts: oldTs, decision: 'ask' })) + '\n',
    );
    writeFileSync(
      auditPath,
      JSON.stringify(makeEntry({ cmd: 'recent-in-live', ts: recentTs, decision: 'ask' })) + '\n',
    );
    const result = readAuditLog(auditPath, { sinceMs: 3_600_000 });
    expect(result).toHaveLength(1);
    expect(result[0].cmd).toBe('recent-in-live');
  });

  it('omitting sinceMs applies no time filter', () => {
    const oldTs = tsAgo(30 * 24 * 3_600_000); // 30 days ago
    writeFileSync(
      auditPath,
      JSON.stringify(makeEntry({ cmd: 'ancient', ts: oldTs, decision: 'ask' })) + '\n',
    );
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(1);
  });

  it('coerces a non-string cmd to an empty string at the read boundary', () => {
    const raw = JSON.parse(JSON.stringify(makeEntry({ decision: 'ask' })));
    raw.cmd = 42;
    writeFileSync(auditPath, JSON.stringify(raw) + '\n');
    const result = readAuditLog(auditPath);
    expect(result).toHaveLength(1);
    expect(result[0].cmd).toBe('');
  });
});

// ---------------------------------------------------------------------------
// parseDurationMs
// ---------------------------------------------------------------------------

describe('parseDurationMs', () => {
  it("'45s' -> 45000", () => {
    expect(parseDurationMs('45s')).toBe(45_000);
  });

  it("'30m' -> 1800000", () => {
    expect(parseDurationMs('30m')).toBe(1_800_000);
  });

  it("'24h' -> 86400000", () => {
    expect(parseDurationMs('24h')).toBe(86_400_000);
  });

  it("'7d' -> 604800000", () => {
    expect(parseDurationMs('7d')).toBe(604_800_000);
  });

  it("'2w' -> 1209600000", () => {
    expect(parseDurationMs('2w')).toBe(1_209_600_000);
  });

  it("'x' -> null (no number)", () => {
    expect(parseDurationMs('x')).toBeNull();
  });

  it("'7' -> null (no unit)", () => {
    expect(parseDurationMs('7')).toBeNull();
  });

  it("'7y' -> null (unknown unit)", () => {
    expect(parseDurationMs('7y')).toBeNull();
  });

  it("'' -> null (empty string)", () => {
    expect(parseDurationMs('')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// aggregateAsks
// ---------------------------------------------------------------------------

describe('aggregateAsks', () => {
  it('ignores allow entries', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'allow',
        details: [{ command: 'ls', args: [], decision: 'allow', reason: 'ok' }],
      }),
    ];
    expect(aggregateAsks(entries)).toEqual([]);
  });

  it('groups by command + subcommand argShape', () => {
    const detail = (cmd: string, args: string[], decision: 'ask' | 'deny' = 'ask') => ({
      command: cmd,
      args,
      decision,
      reason: 'test',
    });
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'ask', details: [detail('git', ['push'])] }),
      makeEntry({ decision: 'ask', details: [detail('git', ['push'])] }),
      makeEntry({ decision: 'ask', details: [detail('git', ['pull'])] }),
    ];
    const groups = aggregateAsks(entries);
    // Two distinct groups: git+push and git+pull
    expect(groups).toHaveLength(2);
    const pushGroup = groups.find((g) => g.argShape === 'push');
    const pullGroup = groups.find((g) => g.argShape === 'pull');
    expect(pushGroup).toBeDefined();
    expect(pushGroup!.count).toBe(2);
    expect(pullGroup!.count).toBe(1);
  });

  it('argShape treats leading-flag args as empty string', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        details: [{ command: 'ls', args: ['-la'], decision: 'ask', reason: 'r' }],
      }),
      makeEntry({
        decision: 'ask',
        details: [{ command: 'ls', args: ['-al'], decision: 'ask', reason: 'r' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].argShape).toBe('');
    expect(groups[0].count).toBe(2);
  });

  it('argShape treats empty args as empty string', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        details: [{ command: 'git', args: [], decision: 'ask', reason: 'r' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups[0].argShape).toBe('');
  });

  it('ranks by count descending, then lastSeen descending', () => {
    const old = tsAgo(60_000);
    const recent = tsAgo(5_000);
    const entries: AuditEntry[] = [
      // git push x1 (older)
      makeEntry({
        ts: old,
        decision: 'ask',
        details: [{ command: 'git', args: ['push'], decision: 'ask', reason: 'r' }],
      }),
      // poetry install x2 (more recent)
      makeEntry({
        ts: old,
        decision: 'ask',
        details: [{ command: 'poetry', args: ['install'], decision: 'ask', reason: 'r' }],
      }),
      makeEntry({
        ts: recent,
        decision: 'ask',
        details: [{ command: 'poetry', args: ['install'], decision: 'ask', reason: 'r' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups[0].command).toBe('poetry');
    expect(groups[0].argShape).toBe('install');
    expect(groups[1].command).toBe('git');
  });

  it('ties on count and lastSeen break toward deny first', () => {
    const ts = tsAgo(1000);
    const entries: AuditEntry[] = [
      makeEntry({ ts, decision: 'ask', cmd: 'git commit -m ok' }),
      makeEntry({ ts, decision: 'deny', cmd: 'git commit --no-verify' }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(2);
    expect(groups[0].count).toBe(1);
    expect(groups[1].count).toBe(1);
    expect(groups[0].decisionSample).toBe('deny');
    expect(groups[1].decisionSample).toBe('ask');
  });

  it('denied_and_asked_runs_form_separate_groups', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'deny', cmd: 'git commit --no-verify' }),
      makeEntry({ decision: 'deny', cmd: 'git commit --no-verify' }),
      makeEntry({ decision: 'ask', cmd: 'git commit -m ok' }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(2);
    const deny = groups.find((g) => g.decisionSample === 'deny');
    const ask = groups.find((g) => g.decisionSample === 'ask');
    expect(deny).toBeDefined();
    expect(ask).toBeDefined();
    expect(deny!.count).toBe(2);
    expect(ask!.count).toBe(1);
    expect(deny!.command).toBe('git');
    expect(ask!.command).toBe('git');
  });

  it('ask-only entries group by command+argShape into one ask group', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'ask', cmd: 'git commit -m ok' }),
      makeEntry({ decision: 'ask', cmd: 'git commit -m ok' }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].decisionSample).toBe('ask');
    expect(groups[0].count).toBe(2);
  });

  it('deny-only entries group by command+argShape into one deny group', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'deny', cmd: 'git commit --no-verify' }),
      makeEntry({ decision: 'deny', cmd: 'git commit --no-verify' }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].decisionSample).toBe('deny');
    expect(groups[0].count).toBe(2);
  });

  it('an entry whose details mix deny and ask for the same command+shape splits into two groups by detail decision', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        details: [
          { command: 'git', args: ['commit'], decision: 'deny', reason: 'blocked' },
          { command: 'git', args: ['commit'], decision: 'ask', reason: 'needs review' },
        ],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(2);
    const deny = groups.find((g) => g.decisionSample === 'deny');
    const ask = groups.find((g) => g.decisionSample === 'ask');
    expect(deny).toBeDefined();
    expect(ask).toBeDefined();
    expect(deny!.command).toBe('git');
    expect(ask!.command).toBe('git');
  });

  it('decisionSample is deny for a group whose contributions are all denies', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'deny',
        details: [{ command: 'rm', args: ['-rf'], decision: 'deny', reason: 'blocked' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].decisionSample).toBe('deny');
  });

  it('decisionSample is ask when no contribution denied', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        details: [{ command: 'node', args: ['script.js'], decision: 'ask', reason: 'r' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups[0].decisionSample).toBe('ask');
  });

  it('matchedRuleSample picks most-restrictive: alwaysDeny > argPattern > other > default > undefined', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        details: [
          {
            command: 'git',
            args: ['push'],
            decision: 'ask',
            reason: 'default reason',
            matchedRule: 'git:default',
          },
        ],
      }),
      makeEntry({
        decision: 'ask',
        details: [
          {
            command: 'git',
            args: ['push'],
            decision: 'ask',
            reason: 'argPattern reason',
            matchedRule: 'git:argPattern',
          },
        ],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    // git:argPattern is more restrictive than git:default
    expect(groups[0].matchedRuleSample).toBe('git:argPattern');
    expect(groups[0].sampleReason).toBe('argPattern reason');
  });

  it('matchedRuleSample: alwaysDeny beats argPattern', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'deny',
        details: [
          {
            command: 'sudo',
            args: [],
            decision: 'deny',
            reason: 'always denied',
            matchedRule: 'alwaysDeny',
          },
        ],
      }),
      makeEntry({
        decision: 'ask',
        details: [
          {
            command: 'sudo',
            args: [],
            decision: 'ask',
            reason: 'arg pattern',
            matchedRule: 'sudo:argPattern',
          },
        ],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups[0].matchedRuleSample).toBe('alwaysDeny');
    expect(groups[0].sampleReason).toBe('always denied');
  });

  it('firstSeen and lastSeen track earliest and latest ts in group', () => {
    const old = tsAgo(120_000);
    const recent = tsAgo(10_000);
    const entries: AuditEntry[] = [
      makeEntry({
        ts: old,
        decision: 'ask',
        details: [{ command: 'docker', args: ['run'], decision: 'ask', reason: 'r' }],
      }),
      makeEntry({
        ts: recent,
        decision: 'ask',
        details: [{ command: 'docker', args: ['run'], decision: 'ask', reason: 'r' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups[0].firstSeen).toBe(old);
    expect(groups[0].lastSeen).toBe(recent);
  });

  it('allow details within an ask/deny entry are not aggregated', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        details: [
          { command: 'safe-cmd', args: [], decision: 'allow', reason: 'fine' },
          { command: 'risky-cmd', args: ['--force'], decision: 'ask', reason: 'check' },
        ],
      }),
    ];
    const groups = aggregateAsks(entries);
    // Only risky-cmd contributed; safe-cmd (allow detail) must not appear
    expect(groups).toHaveLength(1);
    expect(groups[0].command).toBe('risky-cmd');
  });

  it('returns empty array when all entries are allow', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'allow', details: [] }),
      makeEntry({ decision: 'allow', details: [] }),
    ];
    expect(aggregateAsks(entries)).toEqual([]);
  });

  it('count reflects total entry contributions, not unique commands', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        details: [{ command: 'npm', args: ['install'], decision: 'ask', reason: 'r' }],
      }),
      makeEntry({
        decision: 'ask',
        details: [{ command: 'npm', args: ['install'], decision: 'ask', reason: 'r' }],
      }),
      makeEntry({
        decision: 'ask',
        details: [{ command: 'npm', args: ['install'], decision: 'ask', reason: 'r' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups[0].count).toBe(3);
  });

  // --- Synthetic fallback: ask/deny entries with no usable non-allow detail ---

  it('synthesizes a group from entry.cmd when an ask entry has no details', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'ask', cmd: 'mkdocs build', reason: 'no rule', details: [] }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].command).toBe('mkdocs');
    expect(groups[0].argShape).toBe('build');
    expect(groups[0].count).toBe(1);
    expect(groups[0].decisionSample).toBe('ask');
    expect(groups[0].matchedRuleSample).toBeUndefined();
    expect(groups[0].sampleReason).toBe('no rule');
  });

  it('synthetic fallback applies the flag rule to the second token', () => {
    const entries: AuditEntry[] = [makeEntry({ decision: 'ask', cmd: 'ls -la', details: [] })];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].command).toBe('ls');
    expect(groups[0].argShape).toBe('');
  });

  it('synthetic fallback carries the deny decision for a deny entry', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'deny', cmd: 'shutdown now', reason: 'blocked', details: [] }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups[0].decisionSample).toBe('deny');
    expect(groups[0].command).toBe('shutdown');
  });

  it('skips the synthetic fallback for an env-prefixed command', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'ask', cmd: 'FOO=bar mytool run', details: [] }),
    ];
    expect(aggregateAsks(entries)).toEqual([]);
  });

  it('skips the synthetic fallback for a piped command', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'ask', cmd: 'cat secrets | grep token', details: [] }),
    ];
    expect(aggregateAsks(entries)).toEqual([]);
  });

  it('skips the synthetic fallback for chained commands (&& and ;)', () => {
    expect(
      aggregateAsks([makeEntry({ decision: 'ask', cmd: 'build && deploy', details: [] })]),
    ).toEqual([]);
    expect(
      aggregateAsks([makeEntry({ decision: 'ask', cmd: 'a ; b', details: [] })]),
    ).toEqual([]);
  });

  it('does NOT synthesize when a non-allow detail is present (detail wins)', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        cmd: 'wrapper inner',
        details: [{ command: 'realcmd', args: ['sub'], decision: 'ask', reason: 'r' }],
      }),
    ];
    const groups = aggregateAsks(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].command).toBe('realcmd');
    expect(groups[0].argShape).toBe('sub');
  });

  it('tolerates a non-array details value without throwing', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        cmd: 'tool sub',
        details: 'garbage' as unknown as AuditEntry['details'],
      }),
    ];
    let groups: ReturnType<typeof aggregateAsks> = [];
    expect(() => {
      groups = aggregateAsks(entries);
    }).not.toThrow();
    expect(groups).toHaveLength(1);
    expect(groups[0].command).toBe('tool');
    expect(groups[0].argShape).toBe('sub');
  });

  it('tolerates malformed detail elements without throwing', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        cmd: 'tool sub',
        details: [null, 42, { no: 'shape' }] as unknown as AuditEntry['details'],
      }),
    ];
    let groups: ReturnType<typeof aggregateAsks> = [];
    expect(() => {
      groups = aggregateAsks(entries);
    }).not.toThrow();
    expect(groups).toHaveLength(1);
    expect(groups[0].command).toBe('tool');
  });

  it('tolerates a non-string cmd without throwing (no synthetic group)', () => {
    const entries: AuditEntry[] = [
      makeEntry({ decision: 'ask', cmd: 42 as unknown as string, details: [] }),
    ];
    let groups: ReturnType<typeof aggregateAsks> = [];
    expect(() => {
      groups = aggregateAsks(entries);
    }).not.toThrow();
    expect(groups).toEqual([]);
  });

  it('skips a detail whose args contains a non-string element without throwing', () => {
    const entries: AuditEntry[] = [
      makeEntry({
        decision: 'ask',
        cmd: 'tool sub',
        details: [
          { command: 'x', args: [42], decision: 'ask', reason: 'r' },
        ] as unknown as AuditEntry['details'],
      }),
    ];
    let groups: ReturnType<typeof aggregateAsks> = [];
    expect(() => {
      groups = aggregateAsks(entries);
    }).not.toThrow();
    // malformed detail skipped; entry has no usable non-allow detail -> synthetic group from cmd
    expect(groups).toHaveLength(1);
    expect(groups[0].command).toBe('tool');
  });
});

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
