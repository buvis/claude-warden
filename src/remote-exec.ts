import type {
  ParsedCommand, ParseResult, WardenConfig, EvalResult, CommandEvalDetail,
  TrustedTarget, TrustedRemote,
} from './types';
import { parseCommand } from './parser';
import { globToRegex } from './glob';
import { applyMark, evaluate, strongerMark } from './evaluator';
import { DECISION_RANK } from './decision-rank';
import { makeCommand, walkToTarget } from './args';
import { SHELL_INTERPRETERS } from './shells';
import { isBareOrSystemCommand, shellBodyMark } from './subcommand-runner';

function findMatchingTarget(value: string, targets: TrustedTarget[]): TrustedTarget | null {
  return targets.find(t => globToRegex(t.name).test(value)) || null;
}

/** Re-quote an arg if it contains spaces or shell metacharacters. */
function shellQuote(arg: string): string {
  if (/[\s"'\\$`!#&|;()<>]/.test(arg)) {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  return arg;
}

/** Per evaluation: the config inside each target, and the fly results under each config. */
let remoteConfigs = new WeakMap<WardenConfig, Map<TrustedTarget | null, WardenConfig>>();
let flyResults = new WeakMap<WardenConfig, Map<string, CommandEvalDetail>>();

/** Forget the results of the last evaluation. `evaluate` calls it at depth 0. */
export function resetRemoteCaches(): void {
  remoteConfigs = new WeakMap();
  flyResults = new WeakMap();
}

function cachedIn<K, V>(caches: WeakMap<WardenConfig, Map<K, V>>, config: WardenConfig, key: K, make: () => V): V {
  let cache = caches.get(config);
  if (!cache) caches.set(config, cache = new Map());
  let value = cache.get(key);
  if (value === undefined) cache.set(key, value = make());
  return value;
}

/** The config inside a target: one object per config and target, so that flyResults can find it again. */
function configWithContextOverrides(config: WardenConfig, target: TrustedTarget | null = null): WardenConfig {
  return cachedIn(remoteConfigs, config, target, () => buildContextConfig(config, target));
}

/** Build a config with trustedContextOverrides applied as the highest-priority layer. */
function buildContextConfig(config: WardenConfig, target: TrustedTarget | null): WardenConfig {
  const overrideLayers = [];
  // Per-target overrides take highest priority
  if (target?.overrides) overrideLayers.push(target.overrides);
  // Global overrides are baseline
  if (config.trustedContextOverrides) overrideLayers.push(config.trustedContextOverrides);
  if (overrideLayers.length === 0) return config;
  return {
    ...config,
    layers: [...overrideLayers, ...config.layers],
  };
}

/**
 * Evaluate remote command args from a trusted remote context (docker, kubectl, sprite).
 * Handles: no command (interactive), bare shell, shell -c "...", and normal commands.
 * Uses structured args to avoid losing quote context from join+re-parse.
 */
function evaluateRemoteCommand(
  remoteArgs: string[],
  config: WardenConfig,
  target?: TrustedTarget | null,
  depth: number = 0,
): EvalResult {
  if (target?.allowAll) {
    return { decision: 'allow', reason: 'allowAll target', rawReason: 'allowAll target', details: [] };
  }
  const overriddenConfig = configWithContextOverrides(config, target);

  if (remoteArgs.length === 0) {
    return { decision: 'allow', reason: 'interactive', rawReason: 'interactive', details: [] };
  }

  const remoteCmd = remoteArgs[0];

  // Bare shell invocation (e.g. `bash`, `sh`) → interactive session
  if (SHELL_INTERPRETERS.has(remoteCmd) && remoteArgs.length === 1) {
    return { decision: 'allow', reason: 'interactive shell', rawReason: 'interactive shell', details: [] };
  }

  // Shell -c "..." → evaluate the inner command string (which preserves pipes/operators)
  if (SHELL_INTERPRETERS.has(remoteCmd) && remoteArgs[1] === '-c' && remoteArgs.length >= 3) {
    const innerCommand = remoteArgs.slice(2).join(' ');
    const parsed = parseCommand(innerCommand);
    return evaluate(parsed, overriddenConfig, depth + 1);
  }

  // Normal command - construct a ParsedCommand directly from structured args
  const parsed: ParseResult = {
    commands: [makeCommand(remoteCmd, remoteArgs.slice(1))],
    hasSubshell: false,
    subshellCommands: [],
    parseError: false,
    chainAssignments: new Map(),
  };
  return applyMark(
    evaluate(parsed, overriddenConfig, depth + 1),
    shellBodyMark(parsed.commands[0], overriddenConfig, depth + 1),
  );
}

// ─── SSH / scp / rsync ───

/** SSH flags that consume the next argument (skip it when extracting host). */
const SSH_FLAGS_WITH_VALUE = new Set([
  '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L',
  '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w',
]);

interface SSHParseResult {
  host: string | null;
  remoteCommand: string | null;
}

function parseSSHArgs(args: string[]): SSHParseResult {
  const result = walkToTarget(args, {
    withValue: SSH_FLAGS_WITH_VALUE,
    inlineEquals: 'none',
    stopAtFirstPositional: true,
    respectDoubleDash: false,
  });
  const host = result.firstPositional
    ? (result.firstPositional.includes('@') ? result.firstPositional.split('@').pop()! : result.firstPositional)
    : null;

  return {
    host,
    remoteCommand: result.remaining.length > 0 ? result.remaining.map(shellQuote).join(' ') : null,
  };
}

/** Extract host from scp/rsync args like `[user@]host:path`. */
function extractHostFromRemotePath(args: string[]): string | null {
  for (const arg of args) {
    const match = arg.match(/^(?:[^@]+@)?([^:]+):/);
    if (match) return match[1];
  }
  return null;
}

function evaluateSSHCommand(cmd: ParsedCommand, config: WardenConfig, targets: TrustedRemote[], depth: number = 0): CommandEvalDetail | null {
  const { command, args } = cmd;
  const trustedHosts = targets;

  if (command === 'scp' || command === 'rsync') {
    const host = extractHostFromRemotePath(args);
    if (!host) return null;
    const target = findMatchingTarget(host, trustedHosts);
    if (!target) return null;
    if (target.allowAll || !target.overrides) {
      return {
        command, args,
        decision: 'allow',
        reason: `Trusted SSH host "${host}"${target.allowAll ? ' (allowAll)' : ''}`,
        matchedRule: 'trustedRemotes:ssh',
      };
    }
    if (target.overrides.alwaysDeny.some(name => name === command)) {
      return {
        command, args,
        decision: 'deny',
        reason: `Trusted SSH host "${host}": "${command}" blocked by overrides`,
        matchedRule: 'trustedRemotes:ssh',
      };
    }
    return {
      command, args,
      decision: 'allow',
      reason: `Trusted SSH host "${host}"`,
      matchedRule: 'trustedRemotes:ssh',
    };
  }

  // ssh
  const { host, remoteCommand } = parseSSHArgs(args);
  if (!host) return null;
  const target = findMatchingTarget(host, trustedHosts);
  if (!target) return null;

  // Trusted host, no remote command
  if (!remoteCommand) {
    return {
      command, args,
      decision: 'allow',
      reason: `Trusted SSH host "${host}" (interactive)`,
      matchedRule: 'trustedRemotes:ssh',
    };
  }

  // Trusted host with remote command - recursively evaluate with context overrides
  if (target.allowAll) {
    return {
      command, args,
      decision: 'allow',
      reason: `Trusted SSH host "${host}" (allowAll)`,
      matchedRule: 'trustedRemotes:ssh',
    };
  }
  const parsed = parseCommand(remoteCommand);
  const result = evaluate(parsed, configWithContextOverrides(config, target), depth + 1);
  return applyMark({
    command, args,
    decision: result.decision,
    reason: `Trusted SSH host "${host}": ${result.rawReason}`,
    displayReason: `Trusted SSH host "${host}": ${result.reason}`,
    matchedRule: 'trustedRemotes:ssh',
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, result.unreadable);
}

// ─── Docker exec whitelisting ───

/** docker exec flags that consume the next argument. */
const DOCKER_EXEC_FLAGS_WITH_VALUE = new Set([
  '-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys',
]);

interface ExecParseResult {
  target: string | null;
  remoteArgs: string[];
}

function parseDockerExecArgs(args: string[]): ExecParseResult {
  const result = walkToTarget(args, {
    withValue: DOCKER_EXEC_FLAGS_WITH_VALUE,
    inlineEquals: 'none',
    stopAtFirstPositional: true,
    respectDoubleDash: false,
  });
  return { target: result.firstPositional, remoteArgs: result.remaining };
}

function evaluateDockerExec(cmd: ParsedCommand, config: WardenConfig, targets: TrustedRemote[], depth: number = 0): CommandEvalDetail | null {
  const { command, args } = cmd;
  if (args[0] !== 'exec') return null;

  const { target: containerName, remoteArgs } = parseDockerExecArgs(args.slice(1));
  if (!containerName) return null;
  const matched = findMatchingTarget(containerName, targets);
  if (!matched) return null;

  const result = evaluateRemoteCommand(remoteArgs, config, matched, depth);
  return applyMark({
    command, args,
    decision: result.decision,
    reason: `Trusted Docker container "${containerName}" (${result.rawReason})`,
    displayReason: `Trusted Docker container "${containerName}" (${result.reason})`,
    matchedRule: 'trustedRemotes:docker',
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, result.unreadable);
}

// ─── kubectl exec whitelisting ───

/** kubectl flags that consume the next argument (relevant to exec). */
const KUBECTL_FLAGS_WITH_VALUE = new Set([
  '-n', '--namespace', '-c', '--container', '--context', '--cluster',
  '--kubeconfig', '-s', '--server', '--token', '--user', '--as',
  '--as-group', '--certificate-authority', '--client-certificate',
  '--client-key', '-l', '--selector', '-f', '--filename',
  '--cache-dir', '--request-timeout', '-o', '--output',
]);

function parseKubectlExecArgs(args: string[]): { context: string | null; pod: string | null; remoteArgs: string[] } {
  const result = walkToTarget(args, {
    withValue: KUBECTL_FLAGS_WITH_VALUE,
    inlineEquals: 'generic',
    stopAtFirstPositional: false,
    respectDoubleDash: true,
    captureFlags: new Set(['--context']),
  });
  return {
    context: result.captured.get('--context') ?? null,
    pod: result.firstPositional,
    remoteArgs: result.remaining,
  };
}

function evaluateKubectlExec(cmd: ParsedCommand, config: WardenConfig, targets: TrustedRemote[], depth: number = 0): CommandEvalDetail | null {
  const { command, args } = cmd;
  if (args[0] !== 'exec') return null;

  const { context, pod, remoteArgs } = parseKubectlExecArgs(args.slice(1));
  if (!context) return null;
  const matched = findMatchingTarget(context, targets);
  if (!matched) return null;

  const result = evaluateRemoteCommand(remoteArgs, config, matched, depth);
  return applyMark({
    command, args,
    decision: result.decision,
    reason: `Trusted kubectl context "${context}"${pod ? `, pod "${pod}"` : ''} (${result.rawReason})`,
    displayReason: `Trusted kubectl context "${context}"${pod ? `, pod "${pod}"` : ''} (${result.reason})`,
    matchedRule: 'trustedRemotes:kubectl',
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, result.unreadable);
}

// ─── Sprite exec whitelisting ───

/** sprite global flags that consume the next argument. */
const SPRITE_FLAGS_WITH_VALUE = new Set([
  '-o', '--org', '-s', '--sprite',
]);

function parseSpriteExecArgs(args: string[]): { spriteName: string | null; remoteArgs: string[] } {
  const result = walkToTarget(args, {
    withValue: SPRITE_FLAGS_WITH_VALUE,
    inlineEquals: 'generic',
    stopTokens: new Set(['exec', 'x', 'console', 'c']),
    bailOnUnmatchedPositional: true,
    stopAtFirstPositional: true,
    respectDoubleDash: false,
    captureFlags: new Set(['-s', '--sprite']),
    captureAliasGroups: [new Set(['-s', '--sprite'])],
  });
  // A walk that ends having consumed only flags (never bailed, never hit a stop
  // token) is a flags-only invocation - the old loop returned the captured name
  // for this case too (interactive session, no remote command).
  return {
    spriteName: (result.found || !result.bailed) ? (result.captured.get('-s') ?? null) : null,
    remoteArgs: result.remaining,
  };
}

function evaluateSpriteExec(cmd: ParsedCommand, config: WardenConfig, targets: TrustedRemote[], depth: number = 0): CommandEvalDetail | null {
  const { command, args } = cmd;
  const { spriteName, remoteArgs } = parseSpriteExecArgs(args);
  if (!spriteName) return null;
  const matched = findMatchingTarget(spriteName, targets);
  if (!matched) return null;

  const result = evaluateRemoteCommand(remoteArgs, config, matched, depth);
  return applyMark({
    command, args,
    decision: result.decision,
    reason: `Trusted sprite "${spriteName}" (${result.rawReason})`,
    displayReason: `Trusted sprite "${spriteName}" (${result.reason})`,
    matchedRule: 'trustedRemotes:sprite',
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, result.unreadable);
}

// ─── Fly.io SSH whitelisting ───

/** Fly SSH flags that consume the next argument. */
const FLY_SSH_FLAGS_WITH_VALUE = new Set([
  '-a', '--app', '-C', '--command', '-o', '--org', '-r', '--region',
  '-u', '--user', '--address',
]);

interface FlySSHParseResult {
  app: string | null;
  remoteArgs: string[];
  isSSH: boolean;
  /** Raw `-C`/`--command` value: a shell command string that may chain or pipe. */
  flyCommand: string | null;
}

function parseFlySSHArgs(args: string[]): FlySSHParseResult {
  // Only `--app=value` is recognized inline (unlike kubectl/sprite's generic
  // `--flag=value`); the shared walker's `inlineEqualsFlags` narrows recognition to
  // that one flag so `--` and value-taking flags (`-C`'s own value) are respected
  // in-place instead of a pre-pass that mangled both.
  const result = walkToTarget(args, {
    withValue: FLY_SSH_FLAGS_WITH_VALUE,
    inlineEquals: 'generic',
    inlineEqualsFlags: new Set(['--app']),
    prefixToken: 'ssh',
    stopTokens: new Set(['console', 'sftp']),
    bailOnUnmatchedPositional: false,
    stopAtFirstPositional: false,
    respectDoubleDash: true,
    captureFlags: new Set(['-a', '--app']),
    captureFlagsAfter: new Set(['-C', '--command']),
    captureAliasGroups: [new Set(['-a', '--app']), new Set(['-C', '--command'])],
  });

  const isSSH = result.found;
  return {
    app: isSSH ? (result.captured.get('-a') ?? null) : null,
    remoteArgs: result.remaining,
    isSSH,
    flyCommand: isSSH ? (result.captured.get('-C') ?? null) : null,
  };
}

/**
 * Evaluate a Fly `-C` remote command string. Unlike docker/kubectl argv, `-C` is a
 * full shell command string, so judge the parse result as a whole: rebuilding a
 * command from its name and arguments drops redirects, env prefixes, substitutions
 * and parse errors.
 */
function evaluateFlyRemoteCommand(cmdValue: string, config: WardenConfig, target: TrustedTarget, depth: number): EvalResult {
  if (target.allowAll) {
    return { decision: 'allow', reason: 'allowAll target', rawReason: 'allowAll target', details: [] };
  }
  const line = cmdValue.trim();
  if (!line) {
    return { decision: 'allow', reason: 'interactive', rawReason: 'interactive', details: [] };
  }
  const parsed = parseCommand(cmdValue);
  const [first] = parsed.commands;
  // The whole string is the shell name: no argument, env prefix, redirect or substitution.
  if (
    !parsed.parseError && parsed.commands.length === 1 && SHELL_INTERPRETERS.has(first.command) &&
    isBareOrSystemCommand(first) && line === first.originalCommand
  ) {
    return { decision: 'allow', reason: 'interactive shell', rawReason: 'interactive shell', details: [] };
  }
  // A lone command drops what would let a local file allow it; chains keep it.
  const remoteParsed = parsed.commands.length === 1
    ? { ...parsed, commands: [withoutLocalTrust(first)], chainAssignments: new Map() }
    : parsed;
  return evaluate(remoteParsed, configWithContextOverrides(config, target), depth + 1, undefined, parsed.chainAssignments.has('PATH'));
}

function withoutLocalTrust({ resolvedFrom: _r, readOnlyCheck: _c, originalPath, ...cmd }: ParsedCommand): ParsedCommand {
  const absolute = originalPath?.startsWith('/') || originalPath?.startsWith('~/');
  return absolute ? { ...cmd, originalPath } : cmd;
}

/** Long fly ssh flags whose value may be the next argument. */
const FLY_LONG_WITH_VALUE = new Set([
  '--access-token', '--address', '--app', '--command', '--config', '--container', '--group',
  '--machine', '--org', '--process-group', '--region', '--user',
]);

/** Boolean letters, then the first value-taking letter, then its attached value: `-Cls`, `-sC=ls`. */
const FLY_SHORT_WITH_VALUE = /^-[^-=ACacgortu]*([ACacgortu])(.*)$/s;

/**
 * The command that flyctl runs, read as its flag parser (pflag) does: every spelling, each
 * value used once, the last command wins. The shared walker reads fewer forms, so a caller
 * takes the stricter of both. `-C ls` before `console` is ignored, as the walker does.
 */
function effectiveFlyCommand(args: string[]): string | null {
  let command: string | null = null;
  let sshSeen = false;
  let consoleSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!arg.startsWith('-')) {
      consoleSeen ||= sshSeen && (arg === 'console' || arg === 'sftp');
      sshSeen ||= arg === 'ssh';
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (eq === -1 && !FLY_LONG_WITH_VALUE.has(flag)) continue;
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (flag === '--command') command = value ?? null;
    } else {
      const [, letter, rest] = FLY_SHORT_WITH_VALUE.exec(arg) ?? [];
      if (letter === undefined) continue;
      const attached = rest.length > 1 ? rest.replace(/^=/, '') : rest;
      const value = attached === '' ? args[++i] : attached;
      if (letter === 'C' && (arg !== '-C' || consoleSeen)) command = value ?? null;
    }
  }
  return command;
}

function evaluateFlyCommand(cmd: ParsedCommand, config: WardenConfig, targets: TrustedRemote[], depth: number = 0): CommandEvalDetail | null {
  const { command, args } = cmd;
  const { app, remoteArgs, isSSH, flyCommand } = parseFlySSHArgs(args);

  // Only handle ssh console - other fly commands fall through to regular rules
  if (!isSSH) return null;
  if (!app) return null;

  const matched = findMatchingTarget(app, targets);
  if (!matched) return null;

  // Both readings can hold the same nested fly command. Judged once per depth, it
  // costs the same at each level; judged again, it would double the work per level.
  return cachedIn(flyResults, config, JSON.stringify([depth, command, args]), () =>
    judgeFlyReadings(cmd, app, remoteArgs, flyCommand, config, matched, depth));
}

function judgeFlyReadings(
  { command, args }: ParsedCommand, app: string, remoteArgs: string[], flyCommand: string | null,
  config: WardenConfig, matched: TrustedTarget, depth: number,
): CommandEvalDetail {
  const walked = flyCommand !== null
    ? evaluateFlyRemoteCommand(flyCommand, config, matched, depth)
    : evaluateRemoteCommand(remoteArgs, config, matched, depth);
  const effective = effectiveFlyCommand(args);
  const judged = effective === null || effective === flyCommand
    ? walked
    : evaluateFlyRemoteCommand(effective, config, matched, depth);
  const result = applyMark(
    DECISION_RANK[judged.decision] > DECISION_RANK[walked.decision] ? judged : walked,
    strongerMark(walked.unreadable, judged.unreadable),
  );
  return applyMark({
    command, args,
    decision: result.decision,
    reason: `Trusted Fly app "${app}" (${result.rawReason})`,
    displayReason: `Trusted Fly app "${app}" (${result.reason})`,
    matchedRule: 'trustedRemotes:fly',
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, result.unreadable);
}

// ─── Dispatch ───

/**
 * Route a command to its trusted-remote evaluator (ssh/scp/rsync, docker, kubectl,
 * sprite, fly). Returns null when the command is not a remote-exec command or no
 * trusted target of the matching context is configured.
 */
export function tryRemoteExec(cmd: ParsedCommand, config: WardenConfig, depth: number): CommandEvalDetail | null {
  const remotes = config.trustedRemotes || [];
  const { command } = cmd;

  if (command === 'ssh' || command === 'scp' || command === 'rsync') {
    const targets = remotes.filter(t => t.context === 'ssh');
    return targets.length ? evaluateSSHCommand(cmd, config, targets, depth) : null;
  }
  if (command === 'docker') {
    const targets = remotes.filter(t => t.context === 'docker');
    return targets.length ? evaluateDockerExec(cmd, config, targets, depth) : null;
  }
  if (command === 'kubectl') {
    const targets = remotes.filter(t => t.context === 'kubectl');
    return targets.length ? evaluateKubectlExec(cmd, config, targets, depth) : null;
  }
  if (command === 'sprite') {
    const targets = remotes.filter(t => t.context === 'sprite');
    return targets.length ? evaluateSpriteExec(cmd, config, targets, depth) : null;
  }
  if (command === 'fly' || command === 'flyctl') {
    const targets = remotes.filter(t => t.context === 'fly');
    return targets.length ? evaluateFlyCommand(cmd, config, targets, depth) : null;
  }
  return null;
}
