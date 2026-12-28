import { dirname } from 'path';
import type { ParsedCommand, ParseResult, WardenConfig, CommandEvalDetail, Unreadable } from './types';
import { parseCommand, findShellCommandStringIndex } from './parser';
import { applyMark, evaluate, evaluateCommand, strongerMark } from './evaluator';
import { makeCommand, skipLeadingFlags } from './args';
import { isSignalCommand } from './process-signals';
import { isProbe, mayRunProbe } from './probe';
import { SHELL_INTERPRETERS } from './shells';
import { startDirs, UNKNOWN_DIRS, type ScriptDirs } from './script-dirs';
import { hasOpenScript } from './script-eval';

/** Wrap a single ParsedCommand as a standalone ParseResult for recursive evaluation. */
function asParseResult(cmd: ParsedCommand): ParseResult {
  return {
    commands: [cmd],
    hasSubshell: false,
    subshellCommands: [],
    parseError: false,
    chainAssignments: new Map(),
  };
}

/** The mark of a `<shell> -c` body whose shell is judged as one opaque command.
 * Any shell path counts, because a mark only makes a decision stricter.
 * `depth` is the depth the body is evaluated at. */
export function shellBodyMark(cmd: ParsedCommand, config: WardenConfig, depth: number, cwd?: string): Unreadable | undefined {
  if (!SHELL_INTERPRETERS.has(cmd.command)) return undefined;
  const bodyIndex = findShellCommandStringIndex(cmd.args);
  if (bodyIndex === -1 || bodyIndex >= cmd.args.length) return undefined;
  return evaluate(parseCommand(cmd.args[bodyIndex]), config, depth, cwd).unreadable;
}

// ─── uv run recursive evaluation ───

/** uv run flags that consume the next argument. */
const UV_RUN_FLAGS_WITH_VALUE = new Set([
  '--with', '--from', '--python', '--package', '--index', '--extra-index-url',
  '--cache-dir', '--index-strategy', '--keyring-provider',
]);

/** uv run boolean flags (no value). */
const UV_RUN_FLAGS_NO_VALUE = new Set([
  '--no-cache', '--locked', '--frozen', '--isolated',
  '--verbose', '--quiet', '--no-project',
]);

function parseUvRunSubcommand(args: string[]): { subcommand: ParsedCommand | null; unresolved: boolean } {
  // args[0] is 'run'
  const rest = args.slice(1);
  const { index, unresolved } = skipLeadingFlags(rest, {
    withValue: UV_RUN_FLAGS_WITH_VALUE,
    noValue: UV_RUN_FLAGS_NO_VALUE,
    strictUnknown: true,
  });

  if (unresolved) return { subcommand: null, unresolved: true };
  if (index >= rest.length) return { subcommand: null, unresolved: false };

  const subcmd = rest[index];
  const subArgs = rest.slice(index + 1);
  return {
    unresolved: false,
    subcommand: {
      command: subcmd.includes('/') ? subcmd.split('/').pop()! : subcmd,
      originalCommand: subcmd,
      args: subArgs,
      envPrefixes: [],
      raw: [subcmd, ...subArgs].join(' '),
    },
  };
}

function evaluateUvCommand(cmd: ParsedCommand, config: WardenConfig, depth: number = 0, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail | null {
  const { command, args } = cmd;
  if (args[0] !== 'run') return null;

  const { subcommand, unresolved } = parseUvRunSubcommand(args);

  if (unresolved || !subcommand) {
    if (unresolved) {
      return {
        command, args,
        decision: 'ask',
        reason: 'uv run: inner command could not be resolved safely',
        matchedRule: 'uv:run',
      };
    }
    // No inner command (bare `uv run`) - fall through to rules
    return null;
  }

  const result = evaluate(asParseResult(subcommand), config, depth + 1, cwd, pathTampered, scriptDirs);

  return applyMark({
    command, args,
    decision: result.decision,
    reason: `uv run: ${result.rawReason}`,
    displayReason: `uv run: ${result.reason}`,
    matchedRule: 'uv:run',
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, strongerMark(result.unreadable, shellBodyMark(subcommand, config, depth + 1, cwd)));
}

// ─── xargs recursive evaluation ───

/** xargs short flags that consume a value. */
const XARGS_SHORT_FLAGS_WITH_VALUE = new Set(['E', 'I', 'L', 'n', 'P', 's', 'S', 'd', 'a']);
/** xargs short flags that do not consume a value. */
const XARGS_SHORT_FLAGS_NO_VALUE = new Set(['0', 'e', 'o', 'p', 'r', 't', 'x']);
/** xargs long flags that consume a value. */
const XARGS_LONG_FLAGS_WITH_VALUE = new Set([
  '--max-args', '--max-procs', '--max-chars', '--arg-file', '--delimiter',
]);
/** As in GNU xargs, these take a value only behind `=`, never the next word. */
const XARGS_LONG_FLAGS_OPTIONAL_VALUE = new Set(['--eof', '--replace', '--max-lines']);
/** xargs long flags that do not consume a value. */
const XARGS_LONG_FLAGS_NO_VALUE = new Set([
  '--null', '--exit', '--open-tty', '--interactive', '--no-run-if-empty',
  '--verbose', '--show-limits',
]);

function parseXargsSubcommand(args: string[]): { subcommand: ParsedCommand | null; unresolved: boolean; hasReplacement?: boolean } {
  let i = 0;
  let placeholder: string | undefined;

  while (i < args.length) {
    const arg = args[i];

    if (arg === '--') {
      i++;
      break;
    }

    if (!arg.startsWith('-') || arg === '-') {
      break;
    }

    if (arg.startsWith('--')) {
      const eqIndex = arg.indexOf('=');
      const longFlag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);

      if (XARGS_LONG_FLAGS_WITH_VALUE.has(longFlag)) {
        if (eqIndex !== -1) {
          i++;
          continue;
        }
        if (i + 1 >= args.length) return { subcommand: null, unresolved: true };
        i += 2;
        continue;
      }

      if (XARGS_LONG_FLAGS_NO_VALUE.has(longFlag) || XARGS_LONG_FLAGS_OPTIONAL_VALUE.has(longFlag)) {
        if (longFlag === '--replace') placeholder = eqIndex === -1 ? '{}' : arg.slice(eqIndex + 1);
        i++;
        continue;
      }

      return { subcommand: null, unresolved: true };
    }

    const short = arg[1];
    if (XARGS_SHORT_FLAGS_WITH_VALUE.has(short)) {
      if (short === 'I') placeholder = arg.length > 2 ? arg.slice(2) : args[i + 1];
      // Inline value form, e.g. -n1 / -I{}
      if (arg.length > 2) {
        i++;
        continue;
      }
      if (i + 1 >= args.length) return { subcommand: null, unresolved: true };
      i += 2;
      continue;
    }

    // Grouped short flags, e.g. -0rt
    const grouped = arg.slice(1).split('');
    const allKnownNoValue = grouped.every(ch => XARGS_SHORT_FLAGS_NO_VALUE.has(ch));
    if (allKnownNoValue) {
      i++;
      continue;
    }

    return { subcommand: null, unresolved: true };
  }

  if (placeholder === '') return { subcommand: null, unresolved: true };
  const hasReplacement = placeholder !== undefined;

  // No explicit command means xargs defaults to `echo`.
  if (i >= args.length) {
    return { unresolved: false, subcommand: makeCommand('echo', []), hasReplacement };
  }

  // A word that the input replaces must not be judged as the text it holds now.
  const words = placeholder === undefined
    ? args.slice(i)
    : args.slice(i).map(word => word.split(placeholder).join('{}'));
  return {
    unresolved: false,
    subcommand: makeCommand(words[0], words.slice(1)),
    hasReplacement,
  };
}

function evaluateXargsCommand(cmd: ParsedCommand, config: WardenConfig, depth: number = 0, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail {
  const { command, args } = cmd;
  const { subcommand, unresolved, hasReplacement = false } = parseXargsSubcommand(args);

  if (unresolved || !subcommand) {
    return {
      command,
      args,
      decision: 'ask',
      reason: 'xargs subcommand could not be resolved safely',
      matchedRule: 'xargs:subcommand',
    };
  }

  // Handle sh/bash/zsh/dash/ksh/mksh/ash -c "..." - recursively parse inner command
  const { parsed, unparseable, bodyMark } = extractInnerCommand(subcommand, config, depth, cwd);
  const result = evaluate(parsed, config, depth + 1, cwd, pathTampered, scriptDirs);
  const mark = strongerMark(result.unreadable, bodyMark);

  if (unparseable && result.decision !== 'deny') {
    return applyMark({
      command,
      args,
      decision: 'ask',
      reason: 'xargs subcommand could not be resolved safely',
      matchedRule: 'xargs:subcommand',
    }, mark);
  }

  // Only an allow turns into this ask: a deny or ask keeps its own reason.
  if (result.decision === 'allow' && hasOpenScript([subcommand.command, ...subcommand.args], hasReplacement)) {
    return applyMark({ command, args, decision: 'ask', reason: 'xargs can change the script with its input', matchedRule: 'xargs:subcommand' }, mark);
  }

  return applyMark({
    command,
    args,
    decision: result.decision,
    ...(isSignalCommand(subcommand.command) ? { signalIndex: 'input' as const } : {}),
    reason: `xargs subcommand "${subcommand.command}": ${result.rawReason}`,
    displayReason: `xargs subcommand "${subcommand.command}": ${result.reason}`,
    matchedRule: 'xargs:subcommand',
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, mark);
}

// ─── find -exec / fd --exec whitelisting ───

// The parser keeps a word's backslash, so the usual `\;` arrives as `\;`.
const EXEC_TERMINATORS = new Set([';', '\\;', '+', '\\+']);
const FIND_EXEC_FLAGS = new Set(['-exec', '-execdir']);
const FD_EXEC_FLAGS = new Set(['-x', '--exec', '-X', '--exec-batch']);
// find's `{}` and fd's `{}`, `{/}`, `{//}`, `{.}`, `{/.}` placeholders.
const EXEC_PLACEHOLDER = /^\{[/.]*\}$/;

function parseExecCommands(args: string[], execFlags: ReadonlySet<string>): ParsedCommand[] {
  const commands: ParsedCommand[] = [];
  let i = 0;

  while (i < args.length) {
    if (execFlags.has(args[i])) {
      i++;
      const cmdArgs: string[] = [];
      while (i < args.length && !EXEC_TERMINATORS.has(args[i])) {
        if (!EXEC_PLACEHOLDER.test(args[i])) {
          cmdArgs.push(args[i]);
        }
        i++;
      }
      i++; // skip terminator
      if (cmdArgs.length > 0) {
        commands.push(makeCommand(cmdArgs[0], cmdArgs.slice(1)));
      }
    } else {
      i++;
    }
  }

  return commands;
}

/** Judge every exec clause before returning, so a later deny or mark is never
 * hidden behind an earlier clause. Returns the first deny, else the first ask,
 * else an ask when a clause is unreadable, else null. The returned detail
 * carries the strongest mark of all clauses. */
function judgeExecCommands(cmd: ParsedCommand, execCommands: ParsedCommand[], label: string, config: WardenConfig, depth: number, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail | null {
  const { command, args } = cmd;
  let firstDeny: CommandEvalDetail | null = null;
  let firstAsk: CommandEvalDetail | null = null;
  let mark: Unreadable | undefined;
  for (const execCmd of execCommands) {
    const result = evaluate(asParseResult(execCmd), config, depth + 1, cwd, pathTampered, scriptDirs);
    mark = strongerMark(mark, result.unreadable, shellBodyMark(execCmd, config, depth + 1, cwd));
    if (result.decision === 'allow') continue;
    const detail: CommandEvalDetail = {
      command, args, decision: result.decision,
      reason: `${label}: ${result.rawReason}`,
      displayReason: `${label}: ${result.reason}`,
      matchedRule: `${command}:exec`,
      ...(result.fromProjectConfig && { fromProjectConfig: true }),
    };
    if (result.decision === 'deny') firstDeny ??= detail;
    else firstAsk ??= detail;
  }
  const judged = firstDeny ?? firstAsk;
  if (judged) return applyMark(judged, mark);
  if (!mark) return null;
  return applyMark({ command, args, decision: 'allow', reason: `${label} commands are safe`, matchedRule: `${command}:exec` }, mark);
}

// fd -x/-X runs every following argument (up to `;`) as a command, like find -exec.
function evaluateFdCommand(cmd: ParsedCommand, config: WardenConfig, depth: number = 0, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail {
  const { command, args } = cmd;
  // An inline or bundled exec flag (`--exec=cmd`, `-Hx cmd`) is not parsed: fail safe.
  if (args.some(a => /^--exec(-batch)?=/.test(a) || (/^-[A-Za-z]{2,}$/.test(a) && /[xX]/.test(a)))) {
    return unresolvedAskDetail(command, args, 'fd --exec');
  }
  const execCommands = parseExecCommands(args, FD_EXEC_FLAGS);
  // `-C <dir>` in any spelling, also behind other short flags, and `--base-directory`.
  const changesDir = args.some(a => /^-(?!-).*C/.test(a) || a.startsWith('--base-directory'));
  const judged = judgeExecCommands(cmd, execCommands, 'fd --exec', config, depth, cwd, pathTampered, changesDir ? UNKNOWN_DIRS : scriptDirs);
  if (judged) return judged;
  return execCommands.length === 0
    ? { command, args, decision: 'allow', reason: 'fd without --exec', matchedRule: 'fd:safe' }
    : { command, args, decision: 'allow', reason: 'fd --exec commands are safe', matchedRule: 'fd:exec' };
}

function evaluateFindCommand(cmd: ParsedCommand, config: WardenConfig, depth: number = 0, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail {
  const { command, args } = cmd;

  // Every -exec/-execdir is judged before any ask returns, so a later deny is
  // never hidden behind an earlier ask, -delete or -ok.
  const execCommands = parseExecCommands(args, FIND_EXEC_FLAGS);
  // -execdir/-okdir run in the directory of each match.
  const dirs = args.some(a => a === '-execdir' || a === '-okdir') ? UNKNOWN_DIRS : scriptDirs;
  const firstAsk = judgeExecCommands(cmd, execCommands, 'find -exec', config, depth, cwd, pathTampered, dirs);
  if (firstAsk?.decision === 'deny') return firstAsk;

  // -delete, -ok, -okdir are inherently dangerous
  if (args.some(a => a === '-delete')) {
    return applyMark({ command, args, decision: 'ask', reason: 'find -delete can remove files', matchedRule: 'find:delete' }, firstAsk?.unreadable);
  }
  if (args.some(a => a === '-ok' || a === '-okdir')) {
    return applyMark({ command, args, decision: 'ask', reason: 'find -ok/-okdir can execute commands interactively', matchedRule: 'find:ok' }, firstAsk?.unreadable);
  }
  if (firstAsk) return firstAsk;

  if (execCommands.length === 0) {
    return { command, args, decision: 'allow', reason: 'find without dangerous flags', matchedRule: 'find:safe' };
  }
  return { command, args, decision: 'allow', reason: 'find -exec commands are safe', matchedRule: 'find:exec' };
}

// ─── Package runner recursive evaluation (npx/bunx/pnpx) ───

/** Commands that have custom evaluators and should be recursively evaluated when run via npx/bunx. */
const COMMANDS_WITH_SCRIPT_EVALUATORS = new Set(['node', 'tsx', 'ts-node', 'python', 'python3', 'perl']);

/** npx/bunx/pnpx flags that consume the next argument. */
const PKG_RUNNER_FLAGS_WITH_VALUE = new Set(['--package', '-p', '--call', '-c']);
const NPX_FLAGS_WITH_VALUE = new Set([...PKG_RUNNER_FLAGS_WITH_VALUE, '--workspace', '-w']);
/** `--workspace`, `--workspaces`, `-w`, `-ws`, with or without `=`: run in a workspace directory. */
const WORKSPACE_FLAG = /^(--workspaces?|-ws?)(=|$)/;

function evaluatePkgRunnerSubcommand(cmd: ParsedCommand, config: WardenConfig, depth: number, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail | null {
  const { command, args } = cmd;

  const { index } = skipLeadingFlags(args, { withValue: command === 'npx' ? NPX_FLAGS_WITH_VALUE : PKG_RUNNER_FLAGS_WITH_VALUE });
  if (index >= args.length) return null;

  const subcmd = args[index];
  if (!COMMANDS_WITH_SCRIPT_EVALUATORS.has(subcmd)) return null;

  // Build a subcommand and recursively evaluate through evaluateCommand
  const subArgs = args.slice(index + 1);
  const dirs = args.slice(0, index).some(a => WORKSPACE_FLAG.test(a)) ? UNKNOWN_DIRS : scriptDirs;
  const subResult = evaluateCommand(makeCommand(subcmd, subArgs), config, depth + 1, undefined, cwd, pathTampered, dirs);

  return applyMark({
    command, args,
    decision: subResult.decision,
    reason: `${command} ${subcmd}: ${subResult.reason}`,
    matchedRule: `${command}:subcommand`,
    ...(subResult.fromProjectConfig && { fromProjectConfig: true }),
  }, subResult.unreadable);
}

// evaluateCommand (used above via subResult) returns a CommandEvalDetail, not
// an EvalResult - it has no rawReason/reason split, so this site is exempt
// from the rawReason rule the EvalResult-returning sites below follow.

// ─── Transparent command-runner recursive evaluation (command/env/time/timeout/nohup/nice/watch) ───

/** Per-runner flag grammar + argument-shape for the generic wrapper evaluator. */
interface RunnerSpec {
  withValue: Set<string>;
  noValue: Set<string>;
  positionalShape?: RegExp;
  envAssignments?: boolean;
  singleStringArg?: boolean;
}

/** GNU timeout's accepted DURATION shape (strtod-like): any leading
 * whitespace (\s, matching glibc strtod's isspace: space, tab, LF, CR, VT,
 * FF) and sign, decimal or hex-float mantissa (hex float may lead with a
 * hex digit, a dot, or both; the `p` binary exponent is optional, matching
 * glibc's strtod), inf/infinity/nan (allowing the common case
 * variants, but NOT a blanket case-insensitive match - GNU timeout's own
 * unit suffix is lowercase-only, so the regex must not fold its case too),
 * and an optional lowercase s/m/h/d unit suffix - the suffix applies
 * even to inf (infs = infinite seconds). No global /i flag.
 */
const TIMEOUT_DURATION_SHAPE = /^\s*[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|0[xX][0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?(?:[pP][+-]?\d+)?|0[xX]\.[0-9a-fA-F]+(?:[pP][+-]?\d+)?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|[nN][aA][nN])[smhd]?$/;

/** A token that cannot be a real command name: a `KEY=VALUE` assignment GNU env would accept, or a bare numeric/hex/inf/nan literal GNU timeout would accept as a duration. Judging either as a command name would fall through to `defaultDecision`, so callers must fail safe to `ask` instead. */
const UNRESOLVABLE_INNER_TOKEN = /^[+-]?(0[xX][0-9a-fA-F]+|[\d.,]+([eE][+-]?\d+)?|inf(inity)?|nan)$/i;

/** A `KEY=VALUE`-shaped token: never a real command name when it occupies
 * the inner-command slot directly (not inside a singleStringArg body, where
 * it may legitimately be one of the wrapped command's own arguments — see
 * `watch 'dd if=/dev/zero of=/dev/sda'`). */
function hasAssignmentShape(token: string): boolean {
  return token.includes('=');
}

const RUNNER_SPECS: Record<string, RunnerSpec> = {
  command: {
    withValue: new Set(),
    noValue: new Set(['-p', '-v', '-V']),
  },
  env: {
    withValue: new Set(['-u', '-C', '-a', '--argv0']),
    noValue: new Set(['-i', '-0', '-v', '--verbose']),
    envAssignments: true,
  },
  time: {
    withValue: new Set(['-f', '-o', '--format', '--output']),
    noValue: new Set(['-p', '-a', '-v', '--verbose', '--append', '--portability']),
  },
  timeout: {
    withValue: new Set(['-s', '--signal', '-k', '--kill-after']),
    noValue: new Set(['--foreground', '--preserve-status', '-v', '--verbose']),
    positionalShape: TIMEOUT_DURATION_SHAPE,
  },
  nohup: {
    withValue: new Set(),
    noValue: new Set(),
  },
  nice: {
    withValue: new Set(['-n', '--adjustment']),
    noValue: new Set(),
  },
  watch: {
    withValue: new Set(['-n', '--interval']),
    noValue: new Set([
      '-d', '--differences', '-t', '--no-title', '-b', '--beep',
      '-e', '--errexit', '-g', '--chgexit', '-c', '--color',
      '-p', '--precise', '-w', '--no-wrap', '-x', '--exec',
    ]),
    singleStringArg: true,
  },
};

// Root-owned system dirs: a shell there is the real shell, so its -c body keeps
// the inner verdict (an inner deny stays deny instead of degrading to ask).
const SYSTEM_DIRS = new Set(['/bin', '/usr/bin']);

export function isBareOrSystemCommand(cmd: ParsedCommand): boolean {
  return !cmd.originalPath || SYSTEM_DIRS.has(dirname(cmd.originalPath));
}

/** True for an unqualified shell basename or a shell in a system dir - any other
 * path-qualified executable must never be unwrapped as if it were that shell,
 * since its actual behavior under -c is unknown. */
function isUnwrappableShell(cmd: ParsedCommand): boolean {
  return SHELL_INTERPRETERS.has(cmd.command) && isBareOrSystemCommand(cmd);
}

interface InnerCommand {
  /** What to evaluate for the runner's decision. */
  parsed: ParseResult;
  /** The body failed to parse: only a deny of `parsed` counts, else ask. */
  unparseable: boolean;
  /** Mark of a shell body that evaluating `parsed` does not look into. */
  bodyMark?: Unreadable;
}

/** Resolve a runner's inner command, unwrapping a shell -c body. When the body
 * fails to parse, `parsed` is the shell command itself, so a deny of the shell
 * still applies. */
function extractInnerCommand(subcommand: ParsedCommand, config: WardenConfig, depth: number, cwd?: string): InnerCommand {
  const cmdStringIndex = isUnwrappableShell(subcommand)
    ? findShellCommandStringIndex(subcommand.args)
    : -1;

  if (cmdStringIndex === -1 || cmdStringIndex >= subcommand.args.length) {
    return { parsed: asParseResult(subcommand), unparseable: false, bodyMark: shellBodyMark(subcommand, config, depth + 1, cwd) };
  }

  const body = parseCommand(subcommand.args[cmdStringIndex]);
  if (!body.parseError) return { parsed: body, unparseable: false };
  return { parsed: asParseResult(subcommand), unparseable: true, bodyMark: body.tooDeep ? 'too-deep' : 'syntax' };
}

/** Build the fixed "could not be resolved safely" ask detail every unresolvable-inner branch returns. */
function unresolvedAskDetail(command: string, args: string[], reasonPrefix: string): CommandEvalDetail {
  return {
    command, args,
    decision: 'ask',
    reason: `${reasonPrefix}: inner command could not be resolved safely`,
    matchedRule: `${command}:subcommand`,
  };
}

/** env -S/--split-string re-splits its value into argv itself; the value is not a single opaque token like -u's, so fail safe to ask rather than mis-resolve it. */
function checkEnvSplitString(spec: RunnerSpec, command: string, args: string[]): CommandEvalDetail | null {
  if (!spec.envAssignments) return null;
  const first = args[0];
  if (first === '-S' || first === '--split-string' || first?.startsWith('--split-string=')) {
    return unresolvedAskDetail(command, args, 'env -S');
  }
  return null;
}

/** GNU nice's legacy bare-numeric adjustment form (`nice -10 cmd`), consumed once, before the flag walk. */
function skipNiceBareAdjustment(spec: RunnerSpec, args: string[]): { walkArgs: string[]; skipped: number } {
  if (spec === RUNNER_SPECS.nice && /^-\d+$/.test(args[0] ?? '')) {
    return { walkArgs: args.slice(1), skipped: 1 };
  }
  return { walkArgs: args, skipped: 0 };
}

/** Resolve the runner's single DURATION-shaped positional (timeout only; a
 * no-op for every other spec). The slot is always either consumed as a
 * duration or rejected - never left for the inner-command extraction to
 * misread as the command name. */
function resolveDurationPositional(
  spec: RunnerSpec, args: string[], index: number,
): { index: number } | { ask: true } {
  if (!spec.positionalShape) return { index };
  if (index >= args.length) return { index }; // nothing to judge yet
  return spec.positionalShape.test(args[index]) ? { index: index + 1 } : { ask: true };
}

/** Resolve the runner's inner command, choosing between the singleStringArg
 * join+reparse path (watch) and the default shell-aware extraction
 * (extractInnerCommand). A joined string that fails to parse needs no
 * bodyMark: evaluating it gives the mark. */
function resolveInnerParsed(spec: RunnerSpec, execMode: boolean, args: string[], index: number, config: WardenConfig, depth: number, cwd?: string): InnerCommand {
  if (spec.singleStringArg && !execMode) {
    const parsed = parseCommand(args.slice(index).join(' '));
    return { parsed, unparseable: parsed.parseError };
  }
  return extractInnerCommand(makeCommand(args[index], args.slice(index + 1)), config, depth, cwd);
}

function checkCommandLookup(cmd: ParsedCommand): CommandEvalDetail | null {
  const { command, args, originalPath } = cmd;
  if (command !== 'command' || originalPath) return null;
  if (args[0] === '-v' || args[0] === '-V') {
    return { command, args, decision: 'allow', reason: 'command -v/-V is a lookup, not execution', matchedRule: 'command:lookup' };
  }
  return null;
}

/** Walk past the runner's leading flags, env assignments and DURATION
 * positional to the inner-command slot's index, and compute execMode.
 * Returns `{ ask: true }` when any of those steps fails to resolve safely -
 * the caller fails safe to ask rather than misread the slot. */
function resolveRunnerIndex(spec: RunnerSpec, args: string[]): { index: number; execMode: boolean; envPathTampered: boolean } | { ask: true } {
  const { walkArgs, skipped: niceAdjustmentSkipped } = skipNiceBareAdjustment(spec, args);
  const { index: walkIndex, unresolved } = skipLeadingFlags(walkArgs, {
    withValue: spec.withValue,
    noValue: spec.noValue,
    strictUnknown: true,
  });
  if (unresolved) return { ask: true };

  let index = walkIndex + niceAdjustmentSkipped;
  let envPathTampered = false;
  if (spec.envAssignments) {
    while (index < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[index])) {
      if (/^PATH\+?=/.test(args[index])) envPathTampered = true;
      index++;
    }
  }

  const execMode = spec.singleStringArg ? args.slice(0, index).some(a => a === '-x' || a === '--exec') : false;

  const durationResult = resolveDurationPositional(spec, args, index);
  if ('ask' in durationResult) return { ask: true };
  return { index: durationResult.index, execMode, envPathTampered };
}

function evaluateRunnerCommand(cmd: ParsedCommand, spec: RunnerSpec, config: WardenConfig, depth: number = 0, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail | null {
  const { command, args } = cmd;

  const lookupAllow = checkCommandLookup(cmd);
  if (lookupAllow) return lookupAllow;

  const splitStringAsk = checkEnvSplitString(spec, command, args);
  if (splitStringAsk) return splitStringAsk;

  const resolved = resolveRunnerIndex(spec, args);
  if ('ask' in resolved) return unresolvedAskDetail(command, args, command);
  const { index, execMode, envPathTampered } = resolved;

  if (index >= args.length) return null;
  if (!(spec.singleStringArg && !execMode) && hasAssignmentShape(args[index])) {
    return unresolvedAskDetail(command, args, command);
  }
  if (UNRESOLVABLE_INNER_TOKEN.test(args[index])) return unresolvedAskDetail(command, args, command);

  const { parsed, unparseable, bodyMark } = resolveInnerParsed(spec, execMode, args, index, config, depth, cwd);
  const changesDir = command === 'env' && args.slice(0, index).some(a => /^-(?!-).*C/.test(a));
  const result = evaluate(parsed, config, depth + 1, cwd, pathTampered || envPathTampered, changesDir ? UNKNOWN_DIRS : scriptDirs);
  const mark = strongerMark(result.unreadable, bodyMark);
  if (unparseable && result.decision !== 'deny') {
    return applyMark(unresolvedAskDetail(command, args, command), mark);
  }

  const innerName = parsed.commands[0]?.command ?? args[index];

  return applyMark({
    command, args,
    decision: result.decision,
    reason: `${command} "${innerName}": ${result.rawReason}`,
    displayReason: `${command} "${innerName}": ${result.reason}`,
    matchedRule: `${command}:subcommand`,
    ...(isSignalCommand(makeCommand(args[index], []).command) ? { signalIndex: index } : {}),
    ...(result.fromProjectConfig && { fromProjectConfig: true }),
  }, mark);
}

// ─── Dispatch ───

/**
 * Route a command to its subcommand-runner evaluator (uv run, xargs, find, npx/bunx/pnpx,
 * and the seven transparent runners: command/env/time/timeout/nohup/nice/watch).
 * Returns null when the command is not a runner or the runner defers to normal rules.
 */
export function trySubcommandRunner(cmd: ParsedCommand, config: WardenConfig, depth: number, cwd?: string, pathTampered: boolean = false, scriptDirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail | null {
  switch (cmd.command) {
    case 'uv': return evaluateUvCommand(cmd, config, depth, cwd, pathTampered, scriptDirs);
    case 'xargs': return evaluateXargsCommand(cmd, config, depth, cwd, pathTampered, scriptDirs);
    case 'find': return evaluateFindCommand(cmd, config, depth, cwd, pathTampered, scriptDirs);
    case 'fd': return evaluateFdCommand(cmd, config, depth, cwd, pathTampered, scriptDirs);
    case 'npx':
    case 'bunx':
    case 'pnpx': return evaluatePkgRunnerSubcommand(cmd, config, depth, cwd, pathTampered, scriptDirs);
    case 'warden':
      if (!mayRunProbe(cmd.args)) return null;
      if (!isProbe(cmd.args)) return unresolvedAskDetail(cmd.command, cmd.args, 'probe');
      if (!/^[a-zA-Z0-9_./][a-zA-Z0-9_./+:-]*$/.test(cmd.args[2])) return unresolvedAskDetail(cmd.command, cmd.args, 'probe');
      return evaluateRunnerCommand({ ...cmd, args: cmd.args.slice(2) }, RUNNER_SPECS.command, config, depth, cwd, pathTampered, scriptDirs);
    case 'command':
    case 'env':
    case 'time':
    case 'timeout':
    case 'nohup':
    case 'nice':
    case 'watch': return evaluateRunnerCommand(cmd, RUNNER_SPECS[cmd.command], config, depth, cwd, pathTampered, scriptDirs);
  }
  return null;
}
