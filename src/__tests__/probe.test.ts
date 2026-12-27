import { describe, expect, it } from 'vitest';
import { once } from 'events';
import { spawn, spawnSync } from 'child_process';
import { resolve } from 'path';
import { wardenEvalWithConfig } from '../core';
import { DEFAULT_CONFIG, DEFAULT_SESSION_GUIDANCE } from '../defaults';
import { commandPrivateHit } from '../private-paths';
import { parseCommand } from '../parser';
import { writeTargets } from '../write-scope';

function launch(...args: string[]) {
  return spawnSync(process.execPath, [resolve('dist/cli.cjs'), 'probe', ...args], { encoding: 'utf8', timeout: 5000 });
}

describe('disposable probes', () => {
  it('teaches agents to use the launcher and checks what it runs', () => {
    expect(DEFAULT_SESSION_GUIDANCE).toContain('warden probe');
    for (const [command, expected] of [
      ['warden probe 5 sleep 3', 'allow'],
      ['warden probe 5 sudo whoami', 'deny'],
      ['warden probe 5 sh -c "sudo whoami"', 'deny'],
      ['warden probe 5 kill 123', 'ask'],
      ['warden probe 5 unknown', 'ask'],
      ['warden probe 5 -v ls', 'ask'],
      ['./warden probe 5 sleep 3', 'ask'],
      ['warden probe 5 "$cmd"', 'ask'],
      ['warden probe 0 sleep 3', 'ask'],
      ['warden probe 5', 'ask'],
    ]) expect(wardenEvalWithConfig(command, DEFAULT_CONFIG).decision, command).toBe(expected);
  });

  it('honors policy for the launcher, private commands and writes', () => {
    for (const decision of ['deny', 'ask'] as const) {
      const layer = { alwaysAllow: [], alwaysDeny: [], rules: [{ command: 'warden', default: decision }] };
      expect(wardenEvalWithConfig('warden probe 5 sleep 3', {
        ...DEFAULT_CONFIG, layers: [layer, ...DEFAULT_CONFIG.layers],
      }).decision).toBe(decision);
    }
    expect(wardenEvalWithConfig('warden probe 5 sudo whoami', {
      ...DEFAULT_CONFIG, layers: [{ alwaysAllow: ['warden'], alwaysDeny: [], rules: [] }, ...DEFAULT_CONFIG.layers],
    }).decision).toBe('deny');
    expect(commandPrivateHit(parseCommand('warden probe 5 tool read'), process.cwd(), {
      roots: [], rootsReal: [], commands: [{ command: 'tool' }],
    }, process.env)).toBe(true);
    expect(writeTargets(parseCommand('warden probe 5 touch /outside').commands[0])).toContain('/outside');
  });

  it('passes literal argv and returns the child exit status', () => {
    const result = launch('2', process.execPath, '-e', 'console.log(process.argv[1]); process.exitCode = 7', '$HOME');
    expect(result.stdout.trim()).toBe('$HOME');
    expect(result.status).toBe(7);
  });

  it('stops its own live child on timeout, with no arbitrary PID input', () => {
    const result = launch('1', process.execPath, '-e',
      "process.on('SIGTERM', () => { console.log('stopped'); process.exit(0) }); setInterval(() => {}, 100)");
    expect(result.stdout.trim()).toBe('stopped');
    expect(result.status).toBe(124);
  });

  it('stops only the live child when the host cancels the probe', async () => {
    const cli = spawn(process.execPath, [resolve('dist/cli.cjs'), 'probe', '3', process.execPath, '-e',
      "process.on('SIGTERM', () => { console.log('stopped'); process.exit(0) }); console.log('ready'); setInterval(() => {}, 100)"]);
    const done = once(cli, 'close');
    let output = '';
    cli.stdout.on('data', chunk => { output += chunk; });
    await once(cli.stdout, 'data');
    cli.kill('SIGTERM');
    expect((await done)[0]).toBe(143);
    expect(output).toContain('stopped');
  });

  it('ends a child that ignores the graceful stop', () => {
    const result = launch('1', process.execPath, '-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 100)");
    expect(result.status).toBe(124);
  }, 6500);

  it('rejects invalid limits and reports launch failures', () => {
    for (const value of ['0', '-1', '99999999999', '1s']) expect(launch(value, 'echo').status).toBe(2);
    const result = launch('1', 'no-such-warden-probe-target');
    expect(result.status).toBe(127);
    expect(result.stderr).toContain('ENOENT');
  });
});
