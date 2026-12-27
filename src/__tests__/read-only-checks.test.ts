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
    'pmset -g', 'pmset -g live', 'pmset -g ps', 'pmset -g cap',
    'pmset -g custom', 'pmset -g sched', 'pmset -g therm', '/usr/bin/pmset -g assertions',
    'gofmt', 'gofmt file.go', 'gofmt -s -e -d file.go', 'gofmt -l -s -e .',
    'shfmt', 'shfmt file.sh', 'shfmt --diff file.sh', 'shfmt --list .',
    'shfmt --find scripts/', 'shfmt --version', 'shfmt -s -i 2 -ln bash -d check.sh',
    'shfmt -ln posix -i 0 -', 'shfmt -ln mksh -l .',
    'shfmt -ln auto a.sh', 'shfmt -ln sh a.sh', 'shfmt -ln bats a.bats', 'shfmt -ln zsh a.zsh',
    'dash -o noexec script.sh', '/bin/dash -o noexec -- -script',
    "dash -o noexec -c 'sudo example'", 'dash -o noexec < script.sh',
    'php -n -m', 'php -n --ini', 'php -n --syntax-check app.php',
    'luac -v', 'luac -p -l example.lua', 'luac -p -l -l', 'luac -p -l -l -',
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
    'pmset -g batt sleep 1', 'pmset "-g batt"', 'pmset sleep 1',
    'pmset -g log', 'pmset -g pslog', 'pmset -g assertionslog', 'pmset -g $mode',
    'pmset -g live displaysleep 1', 'pmset -g > out',
    'gofmt -s -e -w file.go', 'gofmt -e -cpuprofile=out file.go', 'gofmt -s file.go -w',
    'gofmt -s -i 2 file.go', 'gofmt -r rule file.go', 'gofmt file.go > file.go',
    'shfmt -i -w a.sh', 'shfmt -i', 'shfmt -i 2x a.sh', 'shfmt -ln', 'shfmt -ln unknown a.sh',
    'shfmt -ln "$dialect" a.sh', 'shfmt --version -w a.sh', 'shfmt --diff --write a.sh',
    'shfmt --find "$dir"', 'shfmt -ln bash -i 4 -w a.sh', 'shfmt --list -cpuprofile out',
    'dash -o noexec +n file.sh', 'dash -o noexec -i file.sh', 'dash -o errexit file.sh',
    'dash file.sh -o noexec', 'dash "-o noexec" file.sh',
    'php -m', 'php --ini', 'php -n --ini file.php', 'php -n -m -d x=y',
    'php -n --syntax-check -d x=y app.php', 'php --syntax-check app.php',
    'luac -v file.lua', 'luac -l file.lua', 'luac -p -l -o out file.lua',
    'luac -p -l -l -l file.lua', 'luac -p -l $file', 'luac -p -l -l > out',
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
    'dash -o noexec script.sh', 'php -n -m', 'luac -v', 'pmset -g live',
    'gofmt -e -s file.go', 'shfmt --find scripts/',
  ])('preserves explicit restrictions for %s', command => {
    const [name, flag] = command.split(' ');
    expect(judge(command, [{ command: name, default: 'ask' }])).toBe('ask');
    expect(judge(command, [{ command: name, argPatterns: [
      { match: { anyArgMatches: [flag] }, decision: 'deny' },
    ] }])).toBe('deny');
    expect(wardenEvalWithConfig(command, { ...DEFAULT_CONFIG, defaultDecision: 'deny' }).decision).not.toBe('allow');
  });
});
