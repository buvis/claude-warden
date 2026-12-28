import { homedir } from 'os';
import type {
  ParseResult, WardenConfig, EvalResult,
  CommandEvalDetail, ParsedCommand, CommandRule, ChainAssignment,
  ArgPattern, Decision, Unreadable,
} from './types';
import { DECISION_RANK } from './decision-rank';
import { parseCommand } from './parser';
import { pathGlobToRegex } from './glob';
import { evaluateTargetPolicies } from './targets';
import { warn } from './rules';
import { tryRemoteExec, resetRemoteCaches } from './remote-exec';
import { matchesDangerousEnv } from './env-danger';
import { isBareOrSystemCommand, trySubcommandRunner } from './subcommand-runner';
import { tryScriptEval, resetScanBudget } from './script-eval';
import { dirsPerCommand, startDirs, unwrapCommandBuiltin } from './script-dirs';
import type { ScriptDirs } from './script-dirs';
import { writeScopeState, writeScopeBreach, assignmentLookup } from './write-scope';
import type { AssignmentLookup } from './write-scope';
import { resolveProjectCli } from './project-cli';
import { mayRunProbe } from './probe';
import { isFreshDestination } from './local-rsync';
import { isExistenceCheck } from './process-signals';
import { displayReason } from './suggest';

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
export function commandMatchesName(cmd: ParsedCommand, name: string): boolean {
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

/** The strongest of the marks: 'too-deep' over 'syntax' over none. */
export function strongerMark(...marks: Array<Unreadable | undefined>): Unreadable | undefined {
  return marks.includes('too-deep') ? 'too-deep' : marks.find(m => m !== undefined);
}

/** Copy `result` with the mark set. A marked allow becomes an ask, since part of the command was never judged. */
export function applyMark(result: EvalResult, mark: Unreadable | undefined): EvalResult;
export function applyMark(result: CommandEvalDetail, mark: Unreadable | undefined): CommandEvalDetail;
export function applyMark(result: EvalResult | CommandEvalDetail, mark: Unreadable | undefined): EvalResult | CommandEvalDetail {
  const unreadable = strongerMark(result.unreadable, mark);
  if (!unreadable) return result;
  if (result.decision !== 'allow') return { ...result, unreadable };
  const reason = unreadable === 'too-deep' ? 'nested too deep to check' : 'unparseable command';
  const marked = { ...result, decision: 'ask' as const, reason, unreadable };
  // Both would else show the text of the old allow.
  delete marked.fromProjectConfig;
  if ('displayReason' in marked) delete marked.displayReason;
  if ('rawReason' in marked) marked.rawReason = reason;
  return marked;
}

export function evaluate(parsed: ParseResult, config: WardenConfig, depth: number = 0, cwd?: string, inheritedPathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): EvalResult {
  if (depth === 0) {
    resetRemoteCaches();
    resetScanBudget(); // not in evaluateCommand: all commands of one call share the budget
  }
  if (depth > MAX_RECURSION_DEPTH) {
    return { decision: 'ask', reason: 'too many nested commands', rawReason: 'too many nested commands', details: [], unreadable: 'too-deep' };
  }

  if (parsed.parseError) {
    return {
      decision: 'ask',
      reason: 'unparseable command',
      rawReason: 'unparseable command',
      details: [],
      ...(parsed.unclosedQuotedBacktick && { quotedBacktick: true }),
      unreadable: parsed.tooDeep ? 'too-deep' : 'syntax',
    };
  }

  // Autopilot write-scope fence: armed by CLAUDE_UNATTENDED=1 only. A breach
  // outranks any ask (so a subshell's `ask` cannot preempt a deny while the outer
  // redirect still writes) and any allowlist (so an `echo`/`cp`/`sed` in
  // alwaysAllow cannot write outside scope). It is returned after every part is
  // judged, so the deny carries their mark. Reads are untouched. index.ts runs
  // the same check first, ahead of YOLO/bypass.
  const sessionCwd = cwd ?? process.cwd();
  const scope = writeScopeState(sessionCwd);
  const breach = scope.armed
    ? writeScopeBreach(parsed.commands, scope.roots, sessionCwd, process.env, parsed.chainAssignments)
    : null;

  // Computed before the substitutions: `PATH=/x; echo $(mytool)` runs the
  // substitution under the chain's PATH, so it inherits the taint.
  const pathTampered = inheritedPathTampered || chainPathTampered(parsed.commands, parsed.chainAssignments);
  const dirs = dirsPerCommand(parsed, scriptDirs, process.env);

  // Judge every substitution and every command before returning, so an ask
  // cannot hide a later deny.
  const quotedBackticks = new Set(parsed.quotedBacktickCommands);
  const subResults = parsed.hasSubshell
    ? parsed.subshellCommands.map((subCmd, k): EvalResult => {
        const subDirs = dirs[parsed.subshellIndexes?.[k] ?? parsed.commands.length];
        const subResult = evaluate(parseCommand(subCmd), config, depth + 1, cwd, pathTampered, subDirs);
        const quotedBacktick = subResult.quotedBacktick || quotedBackticks.has(subCmd);
        return {
          decision: subResult.decision,
          reason: `Subshell command: ${subResult.reason}`,
          rawReason: `Subshell command: ${subResult.rawReason}`,
          details: subResult.details,
          ...(quotedBacktick && { quotedBacktick }),
          ...(subResult.fromProjectConfig && { fromProjectConfig: true }),
          ...(subResult.unreadable && { unreadable: subResult.unreadable }),
        };
      })
    : [];

  const details: CommandEvalDetail[] = [];
  for (const [i, cmd] of parsed.commands.entries()) {
    details.push(evaluateCommand(cmd, config, depth, assignmentLookup(parsed.chainAssignments, i), cwd, pathTampered, dirs[i]));
  }

  // Folded, not spread into one call: a long chain would overflow the stack.
  const mark = [...subResults, ...details].reduce(
    (strongest, r) => strongerMark(strongest, r.unreadable),
    strongerMark(parsed.tooDeep ? 'too-deep' : undefined, parsed.incomplete ? 'syntax' : undefined),
  );
  if (breach) return applyMark({ decision: 'deny', reason: breach, rawReason: breach, details: [] }, mark);
  return applyMark(combineResults(parsed, config, subResults, details), mark);
}

/** Combine the judged substitutions and commands: deny > ask > allow. */
function combineResults(parsed: ParseResult, config: WardenConfig, subResults: EvalResult[], details: CommandEvalDetail[]): EvalResult {
  const subDeny = subResults.find(r => r.decision === 'deny');
  if (subDeny) return subDeny;

  const denied = details.filter(d => d.decision === 'deny');
  if (denied.length > 0) {
    return {
      decision: 'deny',
      reason: denied.map(d => `${d.command}: ${displayReason(d)}`).join('; '),
      // The raw composite: each detail's own `.reason`, never displayReason(d).
      // A wrapper building its own detail around this EvalResult reads this
      // field, not `reason`, so `details[].reason` stays raw all the way up.
      rawReason: denied.map(d => `${d.command}: ${d.reason}`).join('; '),
      details,
      // The join already redacts each project-sourced segment via displayReason;
      // `some` just marks the result when any segment was project-sourced.
      ...(denied.some(d => d.fromProjectConfig) && { fromProjectConfig: true }),
    };
  }

  const subAsk = subResults.find(r => r.decision === 'ask');
  if (subAsk) return subAsk;

  if (parsed.incomplete) {
    const types = parsed.incompleteNodeTypes;
    const reason = types && types.length
      ? `unrecognized shell construct: ${types.join(', ')}`
      : 'unrecognized shell construct';
    return { decision: 'ask', reason, rawReason: reason, details: [] };
  }

  if (parsed.hasSubshell && parsed.subshellCommands.length === 0 && config.askOnSubshell) {
    // Unparseable subshell (heredocs, complex constructs) - fall back to ask
    return { decision: 'ask', reason: 'contains subshell', rawReason: 'contains subshell', details: [] };
  }

  const asked = details.filter(d => d.decision === 'ask');
  if (asked.length > 0) {
    return {
      decision: 'ask',
      reason: asked.map(d => `${d.command}: ${displayReason(d)}`).join('; '),
      rawReason: asked.map(d => `${d.command}: ${d.reason}`).join('; '),
      details,
      ...(asked.some(d => d.fromProjectConfig) && { fromProjectConfig: true }),
    };
  }

  if (parsed.commands.length === 0) {
    return { decision: 'allow', reason: 'Empty command', rawReason: 'Empty command', details: [] };
  }

  return { decision: 'allow', reason: 'ok', rawReason: 'ok', details };
}

/** Everything a decision layer needs. Built once per command in evaluateCommand. */
interface EvalContext {
  cmd: ParsedCommand;
  config: WardenConfig;
  depth: number;
  chain?: AssignmentLookup;
  cwd?: string;
  pathTampered: boolean;
  /** Where a relative script path is looked up. */
  scriptDirs: ScriptDirs;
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

/** A rung in the decision hierarchy: returns a decision, or null to defer to the next. */
type DecisionLayer = (ctx: EvalContext) => CommandEvalDetail | null;

// Explicit user policy: alwaysDeny wins over alwaysAllow, higher layers over lower.
const scopedAlwaysPolicy: DecisionLayer = ({ cmd, config }) => {
  const lastIndex = config.layers.length - 1;
  for (let i = 0; i < config.layers.length; i++) {
    const layer = config.layers[i];
    // The built-in default layer is always assembled last (src/rules.ts), in
    // every call path including remote-exec's override-layer prepend.
    const matchedLayer: 'user' | 'project' | 'default' = layer.fromProject ? 'project' : i === lastIndex ? 'default' : 'user';
    if (layer.alwaysDeny.some(pattern => commandMatchesName(cmd, pattern))) {
      return { command: cmd.command, args: cmd.args, decision: 'deny', reason: 'blocked by policy', matchedRule: 'alwaysDeny', matchedLayer };
    }
    if (layer.alwaysAllow.some(pattern => commandMatchesName(cmd, pattern))) {
      // Permission to invoke Warden never extends to the program being probed.
      if (cmd.command === 'warden' && mayRunProbe(cmd.args)) return null;
      if (matchedLayer === 'default') {
        // A user/project rule that asks or denies beats the built-in alwaysAllow:
        // defer so target policies and commandRulesLayer decide.
        const rule = collectMergedRule(cmd, { ...config, layers: config.layers.slice(0, i) });
        const result = rule && evaluateRule(cmd, rule);
        if (result && result.decision !== 'allow') return null;
      }
      return { command: cmd.command, args: cmd.args, decision: 'allow', reason: 'safe', matchedRule: 'alwaysAllow', matchedLayer };
    }
  }
  return null;
};

// Target-aware policies (path/database/endpoint). Ordered before any auto-allow so a
// user-configured target deny can't be bypassed by chain variable resolution.
const targetPolicyLayer: DecisionLayer = ({ cmd, config, cwd }) =>
  (cwd || cmd.localRsync) && config.targetPolicies?.length ? evaluateTargetPolicies(cmd, cwd ?? process.cwd(), config) : null;

const PERSISTENCE_PATH_PATTERN =
  /(^|\/)\.(bashrc|zshrc|profile|bash_profile|zprofile)$|\.ssh\/authorized_keys$|\.config\/fish\/config\.fish$/;

// Catches a write-redirect into a shell startup/auth file regardless of which
// command writes it (including alwaysAllow commands like echo). Runs before
// scopedAlwaysPolicy so an alwaysAllow command can't bypass it, but defers to
// an existing alwaysDeny or targetPolicies deny so this never weakens one.
const persistenceWriteLayer: DecisionLayer = ({ cmd, config, cwd }) => {
  const targets = cmd.writeRedirects;
  if (!targets?.length) return null;
  const hit = targets.find(t => PERSISTENCE_PATH_PATTERN.test(expandTilde(t)));
  if (!hit) return null;
  const alwaysDenied = config.layers.some(layer => layer.alwaysDeny.some(pattern => commandMatchesName(cmd, pattern)));
  if (alwaysDenied) return null;
  // Check the redirect targets themselves, not just cmd.args - evaluatePathPolicy only
  // inspects non-flag arguments, so a pure write-redirect (`echo x >> ~/.bashrc`) is
  // invisible to it unless the redirect targets are folded into the checked args.
  // Return the deny directly (never `null`): this layer runs before scopedAlwaysPolicy,
  // so deferring with `null` would let an intervening alwaysAllow command (e.g. echo)
  // win before targetPolicyLayer ever re-runs this same check.
  if (cwd && config.targetPolicies?.length) {
    const cmdWithRedirectTargets = { ...cmd, args: [...cmd.args, ...targets] };
    const targetResult = evaluateTargetPolicies(cmdWithRedirectTargets, cwd, config);
    if (targetResult?.decision === 'deny') return targetResult;
  }
  // Defer to a command rule's own deny (e.g. a recursive-delete `rm` rule) rather than
  // preempting it with a weaker 'ask' - this layer must never downgrade an existing deny.
  const merged = collectMergedRule(cmd, config);
  const ruleResult = merged ? evaluateRule(cmd, merged) : null;
  if (ruleResult?.decision === 'deny') return null;
  return { command: cmd.command, args: cmd.args, decision: 'ask', reason: `writes to a shell startup/auth file (${hit})`, matchedRule: 'persistence-write' };
};

// The nameless redirect of a `<shell> -c` wrapper runs nothing itself. PRE_LAYERS
// judge its targets first; its body commands are judged on their own.
const shellRedirectLayer: DecisionLayer = ({ cmd }) =>
  cmd.shellRedirect
    ? { command: cmd.command, args: cmd.args, decision: 'allow', reason: 'shell redirect', matchedRule: 'shellRedirect' }
    : null;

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
  cmd.command === 'rm' && chain ? evaluateRmChainLocal(cmd, chain, config, cwd) : null;

/** Judge the command that a trusted remote or a wrapper runs; null when `cmd` runs none. */
function judgeInnerCommand({ cmd, config, depth, cwd, pathTampered, scriptDirs }: EvalContext): CommandEvalDetail | null {
  return tryRemoteExec(cmd, config, depth) ?? trySubcommandRunner(cmd, config, depth, cwd, pathTampered, scriptDirs);
}

// Specialized evaluators: trusted remote contexts, subcommand runners (uv/xargs/find/npx),
// and script-safety scanning (python/node/perl/ruby/php). Real evaluations, not defaults.
const specializedLayer: DecisionLayer = (ctx) => {
  const { cmd, config, cwd, pathTampered, scriptDirs } = ctx;
  // A lint input is data. Leave its decision to policy instead of scanning it as executed PHP.
  if (cmd.readOnlyCheck) return null;
  const result = judgeInnerCommand(ctx) ?? tryScriptEval(cmd, config, cwd, scriptDirs);
  if (cmd.command !== 'warden' || !result) return result;
  const policy = configuredRule(cmd, config);
  if (policy && DECISION_RANK[policy.decision] > DECISION_RANK[result.decision]) return applyMark(policy, result.unreadable);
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
const PRE_LAYERS: DecisionLayer[] = [persistenceWriteLayer, scopedAlwaysPolicy, targetPolicyLayer];

// Safety invariant lives here: auto-allow layers only upgrade the default "ask" for
// unknown commands — they never downgrade an explicit deny. Under defaultDecision
// 'deny' this whole group is skipped (see evaluateCommand), so no auto-allow can fire.
const AUTO_ALLOW_LAYERS: DecisionLayer[] = [chainResolvedBinary, localBinary, signalZero, readOnlyCheckLayer, localRsyncLayer, tempDirRmLayer, chainLocalRmLayer];

/** Layers that answer before specializedLayer looks at the command inside a wrapper. */
const LAYERS_BEFORE_INNER = new Set([...PRE_LAYERS, ...AUTO_ALLOW_LAYERS]);

/**
 * Add what the inner command says to an early answer. Its mark always counts. Its deny
 * beats an ask, but an allow (the user trusts the wrapper) only when it is unreadable.
 */
function withInnerResult(early: CommandEvalDetail, inner: CommandEvalDetail | null): CommandEvalDetail {
  if (!inner) return early;
  if (inner.decision === 'deny' && (early.decision === 'ask' || (early.decision === 'allow' && inner.unreadable))) return inner;
  return applyMark(early, inner.unreadable);
}

// Real evaluations that run regardless of defaultDecision.
const RESOLVE_LAYERS: DecisionLayer[] = [specializedLayer, commandRulesLayer];

// Runs after RESOLVE_LAYERS (so a built-in rule or specialized evaluator always wins over
// project-CLI classification), gated by the SAME defaultDecision==='deny' check as
// AUTO_ALLOW_LAYERS — one boolean decides whether either group participates.
const POST_RESOLVE_AUTO_ALLOW_LAYERS: DecisionLayer[] = [projectCliLayer];

export function evaluateCommand(cmd: ParsedCommand, config: WardenConfig, depth: number = 0, chainAssignments?: AssignmentLookup, cwd?: string, chainTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail {
  if (depth === 0) resetRemoteCaches();
  const pathTampered = chainTampered || cmd.envPrefixes.some(p => /^PATH=/.test(p));
  const ctx: EvalContext = { cmd, config, depth, chain: chainAssignments, cwd, pathTampered, scriptDirs };

  const autoAllowGated = config.defaultDecision === 'deny';
  const autoAllow = autoAllowGated ? [] : AUTO_ALLOW_LAYERS;
  const postResolveAutoAllow = autoAllowGated ? [] : POST_RESOLVE_AUTO_ALLOW_LAYERS;
  let result: CommandEvalDetail | null = null;
  for (const layer of [...PRE_LAYERS, shellRedirectLayer, ...autoAllow, ...RESOLVE_LAYERS, ...postResolveAutoAllow]) {
    const r = layer(ctx);
    if (r) {
      result = LAYERS_BEFORE_INNER.has(layer) && !cmd.readOnlyCheck ? withInnerResult(r, judgeInnerCommand(ctx)) : r;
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
        // Built-in warning text, never project-authored - drop any
        // fromProjectConfig/displayReason carried by the pre-override result,
        // or displayReason() would redact this warning into "project rule
        // for X" and hide it from Copilot/eval/Claude.
        const { fromProjectConfig: _unused, displayReason: _unusedDisplay, ...rest } = result;
        result = {
          ...rest,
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
function evaluateRmChainLocal(cmd: ParsedCommand, chainAssignments: AssignmentLookup, config: WardenConfig, cwd?: string): CommandEvalDetail | null {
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
    if (!chainAssignments.get(varName)) return null;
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
      return {
        command, args, decision: 'deny', reason: targetResult.reason, matchedRule: targetResult.matchedRule,
        ...(targetResult.fromProjectConfig && { fromProjectConfig: true }),
      };
    }
  }

  return { command, args, decision: 'allow', reason: 'chain-local cleanup', matchedRule: 'chainLocalRm' };
}

/**
 * Collect matching rules across all layers and merge them most-restrictively.
 * argPatterns are concatenated in layer priority order (project-layer patterns
 * are tagged `fromProject`, and built-in ones `fromBuiltin`, on a shallow
 * copy). The merged `default` is the most
 * restrictive default any contributor defines (first contributor wins a tie).
 * If any rule has `override: true`, stop collecting from lower layers.
 */
export function collectMergedRule(cmd: ParsedCommand, config: WardenConfig): CommandRule | null {
  const matching: Array<{ rule: CommandRule; fromProject: boolean; fromBuiltin: boolean }> = [];
  for (const layer of config.layers) {
    const rule = layer.rules.find(r => commandMatchesName(cmd, r.command));
    if (rule) {
      matching.push({ rule, fromProject: !!layer.fromProject, fromBuiltin: !!layer.builtin });
      if (rule.override) break;
    }
  }
  if (matching.length === 0) return null;

  const mergedPatterns: ArgPattern[] = [];
  let mergedDefault: Decision | undefined;
  let mergedDefaultFromProject = false;
  let mergedDefaultFromBuiltin = false;
  for (const { rule, fromProject, fromBuiltin } of matching) {
    for (const p of rule.argPatterns ?? []) {
      mergedPatterns.push(fromProject ? { ...p, fromProject: true } : fromBuiltin ? { ...p, fromBuiltin: true } : p);
    }
    if (rule.default !== undefined) {
      if (mergedDefault === undefined || DECISION_RANK[rule.default] > DECISION_RANK[mergedDefault]) {
        mergedDefault = rule.default;
        mergedDefaultFromProject = fromProject || !!rule.defaultFromProject;
        mergedDefaultFromBuiltin = fromBuiltin || !!rule.defaultFromBuiltin;
      }
    }
  }
  return {
    command: matching[0].rule.command,
    default: mergedDefault,
    defaultFromProject: mergedDefaultFromProject,
    defaultFromBuiltin: mergedDefaultFromBuiltin,
    argPatterns: mergedPatterns,
  };
}

// True when `pattern.match` matches `args`/`argsJoined`. Shared by evaluateRule's
// winner-selection loop and by resolveUserDecision, so the match semantics
// (noArgs / argsMatch / anyArgMatches / argCount / not) live in exactly one
// place. A match-less pattern never matches (defensive: extractLayer already
// drops those at load time).
function matchesPattern(pattern: ArgPattern, args: string[], argsJoined: string): boolean {
  const m = pattern.match;
  if (!m) return false;
  let matched = true;
  if (m.noArgs !== undefined) matched = matched && (m.noArgs === (args.length === 0));
  if (m.argsMatch && matched) matched = m.argsMatch.some(re => safeRegexTest(re, argsJoined));
  if (m.anyArgMatches && matched) matched = args.some(arg => m.anyArgMatches!.some(re => safeRegexTest(re, arg)));
  if (m.argCount && matched) {
    if (m.argCount.min !== undefined) matched = matched && args.length >= m.argCount.min;
    if (m.argCount.max !== undefined) matched = matched && args.length <= m.argCount.max;
  }
  if (m.not) matched = !matched;
  return matched;
}

// The decision the USER's own config resolves to for this rule, ignoring every
// `fromProject`/`fromBuiltin` argPattern and ignoring `rule.default` when it is
// itself `defaultFromProject`/`defaultFromBuiltin`. Returns undefined when the
// user config supplies no opinion at all - the caller then falls back to the
// rule's own `default` exactly as before (R12).
function resolveUserDecision(rule: CommandRule, args: string[], argsJoined: string): Decision | undefined {
  let winner: ArgPattern | null = null;
  for (const pattern of rule.argPatterns ?? []) {
    if (pattern.fromProject || pattern.fromBuiltin || !matchesPattern(pattern, args, argsJoined)) continue;
    if (!winner || DECISION_RANK[pattern.decision] > DECISION_RANK[winner.decision]) winner = pattern;
  }
  if (winner) return winner.decision;
  if (rule.default !== undefined && !rule.defaultFromProject && !rule.defaultFromBuiltin) return rule.default;
  return undefined;
}

// The reason text for a decision reached via a rule's `default` (never a
// matched argPattern). `allow` is live here: many built-in rules (curl, git,
// make) default to `allow`, so an unmatched command can reach this branch
// with `decision: 'allow'`.
function defaultReason(decision: Decision): string {
  if (decision === 'deny') return 'blocked by rule';
  if (decision === 'allow') return 'allowed by rule';
  return 'needs review';
}

// Most-restrictive matching argPattern wins (not first-match); with no match,
// the rule default applies, or null when the rule defines none.
function evaluateRule(cmd: ParsedCommand, rule: CommandRule): CommandEvalDetail | null {
  const { command, args } = cmd;
  const argsJoined = args.join(' ');
  let winner: ArgPattern | null = null;
  let matchedBuiltinAsk = false;

  for (const pattern of rule.argPatterns ?? []) {
    if (!matchesPattern(pattern, args, argsJoined)) continue;
    if (pattern.fromBuiltin && pattern.decision === 'ask') matchedBuiltinAsk = true;
    if (!winner || DECISION_RANK[pattern.decision] > DECISION_RANK[winner.decision]) winner = pattern;
  }

  // A user `ask` pattern tied with a built-in `ask` pattern wins the strict
  // `>` tie-break above by array order, but it carries no override intent -
  // it resolves to the same decision the built-in pattern already had. Treat
  // that tie as built-in-sourced for capping purposes, without `override:
  // true`, so `default: deny` still caps it. Restricted to `ask`: a user
  // `allow` pattern tied with a built-in `allow` pattern IS the user's
  // intentional exception (the standard "default: deny except for X" shape)
  // and must stay exempt from the cap.
  const cappable = !!winner && (winner.fromBuiltin || (winner.decision === 'ask' && matchedBuiltinAsk));

  // A user or project default caps a winning built-in pattern. Patterns the
  // user or project wrote are never capped here - except the tied-ask case above.
  if (
    winner && cappable && rule.default !== undefined && !rule.defaultFromBuiltin &&
    DECISION_RANK[rule.default] > DECISION_RANK[winner.decision]
  ) {
    return {
      command, args,
      decision: rule.default,
      reason: defaultReason(rule.default),
      matchedRule: `${command}:default`,
      ...(rule.defaultFromProject && { fromProjectConfig: true }),
    };
  }
  if (winner?.fromProject) {
    // R12: floor a winning project pattern at whatever the user's OWN config
    // already resolved to (a matching user argPattern, or else a non-project
    // default) - not at rule.default outright, which may itself have been
    // widened by a project default and must not out-rank the user's own
    // narrower exception.
    const userDecision = resolveUserDecision(rule, args, argsJoined);
    const floor = userDecision ?? rule.default;
    if (floor !== undefined && DECISION_RANK[floor] > DECISION_RANK[winner.decision]) {
      return {
        command, args,
        decision: floor,
        reason: defaultReason(floor),
        matchedRule: `${command}:default`,
        ...(userDecision === undefined && rule.defaultFromProject && { fromProjectConfig: true }),
      };
    }
  }
  if (winner) {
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
    reason: defaultReason(rule.default),
    matchedRule: `${command}:default`,
    ...(rule.defaultFromProject && { fromProjectConfig: true }),
  };
}

/** True when the merged rule denies this invocation, or asks for it from a project layer. */
export function rulesAreStricter(cmd: ParsedCommand, config: WardenConfig): boolean {
  const merged = collectMergedRule(cmd, config);
  const result = merged && evaluateRule(cmd, merged);
  return result?.decision === 'deny' || (result?.decision === 'ask' && !!result.fromProjectConfig);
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
