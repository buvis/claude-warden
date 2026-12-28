import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import { generateAllowSnippet, generateFullAllowSnippet, generateSubcommandSnippet, generateMultiSubcommandSnippet, formatSystemMessage, formatSuggestionReport } from '../suggest';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';
import type { CommandEvalDetail, CommandRule, ConfigLayer, WardenConfig } from '../types';
import { aggregateAsks } from '../audit-analyze';
import type { AskGroup, AuditEntry } from '../audit-analyze';

describe('generateAllowSnippet', () => {
  it('generates alwaysAllow for alwaysDeny match', () => {
    const details: CommandEvalDetail[] = [
      { command: 'sudo', args: ['apt', 'install'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).toContain('alwaysAllow:');
    expect(snippet).toContain('"sudo"');
  });

  it('generates alwaysAllow for default match', () => {
    const details: CommandEvalDetail[] = [
      { command: 'my-tool', args: [], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).toContain('alwaysAllow:');
    expect(snippet).toContain('"my-tool"');
  });

  it('generates rules for argPattern match', () => {
    const details: CommandEvalDetail[] = [
      { command: 'npm', args: ['publish'], decision: 'ask', reason: 'modifies package registry', matchedRule: 'npm:argPattern' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).toContain('rules:');
    expect(snippet).toContain('"npm"');
    expect(snippet).toContain('default: allow');
  });

  it('generates rules for command default match', () => {
    const details: CommandEvalDetail[] = [
      { command: 'docker', args: ['run', 'ubuntu'], decision: 'ask', reason: 'modifies Docker state', matchedRule: 'docker:default' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).toContain('rules:');
    expect(snippet).toContain('"docker"');
  });

  it('skips allow decisions', () => {
    const details: CommandEvalDetail[] = [
      { command: 'cat', args: ['file'], decision: 'allow', reason: 'safe', matchedRule: 'alwaysAllow' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).toBe('');
  });

  it('handles mixed decisions', () => {
    const details: CommandEvalDetail[] = [
      { command: 'cat', args: ['file'], decision: 'allow', reason: 'safe', matchedRule: 'alwaysAllow' },
      { command: 'my-tool', args: [], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
      { command: 'npm', args: ['publish'], decision: 'ask', reason: 'modifies package registry', matchedRule: 'npm:argPattern' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).toContain('alwaysAllow:');
    expect(snippet).toContain('"my-tool"');
    expect(snippet).toContain('rules:');
    expect(snippet).toContain('"npm"');
    expect(snippet).not.toContain('"cat"');
  });

  it('deduplicates commands', () => {
    const details: CommandEvalDetail[] = [
      { command: 'my-tool', args: ['a'], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
      { command: 'my-tool', args: ['b'], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
    ];
    const snippet = generateAllowSnippet(details);
    const matches = snippet.match(/"my-tool"/g);
    expect(matches).toHaveLength(1);
  });
});

describe('generateFullAllowSnippet', () => {
  it('generates a rule with default: allow', () => {
    const snippet = generateFullAllowSnippet('npx');
    expect(snippet).toContain('rules:');
    expect(snippet).toContain('command: "npx"');
    expect(snippet).toContain('default: allow');
  });
});

describe('allow snippets override built-in rules', () => {
  const builtInRuleCommands = new Set(DEFAULT_CONFIG.layers.flatMap(l => l.rules.map(r => r.command)));

  function snippetRules(snippet: string): CommandRule[] {
    return (parse(snippet) as { rules: CommandRule[] }).rules;
  }

  // Pasted as the only content of ~/.claude/warden.yaml: user layer above the default layer.
  function userConfig(snippet: string): WardenConfig {
    const userLayer: ConfigLayer = { alwaysAllow: [], alwaysDeny: [], rules: snippetRules(snippet) };
    return { ...structuredClone(DEFAULT_CONFIG), layers: [userLayer, ...structuredClone(DEFAULT_CONFIG.layers)] };
  }

  it('snippet_for_built_in_command_includes_override', () => {
    // Every command with a built-in rule, read from DEFAULT_CONFIG, not a fixed list.
    expect(builtInRuleCommands.size).toBeGreaterThan(2);
    for (const command of ['npm', 'pnpm', 'terraform', 'go', 'rg']) {
      expect(builtInRuleCommands.has(command)).toBe(true);
    }
    for (const command of builtInRuleCommands) {
      const snippet = generateFullAllowSnippet(command);
      expect(snippet).toContain('default: allow');
      expect(snippet).toContain('override: true');
      expect(snippet).toContain('# override: true also drops the built-in argument checks for this command.');
      expect(snippetRules(snippet)).toEqual([{ command, default: 'allow', override: true }]);
      const fromDetail = generateAllowSnippet([
        { command, args: ['frobnicate'], decision: 'ask', reason: 'needs review', matchedRule: `${command}:default` },
      ]);
      expect(snippetRules(fromDetail)).toEqual([{ command, default: 'allow', override: true }]);
    }
  });

  it('snippet_for_unknown_command_has_no_override', () => {
    // 'npm-zorp' shares the 'npm' prefix, 'zorp-npm' and 'xnpm' end with 'npm',
    // and 'foo' and 'zz' are as short as built-ins such as 'go' or 'rg'.
    // None of them has a built-in rule of its own.
    const literalUnknown = ['zorptool', 'npm-zorp', 'zorp-npm', 'xnpm', 'foo', 'zz'];
    // Prefix, suffix and substring variants of every built-in name that are not built-ins themselves.
    const derivedUnknown = [...builtInRuleCommands]
      .flatMap(c => [`zorp-${c}`, `x${c}`, `${c}-zorp`, `${c}x`])
      .filter(c => !builtInRuleCommands.has(c));
    expect(derivedUnknown.length).toBeGreaterThan(builtInRuleCommands.size);
    for (const command of literalUnknown) {
      expect(builtInRuleCommands.has(command)).toBe(false);
    }
    for (const command of [...literalUnknown, ...derivedUnknown]) {
      const snippet = generateFullAllowSnippet(command);
      expect(snippet).toContain('default: allow');
      expect(snippet).not.toContain('override');
      expect(snippet).not.toContain('# override: true also drops the built-in argument checks for this command.');
      expect(snippetRules(snippet)).toEqual([{ command, default: 'allow' }]);
    }
    expect(builtInRuleCommands.has('kill')).toBe(true);
    expect(builtInRuleCommands.has('git')).toBe(true);
    // Both matchedRule shapes appear with and without override, so only the
    // command's built-in status can decide. The allow detail is dropped, the
    // alwaysDeny and default details go to alwaysAllow, and npm appears once.
    const mixed = generateAllowSnippet([
      { command: 'zorptool', args: ['go'], decision: 'ask', reason: 'needs review', matchedRule: 'zorptool:default' },
      { command: 'npm', args: ['publish'], decision: 'ask', reason: 'modifies package registry', matchedRule: 'npm:argPattern' },
      { command: 'kill', args: ['1234'], decision: 'ask', reason: 'needs review', matchedRule: 'kill:default' },
      { command: 'xnpm', args: ['publish'], decision: 'ask', reason: 'needs review', matchedRule: 'xnpm:argPattern' },
      { command: 'git', args: ['status'], decision: 'allow', reason: 'safe', matchedRule: 'git:default' },
      { command: 'sudo', args: ['ls'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny' },
      { command: 'my-tool', args: [], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
      { command: 'npm', args: ['unpublish'], decision: 'ask', reason: 'modifies package registry', matchedRule: 'npm:argPattern' },
    ]);
    expect(parse(mixed)).toEqual({
      alwaysAllow: ['sudo', 'my-tool'],
      rules: [
        { command: 'zorptool', default: 'allow' },
        { command: 'npm', default: 'allow', override: true },
        { command: 'kill', default: 'allow', override: true },
        { command: 'xnpm', default: 'allow' },
      ],
    });
    expect(mixed.match(/"npm"/g)).toHaveLength(1);
    expect(generateAllowSnippet([])).toBe('');
  });

  it('pasted_snippet_allows_npm_frobnicate', () => {
    // generateAllowSnippet output, built from the real evaluator details, must
    // also loosen the built-in rule once pasted.
    const asked = ['npm frobnicate', 'terraform apply', 'kill 1234'].map(raw => {
      const before = evaluate(parseCommand(raw), structuredClone(DEFAULT_CONFIG));
      expect(before.decision).not.toBe('allow');
      expect(before.details.length).toBeGreaterThan(0);
      for (const d of before.details) {
        expect(builtInRuleCommands.has(d.command)).toBe(true);
        expect(d.matchedRule).toMatch(/:(default|argPattern)$/);
      }
      return { raw, details: before.details };
    });
    for (const { raw, details } of asked) {
      const detailConfig = userConfig(generateAllowSnippet(details));
      expect(evaluate(parseCommand(raw), detailConfig).decision).toBe('allow');
    }
    expect(evaluate(parseCommand('npm frobnicate'), structuredClone(DEFAULT_CONFIG)).decision).not.toBe('allow');
    const npmConfig = userConfig(generateFullAllowSnippet('npm'));
    expect(evaluate(parseCommand('npm frobnicate'), npmConfig).decision).toBe('allow');
    // The pasted npm rule must not loosen a different built-in command.
    expect(evaluate(parseCommand('pnpm frobnicate'), npmConfig).decision).not.toBe('allow');
    const pnpmConfig = userConfig(generateFullAllowSnippet('pnpm'));
    expect(evaluate(parseCommand('pnpm frobnicate'), pnpmConfig).decision).toBe('allow');
  });
});

describe('deny advice chosen by cause (matchedLayer)', () => {
  it('argpattern_deny_advice_includes_override', () => {
    const details: CommandEvalDetail[] = [
      { command: 'git', args: ['commit', '--no-verify', '-m', 'x'], decision: 'deny', reason: '--no-verify bypasses git hooks', matchedRule: 'git:argPattern' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).toContain('rules:');
    expect(snippet).toContain('command: "git"');
    expect(snippet).toContain('default: allow');
    expect(snippet).toContain('override: true');
    expect(snippet).toContain('# override: true also drops the built-in argument checks for this command.');
  });

  it('user_always_deny_advice_says_remove_entry', () => {
    const details: CommandEvalDetail[] = [
      { command: 'git', args: ['status'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny', matchedLayer: 'user' },
    ];
    const snippet = generateAllowSnippet(details);
    expect(snippet).not.toContain('alwaysAllow:');
    expect(snippet).toContain('"git" is blocked by your own alwaysDeny in ~/.claude/warden.yaml. Remove that entry to allow it.');

    const projectDetails: CommandEvalDetail[] = [
      { command: 'git', args: ['status'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny', matchedLayer: 'project' },
    ];
    const projectSnippet = generateAllowSnippet(projectDetails);
    expect(projectSnippet).not.toContain('alwaysAllow:');
    expect(projectSnippet).toContain('A rule in .claude/warden.yaml of this project stops "git". Change it there, or add git to alwaysAllow of a trustedProjects entry in ~/.claude/warden.yaml.');
  });

  it('built_in_always_deny_advice_still_allows_sudo', () => {
    const detailsWithLayer: CommandEvalDetail[] = [
      { command: 'sudo', args: ['apt', 'install'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny', matchedLayer: 'default' },
    ];
    expect(generateAllowSnippet(detailsWithLayer)).toContain('alwaysAllow:');
    expect(generateAllowSnippet(detailsWithLayer)).toContain('"sudo"');

    // Legacy callers (no matchedLayer at all) keep today's behavior.
    const detailsNoLayer: CommandEvalDetail[] = [
      { command: 'sudo', args: ['apt', 'install'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny' },
    ];
    expect(generateAllowSnippet(detailsNoLayer)).toContain('alwaysAllow:');
    expect(generateAllowSnippet(detailsNoLayer)).toContain('"sudo"');
  });

  it('pasted_argpattern_advice_unblocks_the_command', () => {
    const raw = 'git commit --no-verify -m x';
    const before = evaluate(parseCommand(raw), structuredClone(DEFAULT_CONFIG));
    expect(before.decision).toBe('deny');
    const snippet = generateAllowSnippet(before.details);
    const userLayer: ConfigLayer = {
      alwaysAllow: [],
      alwaysDeny: [],
      rules: (parse(snippet) as { rules: CommandRule[] }).rules,
    };
    const config: WardenConfig = { ...structuredClone(DEFAULT_CONFIG), layers: [userLayer, ...structuredClone(DEFAULT_CONFIG.layers)] };
    expect(evaluate(parseCommand(raw), config).decision).toBe('allow');
  });

  // The layer comes from the real evaluator here, never from a hand-built detail.
  const layer = (over: Partial<ConfigLayer>): ConfigLayer => ({ alwaysAllow: [], alwaysDeny: [], rules: [], ...over });
  const withLayers = (...top: ConfigLayer[]): WardenConfig => ({ ...DEFAULT_CONFIG, layers: [...top, ...DEFAULT_CONFIG.layers] });

  it.each([
    ['user', withLayers(layer({ alwaysDeny: ['git'] })), 'by your own alwaysDeny'],
    ['project', withLayers(layer({ alwaysDeny: ['git'], fromProject: true }), layer({})), 'of this project stops "git"'],
  ])('following the %s alwaysDeny advice (remove the entry) unblocks the command', (matchedLayer, config, text) => {
    const { decision, details } = evaluate(parseCommand('git status'), config);
    expect([decision, details[0].matchedLayer]).toEqual(['deny', matchedLayer]);
    expect(generateAllowSnippet(details)).toContain(text);
    expect(evaluate(parseCommand('git status'), withLayers(layer({}))).decision).toBe('allow');
  });

  it.each([0, 1, 3])('pasting the built-in alwaysDeny advice unblocks the command with %i layers above the defaults', n => {
    const above = Array.from({ length: n }, () => layer({}));
    const { decision, details } = evaluate(parseCommand('sudo ls'), withLayers(...above));
    expect([decision, details[0].matchedLayer]).toEqual(['deny', 'default']);
    const { alwaysAllow } = parse(generateAllowSnippet(details)) as { alwaysAllow: string[] };
    expect(evaluate(parseCommand('sudo ls'), withLayers(layer({ alwaysAllow }), ...above)).decision).toBe('allow');
  });
});

describe('generateSubcommandSnippet', () => {
  it('generates argPattern rule for sub-command', () => {
    const snippet = generateSubcommandSnippet('mytool', 'clawhub');
    expect(snippet).toContain('command: "mytool"');
    expect(snippet).toContain('default: ask');
    expect(snippet).toContain("argsMatch: ['^clawhub( |$)']");
    expect(snippet).not.toContain('anyArgMatches');
    expect(snippet).toContain('decision: allow');
    expect(snippet).toContain('description: Allow mytool clawhub');
  });

  it('escapes regex special characters in sub-command', () => {
    const snippet = generateSubcommandSnippet('npm', 'some.pkg');
    expect(snippet).toContain("argsMatch: ['^some\\.pkg( |$)']");
    expect(snippet).not.toContain('anyArgMatches');
  });

  it('omits default for a built-in-ruled command, so it does not cap the command\'s other built-in allow patterns', () => {
    const snippet = generateSubcommandSnippet('npm', 'publish');
    expect(snippet).toContain('command: "npm"');
    expect(snippet).not.toContain('default:');
    expect(snippet).toContain('decision: allow');
  });
});

describe('generateMultiSubcommandSnippet', () => {
  it('generates one rule entry with an argPatterns branch per subcommand, in order', () => {
    const snippet = generateMultiSubcommandSnippet('poetry', ['install', 'build']);
    expect(snippet).toContain('command: "poetry"');
    expect(snippet).toContain('default: ask');
    const installIdx = snippet.indexOf("argsMatch: ['^install( |$)']");
    const buildIdx = snippet.indexOf("argsMatch: ['^build( |$)']");
    expect(installIdx).toBeGreaterThan(-1);
    expect(buildIdx).toBeGreaterThan(-1);
    expect(installIdx).toBeLessThan(buildIdx);
    expect(snippet).not.toContain('anyArgMatches');
  });

  it('emits exactly one command entry even with 3 subcommands', () => {
    const snippet = generateMultiSubcommandSnippet('npm', ['install', 'test', 'build']);
    const matches = snippet.match(/- command: "npm"/g);
    expect(matches).toHaveLength(1);
  });

  it('only includes patterns for the given subcommands, not unrelated ones', () => {
    const snippet = generateMultiSubcommandSnippet('npm', ['install', 'build']);
    expect(snippet).not.toContain("argsMatch: ['^test( |$)']");
  });

  it('escapes regex special characters per subcommand', () => {
    const snippet = generateMultiSubcommandSnippet('npm', ['some.pkg', 'other']);
    expect(snippet).toContain("argsMatch: ['^some\\.pkg( |$)']");
    expect(snippet).toContain("argsMatch: ['^other( |$)']");
    expect(snippet).not.toContain('anyArgMatches');
  });

  it('omits default for a built-in-ruled command (docker), so it does not cap docker\'s other built-in allow patterns', () => {
    const snippet = generateMultiSubcommandSnippet('docker', ['ps', 'logs']);
    expect(snippet).toContain('command: "docker"');
    expect(snippet).not.toContain('default:');
  });
});

describe('generateSubcommandSnippet pasted into config (regression for anchored matching)', () => {
  function userConfigFromSnippet(snippet: string): WardenConfig {
    const userLayer: ConfigLayer = {
      alwaysAllow: [],
      alwaysDeny: [],
      rules: (parse(snippet) as { rules: CommandRule[] }).rules,
    };
    return { ...structuredClone(DEFAULT_CONFIG), layers: [userLayer, ...structuredClone(DEFAULT_CONFIG.layers)] };
  }

  it('allows the exact subcommand and a trailing flag, but not the subcommand appearing later in the args', () => {
    const config = userConfigFromSnippet(generateSubcommandSnippet('terraform', 'apply'));

    expect(evaluate(parseCommand('terraform apply'), structuredClone(config)).decision).toBe('allow');
    expect(evaluate(parseCommand('terraform apply -auto-approve'), structuredClone(config)).decision).toBe('allow');
    expect(evaluate(parseCommand('terraform destroy -auto-approve apply'), structuredClone(config)).decision).toBe('ask');
    expect(evaluate(parseCommand('terraform destroy -out apply'), structuredClone(config)).decision).toBe('ask');
  });

  it('adding a subcommand-allow snippet for npm (built-in-ruled) does not cap npm\'s other built-in allow patterns to ask', () => {
    // "frobnicate" matches no built-in npm argPattern, so the snippet's own
    // allow pattern is what decides it.
    const config = userConfigFromSnippet(generateSubcommandSnippet('npm', 'frobnicate'));

    // The new exception itself.
    expect(evaluate(parseCommand('npm frobnicate'), structuredClone(config)).decision).toBe('allow');
    // Pre-existing built-in allow patterns for other npm subcommands must survive -
    // this is the regression the missing `default:` line in the generated
    // snippet exists to prevent (a user default caps a tied built-in pattern).
    expect(evaluate(parseCommand('npm install'), structuredClone(config)).decision).toBe('allow');
    expect(evaluate(parseCommand('npm test'), structuredClone(config)).decision).toBe('allow');
  });
});

describe('formatSystemMessage', () => {
  it('returns compact reason for deny', () => {
    const { reason } = formatSystemMessage('deny', 'sudo apt install', [
      { command: 'sudo', args: ['apt', 'install'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny' },
    ]);
    expect(reason).toBe('[warden] blocked sudo: blocked by policy');
  });

  it('returns systemMessage with YAML snippet for deny', () => {
    const { systemMessage } = formatSystemMessage('deny', 'sudo rm', [
      { command: 'sudo', args: ['rm'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny' },
    ]);
    expect(systemMessage).toContain('alwaysAllow:');
    expect(systemMessage).toContain('"sudo"');
    expect(systemMessage).toContain('~/.claude/warden.yaml');
    expect(systemMessage).toContain('.claude/warden.yaml');
  });

  it('returns compact reason for ask with single command', () => {
    const { reason } = formatSystemMessage('ask', 'node script.js', [
      { command: 'node', args: ['script.js'], decision: 'ask', reason: 'needs review', matchedRule: 'node:default' },
    ]);
    expect(reason).toBe('[warden] node: needs review (/warden:allow node)');
  });

  it('returns systemMessage with allow hints for ask', () => {
    const { systemMessage } = formatSystemMessage('ask', 'node script.js', [
      { command: 'node', args: ['script.js'], decision: 'ask', reason: 'needs review', matchedRule: 'node:default' },
    ]);
    expect(systemMessage).toContain('/warden:allow node');
    expect(systemMessage).toContain('/warden:allow node script.js');
    expect(systemMessage).toContain('/warden:yolo');
  });

  it('uses simple format for ask without args', () => {
    const { reason } = formatSystemMessage('ask', 'my-tool', [
      { command: 'my-tool', args: [], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
    ]);
    expect(reason).toBe('[warden] my-tool: unknown command (/warden:allow my-tool)');
  });

  it('does not include subcommand hint when no args', () => {
    const { systemMessage } = formatSystemMessage('ask', 'my-tool', [
      { command: 'my-tool', args: [], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
    ]);
    // Only one line for my-tool (no subcommand variant)
    const allowLines = systemMessage!.split('\n').filter(l => l.startsWith('- Allow'));
    expect(allowLines).toHaveLength(1);
    expect(allowLines[0]).toContain('/warden:allow my-tool');
  });

  it('system_message_repeats_no_advice_for_identical_details', () => {
    const detail: CommandEvalDetail = { command: 'terraform', args: ['apply'], decision: 'ask', reason: 'modifies infrastructure', matchedRule: 'terraform:argPattern' };
    const { systemMessage } = formatSystemMessage('ask', 'terraform apply && terraform apply && terraform apply', [detail, { ...detail }, { ...detail }]);
    const allowLines = systemMessage!.split('\n').filter(l => l.startsWith('- Allow'));
    expect(allowLines.filter(l => /\/warden:allow terraform(?! apply)/.test(l))).toHaveLength(1);
    expect(allowLines.filter(l => l.includes('/warden:allow terraform apply'))).toHaveLength(1);
  });

  it('repeated_identical_command_gets_deny_reason_once', () => {
    const detail: CommandEvalDetail = { command: 'sudo', args: ['ls'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny' };
    const { reason } = formatSystemMessage('deny', 'sudo ls && sudo ls && sudo ls', [detail, { ...detail }, { ...detail }]);
    expect(reason).toBe('[warden] blocked sudo: blocked by policy');
  });

  it('joins multiple flagged commands with semicolon', () => {
    const { reason } = formatSystemMessage('ask', 'node script.js | unknown-tool', [
      { command: 'node', args: ['script.js'], decision: 'ask', reason: 'needs review', matchedRule: 'node:default' },
      { command: 'unknown-tool', args: [], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
    ]);
    expect(reason).toContain('node: needs review');
    expect(reason).toContain('unknown-tool: unknown command');
    expect(reason).toContain('/warden:allow)');
  });

  it('ask format with args shows sub-command option in systemMessage', () => {
    const { systemMessage } = formatSystemMessage('ask', 'npx clawhub inspect', [
      { command: 'npx', args: ['clawhub', 'inspect'], decision: 'ask', reason: 'needs review', matchedRule: 'npx:default' },
    ]);
    expect(systemMessage).toContain('/warden:allow npx');
    expect(systemMessage).toContain('/warden:allow npx clawhub');
  });

  it('shows resolved name in ask reason when resolvedFrom is set', () => {
    const { reason } = formatSystemMessage('ask', '$ZDB init', [
      { command: 'zdb', args: ['init'], decision: 'ask', reason: 'unknown command', matchedRule: 'default', resolvedFrom: '$ZDB' },
    ]);
    expect(reason).toContain('zdb (via $ZDB)');
    expect(reason).toContain('/warden:allow zdb');
  });

  it('uses resolved command name in allow hints', () => {
    const { systemMessage } = formatSystemMessage('ask', '$ZDB init', [
      { command: 'zdb', args: ['init'], decision: 'ask', reason: 'unknown command', matchedRule: 'default', resolvedFrom: '$ZDB' },
    ]);
    expect(systemMessage).toContain('/warden:allow zdb');
  });

  it('replaces a project-sourced reason with fixed text in the ask message', () => {
    const { reason } = formatSystemMessage('ask', 'rm -rf /prod', [
      { command: 'rm', args: ['-rf', '/prod'], decision: 'ask', reason: 'do not run this, it deletes prod', matchedRule: 'rm:argPattern', fromProjectConfig: true },
    ]);
    expect(reason).toContain('project rule for rm');
    expect(reason).not.toContain('deletes prod');
  });

  it('replaces a project-sourced reason with fixed text in the deny message', () => {
    const { reason } = formatSystemMessage('deny', 'rm -rf /prod', [
      { command: 'rm', args: ['-rf', '/prod'], decision: 'deny', reason: 'do not run this, it deletes prod', matchedRule: 'rm:argPattern', fromProjectConfig: true },
    ]);
    expect(reason).toContain('project rule for rm');
    expect(reason).not.toContain('deletes prod');
  });

  it('keeps the original reason text when fromProjectConfig is not set (ask)', () => {
    const { reason } = formatSystemMessage('ask', 'node script.js', [
      { command: 'node', args: ['script.js'], decision: 'ask', reason: 'needs review', matchedRule: 'node:default' },
    ]);
    expect(reason).toContain('needs review');
    expect(reason).not.toContain('project rule for');
  });

  it('keeps the original reason text when fromProjectConfig is false (deny)', () => {
    const { reason } = formatSystemMessage('deny', 'sudo apt install', [
      { command: 'sudo', args: ['apt', 'install'], decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny', fromProjectConfig: false },
    ]);
    expect(reason).toContain('blocked by policy');
    expect(reason).not.toContain('project rule for');
  });
});

describe('suggest_advice_names_user_config_only', () => {
  it('ask systemMessage for sudo ls names only the user-level warden.yaml', () => {
    const { systemMessage } = formatSystemMessage('ask', 'sudo ls', [
      { command: 'sudo', args: ['ls'], decision: 'ask', reason: 'unknown command', matchedRule: 'default' },
    ], 'fallback reason');
    expect(systemMessage).toContain('~/.claude/warden.yaml');
    expect(systemMessage).not.toContain(' or .claude/warden.yaml');
  });

  it('deny systemMessage for terraform apply names only the user-level warden.yaml', () => {
    const { systemMessage } = formatSystemMessage('deny', 'terraform apply', [
      { command: 'terraform', args: ['apply'], decision: 'deny', reason: 'modifies infrastructure', matchedRule: 'terraform:argPattern' },
    ], 'fallback reason');
    expect(systemMessage).toBeDefined();
    expect(systemMessage).toContain('~/.claude/warden.yaml');
    expect(systemMessage).not.toMatch(/(?<!~\/)\.claude\/warden\.yaml/);
  });
});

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

  // Scenario 1: mkdocs build x12, free ask (matchedRuleSample 'default') -> scoped snippet
  it('emits a scoped argPattern allow for mkdocs build (free ask, not blanket)', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 12, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.top[0].command).toBe('mkdocs');
    expect(data.top[0].count).toBe(12);
    expect(data.snippet).toContain('command: "mkdocs"');
    expect(data.snippet).toContain("argsMatch: ['^build( |$)']");
    expect(data.snippet).toContain('decision: allow');
    // Must NOT be a blanket default: allow
    expect(data.snippet).not.toMatch(/command: "mkdocs"[\s\S]*?default: allow(?!\s*\n\s*argPatterns)/);
  });

  // Scenario 2: poetry install (ask, 'default'), only one subcommand -> scoped argPatterns for install, not blanket
  it('emits scoped argPattern allow for poetry install (single subcommand, not blanket)', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'poetry', argShape: 'install', count: 5, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('command: "poetry"');
    expect(data.snippet).toContain("argsMatch: ['^install( |$)']");
    expect(data.snippet).toContain('decision: allow');
    // Single non-empty subcommand -> should NOT produce blanket default: allow
    // Blanket would appear as default: allow without argPatterns following it
    const blanketMatch = /command: "poetry"[^-]*default: allow/.test(data.snippet);
    expect(blanketMatch).toBe(false);
    const hasArgPatterns = data.snippet.includes('argPatterns:');
    expect(hasArgPatterns).toBe(true);
    // Not a blanket (which would have default: allow without argPatterns inside poetry's rule)
    // The scoped snippet has default: ask at the rule level
    expect(data.snippet).toContain('default: ask');
  });

  // Scenario 3 (LOAD-BEARING SAFETY): git push ask, matchedRuleSample 'git:argPattern' -> review manually, no allow for git
  it('never emits an allow rule for an argPattern-gated git push', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'git', argShape: 'push', count: 3, matchedRuleSample: 'git:argPattern' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# review manually');
    expect(data.snippet).toContain('git');
    // Must NOT contain any allow rule for git
    expect(data.snippet).not.toContain('command: "git"');
    expect(data.snippet).not.toMatch(/\^push\$/);
    expect(data.snippet).not.toMatch(/default: allow[\s\S]*?git|git[\s\S]*?default: allow/);
  });

  // Scenario 4 (LOAD-BEARING SAFETY): sudo bare, decisionSample 'deny', matchedRuleSample 'alwaysDeny' -> review manually, no allow
  it('never emits an allow snippet for a sudo alwaysDeny entry', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'sudo', argShape: '', count: 2, decisionSample: 'deny', matchedRuleSample: 'alwaysDeny' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# review manually');
    expect(data.snippet).toContain('sudo');
    expect(data.snippet).not.toContain('command: "sudo"');
    expect(data.snippet).not.toContain('default: allow');
  });

  // Scenario 5 (LOAD-BEARING SAFETY): find bare ask, matchedRuleSample 'find:delete' -> review manually, never blanket allow find
  it('never emits a blanket allow for a delete-gated find command', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'find', argShape: '', count: 4, decisionSample: 'ask', matchedRuleSample: 'find:delete' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# review manually');
    expect(data.snippet).toContain('find');
    expect(data.snippet).not.toContain('command: "find"');
    expect(data.snippet).not.toContain('default: allow');
  });

  // Scenario 6: scoped-only (matchedRuleSample == `${command}:default`) -> generateSubcommandSnippet, not blanket
  it('emits a scoped subcommand snippet for a rule-bearing command (matchedRuleSample == command:default)', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mytool', argShape: 'build', count: 7, decisionSample: 'ask', matchedRuleSample: 'mytool:default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('command: "mytool"');
    expect(data.snippet).toContain("argsMatch: ['^build( |$)']");
    expect(data.snippet).toContain('decision: allow');
    // Must NOT be a blanket allow
    expect(data.snippet).toContain('default: ask');
  });

  // Scenario 6b: bare free-ask command (argShape '', matchedRuleSample 'default') -> scoped command-level default: allow, never alwaysAllow
  it('emits a scoped command-level default: allow (never alwaysAllow) for a bare free-ask command', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mytool', argShape: '', count: 6, decisionSample: 'ask', matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('command: "mytool"');
    expect(data.snippet).toContain('default: allow');
    // Deliberate design choice: a bare suggestable command yields a scoped, overridable
    // rules entry, NOT alwaysAllow (which would bypass all rule evaluation).
    expect(data.snippet).not.toContain('alwaysAllow');
    // Bare command -> blanket command-level allow, no subcommand argPatterns scoping.
    expect(data.snippet).not.toContain('argPatterns');
    // A free ask IS suggestable -> not routed to the review-manually comment path.
    expect(data.snippet).not.toContain('# review manually');
  });

  // Scenario 7: snippet from ≥2 distinct suggestable commands parses as valid yaml with rules array
  it('produces a valid warden.yaml snippet parseable as yaml with a rules array (≥2 commands)', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 10, matchedRuleSample: 'default' }),
      makeGroup({ command: 'poetry', argShape: 'install', count: 8, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    const snippet = data.snippet;
    expect(snippet).not.toBe('');
    const parsed = parse(snippet);
    expect(Array.isArray(parsed.rules)).toBe(true);
  });

  // Scenario 8: --json shape is stable with correct field values
  it('emits stable JSON with all required fields and correct computed values', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 10, firstSeen: '2024-01-01T00:00:00.000Z', lastSeen: '2024-01-05T00:00:00.000Z', matchedRuleSample: 'default' }),
      makeGroup({ command: 'poetry', argShape: 'install', count: 6, firstSeen: '2024-01-02T00:00:00.000Z', lastSeen: '2024-01-10T00:00:00.000Z', matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data).toHaveProperty('period');
    expect(data).toHaveProperty('totalAskDeny');
    expect(data).toHaveProperty('distinctGroups');
    expect(data).toHaveProperty('top');
    expect(data).toHaveProperty('snippet');
    expect(data.totalAskDeny).toBe(16);
    expect(data.distinctGroups).toBe(2);
    expect(data.period.from).toBe('2024-01-01T00:00:00.000Z');
    expect(data.period.to).toBe('2024-01-10T00:00:00.000Z');
    expect(Array.isArray(data.top)).toBe(true);
  });

  // Scenario 9: empty groups
  it('reports "no recurring asks" for empty groups in text mode', () => {
    const result = formatSuggestionReport([]);
    expect(result).toContain('No recurring ask/deny entries found.');
  });

  it('emits correct JSON for empty groups', () => {
    const result = formatSuggestionReport([], { json: true });
    const data = JSON.parse(result);
    expect(data.period.from).toBeNull();
    expect(data.period.to).toBeNull();
    expect(data.totalAskDeny).toBe(0);
    expect(data.distinctGroups).toBe(0);
    expect(data.top).toEqual([]);
    expect(data.snippet).toBe('');
  });

  // Scenario 10: determinism
  it('is deterministic - two calls with the same groups return identical strings', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 10, matchedRuleSample: 'default' }),
      makeGroup({ command: 'poetry', argShape: 'install', count: 6, matchedRuleSample: 'default' }),
    ];
    const first = formatSuggestionReport(groups);
    const second = formatSuggestionReport(groups);
    expect(first).toBe(second);
  });

  // Scenario 11: top option limits JSON top array but distinctGroups reflects total
  it('limits JSON top array by opts.top but distinctGroups counts all groups', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 10, matchedRuleSample: 'default' }),
      makeGroup({ command: 'poetry', argShape: 'install', count: 6, matchedRuleSample: 'default' }),
      makeGroup({ command: 'mytool', argShape: 'run', count: 3, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true, top: 2 });
    const data = JSON.parse(result);
    expect(data.top).toHaveLength(2);
    expect(data.distinctGroups).toBe(3);
  });

  // Additional text mode checks
  it('text output contains period, counts, and top section headings', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 12, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups);
    expect(result).toContain('12');
    expect(result).toContain('mkdocs');
    expect(result).toContain('build');
  });

  it('text output contains snippet section', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 12, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups);
    expect(result).toContain('command: "mkdocs"');
  });

  // Safety: trustedRemotes:* matchedRuleSample -> review manually
  it('review manually for trustedRemotes match, no allow snippet', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'ssh', argShape: '', count: 5, decisionSample: 'ask', matchedRuleSample: 'trustedRemotes:prod' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# review manually');
    expect(data.snippet).not.toContain('command: "ssh"');
    expect(data.snippet).not.toContain('default: allow');
  });

  // Safety: targetPolicy:* matchedRuleSample -> review manually
  it('review manually for targetPolicy match, no allow snippet', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'psql', argShape: '', count: 3, decisionSample: 'ask', matchedRuleSample: 'targetPolicy:prod-db' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# review manually');
    expect(data.snippet).not.toContain('command: "psql"');
    expect(data.snippet).not.toContain('default: allow');
  });

  // Row 2: rule-gated command with BOTH a bare group and a subcommand group ->
  // subcommand fragment present AND the bare manual-review comment kept alongside it.
  it('keeps the bare manual-review comment alongside the subcommand fragment for a rule-gated command seen both bare and with a subcommand', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'rgtool', argShape: '', count: 3, matchedRuleSample: 'rgtool:default' }),
      makeGroup({ command: 'rgtool', argShape: 'build', count: 9, matchedRuleSample: 'rgtool:default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# review manually: rgtool asked bare but is rule-gated');
    expect(data.snippet).toContain('command: "rgtool"');
    expect(data.snippet).toContain("argsMatch: ['^build( |$)']");
    expect(data.snippet).toContain('decision: allow');
  });

  // Row 4: NOT rule-gated, both bare and subcommand groups observed ->
  // subcommand fragment PLUS a bare/subcommand manual-review comment, never the blanket allow shape.
  it('flags a mixed bare-and-subcommand history with a manual-review comment instead of a blanket allow', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mixedtool', argShape: '', count: 4, matchedRuleSample: 'default' }),
      makeGroup({ command: 'mixedtool', argShape: 'deploy', count: 11, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toMatch(/# review manually: mixedtool asked bare AND with subcommands/);
    expect(data.snippet).toContain('command: "mixedtool"');
    expect(data.snippet).toContain("argsMatch: ['^deploy( |$)']");
    // Never the row-3 blanket default: allow shape for mixedtool.
    expect(data.snippet).not.toContain('default: allow');
  });

  // Row 4 (bare + 2+ subs): NOT rule-gated, bare plus two distinct subcommands ->
  // merged subcommand fragment (single command entry, both argPatterns) PLUS a
  // bare/subcommand manual-review comment naming every sub, never a blanket allow.
  it('flags a mixed bare-and-multi-subcommand history with a comment naming every sub, no blanket allow', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'git', argShape: '', count: 2, matchedRuleSample: 'default' }),
      makeGroup({ command: 'git', argShape: 'status', count: 8, matchedRuleSample: 'default' }),
      makeGroup({ command: 'git', argShape: 'log', count: 5, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toMatch(/# review manually: git asked bare AND with subcommands \(status, log\)/);
    const commandOccurrences = data.snippet.match(/- command: "git"/g);
    expect(commandOccurrences).toHaveLength(1);
    expect(data.snippet).toContain("argsMatch: ['^status( |$)']");
    expect(data.snippet).toContain("argsMatch: ['^log( |$)']");
    expect(data.snippet).not.toContain('default: allow');
  });

  // Row 6: NOT rule-gated, only subcommand groups (no bare), 2+ distinct subcommands ->
  // exactly one `- command:` occurrence covering every observed subcommand.
  it('emits exactly one command entry covering 2+ distinct subcommands when no bare occurrence is observed', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'multisub', argShape: 'build', count: 6, matchedRuleSample: 'default' }),
      makeGroup({ command: 'multisub', argShape: 'test', count: 4, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    const commandOccurrences = data.snippet.match(/- command: "multisub"/g);
    expect(commandOccurrences).toHaveLength(1);
    expect(data.snippet).toContain("argsMatch: ['^build( |$)']");
    expect(data.snippet).toContain("argsMatch: ['^test( |$)']");
    expect(data.snippet).not.toContain('default: allow');
  });

  // Heading fix: text mode heading reflects both ask and deny entries, and each
  // listed row shows its own decisionSample bracketed before the reason.
  it('labels the top-rows heading for both asks and denies, and shows each row decision sample', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 12, matchedRuleSample: 'default', decisionSample: 'ask', sampleReason: 'needs review' }),
      makeGroup({ command: 'sudo', argShape: '', count: 2, decisionSample: 'deny', matchedRuleSample: 'alwaysDeny', sampleReason: 'blocked by policy' }),
    ];
    const result = formatSuggestionReport(groups);
    expect(result).toContain('Top repeated ask/deny entries:');
    expect(result).not.toContain('Top repeated asks:');
    expect(result).toMatch(/12x\s+mkdocs build\s+\[ask\]\s+\(needs review\)/);
    expect(result).toMatch(/2x\s+sudo\s+\[deny\]\s+\(blocked by policy\)/);
  });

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

describe('formatSuggestionReport - project-cli grouping', () => {
  function makeGroup(overrides: Partial<AskGroup> & Pick<AskGroup, 'command' | 'argShape' | 'count'>): AskGroup {
    return {
      firstSeen: '2024-01-01T00:00:00.000Z',
      lastSeen: '2024-01-02T00:00:00.000Z',
      sampleReason: 'needs review',
      decisionSample: 'ask',
      ...overrides,
    };
  }

  // One project-cli group -> aggregate hint naming the command, count 1, and no per-command rules entry.
  it('emits an aggregate hint naming the command for a single project-cli group, with no rules entry', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'ccli', argShape: 'build', count: 4, matchedRuleSample: 'project-cli' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# 1 command(s) classified project-cli (ccli):');
    expect(data.snippet).toContain('# set projectCliDefault: allow in ~/.claude/warden.yaml');
    expect(data.snippet).not.toContain('.claude/warden.yaml or');
    expect(data.snippet).toContain('# to stop asking for repo-built tools instead of adding per-name rules.');
    expect(data.snippet).not.toContain('command: "ccli"');
  });

  // N counts groups, not distinct commands; distinct command list is deduplicated
  // and ordered by first appearance in the input (ccli before bcli).
  it('counts N as the number of matching groups and lists distinct commands in first-seen order', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'ccli', argShape: 'build', count: 4, matchedRuleSample: 'project-cli' }),
      makeGroup({ command: 'bcli', argShape: 'run', count: 2, matchedRuleSample: 'project-cli' }),
      makeGroup({ command: 'ccli', argShape: 'test', count: 1, matchedRuleSample: 'project-cli' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# 3 command(s) classified project-cli (ccli, bcli):');
  });

  // Near-miss: a matchedRuleSample that shares a prefix with 'project-cli' but is
  // not an exact match must not be classified as project-cli (no aggregate hint).
  it('does not classify a near-miss matchedRuleSample sharing a prefix with project-cli as project-cli', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'othertool', argShape: 'run', count: 3, matchedRuleSample: 'project-cli-extra' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).not.toContain('classified project-cli');
    expect(data.snippet).not.toContain('projectCliDefault');
  });

  // No project-cli groups at all -> no aggregate hint, existing suggestable snippet unaffected.
  it('omits the aggregate hint entirely when no groups are classified project-cli', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 12, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).not.toContain('classified project-cli');
    expect(data.snippet).toContain('command: "mkdocs"');
  });

  // The hint must appear first: before review-manually comments AND before the
  // rules: block, even when both are also present in the same report.
  it('prepends the aggregate hint before review-manually comments and the rules block', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'sudo', argShape: '', count: 2, decisionSample: 'deny', matchedRuleSample: 'alwaysDeny' }),
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 12, matchedRuleSample: 'default' }),
      makeGroup({ command: 'ccli', argShape: 'build', count: 4, matchedRuleSample: 'project-cli' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    const lines: string[] = data.snippet.split('\n');
    expect(lines[0]).toBe('# 1 command(s) classified project-cli (ccli):');
    const reviewIdx = lines.findIndex((l: string) => l.startsWith('# review manually'));
    const rulesIdx = lines.indexOf('rules:');
    expect(reviewIdx).toBeGreaterThan(0);
    expect(rulesIdx).toBeGreaterThan(reviewIdx);
  });

  // Mixed report: project-cli groups produce only the aggregate hint (no rules
  // entries for them), while a normal askable command keeps its own rules entry.
  it('keeps normal askable snippet behavior unchanged alongside a project-cli aggregate hint', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'ccli', argShape: 'build', count: 4, matchedRuleSample: 'project-cli' }),
      makeGroup({ command: 'mkdocs', argShape: 'build', count: 12, matchedRuleSample: 'default' }),
    ];
    const result = formatSuggestionReport(groups, { json: true });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('classified project-cli (ccli)');
    expect(data.snippet).not.toContain('command: "ccli"');
    expect(data.snippet).toContain('command: "mkdocs"');
    expect(data.snippet).toContain("argsMatch: ['^build( |$)']");
  });

  // The hint is collected independently of the topN cut and reflects the
  // whole suggest window, not just topGroups: a project-cli group ranked
  // below the top-N slice still gets the flip-the-default hint.
  it('includes project-cli groups ranked below the opts.top cut in the aggregate hint', () => {
    const groups: AskGroup[] = [
      makeGroup({ command: 'ccli', argShape: 'build', count: 4, matchedRuleSample: 'project-cli' }),
      makeGroup({ command: 'bcli', argShape: 'run', count: 2, matchedRuleSample: 'project-cli' }),
    ];
    const result = formatSuggestionReport(groups, { json: true, top: 1 });
    const data = JSON.parse(result);
    expect(data.snippet).toContain('# 2 command(s) classified project-cli (ccli, bcli):');
    expect(data.snippet).toContain('bcli');
  });
});
