import { describe, it, expect } from 'vitest';
import { walkToTarget, makeCommand, type TargetWalkSpec, type TargetWalkResult } from '../args';

const SSH: TargetWalkSpec = {
  withValue: new Set(['-p', '-i', '-o']),
  stopAtFirstPositional: true,
};

const KUBECTL: TargetWalkSpec = {
  withValue: new Set(['--namespace']),
  stopAtFirstPositional: false,
  respectDoubleDash: true,
  captureFlags: new Set(['--context']),
  inlineEquals: 'generic',
};

const SPRITE: TargetWalkSpec = {
  withValue: new Set(['-s']),
  stopTokens: new Set(['exec', 'console']),
  bailOnUnmatchedPositional: true,
  stopAtFirstPositional: true,
  captureFlags: new Set(['-s', '--sprite']),
};

const FLY: TargetWalkSpec = {
  withValue: new Set(['-a', '-C']),
  prefixToken: 'ssh',
  stopTokens: new Set(['console', 'sftp']),
  bailOnUnmatchedPositional: false,
  stopAtFirstPositional: false,
  respectDoubleDash: true,
  captureFlags: new Set(['-a', '--app']),
  captureFlagsAfter: new Set(['-C', '--command']),
};

function walk(args: string[], spec: TargetWalkSpec): TargetWalkResult {
  return walkToTarget(args, spec);
}

describe('walkToTarget - ssh-like spec (ungated, stop at first positional)', () => {
  it('skips value flags and splits target from verbatim remaining args', () => {
    const r = walk(['-p', '22', 'host.example.com', 'rm', '-rf', '/'], SSH);
    expect(r.found).toBe(true);
    expect(r.firstPositional).toBe('host.example.com');
    expect(r.matchedStopToken).toBeNull();
    expect(r.remaining).toEqual(['rm', '-rf', '/']);
    expect(r.captured.size).toBe(0);
  });

  it('resolves a different target after several value flags', () => {
    const r = walk(['-i', 'key.pem', '-o', 'Opt=1', 'box2', 'ls'], SSH);
    expect(r.firstPositional).toBe('box2');
    expect(r.remaining).toEqual(['ls']);
  });

  it('keeps flag-looking tokens after the target verbatim', () => {
    const r = walk(['host', '-p', '99', '--', 'x'], SSH);
    expect(r.firstPositional).toBe('host');
    expect(r.remaining).toEqual(['-p', '99', '--', 'x']);
  });

  it('treats -- as an ordinary skipped flag without respectDoubleDash', () => {
    const r = walk(['--', 'host.example.com', 'rm'], SSH);
    expect(r.firstPositional).toBe('host.example.com');
    expect(r.remaining).toEqual(['rm']);
  });

  it('ends the walk at -- and captures what follows when respectDoubleDash is set', () => {
    const r = walk(['--', 'host.example.com', 'rm'], { ...SSH, respectDoubleDash: true });
    expect(r.firstPositional).toBeNull();
    expect(r.remaining).toEqual(['host.example.com', 'rm']);
  });

  it('does not consume a value for a glued flag that only shares a prefix with -o', () => {
    const r = walk(['-oStrictHostKeyChecking=no', 'host', 'cmd'], SSH);
    expect(r.firstPositional).toBe('host');
    expect(r.remaining).toEqual(['cmd']);
  });

  it('skips unknown boolean flags and --x=y as single tokens when inlineEquals is unset', () => {
    const r = walk(['-v', '--foo=bar', 'host', 'cmd'], SSH);
    expect(r.firstPositional).toBe('host');
    expect(r.remaining).toEqual(['cmd']);
  });

  it('is found with no target when no positional appears', () => {
    const r = walk(['-p', '22'], SSH);
    expect(r.found).toBe(true);
    expect(r.firstPositional).toBeNull();
    expect(r.remaining).toEqual([]);
    expect(walk(['-p'], SSH).firstPositional).toBeNull();
  });

  it('is found with empty results for empty input', () => {
    const r = walk([], SSH);
    expect(r.found).toBe(true);
    expect(r.firstPositional).toBeNull();
    expect(r.matchedStopToken).toBeNull();
    expect(r.captured.size).toBe(0);
    expect(r.remaining).toEqual([]);
  });
});

describe('walkToTarget - kubectl-like spec (capture, inline equals, double dash)', () => {
  it('last --context=value wins and a positional does not start remaining', () => {
    const r = walk(['--context=a', '--context=b', 'pod1'], KUBECTL);
    expect(r.found).toBe(true);
    expect(r.captured.get('--context')).toBe('b');
    expect(r.firstPositional).toBe('pod1');
    expect(r.remaining).toEqual([]);
    expect(walk(['--context=a=b', 'pod1'], KUBECTL).captured.get('--context')).toBe('a=b');
  });

  it('captures the separate-token form of a capture flag', () => {
    const r = walk(['--context', 'prod-ctx', 'pod2'], KUBECTL);
    expect(r.captured.get('--context')).toBe('prod-ctx');
    expect(r.firstPositional).toBe('pod2');
    expect(walk(['--context'], KUBECTL).captured.has('--context')).toBe(false);
  });

  it('tracks the first positional, not the last', () => {
    const r = walk(['pod1', 'pod2'], KUBECTL);
    expect(r.firstPositional).toBe('pod1');
    expect(r.remaining).toEqual([]);
  });

  it('starts verbatim remaining after --', () => {
    const r = walk(['pod1', '--', 'sh', '-c', 'ls'], KUBECTL);
    expect(r.firstPositional).toBe('pod1');
    expect(r.remaining).toEqual(['sh', '-c', 'ls']);
  });

  it('keeps parsing flags after a positional until --', () => {
    const r = walk(['pod1', '--context', 'c1', '--', '--context', 'c2'], KUBECTL);
    expect(r.captured.get('--context')).toBe('c1');
    expect(r.remaining).toEqual(['--context', 'c2']);
  });

  it('reports no positional when -- comes first', () => {
    const r = walk(['--', 'sh'], KUBECTL);
    expect(r.firstPositional).toBeNull();
    expect(r.remaining).toEqual(['sh']);
  });

  it('consumes an inline value flag as one token', () => {
    const r = walk(['--namespace=ns', 'pod1'], KUBECTL);
    expect(r.firstPositional).toBe('pod1');
    const sep = walk(['--namespace', 'ns', 'pod1'], KUBECTL);
    expect(sep.firstPositional).toBe('pod1');
  });

  it('does not capture an inline flag that only shares a prefix with a capture flag', () => {
    const r = walk(['--contextual=z', 'pod1'], KUBECTL);
    expect(r.captured.has('--context')).toBe(false);
    expect(r.captured.has('--contextual')).toBe(false);
    expect(r.firstPositional).toBe('pod1');
  });
});

describe('walkToTarget - sprite-like spec (gated, bail on unmatched positional)', () => {
  it('opens the gate on exec and captures -s before it', () => {
    const r = walk(['-s', 'myname', 'exec', 'host', 'cmd'], SPRITE);
    expect(r.found).toBe(true);
    expect(r.matchedStopToken).toBe('exec');
    expect(r.captured.get('-s')).toBe('myname');
    expect(r.remaining).toEqual(['host', 'cmd']);
  });

  it('opens the gate on console and keys --sprite separately from -s', () => {
    const r = walk(['--sprite', 'n2', 'console', 'box'], SPRITE);
    expect(r.found).toBe(true);
    expect(r.matchedStopToken).toBe('console');
    expect(r.captured.get('--sprite')).toBe('n2');
    expect(r.captured.has('-s')).toBe(false);
    expect(r.remaining).toEqual(['box']);
  });

  it('last -s value wins', () => {
    const r = walk(['-s', 'a', '-s', 'b', 'exec', 'x'], SPRITE);
    expect(r.captured.get('-s')).toBe('b');
  });

  it('bails when a positional precedes any stop token', () => {
    const r = walk(['-s', 'myname', 'garbage', 'exec', 'host', 'cmd'], SPRITE);
    expect(r.found).toBe(false);
    expect(r.firstPositional).toBeNull();
    expect(r.matchedStopToken).toBeNull();
    expect(r.remaining).toEqual([]);
    expect(r.captured.size).toBe(0);
    const target = r.found ? r.captured.get('-s') : null;
    expect(target).toBeNull();
  });

  it('bails on a near-miss of a stop token', () => {
    const r = walk(['execute', 'host', 'cmd'], SPRITE);
    expect(r.found).toBe(false);
    expect(r.matchedStopToken).toBeNull();
  });

  it('does not bail when bailOnUnmatchedPositional is false', () => {
    const spec = { ...SPRITE, bailOnUnmatchedPositional: false };
    const r = walk(['-s', 'myname', 'garbage', 'exec', 'host', 'cmd'], spec);
    expect(r.found).toBe(true);
    expect(r.matchedStopToken).toBe('exec');
    expect(r.captured.get('-s')).toBe('myname');
    expect(r.remaining).toEqual(['host', 'cmd']);
  });

  it('skips an unknown flag after the gate opens', () => {
    const r = walk(['exec', '--other-flag', 'host', 'cmd'], SPRITE);
    expect(r.found).toBe(true);
    expect(r.remaining).toEqual(['host', 'cmd']);
  });

  it('keeps flags after the first post-gate positional verbatim and uncaptured', () => {
    const r = walk(['exec', 'host', '-s', 'x', 'cmd'], SPRITE);
    expect(r.remaining).toEqual(['host', '-s', 'x', 'cmd']);
    expect(r.captured.has('-s')).toBe(false);
  });

  it('is found with empty remaining when only the stop token is present', () => {
    const r = walk(['exec'], SPRITE);
    expect(r.found).toBe(true);
    expect(r.matchedStopToken).toBe('exec');
    expect(r.remaining).toEqual([]);
  });

  it('is not found for empty input or flags only', () => {
    const empty = walk([], SPRITE);
    expect(empty.found).toBe(false);
    expect(empty.captured.size).toBe(0);
    const r = walk(['-s', 'myname'], SPRITE);
    expect(r.found).toBe(false);
    expect(r.matchedStopToken).toBeNull();
    expect(r.remaining).toEqual([]);
  });
});

describe('walkToTarget - fly-like spec (prefix token, gated capture)', () => {
  it('never captures a captureFlagsAfter value seen before the stop token matches', () => {
    const r = walk(['-C', 'rm -rf /', 'ssh', 'console', 'app1'], FLY);
    expect(r.found).toBe(true);
    expect(r.matchedStopToken).toBe('console');
    expect(r.captured.get('-C')).toBeUndefined();
  });

  it('does not capture -C seen after the prefix token but before the stop token', () => {
    const r = walk(['ssh', '-C', 'rm -rf /', 'console', 'app1'], FLY);
    expect(r.found).toBe(true);
    expect(r.captured.get('-C')).toBeUndefined();
  });

  it('captures -C seen after the stop token matches', () => {
    const r = walk(['ssh', 'console', 'app1', '-C', 'rm -rf /'], FLY);
    expect(r.captured.get('-C')).toBe('rm -rf /');
    const other = walk(['ssh', 'sftp', 'app2', '-C', 'ls'], FLY);
    expect(other.matchedStopToken).toBe('sftp');
    expect(other.captured.get('-C')).toBe('ls');
  });

  it('keeps only the post-gate -C value when -C appears on both sides', () => {
    const r = walk(['-C', 'before', 'ssh', 'console', 'app1', '-C', 'after'], FLY);
    expect(r.captured.get('-C')).toBe('after');
  });

  it('captures --command under its own key after the gate', () => {
    const r = walk(['ssh', 'console', '--command', 'uptime'], FLY);
    expect(r.captured.get('--command')).toBe('uptime');
    expect(r.captured.has('-C')).toBe(false);
  });

  it('captures -a and --app under separate keys regardless of the gate', () => {
    const r = walk(['-a', 'app1', 'ssh', 'console'], FLY);
    expect(r.captured.get('-a')).toBe('app1');
    const long = walk(['--app', 'app7', 'ssh', 'console'], FLY);
    expect(long.captured.get('--app')).toBe('app7');
    expect(long.captured.has('-a')).toBe(false);
  });

  it('ignores a positional before the gate instead of bailing', () => {
    const r = walk(['garbage', '-a', 'app9', 'ssh', 'console', 'app1'], FLY);
    expect(r.found).toBe(true);
    expect(r.matchedStopToken).toBe('console');
    expect(r.captured.get('-a')).toBe('app9');
  });

  it('does not open the gate without the prefix token', () => {
    const r = walk(['console', 'app1'], FLY);
    expect(r.found).toBe(false);
    expect(r.matchedStopToken).toBeNull();
    const near = walk(['sshd', 'console', 'app1'], FLY);
    expect(near.found).toBe(false);
    expect(walk(['console', 'ssh', 'app1'], FLY).found).toBe(false);
  });

  it('matches stop tokens exactly, not by prefix', () => {
    expect(walk(['ssh', 'consoler', 'app1'], FLY).found).toBe(false);
  });

  it('starts remaining at -- and leaves it empty without --', () => {
    const r = walk(['ssh', 'console', 'app1', '--', 'echo', 'hi'], FLY);
    expect(r.remaining).toEqual(['echo', 'hi']);
    expect(walk(['ssh', 'console', 'app1'], FLY).remaining).toEqual([]);
    const tail = walk(['ssh', 'console', 'app1', '--', '-C', 'x'], FLY);
    expect(tail.remaining).toEqual(['-C', 'x']);
    expect(tail.captured.has('-C')).toBe(false);
  });

  it('ends the walk at -- before the prefix and stop tokens are seen', () => {
    const r = walk(['--', 'ssh', 'console', 'app1'], FLY);
    expect(r.found).toBe(false);
    expect(r.remaining).toEqual(['ssh', 'console', 'app1']);
  });

  it('does not capture --app=value because inlineEquals is unset', () => {
    const r = walk(['--app=x', 'ssh', 'console'], FLY);
    expect(r.captured.has('--app')).toBe(false);
    expect(r.found).toBe(true);
  });
});

describe('walkToTarget - captureAliasGroups (last occurrence wins across spelling)', () => {
  const FLY_ALIASED: TargetWalkSpec = {
    ...FLY,
    captureAliasGroups: [new Set(['-a', '--app']), new Set(['-C', '--command'])],
  };

  it('keys -a and --app under one canonical slot, last spelling wins', () => {
    const r = walk(['-a', 'app1', '--app', 'app2', 'ssh', 'console'], FLY_ALIASED);
    expect(r.captured.get('-a')).toBe('app2');
    expect(r.captured.has('--app')).toBe(false);
  });

  it('keys --app then -a under the same slot, last spelling still wins', () => {
    const r = walk(['--app', 'app1', '-a', 'app2', 'ssh', 'console'], FLY_ALIASED);
    expect(r.captured.get('-a')).toBe('app2');
  });

  it('applies the same grouping to captureFlagsAfter (-C/--command)', () => {
    const r = walk(['ssh', 'console', 'app1', '-C', 'first', '--command', 'second'], FLY_ALIASED);
    expect(r.captured.get('-C')).toBe('second');
    expect(r.captured.has('--command')).toBe(false);
  });

  it('leaves ungrouped specs keying by literal spelling (no regression)', () => {
    const r = walk(['-a', 'app1', '--app', 'app2', 'ssh', 'console'], FLY);
    expect(r.captured.get('-a')).toBe('app1');
    expect(r.captured.get('--app')).toBe('app2');
  });
});

describe('walkToTarget - inlineEqualsFlags and inlineEqualsLossy', () => {
  const FLY_APP_INLINE: TargetWalkSpec = {
    ...FLY,
    inlineEquals: 'generic',
    inlineEqualsFlags: new Set(['--app']),
    captureAliasGroups: [new Set(['-a', '--app'])],
  };

  it('recognizes --app=value inline but not other --flag=value forms', () => {
    const r = walk(['--app=app1', 'ssh', 'console'], FLY_APP_INLINE);
    expect(r.captured.get('-a')).toBe('app1');
    const other = walk(['--region=eu', 'ssh', 'console'], FLY_APP_INLINE);
    expect(other.captured.has('--region')).toBe(false);
  });

  it('does not let a value flag\'s own value be mistaken for --app=', () => {
    // "--app=x" here is -C's VALUE, not a flag; it must reach captured['-C']
    // verbatim, not get split into a bogus --app flag first.
    const r = walk(['ssh', 'console', 'app1', '-C', '--app=x'], {
      ...FLY_APP_INLINE,
      captureAliasGroups: [new Set(['-a', '--app']), new Set(['-C', '--command'])],
    });
    expect(r.captured.get('-C')).toBe('--app=x');
    expect(r.captured.has('-a')).toBe(false);
  });

  it('keeps a token after -- intact instead of expanding it', () => {
    const r = walk(['ssh', 'console', 'app1', '--', 'tool', '--app=x'], FLY_APP_INLINE);
    expect(r.remaining).toEqual(['tool', '--app=x']);
  });
});

describe('walkToTarget - bailed field', () => {
  it('is true only when bailOnUnmatchedPositional actually triggers', () => {
    const bailed = walk(['-s', 'myname', 'garbage', 'exec', 'host'], SPRITE);
    expect(bailed.found).toBe(false);
    expect(bailed.bailed).toBe(true);
  });

  it('is false for a flags-only walk that never finds a gate (not a bail)', () => {
    const flagsOnly = walk(['-s', 'myname'], SPRITE);
    expect(flagsOnly.found).toBe(false);
    expect(flagsOnly.bailed).toBe(false);
  });

  it('is false whenever the walk succeeds', () => {
    const ok = walk(['-s', 'myname', 'exec', 'host'], SPRITE);
    expect(ok.found).toBe(true);
    expect(ok.bailed).toBe(false);
  });
});

describe('walkToTarget - trailing valueless capture flag deletes the stale capture', () => {
  it('kubectl: --context --context leaves no stale captured value', () => {
    const r = walk(['--context', 'trusted', '--context'], KUBECTL);
    expect(r.captured.has('--context')).toBe(false);
  });

  it('sprite: -s trusted -s leaves no stale captured value', () => {
    const r = walk(['-s', 'trusted', '-s', 'exec', 'host'], SPRITE);
    expect(r.captured.has('-s')).toBe(false);
  });

  it('fly -a: -a trusted -a leaves no stale captured value', () => {
    const r = walk(['-a', 'trusted', '-a'], FLY);
    expect(r.captured.has('-a')).toBe(false);
  });

  it('fly -C: after the gate, -C trusted -C leaves no stale captured value', () => {
    const r = walk(['ssh', 'console', '-C', 'trusted', '-C'], FLY);
    expect(r.captured.has('-C')).toBe(false);
  });

  it('deletes only the trailing flag\'s own key, not an unrelated capture', () => {
    const r = walk(['-a', 'app1', 'ssh', 'console', 'app1', '-C', 'ls', '-C'], FLY);
    expect(r.captured.get('-a')).toBe('app1');
    expect(r.captured.has('-C')).toBe(false);
  });

  it('a non-capturable value flag with no trailing value still bails, untouched by the delete path', () => {
    const r = walk(['--namespace'], KUBECTL);
    expect(r.captured.size).toBe(0);
  });
});

describe('makeCommand - path-qualified normalization', () => {
  it('normalizes a path-qualified command to its basename and records originalPath', () => {
    const r = makeCommand('/usr/bin/sudo', ['ls']);
    expect(r.command).toBe('sudo');
    expect(r.originalCommand).toBe('/usr/bin/sudo');
    expect(r.originalPath).toBe('/usr/bin/sudo');
  });

  it('normalizes a second, distinct path-qualified command the same way', () => {
    const r = makeCommand('/bin/rm', ['-rf', '/']);
    expect(r.command).toBe('rm');
    expect(r.originalCommand).toBe('/bin/rm');
    expect(r.originalPath).toBe('/bin/rm');
  });

  it('leaves a bare command name untouched with no originalPath key', () => {
    const r = makeCommand('sudo', ['ls']);
    expect(r.command).toBe('sudo');
    expect(r.originalCommand).toBe('sudo');
    expect('originalPath' in r).toBe(false);
  });

  it('uses only the final path segment as the basename, not a substring match', () => {
    // The directory component itself contains "sudo", proving this is a
    // last-segment basename extraction, not a substring/prefix match on the path.
    const r = makeCommand('/usr/sudo-wrapper/ls', ['-la']);
    expect(r.command).toBe('ls');
    expect(r.originalCommand).toBe('/usr/sudo-wrapper/ls');
    expect(r.originalPath).toBe('/usr/sudo-wrapper/ls');
  });

  it('passes through multiple args verbatim and handles empty args', () => {
    const multi = makeCommand('/usr/bin/sudo', ['-n', 'ls', '-la']);
    expect(multi.args).toEqual(['-n', 'ls', '-la']);
    const none = makeCommand('sudo', []);
    expect(none.args).toEqual([]);
  });

  it('always sets envPrefixes to an empty array regardless of path qualification', () => {
    expect(makeCommand('/usr/bin/sudo', ['ls']).envPrefixes).toEqual([]);
    expect(makeCommand('sudo', ['ls']).envPrefixes).toEqual([]);
  });
});
