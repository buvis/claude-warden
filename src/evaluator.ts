import { mayRunProbe } from './probe';
import { isFreshDestination } from './local-rsync';
import { isExistenceCheck } from './process-signals';
import { homedir } from 'os';
import type {
  ParseResult, WardenConfig, EvalResult,
  CommandEvalDetail, ParsedCommand, CommandRule, ChainAssignment,
  ArgPattern, Decision,
} from './types';
import { DECISION_RANK } from './decision-rank';
import { parseCommand } from './parser';
import { pathGlobToRegex } from './glob';
import { evaluateTargetPolicies } from './targets';
import { warn } from './rules';
import { tryRemoteExec } from './remote-exec';
import { matchesDangerousEnv } from './env-danger';
import { isBareOrSystemCommand, trySubcommandRunner } from './subcommand-runner';
import { tryScriptEval } from './script-eval';
import { writeScopeState, writeScopeBreach, assignmentsBefore } from './write-scope';
import { resolveProjectCli } from './project-cli';

/** Safely test a regex pattern, returning false on invalid patterns. */
function safeRegexTest(pattern: string, input: string): boolean {
  try {
    return new RegExp(pattern).test(input);
  } catch {
    warn(`[warden] Warning: invalid regex pattern: ${pattern}\n`);
    return false;
  }
}

/** Expand leading ~/ to the user's home directory. */
function expandTilde(path: string): string {
  return path.startsWith('~/') ? homedir() + path.slice(1) : path;
}

/**
 * Match a config entry name against a parsed command.
 * If the name contains '/' (full path), match against originalCommand (with ~ expansion).
 * Glob patterns (* and **) are supported in path-based names.
 * Otherwise, match against the basename (current behavior).
 */
function commandMatchesName(cmd: ParsedCommand, name: string): boolean {
  if (name.includes('*')) {
    const expanded = expandTilde(name);
    const regexStr = pathGlobToRegex(expanded);
    try {
      const re = new RegExp(`^${regexStr}$`);
      // Path-based globs match originalCommand, basename globs match command
      const target = name.includes('/') ? expandTilde(cmd.originalCommand) : cmd.command;
      return re.test(target);
    } catch {
      return false;
    }
  }
  if (name.startsWith('/')) {
    return expandTilde(cmd.originalCommand) === name;
  }
  if (name.startsWith('~/')) {
    return expandTilde(cmd.originalCommand) === homedir() + name.slice(1);
  }
  return cmd.command === name;
}

const MAX_RECURSION_DEPTH = 10;

export function evaluate(parsed: ParseResult, config: WardenConfig, depth: number = 0, cwd?: string, inheritedPathTampered: boolean = false): EvalResult {
  if (depth > MAX_RECURSION_DEPTH) {
    return { decision: 'ask', reason: 'too many nested commands', details: [] };
  }

  if (parsed.parseError) {
    return {
      decision: 'ask',
      reason: 'unparseable command',
      details: [],
      ...(parsed.unclosedQuotedBacktick && { quotedBacktick: true }),
    };
  }

  if (parsed.incomplete) {
    const types = parsed.incompleteNodeTypes;
    const reason = types && types.length
      ? `unrecognized shell construct: ${types.join(', ')}`
      : 'unrecognized shell construct';
    return { decision: 'ask', reason, details: [] };
  }

  // Autopilot write-scope fence: armed by CLAUDE_UNATTENDED=1 only. Checked
  // before the subshell early-returns (so a subshell's `ask` cannot preempt a
  // deny while the outer redirect still writes) and before any allowlist (so an
  // `echo`/`cp`/`sed` in alwaysAllow cannot write outside scope). Reads are
  // untouched. index.ts runs the same check first, ahead of YOLO/bypass.
  const sessionCwd = cwd ?? process.cwd();
  const scope = writeScopeState(sessionCwd);
  if (scope.armed) {
    const breach = writeScopeBreach(parsed.commands, scope.roots, sessionCwd, process.env, parsed.chainAssignments);
    if (breach) return { decision: 'deny', reason: breach, details: [] };
  }

  // Computed before the substitution loop: `PATH=/x; echo $(mytool)` runs the
  // substitution under the chain's PATH, so it inherits the taint.
  const pathTampered = inheritedPathTampered || chainPathTampered(parsed.commands, parsed.chainAssignments);

  // Recursively evaluate extracted subshell commands
  if (parsed.hasSubshell && parsed.subshellCommands.length > 0) {
    for (const subCmd of parsed.subshellCommands) {
      const subParsed = parseCommand(subCmd);
      const subResult = evaluate(subParsed, config, depth + 1, cwd, pathTampered);
      if (subResult.decision !== 'allow') {
        const quotedBacktick = subResult.quotedBacktick || parsed.quotedBacktickCommands?.includes(subCmd);
        return {
          decision: subResult.decision,
          reason: `Subshell command: ${subResult.reason}`,
          details: subResult.details,
          ...(quotedBacktick && { quotedBacktick }),
        };
      }
    }
  } else if (parsed.hasSubshell && parsed.subshellCommands.length === 0 && config.askOnSubshell) {
    // Unparseable subshell (heredocs, complex constructs) - fall back to ask
    return { decision: 'ask', reason: 'contains subshell', details: [] };
  }

  if (parsed.commands.length === 0) {
    return { decision: 'allow', reason: 'Empty command', details: [] };
  }

  const details: CommandEvalDetail[] = [];
  for (const [i, cmd] of parsed.commands.entries()) {
    details.push(evaluateCommand(cmd, config, depth, assignmentsBefore(parsed.chainAssignments, i), cwd, pathTampered));
  }

  // Combine: deny > ask > allow
  const decisions = details.map(d => d.decision);

  if (decisions.includes('deny')) {
    const denied = details.filter(d => d.decision === 'deny');
    return {
      decision: 'deny',
      reason: denied.map(d => `${d.command}: ${d.reason}`).join('; '),
      details,
      // `some`: the joined reason carries every segment's text, so one
      // project-sourced segment is enough to require redaction downstream.
      ...(denied.some(d => d.fromProjectConfig) && { fromProjectConfig: true }),
    };
  }

  if (decisions.includes('ask')) {
    const asked = details.filter(d => d.decision === 'ask');
    return {
      decision: 'ask',
      reason: asked.map(d => `${d.command}: ${d.reason}`).join('; '),
      details,
      ...(asked.some(d => d.fromProjectConfig) && { fromProjectConfig: true }),
    };
  }

  return { decision: 'allow', reason: 'ok', details };
}

/** Everything a decision layer needs. Built once per command in evaluateCommand. */
interface EvalContext {
  cmd: ParsedCommand;
  config: WardenConfig;
  depth: number;
  chain?: Map<string, ChainAssignment>;
  cwd?: string;
  pathTampered: boolean;
}

// PATH/hash poisoning: a chain that assigns/exports PATH or runs `hash` can redirect
// which binary a later bare command resolves to, so project-CLI classification (which
// trusts the resolved path) must not fire. Command-name-only, deliberately conservative.
function chainPathTampered(
  commands: ParsedCommand[],
  chainAssignments: Map<string, ChainAssignment>,
): boolean {
  if (chainAssignments.has('PATH')) return true;
  return commands.some(c => {
    const [name, args] = unwrapCommandBuiltin(c.command, c.args);
    return (
      name === 'hash' ||
      (name === 'export' && args.some(a => /^PATH\+?=/.test(a))) ||
      (name === 'unset' && args.includes('PATH'))
    );
  });
}

// `command [-p] [--] NAME ARGS` runs NAME in the current shell; `-v`/`-V` only
// look NAME up, so they yield no name.
function unwrapCommandBuiltin(name: string, args: string[]): [string, string[]] {
  while (name === 'command') {
    let i = 0;
    for (; i < args.length && args[i].startsWith('-') && args[i] !== '--'; i++) {
      if (/[vV]/.test(args[i])) return ['', []];
    }
    if (args[i] === '--') i++;
    if (i >= args.length) return ['', []];
    [name, args] = [args[i], args.slice(i + 1)];
  }
  return [name, args];
}

/** A rung in the decision hierarchy: returns a decision, or null to defer to the next. */
type DecisionLayer = (ctx: EvalContext) => CommandEvalDetail | null;

// Explicit user policy: alwaysDeny wins over alwaysAllow, higher layers over lower.
const scopedAlwaysPolicy: DecisionLayer = ({ cmd, config }) => {
  for (const layer of config.layers) {
    if (layer.alwaysDeny.some(pattern => commandMatchesName(cmd, pattern))) {
      return { command: cmd.command, args: cmd.args, decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny' };
    }
    if (layer.alwaysAllow.some(pattern => commandMatchesName(cmd, pattern))) {
      // Permission to invoke Warden never extends to the program being probed.
      if (cmd.command === 'warden' && mayRunProbe(cmd.args)) return null;
      return { command: cmd.command, args: cmd.args, decision: 'allow', reason: 'safe', matchedRule: 'alwaysAllow' };
    }
  }
  return null;
};

// Target-aware policies (path/database/endpoint). Ordered before any auto-allow so a
// user-configured target deny can't be bypassed by chain variable resolution.
const targetPolicyLayer: DecisionLayer = ({ cmd, config, cwd }) =>
  (cwd || cmd.localRsync) && config.targetPolicies?.length ? evaluateTargetPolicies(cmd, cwd ?? process.cwd(), config) : null;

// Auto-allow: command resolved from a static chain-local variable ($VAR → binary),
// allowed only when no matching rule exists (rules may carry dangerous-arg patterns).
const chainResolvedBinary: DecisionLayer = ({ cmd, config, chain }) => {
  if (cmd.readOnlyCheck || !cmd.resolvedFrom || !chain) return null;
  const varMatch = cmd.resolvedFrom.match(/^\$\{?(\w+)\}?$/);
  if (!varMatch) return null;
  const assignment = chain.get(varMatch[1]);
  if (!assignment || assignment.isDynamic || assignment.value === null) return null;
  if (collectMergedRule(cmd, config)) return null;
  return { command: cmd.command, args: cmd.args, decision: 'allow', reason: `chain-local binary (${assignment.value})`, matchedRule: 'chainResolved' };
};

// Auto-allow: relative-path commands (target/debug/foo, ./build/bar) are project-local
// builds, not system commands — allowed when no user rule exists for the basename.
const localBinary: DecisionLayer = ({ cmd, config }) => {
  if (cmd.readOnlyCheck || !cmd.originalPath || cmd.originalPath.startsWith('/') || cmd.originalPath.startsWith('~/')) return null;
  if (collectMergedRule(cmd, config)) return null;
  return { command: cmd.command, args: cmd.args, decision: 'allow', reason: `local binary (${cmd.originalPath})`, matchedRule: 'localBinary' };
};

function configuredRule(cmd: ParsedCommand, config: WardenConfig): CommandEvalDetail | null {
  const rule = collectMergedRule(cmd, { ...config, layers: config.layers.slice(0, -1) });
  return rule && evaluateRule(cmd, rule);
}

// Only relax the built-in prompt. Explicit user/project restrictions still win.
const signalZero: DecisionLayer = ({ cmd, config, pathTampered }) => {
  if (cmd.command !== 'kill' || !isExistenceCheck(cmd.args)) return null;
  if (pathTampered || !['kill', '/bin/kill', '/usr/bin/kill'].includes(cmd.originalCommand) || cmd.resolvedFrom) return null;
  const restriction = configuredRule(cmd, config);
  if (restriction && restriction.decision !== 'allow') return null;
  return { command: cmd.command, args: cmd.args, decision: 'allow', reason: 'signal 0 checks existence only', matchedRule: 'kill:check' };
};

const localRsyncLayer: DecisionLayer = ({ cmd, config, cwd, depth, pathTampered }) => {
  if (!cmd.localRsync || depth || pathTampered || cmd.resolvedFrom || !isBareOrSystemCommand(cmd)) return null;
  if (collectMergedRule(cmd, { ...config, layers: config.layers.slice(0, -1) })) return null;
  const { destination } = cmd.localRsync;
  if (destination && !isFreshDestination(destination, cwd ?? process.cwd())) return null;
  return { command: cmd.command, args: cmd.args, decision: 'allow', matchedRule: 'localRsync',
    reason: destination ? 'local rsync to a new path or empty directory' : 'read-only local rsync' };
};

const CHECK_REASONS = {
  shellSyntaxCheck: 'shell syntax check',
  syntaxCheck: 'syntax check',
  formatCheck: 'format check',
  batteryStatus: 'battery status',
  powerStatus: 'power settings and status',
  toolInfo: 'tool information',
  bytecodeListing: 'bytecode listing without writing a file',
};

const readOnlyCheckLayer: DecisionLayer = ({ cmd, config, pathTampered }) => {
  if (!cmd.readOnlyCheck || pathTampered || cmd.resolvedFrom) return null;
  if (!isBareOrSystemCommand(cmd)) return null;
  if (cmd.writeRedirects?.some(path => path !== '/dev/null')) return null;
  if (cmd.heredoc && !cmd.heredoc.quotedDelimiter && /[$`]/.test(cmd.heredoc.content)) return null;
  // The last layer supplies the built-in defaults. Keep all configured rules.
  if (collectMergedRule(cmd, { ...config, layers: config.layers.slice(0, -1) })) return null;
  const matchedRule = cmd.readOnlyCheck.kind;
  return { command: cmd.command, args: cmd.args, decision: 'allow', reason: CHECK_REASONS[matchedRule], matchedRule };
};

// Auto-allow: rm -rf inside a temp dir reached via chain `cd`.
const tempDirRmLayer: DecisionLayer = ({ cmd, config }) =>
  cmd.command === 'rm' && cmd.effectiveCwd ? evaluateRmTempDir(cmd, config) : null;

// Auto-allow: rm -rf $VAR where VAR is chain-assigned (upgrades ask→allow only).
const chainLocalRmLayer: DecisionLayer = ({ cmd, config, chain, cwd }) =>
  cmd.command === 'rm' && chain?.size ? evaluateRmChainLocal(cmd, chain, config, cwd) : null;

// Specialized evaluators: trusted remote contexts, subcommand runners (uv/xargs/find/npx),
// and script-safety scanning (python/node/perl/ruby/php). Real evaluations, not defaults.
const specializedLayer: DecisionLayer = ({ cmd, config, depth, cwd, pathTampered }) => {
  // A lint input is data. Leave its decision to policy instead of scanning it as executed PHP.
  if (cmd.readOnlyCheck) return null;
  const result = tryRemoteExec(cmd, config, depth) ??
    trySubcommandRunner(cmd, config, depth, cwd, pathTampered) ??
    tryScriptEval(cmd, config, cwd);
  if (cmd.command !== 'warden' || !result) return result;
  const policy = configuredRule(cmd, config);
  if (policy && DECISION_RANK[policy.decision] > DECISION_RANK[result.decision]) return policy;
  if (result.decision === 'allow' && (cmd.originalPath || cmd.resolvedFrom || pathTampered || config.defaultDecision === 'deny')) return null;
  // The runner evaluated argv after 'probe' and the duration.
  return { ...result, args: cmd.args, ...(typeof result.signalIndex === 'number' ? { signalIndex: result.signalIndex + 2 } : {}) };
};

// User command rules merged across config layers. A project-sourced result that
// is weaker than the configured default defers, so the default applies instead.
const commandRulesLayer: DecisionLayer = ({ cmd, config }) => {
  const merged = collectMergedRule(cmd, config);
  const result = merged ? evaluateRule(cmd, merged) : null;
  if (result?.fromProjectConfig && DECISION_RANK[config.defaultDecision] > DECISION_RANK[result.decision]) return null;
  return result;
};

// Last rung before the configured default: an otherwise-unknown bare command whose
// PATH-resolved executable lies inside the cwd's project root. Never allows under
// defaultDecision 'deny'; with no cwd, or when the chain/env tampered PATH, it defers.
const projectCliLayer: DecisionLayer = ({ cmd, config, cwd, pathTampered }) => {
  if (!cwd || pathTampered || cmd.readOnlyCheck) return null;
  const match = resolveProjectCli(cmd, cwd, process.env);
  if (!match) return null;
  if (config.projectCliDefault === 'allow') {
    return { command: cmd.command, args: cmd.args, decision: 'allow', reason: 'project-cli', matchedRule: 'project-cli', realPath: match.realPath };
  }
  if (config.defaultDecision === 'allow') return null;
  return { command: cmd.command, args: cmd.args, decision: 'ask', reason: `project CLI: ${match.realPath} (repo-built tool)`, matchedRule: 'project-cli', realPath: match.realPath };
};

// Explicit user policy is always evaluated first.
const PRE_LAYERS: DecisionLayer[] = [scopedAlwaysPolicy, targetPolicyLayer];

// Safety invariant lives here: auto-allow layers only upgrade the default "ask" for
// unknown commands — they never downgrade an explicit deny. Under defaultDecision
// 'deny' this whole group is skipped (see evaluateCommand), so no auto-allow can fire.
const AUTO_ALLOW_LAYERS: DecisionLayer[] = [chainResolvedBinary, localBinary, signalZero, readOnlyCheckLayer, localRsyncLayer, tempDirRmLayer, chainLocalRmLayer];

// Real evaluations that run regardless of defaultDecision.
const RESOLVE_LAYERS: DecisionLayer[] = [specializedLayer, commandRulesLayer];

// Runs after RESOLVE_LAYERS (so a built-in rule or specialized evaluator always wins over
// project-CLI classification), gated by the SAME defaultDecision==='deny' check as
// AUTO_ALLOW_LAYERS — one boolean decides whether either group participates.
const POST_RESOLVE_AUTO_ALLOW_LAYERS: DecisionLayer[] = [projectCliLayer];

export function evaluateCommand(cmd: ParsedCommand, config: WardenConfig, depth: number = 0, chainAssignments?: Map<string, ChainAssignment>, cwd?: string, chainTampered: boolean = false): CommandEvalDetail {
  const pathTampered = chainTampered || cmd.envPrefixes.some(p => /^PATH=/.test(p));
  const ctx: EvalContext = { cmd, config, depth, chain: chainAssignments, cwd, pathTampered };

  const autoAllowGated = config.defaultDecision === 'deny';
  const autoAllow = autoAllowGated ? [] : AUTO_ALLOW_LAYERS;
  const postResolveAutoAllow = autoAllowGated ? [] : POST_RESOLVE_AUTO_ALLOW_LAYERS;
  let result: CommandEvalDetail | null = null;
  for (const layer of [...PRE_LAYERS, ...autoAllow, ...RESOLVE_LAYERS, ...postResolveAutoAllow]) {
    const r = layer(ctx);
    if (r) {
      result = r;
      break;
    }
  }
  if (!result) {
    result = {
      command: cmd.command,
      args: cmd.args,
      decision: config.defaultDecision,
      reason: 'unknown command',
      matchedRule: 'default',
    };
  }

  // Env-prefix danger: forces at least `ask` and names the variable when a dangerous
  // exec-control env var is found. Upgrades `allow` -> `ask` and annotates an already-`ask`
  // decision's reason to name the variable. A `deny` is never touched.
  // `env VAR=... cmd`, `set VAR=...`, and `declare [-flags] VAR=...` carry the assignment
  // in args; every other command carries env only in envPrefixes.
  if (result.decision !== 'deny') {
    const ARG_SCAN_CMDS = new Set(['env', 'set', 'declare']);
    const tokens = ARG_SCAN_CMDS.has(cmd.command) ? [...cmd.envPrefixes, ...cmd.args] : cmd.envPrefixes;
    for (const token of tokens) {
      const name = matchesDangerousEnv(token);
      if (name) {
        result = {
          ...result,
          decision: 'ask',
          reason: `dangerous environment variable: ${name}`,
          matchedRule: 'dangerousEnvPrefix',
        };
        break;
      }
    }
  }

  // Preserve chain-resolved provenance ($VAR -> binary) on every decision for the audit log.
  return cmd.resolvedFrom ? { ...result, resolvedFrom: cmd.resolvedFrom } : result;
}

function isTempDir(path: string): boolean {
  if (path === '/tmp' || path.startsWith('/tmp/')) return true;
  if (path === '/var/tmp' || path.startsWith('/var/tmp/')) return true;
  const envTmpdir = process.env.TMPDIR;
  if (envTmpdir) {
    const normalized = envTmpdir.endsWith('/') ? envTmpdir : envTmpdir + '/';
    if (path === envTmpdir || path.startsWith(normalized)) return true;
  }
  return false;
}

// Reached only via tempDirRmLayer, which the AUTO_ALLOW group skips under defaultDecision
// 'deny' — so no internal deny guard is needed here.
function evaluateRmTempDir(cmd: ParsedCommand, config: WardenConfig): CommandEvalDetail | null {
  const { command, args } = cmd;
  const hasRecursive = args.some(a => /^-[a-zA-Z]*r[a-zA-Z]*$/.test(a));
  if (!hasRecursive) return null;
  if (!cmd.effectiveCwd || !isTempDir(cmd.effectiveCwd)) return null;

  const targets = args.filter(a => !a.startsWith('-'));
  if (targets.length === 0) return null;

  // All targets must be relative and without traversal
  for (const t of targets) {
    if (t.startsWith('/')) return null;
    if (t.includes('..')) return null;
  }

  // Respect user rules: if any layer (or the merged rule) denies, don't auto-allow.
  if (anyRuleDenies(cmd, config)) return null;

  return { command, args, decision: 'allow', reason: `temp directory cleanup (${cmd.effectiveCwd})`, matchedRule: 'tempDirRm' };
}

/** Match $VAR, ${VAR}, "$VAR", "${VAR}" - with optional surrounding quotes. */
const VAR_REF_REGEX = /^"?\$\{?(\w+)\}?"?$/;

function extractVarName(text: string): string | null {
  const m = text.match(VAR_REF_REGEX);
  return m ? m[1] : null;
}

// Reached only via chainLocalRmLayer, which the AUTO_ALLOW group skips under defaultDecision
// 'deny' — so no internal deny guard is needed here.
function evaluateRmChainLocal(cmd: ParsedCommand, chainAssignments: Map<string, ChainAssignment>, config: WardenConfig, cwd?: string): CommandEvalDetail | null {
  const { command, args } = cmd;
  // Only handle recursive rm (the dangerous pattern)
  const hasRecursive = args.some(a => /^-[a-zA-Z]*r[a-zA-Z]*$/.test(a));
  if (!hasRecursive) return null;

  // Extract non-flag args (targets)
  const targets = args.filter(a => !a.startsWith('-'));
  if (targets.length === 0) return null;

  // Check if ALL targets are chain-local variables
  for (const target of targets) {
    const varName = extractVarName(target);
    if (!varName) return null;
    if (!chainAssignments.has(varName)) return null;
  }

  // Respect user rules: if any layer (or the merged rule) denies, don't auto-allow.
  if (anyRuleDenies(cmd, config)) return null;

  // Check target policies against resolved variable values
  if (cwd && config.targetPolicies?.length) {
    const resolvedArgs = args.map(arg => {
      const varName = extractVarName(arg);
      if (varName) {
        const assignment = chainAssignments.get(varName);
        if (assignment?.value) return assignment.value;
      }
      return arg;
    });
    const resolvedCmd: ParsedCommand = { ...cmd, args: resolvedArgs };
    const targetResult = evaluateTargetPolicies(resolvedCmd, cwd, config);
    if (targetResult && targetResult.decision === 'deny') {
      // Return deny to prevent fallthrough to normal rule evaluation
      return { command, args, decision: 'deny', reason: targetResult.reason, matchedRule: targetResult.matchedRule };
    }
  }

  return { command, args, decision: 'allow', reason: 'chain-local cleanup', matchedRule: 'chainLocalRm' };
}

/**
 * Collect matching rules across all layers and merge them most-restrictively.
 * argPatterns are concatenated in layer priority order (project-layer patterns
 * are tagged `fromProject` on a shallow copy). The merged `default` is the most
 * restrictive default any contributor defines (first contributor wins a tie).
 * If any rule has `override: true`, stop collecting from lower layers.
 */
export function collectMergedRule(cmd: ParsedCommand, config: WardenConfig): CommandRule | null {
  const matching: Array<{ rule: CommandRule; fromProject: boolean }> = [];
  for (const layer of config.layers) {
    const rule = layer.rules.find(r => commandMatchesName(cmd, r.command));
    if (rule) {
      matching.push({ rule, fromProject: !!layer.fromProject });
      if (rule.override) break;
    }
  }
  if (matching.length === 0) return null;

  const mergedPatterns: ArgPattern[] = [];
  let mergedDefault: Decision | undefined;
  let mergedDefaultFromProject = false;
  for (const { rule, fromProject } of matching) {
    for (const p of rule.argPatterns ?? []) {
      mergedPatterns.push(fromProject ? { ...p, fromProject: true } : p);
    }
    if (rule.default !== undefined) {
      if (mergedDefault === undefined || DECISION_RANK[rule.default] > DECISION_RANK[mergedDefault]) {
        mergedDefault = rule.default;
        mergedDefaultFromProject = fromProject || !!rule.defaultFromProject;
      }
    }
  }
  return {
    command: matching[0].rule.command,
    default: mergedDefault,
    defaultFromProject: mergedDefaultFromProject,
    argPatterns: mergedPatterns,
  };
}

// Most-restrictive matching argPattern wins (not first-match); with no match,
// the rule default applies, or null when the rule defines none.
function evaluateRule(cmd: ParsedCommand, rule: CommandRule): CommandEvalDetail | null {
  const { command, args } = cmd;
  const argsJoined = args.join(' ');
  let winner: ArgPattern | null = null;

  for (const pattern of rule.argPatterns ?? []) {
    const m = pattern.match;
    if (!m) continue; // a match-less pattern is never a match, never a crash
    let matched = true;
    if (m.noArgs !== undefined) matched = matched && (m.noArgs === (args.length === 0));
    if (m.argsMatch && matched) matched = m.argsMatch.some(re => safeRegexTest(re, argsJoined));
    if (m.anyArgMatches && matched) matched = args.some(arg => m.anyArgMatches!.some(re => safeRegexTest(re, arg)));
    if (m.argCount && matched) {
      if (m.argCount.min !== undefined) matched = matched && args.length >= m.argCount.min;
      if (m.argCount.max !== undefined) matched = matched && args.length <= m.argCount.max;
    }
    if (m.not) matched = !matched;
    if (!matched) continue;
    if (!winner || DECISION_RANK[pattern.decision] > DECISION_RANK[winner.decision]) winner = pattern;
  }

  if (winner) {
    // A project-sourced argPattern may only narrow, never weaken: it must
    // not win over a merged default that is more restrictive than it is.
    // Non-project (built-in/user) argPatterns are unaffected - they are
    // deliberately allowed to be less restrictive than the rule's own
    // default (e.g. a default: ask rule with an allow argPattern for a
    // known-safe subcommand).
    if (winner.fromProject && rule.default !== undefined && DECISION_RANK[rule.default] > DECISION_RANK[winner.decision]) {
      return {
        command, args,
        decision: rule.default,
        reason: 'needs review',
        matchedRule: `${command}:default`,
        ...(rule.defaultFromProject && { fromProjectConfig: true }),
      };
    }
    return {
      command, args,
      decision: winner.decision,
      reason: winner.reason || winner.description || `Matched pattern for "${command}"`,
      matchedRule: `${command}:argPattern`,
      ...(winner.fromProject && { fromProjectConfig: true }),
    };
  }
  if (rule.default === undefined) return null;
  return {
    command, args,
    decision: rule.default,
    reason: 'needs review',
    matchedRule: `${command}:default`,
    ...(rule.defaultFromProject && { fromProjectConfig: true }),
  };
}

// True when any layer's own rule, or the merged rule, denies this invocation.
// Unlike collectMergedRule, the per-layer scan ignores `override: true` on
// purpose: it can only make the rm auto-allow layers more conservative.
function anyRuleDenies(cmd: ParsedCommand, config: WardenConfig): boolean {
  for (const layer of config.layers) {
    const rule = layer.rules.find(r => commandMatchesName(cmd, r.command));
    if (!rule) continue;
    if (rule.default === 'deny') return true;
    const result = evaluateRule(cmd, rule);
    if (result?.decision === 'deny') return true;
  }
  const merged = collectMergedRule(cmd, config);
  if (merged) {
    const result = evaluateRule(cmd, merged);
    if (result?.decision === 'deny') return true;
  }
  return false;
}
