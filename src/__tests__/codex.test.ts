import { describe, expect, it } from 'vitest';
import { buildCodexRuleRecords, generateCodexRules } from '../codex';
import { wardenEvalWithConfig } from '../core';
import { DEFAULT_CONFIG } from '../defaults';
import type { WardenConfig } from '../types';

function baseConfig(layers: WardenConfig['layers']): WardenConfig {
  return {
    layers,
    trustedRemotes: [],
    targetPolicies: [],
    defaultDecision: 'ask',
    askOnSubshell: true,
    notifyOnAsk: false,
    notifyOnDeny: true,
    audit: false,
    auditPath: '',
    auditAllowDecisions: false,
  };
}

describe('buildCodexRuleRecords', () => {
  it('maps allow/ask/deny to effective command decisions', () => {
    const config = baseConfig([
      {
        alwaysAllow: ['git'],
        alwaysDeny: ['sudo'],
        rules: [{ command: 'npm', default: 'ask' }],
      },
    ]);

    const records = buildCodexRuleRecords(config);
    expect(records).toContainEqual(expect.objectContaining({ command: 'git', decision: 'allow' }));
    expect(records).toContainEqual(expect.objectContaining({ command: 'sudo', decision: 'deny' }));
    expect(records).toContainEqual(expect.objectContaining({ command: 'npm', decision: 'ask' }));
  });

  it('respects warden layer precedence (higher layer first)', () => {
    const config = baseConfig([
      { alwaysAllow: ['echo'], alwaysDeny: [], rules: [] },
      { alwaysAllow: [], alwaysDeny: ['echo'], rules: [] },
    ]);

    const records = buildCodexRuleRecords(config);
    expect(records).toContainEqual(expect.objectContaining({ command: 'echo', decision: 'allow' }));
  });
});

describe('generateCodexRules', () => {
  it('emits valid prefix_rule decisions for codex', () => {
    const config = baseConfig([
      {
        alwaysAllow: ['git'],
        alwaysDeny: ['sudo'],
        rules: [{ command: 'npm', default: 'ask' }],
      },
    ]);

    const output = generateCodexRules(config);
    expect(output).toContain('prefix_rule(pattern = ["git"], decision = "allow"');
    expect(output).toContain('prefix_rule(pattern = ["sudo"], decision = "forbidden"');
    expect(output).toContain('prefix_rule(pattern = ["npm"], decision = "prompt"');
  });
});

function line(command: string, decision: string): string {
  return `prefix_rule(pattern = [${JSON.stringify(command)}], decision = ${JSON.stringify(decision)}`;
}

function allowLineNames(output: string): string[] {
  const names: string[] = [];
  for (const row of output.split('\n')) {
    const match = /^prefix_rule\(pattern = \[("(?:[^"\\]|\\.)*")\], decision = "allow"/.exec(row);
    if (match) names.push(JSON.parse(match[1]) as string);
  }
  return names;
}

describe('codex export is never looser than warden', () => {
  it('exports_prompt_for_commands_with_argument_rules', () => {
    const output = generateCodexRules(DEFAULT_CONFIG);
    for (const name of ['rm', 'git', 'sed', 'curl', 'mv', 'tee']) {
      expect(output).not.toContain(line(name, 'allow'));
      expect(output).toContain(line(name, 'prompt'));
    }
  });

  it('keeps commands without argument rules as allow in the default export', () => {
    const output = generateCodexRules(DEFAULT_CONFIG);
    expect(output).toContain(line('ls', 'allow'));
    expect(output).toContain(line('cat', 'allow'));
  });

  it('exports prompt when any layer has a non-allow default rule for an allowed name', () => {
    const config = baseConfig([
      { alwaysAllow: ['echo', 'echoes'], alwaysDeny: [], rules: [] },
      { alwaysAllow: [], alwaysDeny: [], rules: [{ command: 'echo', default: 'ask' }] },
    ]);

    const output = generateCodexRules(config);
    expect(output).toContain(line('echo', 'prompt'));
    expect(output).not.toContain(line('echo', 'allow'));
    expect(output).toContain(line('echoes', 'allow'));
  });

  it('keeps allow for a rule whose default is allow and has no argument patterns', () => {
    const config = baseConfig([
      { alwaysAllow: [], alwaysDeny: [], rules: [{ command: 'jq', default: 'allow' }, { command: 'yq', default: 'ask' }] },
    ]);

    const output = generateCodexRules(config);
    expect(output).toContain(line('jq', 'allow'));
    expect(output).toContain(line('yq', 'prompt'));
  });

  it('exports_prompt_for_transparent_runners', () => {
    const defaults = generateCodexRules(DEFAULT_CONFIG);
    for (const name of ['xargs', 'time']) {
      expect(defaults).not.toContain(line(name, 'allow'));
      expect(defaults).toContain(line(name, 'prompt'));
    }

    const runners = ['env', 'time', 'nice', 'nohup', 'timeout', 'watch', 'command', 'xargs', 'find', 'uv', 'npx', 'bunx', 'pnpx'];
    const nearMisses = ['envsubst', 'timer', 'finder', 'uvx', 'npxx'];
    const config = baseConfig([{ alwaysAllow: [...runners, ...nearMisses], alwaysDeny: [], rules: [] }]);

    const output = generateCodexRules(config);
    for (const name of runners) {
      expect(output).not.toContain(line(name, 'allow'));
      expect(output).toContain(line(name, 'prompt'));
    }
    for (const name of nearMisses) {
      expect(output).toContain(line(name, 'allow'));
    }
  });

  it('exports_prompt_for_a_name_that_evaluates_to_empty_command', () => {
    const config = baseConfig([{ alwaysAllow: ['!', 'ls'], alwaysDeny: [], rules: [] }]);
    expect(wardenEvalWithConfig('!', config)).toEqual(expect.objectContaining({ decision: 'allow', reason: 'Empty command' }));

    const output = generateCodexRules(config);
    expect(output).not.toContain(line('!', 'allow'));
    expect(output).toContain(line('!', 'prompt'));
    expect(output).toContain(line('ls', 'allow'));
  });

  it('keeps deny as forbidden and ask as prompt for runner names', () => {
    const config = baseConfig([{ alwaysAllow: [], alwaysDeny: ['nohup'], rules: [{ command: 'watch', default: 'ask' }] }]);

    const output = generateCodexRules(config);
    expect(output).toContain(line('nohup', 'forbidden'));
    expect(output).toContain(line('watch', 'prompt'));
  });

  it('expands_mkfs_glob_into_concrete_names', () => {
    const defaults = generateCodexRules(DEFAULT_CONFIG);
    expect(defaults).toContain(line('mkfs.ext4', 'forbidden'));
    expect(defaults).toContain(line('mkfs.xfs', 'forbidden'));
    expect(defaults).not.toContain('["mkfs.*"]');

    const config = baseConfig([{ alwaysAllow: ['ls'], alwaysDeny: ['mkfs.*'], rules: [] }]);
    const output = generateCodexRules(config);
    expect(output).toContain(line('mkfs.ext4', 'forbidden'));
    expect(output).toContain(line('mkfs.xfs', 'forbidden'));
    expect(output).not.toContain('["mkfs.*"]');
    expect(output).toContain(line('ls', 'allow'));
  });

  it('skips a deny glob with no known expansion with a comment line', () => {
    const config = baseConfig([{ alwaysAllow: [], alwaysDeny: ['zzqtool*', 'qqz?', 'sudo'], rules: [] }]);

    const output = generateCodexRules(config);
    const rows = output.split('\n');
    expect(rows).toContain('# skipped glob: zzqtool*');
    expect(rows).toContain('# skipped glob: qqz?');
    expect(output).not.toContain('["zzqtool*"]');
    expect(output).not.toContain('["qqz?"]');
    expect(output).not.toContain('# skipped glob: sudo');
    expect(output).toContain(line('sudo', 'forbidden'));
  });

  it('emits no prefix rules and no skipped-glob comments for an empty config', () => {
    const output = generateCodexRules(baseConfig([]));
    expect(output).not.toContain('prefix_rule(');
    expect(output).not.toContain('# skipped glob:');
  });

  it('export_allow_lines_have_no_argument_rules', () => {
    const names = allowLineNames(generateCodexRules(DEFAULT_CONFIG));
    expect(names).toContain('ls');
    expect(names).toContain('cat');
    expect(names).not.toContain('rm');

    for (const name of names) {
      expect(wardenEvalWithConfig(name, DEFAULT_CONFIG).decision, name).toBe('allow');
      for (const layer of DEFAULT_CONFIG.layers) {
        for (const rule of layer.rules) {
          if (rule.command !== name) continue;
          expect(rule.argPatterns ?? [], name).toHaveLength(0);
        }
      }
    }
  });
});
