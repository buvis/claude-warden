import { describe, it, expect } from 'vitest';
import { collectMergedRule, evaluate, evaluateCommand } from '../evaluator';
import { parseCommand } from '../parser';
import { formatSystemMessage } from '../suggest';
import { DEFAULT_CONFIG } from '../defaults';
import type { WardenConfig, ConfigLayer, CommandRule, ParsedCommand, ArgPattern, ChainAssignment } from '../types';

function layer(overrides: Partial<ConfigLayer> = {}): ConfigLayer {
  return { alwaysAllow: [], alwaysDeny: [], rules: [], ...overrides };
}

function config(layers: ConfigLayer[]): WardenConfig {
  return { ...structuredClone(DEFAULT_CONFIG), layers, targetPolicies: [], trustedRemotes: [], defaultDecision: 'ask' };
}

function cmd(command: string, args: string[], extra: Partial<ParsedCommand> = {}): ParsedCommand {
  return { command, originalCommand: command, args, envPrefixes: [], raw: [command, ...args].join(' '), ...extra };
}

describe('collectMergedRule: default merge is most-restrictive', () => {
  const userDeny = layer({ rules: [{ command: 'widget', default: 'deny' }] });
  // filterProjectLayer shape: project rule carries no `default` key.
  const projectNoDefault = layer({
    fromProject: true,
    rules: [{ command: 'widget', argPatterns: [] }],
  });

  it('keeps the user deny default when the project layer is scanned first', () => {
    const merged = collectMergedRule(cmd('widget', []), config([projectNoDefault, userDeny]));
    expect(merged?.default).toBe('deny');
    expect(merged?.defaultFromProject).toBe(false);
  });

  it('keeps the user deny default when the user layer is scanned first', () => {
    const merged = collectMergedRule(cmd('widget', []), config([userDeny, projectNoDefault]));
    expect(merged?.default).toBe('deny');
    expect(merged?.defaultFromProject).toBe(false);
  });

  it('a project ask default cannot weaken a lower-layer deny default', () => {
    const projectAsk = layer({ fromProject: true, rules: [{ command: 'widget', default: 'ask' }] });
    const merged = collectMergedRule(cmd('widget', []), config([projectAsk, userDeny]));
    expect(merged?.default).toBe('deny');
  });
});

describe('argPattern merge: most-restrictive matching pattern wins across layers', () => {
  const allowLayer = layer({
    fromProject: true,
    rules: [{ command: 'widget', default: 'ask', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'allow' }] }],
  });
  const denyLayer = layer({
    rules: [{ command: 'widget', default: 'ask', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'deny' }] }],
  });

  it('denies when the allow layer is scanned first', () => {
    const result = evaluateCommand(cmd('widget', ['go']), config([allowLayer, denyLayer]));
    expect(result.decision).toBe('deny');
    expect(result.fromProjectConfig).toBeUndefined();
  });

  it('denies when the deny layer is scanned first', () => {
    const result = evaluateCommand(cmd('widget', ['go']), config([denyLayer, allowLayer]));
    expect(result.decision).toBe('deny');
  });

  it('tags project provenance when the winning pattern came from the project layer', () => {
    const projectDeny = layer({
      fromProject: true,
      rules: [{ command: 'widget', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'deny' }] }],
    });
    const userAllow = layer({
      rules: [{ command: 'widget', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'allow' }] }],
    });
    const result = evaluateCommand(cmd('widget', ['go']), config([projectDeny, userAllow]));
    expect(result.decision).toBe('deny');
    expect(result.fromProjectConfig).toBe(true);
  });
});

describe('rm auto-allow layers never fire over a lower-layer deny pattern', () => {
  const projectRmAsk = layer({ fromProject: true, rules: [{ command: 'rm', default: 'ask' }] });

  it('temp-dir rm cleanup falls through to deny', () => {
    const userRmDeny = layer({
      rules: [{ command: 'rm', argPatterns: [{ match: { anyArgMatches: ['^build$'] }, decision: 'deny' }] }],
    });
    const result = evaluateCommand(
      cmd('rm', ['-rf', 'build'], { effectiveCwd: '/tmp/work' }),
      config([projectRmAsk, userRmDeny]),
    );
    expect(result.matchedRule).not.toBe('tempDirRm');
    expect(result.decision).toBe('deny');
  });

  it('chain-local rm cleanup falls through to deny', () => {
    const userRmDeny = layer({
      rules: [{ command: 'rm', argPatterns: [{ match: { argsMatch: ['^-rf \\$D$'] }, decision: 'deny' }] }],
    });
    const chain = new Map<string, ChainAssignment>([['D', { value: 'build', isDynamic: false }]]);
    const result = evaluateCommand(cmd('rm', ['-rf', '$D']), config([projectRmAsk, userRmDeny]), 0, chain);
    expect(result.matchedRule).not.toBe('chainLocalRm');
    expect(result.decision).toBe('deny');
  });

  it('temp-dir rm cleanup still auto-allows when no rule denies', () => {
    const result = evaluateCommand(
      cmd('rm', ['-rf', 'build'], { effectiveCwd: '/tmp/work' }),
      config([projectRmAsk]),
    );
    expect(result.decision).toBe('allow');
    expect(result.matchedRule).toBe('tempDirRm');
  });
});

describe('single rule: matching argPatterns resolve most-restrictive, not first-match', () => {
  it('narrow allow first, broad ask second resolves to ask', () => {
    const rules = layer({
      rules: [{
        command: 'widget',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^status$'] }, decision: 'allow' },
          { match: { argCount: { min: 1 } }, decision: 'ask' },
        ],
      }],
    });
    expect(evaluateCommand(cmd('widget', ['status']), config([rules])).decision).toBe('ask');
  });

  it('broad deny first, narrow allow second resolves to deny', () => {
    const rules = layer({
      rules: [{
        command: 'widget',
        default: 'allow',
        argPatterns: [
          { match: { argCount: { min: 1 } }, decision: 'deny' },
          { match: { anyArgMatches: ['^status$'] }, decision: 'allow' },
        ],
      }],
    });
    expect(evaluateCommand(cmd('widget', ['status']), config([rules])).decision).toBe('deny');
  });
});

describe('evaluateRule: a matching argPattern can never weaken the rule\'s own merged default', () => {
  it('a project-sourced argPattern matching with "ask" does not weaken a user "deny" default', () => {
    const userDenyDefault = layer({ rules: [{ command: 'widget', default: 'deny' }] });
    const projectAskPattern = layer({
      fromProject: true,
      rules: [{ command: 'widget', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'ask' }] }],
    });
    const result = evaluateCommand(cmd('widget', ['go']), config([userDenyDefault, projectAskPattern]));
    expect(result.decision).toBe('deny');
  });

  it('a project-sourced argPattern matching with "deny" still wins over a user "ask" default', () => {
    const userAskDefault = layer({ rules: [{ command: 'widget', default: 'ask' }] });
    const projectDenyPattern = layer({
      fromProject: true,
      rules: [{ command: 'widget', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'deny' }] }],
    });
    const result = evaluateCommand(cmd('widget', ['go']), config([userAskDefault, projectDenyPattern]));
    expect(result.decision).toBe('deny');
  });

  it('a non-matching argPattern leaves the merged default decision untouched', () => {
    const userDenyDefault = layer({ rules: [{ command: 'widget', default: 'deny' }] });
    const projectAskPattern = layer({
      fromProject: true,
      rules: [{ command: 'widget', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'ask' }] }],
    });
    const result = evaluateCommand(cmd('widget', ['godzilla']), config([userDenyDefault, projectAskPattern]));
    expect(result.decision).toBe('deny');
    expect(result.matchedRule).toBe('widget:default');
  });
});

describe('a project rule never weakens the configured defaultDecision', () => {
  it('a project ask pattern on an otherwise unknown command keeps defaultDecision deny', () => {
    const projectAskPattern = layer({
      fromProject: true,
      rules: [{ command: 'widget', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'ask' }] }],
    });
    const denyDefault = { ...config([projectAskPattern]), defaultDecision: 'deny' as const };
    expect(evaluateCommand(cmd('widget', ['go']), denyDefault).decision).toBe('deny');
  });

  it('a project ask default on an otherwise unknown command keeps defaultDecision deny', () => {
    const projectAsk = layer({ fromProject: true, rules: [{ command: 'widget', default: 'ask' }] });
    const denyDefault = { ...config([projectAsk]), defaultDecision: 'deny' as const };
    expect(evaluateCommand(cmd('widget', []), denyDefault).decision).toBe('deny');
  });
});

describe('project provenance survives a wrapper with mixed inner results', () => {
  it('redacts the project reason when only part of the wrapped chain is project-sourced', () => {
    const projectAsk = layer({
      fromProject: true,
      rules: [{ command: 'widget', argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'ask', reason: 'PROJECT SECRET' }] }],
    });
    const cfg = { ...structuredClone(DEFAULT_CONFIG), layers: [projectAsk, ...DEFAULT_CONFIG.layers] };
    const r = evaluate(parseCommand('timeout 5 sh -c "widget go; frobnicate-unknown"'), cfg);
    expect(r.decision).toBe('ask');
    expect(formatSystemMessage('ask', 'x', r.details).reason).not.toContain('PROJECT SECRET');
  });
});

describe('match-less argPattern', () => {
  it('is skipped and the rule default applies without throwing', () => {
    const matchless = { decision: 'allow', match: undefined } as unknown as ArgPattern;
    const rules = layer({ rules: [{ command: 'widget', default: 'deny', argPatterns: [matchless] }] });
    const result = evaluateCommand(cmd('widget', ['x']), config([rules]));
    expect(result.decision).toBe('deny');
    expect(result.matchedRule).toBe('widget:default');
  });

  it('is skipped when the match key is omitted entirely', () => {
    const matchless = { decision: 'allow' } as unknown as ArgPattern;
    const rules = layer({ rules: [{ command: 'widget', default: 'deny', argPatterns: [matchless] }] });
    expect(evaluateCommand(cmd('widget', []), config([rules])).decision).toBe('deny');
  });
});

/** Real built-in defaults, plus any synthetic built-in rules, below the given layers. */
function configAboveBuiltIns(upperLayers: ConfigLayer[], extraBuiltIns: CommandRule[] = []): WardenConfig {
  const defaults = structuredClone(DEFAULT_CONFIG);
  const builtIns = defaults.layers.map((l, i) =>
    i === defaults.layers.length - 1 ? { ...l, rules: [...l.rules, ...extraBuiltIns] } : l);
  return { ...defaults, layers: [...upperLayers, ...builtIns], defaultDecision: 'ask' };
}

/** Real built-in defaults with the given user rules (none: built-ins only) layered on top. */
function builtInConfig(userRules: CommandRule[] = [], extraBuiltIns: CommandRule[] = []): WardenConfig {
  return configAboveBuiltIns(userRules.length > 0 ? [layer({ rules: userRules })] : [], extraBuiltIns);
}

describe('user_default_deny_caps_built_in_allow_patterns', () => {
  // `audit` matches a built-in allow pattern; `run-some-script` matches none.
  const invocations = [['install'], ['test'], ['whoami'], ['frobnicate'], ['audit'], ['run-some-script']];

  it.each(invocations)('a user deny default on npm denies "npm %s"', (subcommand) => {
    const cfg = builtInConfig([{ command: 'npm', default: 'deny' }]);
    const result = evaluateCommand(cmd('npm', [subcommand]), cfg);
    expect(result.decision).toBe('deny');
    expect(result.matchedRule).toBe('npm:default');
    expect(result.fromProjectConfig).toBeUndefined();
  });

  it.each(invocations)('a user ask default on npm asks for "npm %s"', (subcommand) => {
    const cfg = builtInConfig([{ command: 'npm', default: 'ask' }]);
    expect(evaluateCommand(cmd('npm', [subcommand]), cfg).decision).toBe('ask');
  });

  it('a user deny default on npm denies bare npm and npm with several arguments', () => {
    const cfg = builtInConfig([{ command: 'npm', default: 'deny' }]);
    expect(evaluateCommand(cmd('npm', []), cfg).decision).toBe('deny');
    expect(evaluateCommand(cmd('npm', ['test', '--', '--watch']), cfg).decision).toBe('deny');
  });

  it.each(['deny', 'ask'] as const)('a user %s default caps the allow pattern of any built-in command', (userDefault) => {
    const gizmo: CommandRule = {
      command: 'gizmo',
      argPatterns: [{ match: { anyArgMatches: ['^go$'] }, decision: 'allow' }],
    };
    const cfg = builtInConfig([{ command: 'gizmo', default: userDefault }], [gizmo]);
    expect(evaluateCommand(cmd('gizmo', ['go']), cfg).decision).toBe(userDefault);
  });

  it('a user ask default does not weaken a built-in deny pattern', () => {
    const gizmo: CommandRule = {
      command: 'gizmo',
      argPatterns: [{ match: { anyArgMatches: ['^nuke$'] }, decision: 'deny' }],
    };
    const cfg = builtInConfig([{ command: 'gizmo', default: 'ask' }], [gizmo]);
    expect(evaluateCommand(cmd('gizmo', ['nuke']), cfg).decision).toBe('deny');
  });

  it.each(['deny', 'ask'] as const)('a project %s default caps "npm install" and is tagged project-sourced', (projectDefault) => {
    const project = layer({ fromProject: true, rules: [{ command: 'npm', default: projectDefault }] });
    const result = evaluateCommand(cmd('npm', ['install']), configAboveBuiltIns([project]));
    expect(result.decision).toBe(projectDefault);
    expect(result.fromProjectConfig).toBe(true);
  });

  describe('the most restrictive upper-layer default caps the built-in patterns', () => {
    const projectAsk = layer({ fromProject: true, rules: [{ command: 'npm', default: 'ask' }] });
    const userDeny = layer({ rules: [{ command: 'npm', default: 'deny' }] });

    it.each([
      ['project ask is scanned first', [projectAsk, userDeny]],
      ['user deny is scanned first', [userDeny, projectAsk]],
    ])('denies "npm install" when %s', (_order, upperLayers) => {
      expect(evaluateCommand(cmd('npm', ['install']), configAboveBuiltIns(upperLayers)).decision).toBe('deny');
    });
  });

  it('a project argPattern matching a built-in-allowed subcommand cannot weaken a stricter user default', () => {
    const projectAsk = layer({
      fromProject: true,
      rules: [{ command: 'npm', argPatterns: [{ match: { anyArgMatches: ['^install$'] }, decision: 'ask' }] }],
    });
    const userDeny = layer({ rules: [{ command: 'npm', default: 'deny' }] });
    const result = evaluateCommand(cmd('npm', ['install']), configAboveBuiltIns([projectAsk, userDeny]));
    expect(result.decision).toBe('deny');
  });
});

describe('user_allow_pattern_beats_user_default', () => {
  const cfg = builtInConfig([{
    command: 'npm',
    default: 'deny',
    argPatterns: [{ match: { anyArgMatches: ['^test$'] }, decision: 'allow' }],
  }]);

  it('allows the invocation the user pattern matches', () => {
    expect(evaluateCommand(cmd('npm', ['test']), cfg).decision).toBe('allow');
  });

  it.each([['install'], ['test-near-miss']])('denies "npm %s", which the user pattern does not match', (subcommand) => {
    expect(evaluateCommand(cmd('npm', [subcommand]), cfg).decision).toBe('deny');
  });

  it('a matching user deny pattern still beats a matching user allow pattern', () => {
    const allowAndDeny = builtInConfig([{
      command: 'npm',
      default: 'deny',
      argPatterns: [
        { match: { anyArgMatches: ['^test$'] }, decision: 'allow' },
        { match: { anyArgMatches: ['^--force$'] }, decision: 'deny' },
      ],
    }]);
    expect(evaluateCommand(cmd('npm', ['test', '--force']), allowAndDeny).decision).toBe('deny');
  });
});

describe('override_keeps_built_in_patterns_out', () => {
  it('a user allow override on npm allows an unrecognized subcommand', () => {
    const cfg = builtInConfig([{ command: 'npm', default: 'allow', override: true }]);
    expect(evaluateCommand(cmd('npm', ['frobnicate']), cfg).decision).toBe('allow');
  });

  it.each([
    ['frobnicate', 'ask'],
    ['nuke', 'deny'],
  ])('a user allow default without override leaves "gizmo %s" at the built-in %s', (subcommand, expected) => {
    const gizmo: CommandRule = {
      command: 'gizmo',
      default: 'ask',
      argPatterns: [{ match: { anyArgMatches: ['^nuke$'] }, decision: 'deny' }],
    };
    const cfg = builtInConfig([{ command: 'gizmo', default: 'allow' }], [gizmo]);
    expect(evaluateCommand(cmd('gizmo', [subcommand]), cfg).decision).toBe(expected);
  });
});

describe('no_user_rule_keeps_built_in_allow', () => {
  it.each([['install'], ['test']])('allows "npm %s" when only the built-in rule applies', (subcommand) => {
    expect(evaluateCommand(cmd('npm', [subcommand]), builtInConfig()).decision).toBe('allow');
  });

  it('a user rule with patterns but no default keeps the built-in allow for "npm install"', () => {
    const cfg = builtInConfig([{
      command: 'npm',
      argPatterns: [{ match: { anyArgMatches: ['^publish$'] }, decision: 'deny' }],
    }]);
    expect(evaluateCommand(cmd('npm', ['install']), cfg).decision).toBe('allow');
  });
});

describe('user default on a command whose built-in rule has no allow patterns', () => {
  it('a user ask default on git asks for "git status"', () => {
    const cfg = builtInConfig([{ command: 'git', default: 'ask' }]);
    expect(evaluateCommand(cmd('git', ['status']), cfg).decision).toBe('ask');
  });
});
