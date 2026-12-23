import { describe, it, expect } from 'vitest';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';
import type { WardenConfig } from '../types';

function eval_(cmd: string) {
  return evaluate(parseCommand(cmd), DEFAULT_CONFIG);
}

function evalWith(cmd: string, overrides: Partial<WardenConfig>) {
  const config: WardenConfig = { ...structuredClone(DEFAULT_CONFIG), ...overrides };
  return evaluate(parseCommand(cmd), config);
}

describe('transparent command-runner bypass (PRD 00023)', () => {
  describe('hard-block restored: alwaysDeny inner commands deny', () => {
    it('denies sudo wrapped by timeout', () => {
      expect(eval_('timeout 5 sudo rm -rf /').decision).toBe('deny');
    });

    it('denies dd wrapped by env', () => {
      expect(eval_('env dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('denies sudo wrapped by command', () => {
      expect(eval_('command sudo su').decision).toBe('deny');
    });

    it('denies mkfs wrapped by nohup', () => {
      expect(eval_('nohup mkfs /dev/sda').decision).toBe('deny');
    });

    it('denies dd wrapped by nice', () => {
      expect(eval_('nice -n 10 dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('denies shutdown wrapped by watch', () => {
      expect(eval_("watch 'shutdown now'").decision).toBe('deny');
    });

    it('denies sudo wrapped by time', () => {
      expect(eval_('time sudo rm -rf /').decision).toBe('deny');
    });
  });

  describe('benign transparency: judged by inner command, not a blanket allow', () => {
    it('allows ls wrapped by timeout, reason names the inner command', () => {
      const result = eval_('timeout 5 ls');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.reason).toContain('ls');
    });

    it('allows cat wrapped by env, reason names the inner command', () => {
      const result = eval_('env FOO=bar cat x');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.reason).toContain('cat');
    });

    it('allows grep wrapped by time', () => {
      // grep itself hits alwaysAllow directly (reason: 'safe', not command-specific) -
      // decision is what matters here, matching the other benign-transparency cases.
      // `time` is a bash reserved pipeline keyword the parser strips before evaluation,
      // so there is no "time ...: ..." wrapped reason to assert on - decision-only.
      const result = eval_('time grep x file');
      expect(result.decision).toBe('allow');
    });

    it('allows echo wrapped by nice, reason names the inner command', () => {
      const result = eval_('nice -n 10 echo hi');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.reason).toContain('echo');
    });

    it('allows echo wrapped by nohup, reason names the inner command', () => {
      const result = eval_('nohup echo hi');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.reason).toContain('echo');
    });

    it('allows ls wrapped by watch, reason names the inner command', () => {
      const result = eval_('watch -n 2 ls');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.reason).toContain('ls');
    });
  });

  describe('flag grammar', () => {
    it('denies sudo wrapped by env -i', () => {
      expect(eval_('env -i sudo rm -rf /').decision).toBe('deny');
    });

    it('denies dd wrapped by env -u NAME', () => {
      expect(eval_('env -u NAME dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('denies dd wrapped by env with mixed flag and assignment', () => {
      expect(eval_('env -u PATH FOO=bar dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('denies dd wrapped by timeout -s SIGKILL', () => {
      expect(eval_('timeout -s SIGKILL 5 dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('denies dd wrapped by timeout --signal=KILL', () => {
      expect(eval_('timeout --signal=KILL 5 dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('denies dd wrapped by nice -10 (legacy bare form)', () => {
      expect(eval_('nice -10 dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('denies sudo wrapped by command -p', () => {
      expect(eval_('command -p sudo su').decision).toBe('deny');
    });

    it('denies sudo wrapped by watch -n 2', () => {
      expect(eval_("watch -n 2 'sudo rm -rf x'").decision).toBe('deny');
    });
  });

  describe('unresolvable flag fails safe to ask, never allow', () => {
    it('asks on an unknown env flag', () => {
      const result = eval_('env --bogus-flag dd if=/dev/zero of=/dev/sda');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('could not be resolved safely');
    });

    it('asks on an unknown timeout flag', () => {
      const result = eval_('timeout --bogus-flag 5 sudo rm -rf /');
      expect(result.decision).toBe('ask');
    });
  });

  describe('alwaysAllow membership removed', () => {
    it('no longer lists the seven transparent runners in alwaysAllow', () => {
      const removed = ['command', 'env', 'time', 'timeout', 'nohup', 'nice', 'watch'];
      const alwaysAllow = DEFAULT_CONFIG.layers[0].alwaysAllow ?? [];
      for (const name of removed) {
        expect(alwaysAllow).not.toContain(name);
      }
    });
  });

  describe('no-inner-command resolves to a fixed ask, regardless of defaultDecision', () => {
    it('asks on bare env under defaultDecision allow', () => {
      const result = evalWith('env', { defaultDecision: 'allow' });
      expect(result.decision).toBe('ask');
      expect(result.details[0]?.matchedRule).toBe('env:default');
    });

    it('asks on bare env under defaultDecision deny', () => {
      const result = evalWith('env', { defaultDecision: 'deny' });
      expect(result.decision).toBe('ask');
      expect(result.details[0]?.matchedRule).toBe('env:default');
    });

    it('asks on bare timeout 5 (no command) under defaultDecision allow', () => {
      const result = evalWith('timeout 5', { defaultDecision: 'allow' });
      expect(result.decision).toBe('ask');
      expect(result.details[0]?.matchedRule).toBe('timeout:default');
    });

    it('asks on bare timeout 5 (no command) under defaultDecision deny', () => {
      const result = evalWith('timeout 5', { defaultDecision: 'deny' });
      expect(result.decision).toBe('ask');
      expect(result.details[0]?.matchedRule).toBe('timeout:default');
    });
  });

  describe('env -S and watch -x fail safe, never execute-then-judge', () => {
    it('asks on env -S split-string form', () => {
      const result = eval_("env -S 'rm -rf /'");
      expect(result.decision).toBe('ask');
    });

    it('asks on env --split-string= form', () => {
      const result = eval_("env --split-string='rm -rf /'");
      expect(result.decision).toBe('ask');
    });

    it('denies sudo wrapped by watch -x', () => {
      expect(eval_('watch -x sudo rm -rf x').decision).toBe('deny');
    });

    it('denies sudo wrapped by watch --exec', () => {
      expect(eval_('watch --exec sudo rm -rf x').decision).toBe('deny');
    });
  });

  describe('timeout duration forms', () => {
    it('denies sudo with leading-dot duration form', () => {
      expect(eval_('timeout .5s sudo rm -rf /').decision).toBe('deny');
    });

    it('denies sudo with exponent duration form', () => {
      expect(eval_('timeout 1e3 sudo rm -rf /').decision).toBe('deny');
    });

    it('asks on the malformed-invocation first token when duration is omitted', () => {
      expect(eval_('timeout sudo rm -rf /').decision).toBe('ask');
    });

    it('asks on the malformed-invocation first token when duration is omitted, even under defaultDecision allow', () => {
      expect(evalWith('timeout sudo rm -rf /', { defaultDecision: 'allow' }).decision).toBe('ask');
    });
  });

  describe('relative-path inner command behind timeout (design doc Risks)', () => {
    it('allows a relative-path local build tool wrapped by timeout, judged as timeout:subcommand', () => {
      const result = eval_('timeout 5 ./build/tool arg');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.matchedRule).toBe('timeout:subcommand');
    });

    it('denies a relative-path sudo wrapped by timeout', () => {
      expect(eval_('timeout 5 ./sudo arg').decision).toBe('deny');
    });
  });

  describe('timeout DURATION slot is always resolved (strtod-like shape)', () => {
    it('denies a hex-float duration form wrapping sudo', () => {
      expect(eval_('timeout 0x1p3 sudo ls').decision).toBe('deny');
    });

    it('denies a hex-float duration form wrapping sudo, even under defaultDecision allow', () => {
      expect(evalWith('timeout 0x1p3 sudo ls', { defaultDecision: 'allow' }).decision).toBe('deny');
    });

    it('asks when the first positional is not a valid duration shape', () => {
      expect(eval_('timeout abc ls').decision).toBe('ask');
    });

    it('asks when the first positional is not a valid duration shape, even under defaultDecision allow', () => {
      expect(evalWith('timeout abc ls', { defaultDecision: 'allow' }).decision).toBe('ask');
    });

    it('denies an "infs" duration-like token wrapping sudo', () => {
      expect(eval_('timeout infs sudo ls').decision).toBe('deny');
    });

    it('denies an "inf" duration token wrapping sudo', () => {
      expect(eval_('timeout inf sudo ls').decision).toBe('deny');
    });

    it('denies a hex-float duration with a fractional mantissa wrapping sudo', () => {
      expect(eval_('timeout 0x.8p1 sudo ls').decision).toBe('deny');
    });

    it('asks on an uppercase unit suffix, timeout only accepts lowercase s/m/h/d', () => {
      expect(eval_('timeout 5S sudo ls').decision).toBe('ask');
    });

    it('denies a lowercase unit suffix wrapping sudo (regression guard alongside the uppercase-rejected case)', () => {
      expect(eval_('timeout 5s sudo ls').decision).toBe('deny');
    });

    it('asks when the duration slot is skipped entirely, the first positional is a real command (ls) and the actual command is never evaluated', () => {
      expect(eval_('timeout ls rm -rf /').decision).toBe('ask');
    });

    it('denies a valid numeric duration wrapping sudo, unaffected by this change', () => {
      expect(eval_('timeout 5 sudo rm -rf /').decision).toBe('deny');
    });

    it('denies a hex-without-exponent duration form wrapping sudo (0xFF, no p exponent)', () => {
      expect(eval_('timeout 0xFF sudo ls').decision).toBe('deny');
    });

    it('denies an "infinity" duration token wrapping sudo', () => {
      expect(eval_('timeout infinity sudo ls').decision).toBe('deny');
    });

    it('denies a "nan" duration token wrapping sudo', () => {
      expect(eval_('timeout nan sudo ls').decision).toBe('deny');
    });

    it('denies a leading-whitespace duration form wrapping sudo', () => {
      expect(eval_('timeout " 5" sudo ls').decision).toBe('deny');
    });
  });

  describe('shell -c unwrap parity', () => {
    it('denies sudo wrapped by timeout then bash -c', () => {
      expect(eval_('timeout 5 bash -c "sudo rm -rf /"').decision).toBe('deny');
    });
  });

  describe('shell -c carriers inside runners use the parser carrier scan (PRD 00025)', () => {
    it.each([
      'timeout 5 bash -lc "sudo ls"',
      'xargs bash -lc "sudo ls"',
      'timeout 5 bash --rcfile FILE -c "sudo ls"',
      'timeout 5 bash --init-file FILE -c "sudo ls"',
      'timeout 5 bash -o posix -c "sudo ls"',
      'xargs bash -o posix -c "sudo ls"',
      'nohup sh -ec "sudo ls"',
    ])('denies an alwaysDeny payload behind %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    it.each([
      ['timeout 5 bash -lc "echo hi"', 'timeout 5 bash -c "echo hi"'],
      ['xargs bash -lc "echo hi"', 'xargs bash -c "echo hi"'],
      ['timeout 5 bash --rcfile FILE -c "echo hi"', 'timeout 5 bash -c "echo hi"'],
    ])('judges a benign payload behind %s by the inner command, same as %s', (carrier, plain) => {
      expect(eval_(carrier).decision).toBe('allow');
      expect(eval_(carrier).decision).toBe(eval_(plain).decision);
    });

    it('does not treat a bare -l flag as a carrier (timeout 5 bash -l "sudo ls")', () => {
      const result = eval_('timeout 5 bash -l "sudo ls"');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('bash: needs review');
    });

    // A lone '-' ends shell option processing, so no carrier is found and the
    // runner falls back to judging bash itself. Pinned to the master decision.
    it.each([
      'timeout 5 bash - -c "sudo ls"',
      'xargs bash - -c "sudo ls"',
    ])('keeps the no-carrier fallback ask for a lone - in %s', cmd => {
      const result = eval_(cmd);
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('bash: needs review');
    });

    // In bash the word after the command string is only $0, never the payload.
    it.each([
      'timeout 5 bash -lc "sudo rm -rf /" echo',
      'xargs bash -lc "sudo rm -rf /" echo',
    ])('judges the command string, not the trailing $0 word, in %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    it.each([
      'timeout 5 bash -lc "echo hi; sudo ls"',
      'xargs bash -lc "echo hi; sudo ls"',
    ])('judges every command of a chained payload, not only the first, in %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    // An unknown inner command resolves to ask. The bundled carrier must keep
    // that ask (never allow) and reach it by unwrapping, not by the bash fallback.
    it.each([
      ['xargs bash -lc "frobnicate-unknown-tool"', 'xargs bash -c "frobnicate-unknown-tool"'],
      ['timeout 5 bash -lc "frobnicate-unknown-tool"', 'timeout 5 bash -c "frobnicate-unknown-tool"'],
    ])('keeps an ask-tier payload behind %s at ask, same as %s', (carrier, plain) => {
      const result = eval_(carrier);
      expect(result.decision).toBe('ask');
      expect(result.decision).toBe(eval_(plain).decision);
      expect(result.reason).not.toContain('bash: needs review');
    });

    it.each([
      'timeout 5 zsh -lc "sudo ls"',
      'timeout 5 dash -ec "sudo ls"',
      'timeout 5 ksh -ec "sudo ls"',
      'xargs zsh -lc "sudo ls"',
      'xargs dash -ec "sudo ls"',
      'xargs ksh -lc "sudo ls"',
    ])('unwraps a bundled carrier for every POSIX shell, not only bash/sh: %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    // A lone '-' only stops the scan in the leading flag run. After the
    // carrier is found, a trailing '-' is a positional word and changes nothing.
    it.each([
      'timeout 5 bash -c "sudo ls" -',
      'xargs bash -c "sudo ls" -',
    ])('ignores a trailing lone - after the carrier in %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    // Each o/O in the carrier bundle consumes one value before the command string.
    it.each([
      'timeout 5 bash -co posix "sudo ls"',
      'xargs bash -co posix "sudo ls"',
    ])('skips the o-value of a -co bundle to reach the command string in %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    it.each([
      'timeout 5 bash --norc -c "sudo ls"',
      'timeout 5 bash --noprofile -c "sudo ls"',
      'timeout 5 bash --login -c "sudo ls"',
      'xargs bash --norc -c "sudo ls"',
    ])('treats a value-less long flag as value-less and finds the later -c in %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    it('stops the scan at an unknown long flag and keeps the fallback ask (timeout 5 bash --bogus -c "sudo ls")', () => {
      const result = eval_('timeout 5 bash --bogus -c "sudo ls"');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('bash: needs review');
    });

    it.each([
      'env bash -lc "sudo ls"',
      'nice -n 5 bash -lc "sudo ls"',
      'command bash -lc "sudo ls"',
      'watch -x bash -lc "sudo ls"',
      'nohup bash -co posix "sudo ls"',
      'env bash --norc -c "sudo ls"',
    ])('uses the parser carrier scan in every transparent runner: %s', cmd => {
      expect(eval_(cmd).decision).toBe('deny');
    });
  });

  describe('AUTO_ALLOW_LAYERS bypass closed', () => {
    it('denies sudo reached via a chain-local variable resolving to timeout', () => {
      const result = eval_('V=timeout; $V 5 sudo rm -rf /');
      expect(result.decision).toBe('deny');
      expect(result.details[0]?.matchedRule).not.toBe('chainResolved');
    });

    it('denies sudo reached via a relative-path timeout wrapper', () => {
      const result = eval_('./timeout 5 sudo rm -rf /');
      expect(result.decision).toBe('deny');
      expect(result.details[0]?.matchedRule).not.toBe('localBinary');
    });
  });

  describe('command -v/-V recognition (lookups, always allowed)', () => {
    it('does not trip the unresolved-flag path for command -v', () => {
      const result = eval_('command -v ls');
      expect(result.details[0]?.reason).not.toContain('could not be resolved safely');
      expect(result.details[0]?.matchedRule).toBe('command:lookup');
      expect(result.decision).toBe('allow');
    });

    it('does not trip the unresolved-flag path for command -V', () => {
      const result = eval_('command -V ls');
      expect(result.details[0]?.reason).not.toContain('could not be resolved safely');
      expect(result.details[0]?.matchedRule).toBe('command:lookup');
      expect(result.decision).toBe('allow');
    });

    it('allows command -V rm as a lookup regardless of rm rule', () => {
      const result = eval_('command -V rm');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.matchedRule).toBe('command:lookup');
    });

    it('bare command rm still recurses to rm evaluation, not lookup', () => {
      const result = eval_('command rm');
      expect(result.details[0]?.matchedRule).not.toBe('command:lookup');
      expect(result.details[0]?.matchedRule).toBe('command:subcommand');
    });

    it('command rm -rf -v /important recurses to rm, never allows, -v is rm flag not lookup', () => {
      const result = eval_('command rm -rf -v /important');
      expect(result.decision).not.toBe('allow');
      expect(result.details[0]?.matchedRule).not.toBe('command:lookup');
      expect(result.details[0]?.matchedRule).toBe('command:subcommand');
    });
  });

  describe('command -p benign transparency', () => {
    it('allows ls wrapped by command -p, reason names the inner command', () => {
      const result = eval_('command -p ls');
      expect(result.decision).toBe('allow');
      expect(result.details[0]?.reason).toContain('ls');
    });
  });

  describe('watch -x inner-command extraction', () => {
    it('denies sudo wrapped by watch -x bash -c "..."', () => {
      expect(eval_('watch -x bash -c "sudo rm -rf /"').decision).toBe('deny');
    });

    it('allows watch -x echo with embedded shell syntax in a single argv token', () => {
      // -x/--exec preserves the quoted argument as a single argv token passed to echo,
      // so the embedded `;rm -rf /` is never parsed as a second chained command.
      expect(eval_('watch -x echo "ls;rm -rf /"').decision).toBe('allow');
    });

    it('denies the default, non -x watch form that reparses the quoted string', () => {
      // The default path joins and reparses the quoted string as shell syntax, so
      // `;sudo ls` becomes a second, alwaysDeny command in the chain.
      // (`rm -rf /` is an argPattern ask, not a deny, so it cannot pin this.)
      expect(eval_("watch 'echo ls;sudo ls'").decision).toBe('deny');
    });
  });

  describe('AUTO_ALLOW_LAYERS bypass closed for env', () => {
    it('denies sudo reached via a chain-local variable resolving to env', () => {
      const result = eval_('V=env; $V sudo rm -rf /');
      expect(result.decision).toBe('deny');
      expect(result.details[0]?.matchedRule).not.toBe('chainResolved');
    });

    it('denies sudo reached via a relative-path env wrapper', () => {
      const result = eval_('./env sudo rm -rf /');
      expect(result.decision).toBe('deny');
      expect(result.details[0]?.matchedRule).not.toBe('localBinary');
    });
  });

  describe('unresolvable flag fails safe to ask, never allow (nice/watch/command/time/nohup)', () => {
    it('asks on an unknown nice flag', () => {
      const result = eval_('nice --bogus-flag dd if=/dev/zero of=/dev/sda');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('could not be resolved safely');
    });

    it('asks on an unknown watch flag', () => {
      const result = eval_('watch --bogus-flag sudo rm -rf x');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('could not be resolved safely');
    });

    it('asks on an unknown command flag', () => {
      const result = eval_('command --bogus-flag sudo su');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('could not be resolved safely');
    });

    it('asks on an unknown nohup flag', () => {
      const result = eval_('nohup --bogus-flag mkfs /dev/sda');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('could not be resolved safely');
    });

    it('asks on an unknown time flag via a path-qualified time invocation', () => {
      // A path-qualified `/usr/bin/time` is normalized to `time` before dispatch
      // (independent of the args.ts makeCommand fix), so this reaches the time
      // runner's own subcommand dispatch, unlike the bare `time` keyword form.
      const result = eval_('/usr/bin/time --bogus-flag sudo ls');
      expect(result.details[0]?.matchedRule).toBe('time:subcommand');
    });
  });

  describe('env dangerous-exec-env regression', () => {
    it('asks on env LD_PRELOAD=x.so ls', () => {
      const result = eval_('env LD_PRELOAD=x.so ls');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('dangerous environment variable');
    });
  });

  describe('fromProjectConfig propagation through the uv run wrapper', () => {
    it('propagates fromProjectConfig from the inner evaluation to the uv-run-wrapped result', () => {
      const projectLayer = {
        fromProject: true,
        alwaysAllow: [],
        alwaysDeny: [],
        rules: [{ command: 'my-custom-tool', default: 'ask' as const }],
      };
      const result = evalWith('uv run my-custom-tool --danger', {
        layers: [projectLayer, ...DEFAULT_CONFIG.layers],
      });
      expect(result.decision).toBe('ask');
      expect(result.fromProjectConfig).toBe(true);
    });

    it('does not mark fromProjectConfig when the inner evaluation is sourced purely from defaults', () => {
      const result = eval_('uv run ls');
      expect(result.fromProjectConfig).not.toBe(true);
    });
  });

  describe('fromProjectConfig propagation through other wrapper commands (R18)', () => {
    const projectLayer = {
      fromProject: true,
      alwaysAllow: [],
      alwaysDeny: [],
      rules: [{ command: 'my-custom-tool', default: 'ask' as const }],
    };

    it('propagates fromProjectConfig through xargs', () => {
      const result = evalWith('xargs my-custom-tool --danger', {
        layers: [projectLayer, ...DEFAULT_CONFIG.layers],
      });
      expect(result.decision).toBe('ask');
      expect(result.fromProjectConfig).toBe(true);
    });

    it('propagates fromProjectConfig through find -exec', () => {
      const result = evalWith('find . -exec my-custom-tool --danger \\;', {
        layers: [projectLayer, ...DEFAULT_CONFIG.layers],
      });
      expect(result.decision).toBe('ask');
      expect(result.fromProjectConfig).toBe(true);
    });

    it('propagates fromProjectConfig through npx (recursing into a script-evaluator command)', () => {
      const nodeProjectLayer = {
        fromProject: true,
        alwaysAllow: [],
        alwaysDeny: [],
        rules: [{ command: 'node', default: 'ask' as const }],
      };
      const result = evalWith('npx node --some-unrecognized-flag', {
        layers: [nodeProjectLayer, ...DEFAULT_CONFIG.layers],
      });
      expect(result.decision).toBe('ask');
      expect(result.fromProjectConfig).toBe(true);
    });
  });

  describe('path-qualified inner commands match alwaysDeny the same as bare names', () => {
    it('denies a path-qualified sudo wrapped by timeout', () => {
      expect(eval_('timeout 5 /usr/bin/sudo ls').decision).toBe('deny');
    });

    it('denies a path-qualified shutdown wrapped by nohup', () => {
      expect(eval_('nohup /usr/sbin/shutdown now').decision).toBe('deny');
    });

    it('denies a path-qualified sudo wrapped by xargs', () => {
      expect(eval_('xargs /usr/bin/sudo ls').decision).toBe('deny');
    });

    it('denies a path-qualified sudo wrapped by find -exec', () => {
      expect(eval_('find . -exec /bin/sudo ls \\;').decision).toBe('deny');
    });
  });

  describe('command -v/-V lookup requires an unqualified shell builtin (R4)', () => {
    it('does not grant the lookup shortcut for a path-qualified command -v', () => {
      const result = eval_('/usr/bin/command -v frobnicate-unknown-tool');
      expect(result.details[0]?.matchedRule).not.toBe('command:lookup');
      expect(result.decision).toBe('ask');
    });

    it('does not grant the lookup shortcut for a path-qualified command -V', () => {
      const result = eval_('/usr/bin/command -V frobnicate-unknown-tool');
      expect(result.details[0]?.matchedRule).not.toBe('command:lookup');
      expect(result.decision).toBe('ask');
    });

    it('still grants the lookup shortcut for the unqualified command builtin', () => {
      const result = eval_('command -v ls');
      expect(result.details[0]?.matchedRule).toBe('command:lookup');
      expect(result.decision).toBe('allow');
    });
  });

  describe('shell -c unwrap requires an unqualified or system shell executable (R5)', () => {
    it('does not unwrap a bash -c body of an unknown-path shell behind timeout', () => {
      const result = eval_('timeout 5 /tmp/evil/bash -c "ls"');
      expect(result.decision).toBe('ask');
      expect(result.details[0]?.reason).not.toContain('"ls"');
    });

    it('does not unwrap a bash -c body of an unknown-path shell behind xargs', () => {
      const result = eval_('xargs /tmp/evil/bash -c "ls"');
      expect(result.decision).toBe('ask');
      expect(result.details[0]?.reason).not.toContain('"ls"');
    });

    it.each([
      'timeout 5 /bin/bash -c "sudo ls"',
      'xargs /bin/bash -c "sudo ls"',
      'timeout 5 /usr/bin/bash -c "sudo ls"',
      'nohup /bin/sh -c "sudo ls"',
    ])('keeps the inner deny for a system shell in: %s', (cmd) => {
      expect(eval_(cmd).decision).toBe('deny');
    });

    it('still unwraps the unqualified bash -c body behind timeout', () => {
      const result = eval_('timeout 5 bash -c "sudo rm -rf /"');
      expect(result.decision).toBe('deny');
    });

    it('still unwraps the unqualified bash -c body behind xargs', () => {
      const result = eval_('xargs bash -c "sudo rm -rf /"');
      expect(result.decision).toBe('deny');
    });
  });

  describe('watch single-quoted body: assignment-shape guard gated off, numeric guard stays', () => {
    it('denies a single-quoted dd invocation reparsed as the inner command', () => {
      expect(eval_("watch 'dd if=/dev/zero of=/dev/sda'").decision).toBe('deny');
    });

    it('allows a single-quoted ls invocation with an assignment-shaped flag value', () => {
      expect(eval_("watch -n 2 'ls --color=auto'").decision).toBe('allow');
    });

    it('allows a single-quoted plain env-assignment-only body with no substitution', () => {
      expect(eval_("watch 'FOO=bar'").decision).toBe('allow');
    });

    it('denies a single-quoted env-assignment body containing a command substitution', () => {
      expect(eval_("watch 'FOO=$(sudo rm -rf /)'").decision).toBe('deny');
    });

    it('denies watch -x exec-mode dd, unchanged from the non-singleStringArg path', () => {
      expect(eval_('watch -x dd if=/dev/zero of=/dev/sda').decision).toBe('deny');
    });

    it('still asks on a numeric unresolvable inner token for watch', () => {
      const result = eval_('watch 123');
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('could not be resolved safely');
    });
  });

  describe('a too-deep inner shell -c body fails safe instead of falling back to the shell itself (D1)', () => {
    // 10000 levels of nested `if true; then ... fi` reliably throws a
    // RangeError in unbash's AST recursion when parsed directly in-process
    // (measured directly against parseCommand: 5000 still parses cleanly,
    // 10000+ reliably overflows to tooDeep/parseError).
    const TOO_DEEP_INNER = `${'if true; then '.repeat(10000)}echo hi${'; fi'.repeat(10000)}`;

    it('xargs sh -c "<too-deep inner>" asks, not the bare-sh decision', () => {
      const wrapped = eval_(`xargs sh -c "${TOO_DEEP_INNER}"`);
      expect(wrapped.decision).toBe('ask');
      expect(wrapped.reason).toContain('could not be resolved safely');

      const bareSh = eval_('xargs sh');
      expect(wrapped.decision === bareSh.decision && wrapped.reason === bareSh.reason).toBe(false);
    });

    it('timeout 5 sh -c "<too-deep inner>" asks, not the bare-sh decision', () => {
      const wrapped = eval_(`timeout 5 sh -c "${TOO_DEEP_INNER}"`);
      expect(wrapped.decision).toBe('ask');
      expect(wrapped.reason).toContain('could not be resolved safely');

      const bareSh = eval_('timeout 5 sh');
      expect(wrapped.decision === bareSh.decision && wrapped.reason === bareSh.reason).toBe(false);
    });

    it('watch\'s own joined-string reparse already fails safe on a too-deep body (contrast, no fix needed here)', () => {
      // watch (without -x) joins its args into one string and reparses it
      // (the singleStringArg path) - this is the already-correct sibling
      // behavior this task's fix must match, not change.
      const result = eval_(`watch "${TOO_DEEP_INNER}"`);
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('could not be resolved safely');
    });

    it('xargs sh -c "<safe, parseable inner>" still evaluates the inner command, no regression', () => {
      // Not too deep: a plain, cleanly parseable inner body. Using a
      // sudo payload (as the existing "still unwraps ... behind xargs"
      // tests above already do for bash) proves the wrapper judges the
      // inner content itself, not sh as an opaque command - a wrong
      // implementation that always falls back to judging sh would ask
      // or allow here instead of denying.
      const result = eval_('xargs sh -c "sudo rm -rf /"');
      expect(result.decision).toBe('deny');
    });
  });
});
