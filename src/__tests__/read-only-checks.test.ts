import { describe, expect, it } from 'vitest';
import { wardenEvalWithConfig } from '../core';
import { DEFAULT_CONFIG } from '../defaults';
import type { CommandRule } from '../types';

function judge(command: string, rules: CommandRule[] = []) {
  return wardenEvalWithConfig(command, {
    ...DEFAULT_CONFIG,
    layers: [{ rules, alwaysAllow: [], alwaysDeny: [] }, ...DEFAULT_CONFIG.layers],
  }).decision;
}

describe('read-only checks', () => {
  it.each([
    'dash -n /work/check.sh', '/bin/dash -n -- -check.sh',
    "dash -n -c 'sudo example'", 'dash -n < check.sh',
    'php -n -l app.php', 'php -n -l < app.php',
    'luac -p', 'luac -p init.lua lib.lua', 'luac -p - < init.lua',
    'gofmt -l .', 'gofmt -d "a b.go" src/b.go', 'gofmt -d < a.go',
    'shfmt -l scripts/', 'shfmt -d one.sh two.sh', 'shfmt -d < check.sh',
    'pmset -g batt', '/usr/bin/pmset -g batt',
  ])('allows %s', command => {
    expect(judge(command)).toBe('allow');
  });

  it.each([
    'dash build.sh -n', 'dash -n +n build.sh', 'dash -in build.sh',
    'php -l app.php', 'php -n app.php', 'php -n -l -d x=y app.php',
    'php -n -l https://example.com/app.php', 'php "-n -l" app.php',
    'luac init.lua', 'luac -p -o out init.lua', 'luac -p init.lua -o out',
    'gofmt -w a.go', 'gofmt -l -w a.go', 'gofmt -d -cpuprofile out a.go',
    'shfmt -d --write a.sh', 'shfmt -l a.sh -w', 'shfmt -dw a.sh',
    'shfmt -d $options a.sh', 'gofmt -l *.go', 'bash gofmt -l a.go',
    'pmset -g', 'pmset -g batt sleep 1', 'pmset "-g batt"', 'pmset sleep 1',
    '/work/pmset -g batt', './gofmt -d a.go', 'PATH=/work shfmt -l .',
    'TOOL=pmset && $TOOL -g batt',
    'LD_PRELOAD=local.so luac -p init.lua', 'gofmt -d a.go > patch',
    'shfmt -d <<EOF\n$(unknown_program)\nEOF',
  ])('keeps approval for %s', command => {
    expect(judge(command)).toBe('ask');
  });

  it.each(['pmset -g batt && sudo example', 'shfmt -d "$(sudo example)"', 'sudo example | php -n -l'])(
    'checks other commands in %s', command => expect(judge(command)).toBe('deny'),
  );

  it.each([
    'dash -n script.sh', 'php -n -l app.php', 'luac -p script.lua',
    'gofmt -l .', 'shfmt -d script.sh', 'pmset -g batt',
  ])('preserves explicit restrictions for %s', command => {
    const [name, flag] = command.split(' ');
    expect(judge(command, [{ command: name, default: 'ask' }])).toBe('ask');
    expect(judge(command, [{ command: name, argPatterns: [
      { match: { anyArgMatches: [flag] }, decision: 'deny' },
    ] }])).toBe('deny');
    expect(wardenEvalWithConfig(command, { ...DEFAULT_CONFIG, defaultDecision: 'deny' }).decision).not.toBe('allow');
  });
});
