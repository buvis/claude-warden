import { parse } from 'unbash';
import type {
  Node, Statement, Command as UnbashCommand, Pipeline, AndOr,
  While, If, For, Case,
  Function as UnbashFunction,
  Subshell, BraceGroup, CompoundList,
  Select, Coproc, ArithmeticFor,
  Word, WordPart, DoubleQuotedChild, CommandExpansionPart,
  TestCommand, ArithmeticCommand, TestExpression, ArithmeticExpression,
} from 'unbash';
import { basename, resolve } from 'path';
import { homedir } from 'os';
import { isProbe } from './probe';
import { SHELL_INTERPRETERS } from './shells';
import { parseLocalRsync } from './local-rsync';
import { parseReadOnlyCheck } from './read-only-checks';
import { unescapeCommandName } from './args';
import {
  bareReadRedirectTargets, bareRedirectTargets, readRedirectTargets, writeRedirectTargets,
} from './redirects';
import type { ParsedCommand, ParseResult, ChainAssignment } from './types';

/** Entries copied from outer redirects and env prefixes onto inner commands in
 * one parse, nested `<shell> -c` bodies included, before the input is refused. */
const MAX_COPIES = 16384;

interface CopyCount { used: number }

export interface WalkResult {
  copies: CopyCount;
  commands: ParsedCommand[];
  hasSubshell: boolean;
  subshellCommands: string[];
  subshellIndexes?: number[];
  chainAssignments: Map<string, ChainAssignment>;
  effectiveCwd?: string;
  incomplete?: boolean;
  incompleteNodeTypes?: string[];
  tooDeep?: boolean;
  quotedBacktickCommands?: string[];
  repeats?: boolean;
}

/**
 * Node types that legitimately carry no executable command. walkNode's default
 * case treats every OTHER unhandled type as incomplete (fail loud), so adding a
 * new no-command construct here is the one place to suppress a false ask.
 */
const NO_COMMAND_NODE_TYPES = new Set<string>([]);

const VAR_REF_REGEX = /^\$\{?(\w+)\}?$/;

/** Shell long flags known to take no value, safe to skip while scanning
 * for a later -c carrier (`bash --norc -c "..."`, `bash --noprofile -c "..."`). */
const KNOWN_VALUELESS_LONG_FLAGS = new Set(['--norc', '--noprofile', '--login']);

/** Shell long/short flags known to consume the following token as their
 * value (not a `-c` carrier), so the scan must skip that value and keep
 * looking for a later `-c` (`bash --rcfile echo -c "..."`, `bash -o echo -c "..."`). */
const KNOWN_VALUE_TAKING_LONG_FLAGS = new Set(['--rcfile', '--init-file']);
const KNOWN_VALUE_TAKING_SHORT_FLAGS = new Set(['-o', '+o', '-O', '+O']);

/**
 * Scans the leading flag run of a POSIX shell invocation's args for the
 * token carrying `-c` (the command-string flag), whether bare or bundled
 * into a short-flag group anywhere (e.g. `-lc`, `-ce`, `-co posix`).
 *
 * Returns the index of the command string (the operand the shell runs), or
 * -1 when no `-c` carrier is found in the leading flag run. Each `o`/`O` in
 * the carrier bundle consumes one value before the command string.
 */
export function findShellCommandStringIndex(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-c') return i + 1;
    if (arg === '-') return -1; // lone '-' ends shell option processing
    if (arg.length > 2 && arg[0] === '-' && arg[1] !== '-' && arg.includes('c')) {
      // Single-dash bundle holding 'c', e.g. -lc, -ec, -ce, -co.
      return i + 1 + (arg.match(/[oO]/g)?.length ?? 0);
    }
    if (arg.startsWith('--')) {
      if (KNOWN_VALUELESS_LONG_FLAGS.has(arg)) continue; // keep scanning
      if (KNOWN_VALUE_TAKING_LONG_FLAGS.has(arg)) {
        i++; // skip this flag's value, keep scanning for a later -c
        continue;
      }
      return -1; // unrecognized long flag - fail safe, stop scanning
    }
    if (KNOWN_VALUE_TAKING_SHORT_FLAGS.has(arg)) {
      i++; // skip this flag's value, keep scanning for a later -c
      continue;
    }
    if (arg.startsWith('-')) {
      // A single-dash group without 'c' (e.g. '-l') - value-less
      // short shell flags, keep scanning for a later -c/-xc token.
      continue;
    }
    return -1; // not a flag at all - no -c carrier in the leading run
  }
  return -1;
}

function resolveVarRef(
  text: string,
  chainAssignments: Map<string, ChainAssignment>,
): string | null {
  const m = text.match(VAR_REF_REGEX);
  if (!m) return null;
  const assignment = chainAssignments.get(m[1]);
  if (!assignment || assignment.isDynamic || assignment.value === null) return null;
  return assignment.value;
}

/**
 * Detect the $(cat <<MARKER...MARKER) string interpolation idiom.
 * A CommandExpansion containing only cat with a heredoc redirect
 * and actual multi-line body content is just text interpolation.
 */
function isCatHeredocInterpolation(part: CommandExpansionPart): boolean {
  if (!part.script) return false;
  const { commands } = part.script;
  if (commands.length !== 1) return false;
  const node = commands[0].command;
  if (node.type !== 'Command') return false;
  if (node.name?.value !== 'cat') return false;
  if (node.suffix.length > 0) return false;
  const heredoc = node.redirects.find(
    r => r.operator === '<<' || r.operator === '<<-',
  );
  if (!heredoc) return false;
  return heredoc.content != null && heredoc.content.includes('\n');
}

function extractHeredoc(
  cmd: UnbashCommand,
): { content: string; quotedDelimiter: boolean } | undefined {
  const heredocs = cmd.redirects.filter(
    r => r.operator === '<<' || r.operator === '<<-',
  );
  // v1: only a single heredoc with captured body is certifiable; 0 = none,
  // 2+ caps at ask, empty/missing content caps at ask.
  if (heredocs.length !== 1) return undefined;
  const h = heredocs[0];
  if (h.content == null || h.content.length === 0) return undefined;
  return { content: h.content, quotedDelimiter: h.heredocQuoted === true };
}

/**
 * Quote unquoted parentheses in path-like tokens so the parser doesn't
 * treat them as subshells. Targets patterns like foo/(bar)/baz where parens
 * are part of a file path (e.g. Next.js route groups).
 */
function preprocessPathParentheses(input: string): string {
  const result: string[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < input.length && input[j] !== quote) {
        if (input[j] === '\\' && quote === '"') j++;
        j++;
      }
      result.push(input.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (
      (ch === '$' || ch === '<' || ch === '>') &&
      i + 1 < input.length &&
      input[i + 1] === '('
    ) {
      let depth = 1;
      let j = i + 2;
      while (j < input.length && depth > 0) {
        if (input[j] === '(') depth++;
        else if (input[j] === ')') depth--;
        if (depth > 0) j++;
      }
      result.push(input.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\n') {
      let j = i;
      while (j < input.length && !' \t\n'.includes(input[j]) && input[j] !== '"' && input[j] !== "'" && !(input[j] === '$' && j + 1 < input.length && input[j + 1] === '(')) {
        j++;
      }
      const token = input.slice(i, j);
      if (isRouteGroupPath(token)) {
        result.push('"' + token + '"');
      } else {
        result.push(token);
      }
      i = j;
      continue;
    }
    result.push(ch);
    i++;
  }
  return result.join('');
}

/**
 * A route-group path shape only: every '(' directly follows '/', the parens
 * balance, and the token holds no shell operator. Anything else is real shell
 * syntax (`(A=/b;`, `(/sbin/reboot)`, `true&&(/x)`, `/tmp/x)`) and quoting it
 * would hide the subshell's commands inside one path-like word.
 */
function isRouteGroupPath(token: string): boolean {
  if (!token.includes('/') || !/[()]/.test(token) || /[;&|<>]/.test(token)) return false;
  let depth = 0;
  for (let k = 0; k < token.length; k++) {
    if (token[k] === '(') {
      if (token[k - 1] !== '/') return false;
      depth++;
    } else if (token[k] === ')' && --depth < 0) {
      return false;
    }
  }
  return depth === 0;
}

/** Extract the inner command string from a CommandExpansion text. */
function extractExpansionCommand(text: string): string {
  if (text.startsWith('$(') && text.endsWith(')')) return text.slice(2, -1);
  if (text.startsWith('`') && text.endsWith('`')) return text.slice(1, -1);
  return text;
}

/** Store a substitution with its owner index: words are scanned before their command is pushed. */
function pushSubshellCommand(text: string, result: WalkResult): void {
  result.hasSubshell = true;
  result.subshellCommands.push(text);
  result.subshellIndexes ??= [];
  result.subshellIndexes.push(result.commands.length);
}

/** Scan a single word part for command expansions and process substitutions. */
function scanWordPart(part: WordPart | DoubleQuotedChild, result: WalkResult): void {
  switch (part.type) {
    case 'CommandExpansion':
      if (isCatHeredocInterpolation(part)) break;
      pushSubshellCommand(extractExpansionCommand(part.text), result);
      break;
    case 'ProcessSubstitution':
      pushSubshellCommand(
        part.inner ?? part.text.replace(/^[<>]\(/, '').replace(/\)$/, ''),
        result,
      );
      break;
    case 'DoubleQuoted':
    case 'LocaleString':
      for (const child of part.parts) {
        scanWordPart(child, result);
        if (child.type === 'CommandExpansion' && child.text.startsWith('`')) {
          result.quotedBacktickCommands ??= [];
          result.quotedBacktickCommands.push(extractExpansionCommand(child.text));
        }
      }
      break;
    case 'ParameterExpansion':
      if (part.operand) collectExpansionsFromWord(part.operand, result);
      if (part.slice?.offset) collectExpansionsFromWord(part.slice.offset, result);
      if (part.slice?.length) collectExpansionsFromWord(part.slice.length, result);
      if (part.replace?.pattern) collectExpansionsFromWord(part.replace.pattern, result);
      if (part.replace?.replacement) collectExpansionsFromWord(part.replace.replacement, result);
      break;
    case 'ArithmeticExpansion':
      // `$(( ... ))` arithmetic expansion is out of v1 scope. Bash evaluates the
      // arithmetic and does not run a bare token as a command, so `$(( a + b ))`
      // is benign: no-op, and do NOT flag incomplete (that would ask on every
      // benign `echo $(( 1 + 2 ))`).
      // A command substitution nested inside arithmetic (`$(( $(cmd) ))` or
      // `$(( `cmd` ))`) still runs `cmd` when bash evaluates the expression.
      // unbash flattens it into the arithmetic token text with no nested
      // CommandExpansion part to scan, so the text is inspected directly
      // (same check as the ArithmeticCommand case below). A doubled `$((` is
      // nested arithmetic, not a command substitution, so it stays benign.
      if (/\$\((?!\()|`/.test(part.text)) {
        result.incomplete = true;
        result.incompleteNodeTypes ??= [];
        if (!result.incompleteNodeTypes.includes('ArithmeticExpansion')) {
          result.incompleteNodeTypes.push('ArithmeticExpansion');
        }
      }
      break;
  }
}

/** Scan a Word for command expansions and process substitutions. */
function collectExpansionsFromWord(word: Word, result: WalkResult): void {
  if (!word.parts) return;
  for (const part of word.parts) scanWordPart(part, result);
}

function scanTestExpression(expr: TestExpression, result: WalkResult): void {
  switch (expr.type) {
    case 'TestUnary':   collectExpansionsFromWord(expr.operand, result); break;
    case 'TestBinary':  collectExpansionsFromWord(expr.left, result);
                        collectExpansionsFromWord(expr.right, result); break;
    case 'TestLogical': scanTestExpression(expr.left, result);
                        scanTestExpression(expr.right, result); break;
    case 'TestNot':     scanTestExpression(expr.operand, result); break;
    case 'TestGroup':   scanTestExpression(expr.expression, result); break;
  }
}

/** Extract chain assignments from a Command with no name (standalone VAR=value). */
function extractAssignments(
  cmd: UnbashCommand,
): Array<{ name: string; value: string | null; isDynamic: boolean }> {
  const assignments: Array<{ name: string; value: string | null; isDynamic: boolean }> = [];
  for (const p of cmd.prefix) {
    if (!p.name) continue;
    const isDynamic =
      p.value?.parts?.some(part => part.type === 'CommandExpansion') ?? false;
    const value = isDynamic ? null : (p.value?.value ?? '');
    assignments.push({ name: p.name, value, isDynamic });
  }
  return assignments;
}

function convertCommand(
  cmd: UnbashCommand,
  chainAssignments: Map<string, ChainAssignment>,
): ParsedCommand | null {
  if (!cmd.name) return null;

  let originalCommand = unescapeCommandName(cmd.name.value);
  let resolvedFrom: string | undefined;

  const varMatch = originalCommand.match(VAR_REF_REGEX);
  if (varMatch) {
    const resolved = resolveVarRef(originalCommand, chainAssignments);
    if (resolved !== null) {
      resolvedFrom = originalCommand;
      originalCommand = resolved;
    } else if (chainAssignments.has(varMatch[1])) {
      resolvedFrom = originalCommand;
    }
  }

  const command = originalCommand.includes('/')
    ? basename(originalCommand)
    : originalCommand;

  const envPrefixes = cmd.prefix.map(p => p.text);
  // unbash removes quotes for a word with parts; a pure unquoted literal keeps
  // its backslashes (`--\force`), which the shell drops.
  const args = cmd.suffix.map(s => (s.parts ? s.value : unescapeCommandName(s.value)));

  const rawParts = [...envPrefixes, cmd.name.value, ...args];
  const raw = rawParts.join(' ');

  const result: ParsedCommand = { command, originalCommand, args, envPrefixes, raw };
  if (originalCommand.includes('/')) result.originalPath = originalCommand;
  if (resolvedFrom) result.resolvedFrom = resolvedFrom;
  const heredoc = extractHeredoc(cmd);
  if (heredoc) result.heredoc = heredoc;
  const writes = writeRedirectTargets(cmd.redirects);
  if (writes.length > 0) result.writeRedirects = writes;
  const reads = readRedirectTargets(cmd.redirects);
  if (reads.length > 0) result.readRedirects = reads;
  return result;
}

function updateEffectiveCwd(cdCmd: ParsedCommand, result: WalkResult): void {
  const target = cdCmd.args[0];
  if (!target || target === '-') {
    result.effectiveCwd = undefined;
    return;
  }

  // Try resolving $VAR
  let resolved = target;
  const varMatch = target.match(VAR_REF_REGEX);
  if (varMatch) {
    const assignment = result.chainAssignments.get(varMatch[1]);
    if (assignment && !assignment.isDynamic && assignment.value !== null) {
      resolved = assignment.value;
    } else {
      result.effectiveCwd = undefined;
      return;
    }
  }

  if (resolved.startsWith('/')) {
    result.effectiveCwd = resolved;
  } else if (result.effectiveCwd) {
    result.effectiveCwd = resolve(result.effectiveCwd, resolved);
  } else {
    result.effectiveCwd = undefined;
  }
}

function walkCompoundList(list: CompoundList, result: WalkResult): void {
  for (const stmt of list.commands) {
    walkNode(stmt, result);
  }
}

function walkIfNode(ifNode: If, result: WalkResult): void {
  walkCompoundList(ifNode.clause, result);
  walkCompoundList(ifNode.then, result);
  if (ifNode.else) {
    if (ifNode.else.type === 'If') {
      walkIfNode(ifNode.else as If, result);
    } else {
      walkCompoundList(ifNode.else as CompoundList, result);
    }
  }
}

/** True when any operand text in an arithmetic expression holds `$(` (not `$((`) or a backtick. */
function hasArithmeticCommandSub(expr: ArithmeticExpression | undefined): boolean {
  if (!expr) return false;
  switch (expr.type) {
    case 'ArithmeticWord': return /\$\((?!\()|`/.test(expr.value);
    case 'ArithmeticBinary': return hasArithmeticCommandSub(expr.left) || hasArithmeticCommandSub(expr.right);
    case 'ArithmeticUnary': return hasArithmeticCommandSub(expr.operand);
    case 'ArithmeticGroup': return hasArithmeticCommandSub(expr.expression);
    case 'ArithmeticTernary':
      return hasArithmeticCommandSub(expr.test) || hasArithmeticCommandSub(expr.consequent)
        || hasArithmeticCommandSub(expr.alternate);
  }
}

/** Call before building an array of `n` entries for an inner command: the
 * RangeError makes parseCommand refuse the input before memory is used for it. */
function countCopies(result: WalkResult, n: number): void {
  result.copies.used += n;
  if (result.copies.used > MAX_COPIES) throw new RangeError('too many redirect or prefix copies');
}

/** The nameless command that carries redirects without a command of their own. */
function redirectCommand(writes: string[], reads: string[]): ParsedCommand | null {
  if (writes.length === 0 && reads.length === 0) return null;
  const cmd: ParsedCommand = {
    command: '', originalCommand: '', args: [], envPrefixes: [],
    raw: [...writes, ...reads].join(' '),
  };
  if (writes.length > 0) cmd.writeRedirects = writes;
  if (reads.length > 0) cmd.readRedirects = reads;
  return cmd;
}

/** Merge what a `<shell> -c` body holds besides its commands. `offset` is the
 * number of outer commands before the body, so the owner indexes stay right. */
function mergeShellBody(inner: ParseResult, offset: number, result: WalkResult): void {
  if (inner.tooDeep) result.tooDeep = true;
  if (inner.repeats || inner.chainAssignments.size > 0) result.repeats = true;
  if (inner.hasSubshell) result.hasSubshell = true;
  result.subshellCommands.push(...inner.subshellCommands);
  if (inner.subshellIndexes) {
    result.subshellIndexes ??= [];
    result.subshellIndexes.push(...inner.subshellIndexes.map(i => i + offset));
  }
  if (inner.quotedBacktickCommands) {
    result.quotedBacktickCommands ??= [];
    result.quotedBacktickCommands.push(...inner.quotedBacktickCommands);
  }
  if (inner.incomplete) result.incomplete = true;
  if (inner.incompleteNodeTypes) {
    result.incompleteNodeTypes ??= [];
    for (const t of inner.incompleteNodeTypes) {
      if (!result.incompleteNodeTypes.includes(t)) {
        result.incompleteNodeTypes.push(t);
      }
    }
  }
}

export function walkNode(node: Node, result: WalkResult): void {
  switch (node.type) {
    case 'Statement': {
      const stmt = node as Statement;
      const before = result.commands.length;
      walkNode(stmt.command, result);
      // After the walk: unbash hangs a compound's trailing redirect on the
      // Statement around a whole `&&`/`||` list, so an earlier index would
      // judge its substitution before the `cd` in that list.
      for (const r of stmt.redirects) {
        if (r.target) collectExpansionsFromWord(r.target, result);
        if (r.body) collectExpansionsFromWord(r.body, result);
      }
      // A statement redirect writes: `{ a; b; } > f` and `for ...; done > f`
      // stamp every inner command; a bare `> f` (no command) produced none, so
      // emit a synthetic command carrying the write so the fence still sees it.
      const writes = writeRedirectTargets(stmt.redirects);
      if (writes.length > 0) {
        if (result.commands.length === before) {
          const bare = redirectCommand(writes, []);
          if (bare) result.commands.push(bare);
        } else {
          for (let i = before; i < result.commands.length; i++) {
            const cmd = result.commands[i];
            const own = cmd.writeRedirects ?? [];
            countCopies(result, own.length + writes.length);
            cmd.writeRedirects = [...own, ...writes];
          }
        }
      }
      // A statement redirect reads: `while ...; done < f` stamps every inner command.
      const reads = readRedirectTargets(stmt.redirects);
      if (reads.length > 0) {
        for (let i = before; i < result.commands.length; i++) {
          const cmd = result.commands[i];
          const own = cmd.readRedirects ?? [];
          countCopies(result, own.length + reads.length);
          cmd.readRedirects = [...own, ...reads];
        }
      }
      break;
    }

    case 'Command': {
      const cmd = node as UnbashCommand;

      // Collect command expansions from name and suffix words
      if (cmd.name) collectExpansionsFromWord(cmd.name, result);
      for (const s of cmd.suffix) collectExpansionsFromWord(s, result);

      // Collect from redirect words (target/body)
      for (const r of cmd.redirects) {
        if (r.target) collectExpansionsFromWord(r.target, result);
        if (r.body) collectExpansionsFromWord(r.body, result);
      }

      // Collect from prefix-assignment values (in addition to chain tracking)
      for (const p of cmd.prefix) {
        if (p.value) collectExpansionsFromWord(p.value, result);
        if (p.array) for (const w of p.array) collectExpansionsFromWord(w, result);
      }

      const parsed = convertCommand(cmd, result.chainAssignments);
      if (!parsed) {
        // Standalone assignment (no command name)
        for (const a of extractAssignments(cmd)) {
          result.chainAssignments.set(a.name, {
            value: a.value,
            isDynamic: a.isDynamic,
            from: result.commands.length,
            earlier: result.chainAssignments.get(a.name),
          });
        }
        // A nameless command that still redirects (`> out`, `2>err`,
        // `VAR=x >out`) truncates/creates its target. Emit a synthetic command
        // carrying the write targets so the write-scope fence can judge them;
        // without this a bare redirect parsed to zero commands and evaluated as
        // "Empty command: allow".
        const synthetic = redirectCommand(writeRedirectTargets(cmd.redirects), readRedirectTargets(cmd.redirects));
        if (synthetic) result.commands.push(synthetic);
        break;
      }

      // Classify before extracting a script or recursing into a shell -c string.
      const readOnlyCheck = parseReadOnlyCheck(parsed);
      if (readOnlyCheck) {
        result.commands.push({ ...parsed, readOnlyCheck });
        break;
      }

      // Handle POSIX shell (SHELL_INTERPRETERS) -c "..." recursion (bundled/reordered)
      const cmdStringIndex = SHELL_INTERPRETERS.has(parsed.command)
        ? findShellCommandStringIndex(parsed.args)
        : -1;
      if (cmdStringIndex !== -1 && cmdStringIndex < parsed.args.length) {
        const innerResult = parseCommand(parsed.args[cmdStringIndex], result.copies);
        let offset = result.commands.length;
        if (innerResult.parseError) {
          if (innerResult.tooDeep) {
            result.tooDeep = true;
          } else {
            result.incomplete = true;
            result.incompleteNodeTypes ??= [];
            if (!result.incompleteNodeTypes.includes('shell -c body')) {
              result.incompleteNodeTypes.push('shell -c body');
            }
          }
          result.commands.push(parsed);
        } else if (
          innerResult.commands.length === 0 &&
          parsed.envPrefixes.length > 0
        ) {
          // Empty/comment-only/assignment-only inner body yields no commands.
          // Keep the wrapper so its env prefix stays evaluable (the evaluator's
          // env-prefix post-pass names any dangerous variable it carries).
          result.commands.push(parsed);
          mergeShellBody(innerResult, offset, result);
        } else {
          // The shell opens its redirects before the body runs.
          const redirect = redirectCommand(parsed.writeRedirects ?? [], parsed.readRedirects ?? []);
          if (redirect) offset = result.commands.push({ ...redirect, shellRedirect: true });
          if (parsed.envPrefixes.length > 0) {
            result.commands.push(
              ...innerResult.commands.map(cmd => {
                countCopies(result, parsed.envPrefixes.length + cmd.envPrefixes.length);
                return { ...cmd, envPrefixes: [...parsed.envPrefixes, ...cmd.envPrefixes] };
              }),
            );
          } else {
            result.commands.push(...innerResult.commands);
          }
          mergeShellBody(innerResult, offset, result);
        }
      } else if (
        SHELL_INTERPRETERS.has(parsed.command) &&
        parsed.args.length >= 1
      ) {
        // Handle POSIX shell (SHELL_INTERPRETERS) <script> - extract script as the command
        const scriptIdx = parsed.args.findIndex(a => !a.startsWith('-'));
        if (scriptIdx !== -1) {
          let scriptPath = parsed.args[scriptIdx];
          if (scriptPath.startsWith('~/')) {
            scriptPath = homedir() + scriptPath.slice(1);
          }
          const scriptCommand = scriptPath.includes('/')
            ? basename(scriptPath)
            : scriptPath;
          const scriptArgs = parsed.args.slice(scriptIdx + 1);
          const scriptCmd: ParsedCommand = {
            command: scriptCommand,
            originalCommand: scriptPath,
            args: scriptArgs,
            envPrefixes: parsed.envPrefixes,
            raw: parsed.raw,
          };
          // A token with whitespace is a command string, not a file path:
          // no originalPath, so the local-binary auto-allow never fires on it.
          if (scriptPath.includes('/') && !/\s/.test(scriptPath)) scriptCmd.originalPath = scriptPath;
          if (parsed.writeRedirects) scriptCmd.writeRedirects = parsed.writeRedirects;
          if (parsed.readRedirects) scriptCmd.readRedirects = parsed.readRedirects;
          result.commands.push(scriptCmd);
        } else {
          result.commands.push(parsed);
        }
      } else {
        result.commands.push(parsed);
      }
      break;
    }

    case 'Pipeline': {
      const pipeline = node as Pipeline;
      for (const cmd of pipeline.commands) walkNode(cmd, result);
      break;
    }

    case 'AndOr': {
      const andOr = node as AndOr;
      const savedCwd = result.effectiveCwd;
      result.effectiveCwd = undefined;
      for (const cmd of andOr.commands) {
        const before = result.commands.length;
        walkNode(cmd, result);
        // Stamp newly added commands with current effectiveCwd.
        // Skip commands that already have effectiveCwd from inner recursive
        // parsing (e.g. sh -c "cd /home && rm foo" should keep /home, not
        // get overwritten by the outer chain's cwd).
        for (let i = before; i < result.commands.length; i++) {
          if (result.effectiveCwd && !result.commands[i].effectiveCwd) {
            result.commands[i].effectiveCwd = result.effectiveCwd;
          }
        }
        // Check if any newly added command is cd - update effectiveCwd
        for (let i = before; i < result.commands.length; i++) {
          const pc = result.commands[i];
          if (pc.command === 'cd') {
            updateEffectiveCwd(pc, result);
          }
        }
      }
      result.effectiveCwd = savedCwd;
      break;
    }

    case 'While': {
      const loop = node as While;
      result.repeats = true;
      walkCompoundList(loop.clause, result);
      walkCompoundList(loop.body, result);
      break;
    }

    case 'If': {
      walkIfNode(node as If, result);
      break;
    }

    case 'For': {
      const f = node as For;
      result.repeats = true;
      for (const w of f.wordlist) collectExpansionsFromWord(w, result);
      walkCompoundList(f.body, result);
      break;
    }

    case 'Case': {
      const c = node as Case;
      collectExpansionsFromWord(c.word, result);
      for (const item of c.items) {
        for (const p of item.pattern) collectExpansionsFromWord(p, result);
        walkCompoundList(item.body, result);
      }
      break;
    }

    case 'Function': {
      result.repeats = true;
      walkNode((node as UnbashFunction).body, result);
      break;
    }

    case 'Subshell': {
      // Explicit `(...)` subshells: walk inner commands so they're evaluated
      // normally. We don't set hasSubshell here — its contents are fully
      // extracted and side-effects (cd, env) are scoped to the subshell,
      // making them safer than top-level execution, not less safe.
      walkCompoundList((node as Subshell).body, result);
      break;
    }

    case 'BraceGroup': {
      walkCompoundList((node as BraceGroup).body, result);
      break;
    }

    case 'CompoundList': {
      walkCompoundList(node as CompoundList, result);
      break;
    }

    case 'Select': {
      const s = node as Select;
      result.repeats = true;
      for (const w of s.wordlist) collectExpansionsFromWord(w, result);
      walkCompoundList(s.body, result);
      break;
    }

    case 'Coproc': {
      result.hasSubshell = true;
      walkNode((node as Coproc).body, result);
      break;
    }

    case 'ArithmeticFor': {
      const loop = node as ArithmeticFor;
      result.repeats = true;
      // unbash keeps each header operand as raw text, so a command sub there
      // (`for (( i=0; i<$(cmd); i++ ))`) cannot be extracted: mark incomplete -> ask,
      // with the same test as the ArithmeticCommand case below.
      if ([loop.initialize, loop.test, loop.update].some(hasArithmeticCommandSub)) {
        result.incomplete = true;
        result.incompleteNodeTypes ??= [];
        if (!result.incompleteNodeTypes.includes('ArithmeticFor')) {
          result.incompleteNodeTypes.push('ArithmeticFor');
        }
      }
      walkCompoundList(loop.body, result);
      break;
    }

    case 'TestCommand': {
      const e = (node as TestCommand).expression;
      if (e) scanTestExpression(e, result);
      break;
    }

    case 'ArithmeticCommand': {
      const body = (node as ArithmeticCommand).body;
      if (/\$\((?!\()|`/.test(body)) {
        result.incomplete = true;
        result.incompleteNodeTypes ??= [];
        if (!result.incompleteNodeTypes.includes('ArithmeticCommand')) {
          result.incompleteNodeTypes.push('ArithmeticCommand');
        }
      }
      break;
    }

    default: {
      // Every Node union member now has an explicit case, so `node` narrows to
      // `never` here. This branch stays as a fail-loud guard for any future
      // node type unbash adds; read the discriminant through a widened alias.
      const nodeType = (node as Node).type;
      if (!NO_COMMAND_NODE_TYPES.has(nodeType)) {
        result.incomplete = true;
        result.incompleteNodeTypes ??= [];
        if (!result.incompleteNodeTypes.includes(nodeType)) {
          result.incompleteNodeTypes.push(nodeType);
        }
      }
      break;
    }
  }
}

/**
 * Cap at ask when the input has 2+ heredoc openers: unbash captures only the
 * first heredoc body and drops the rest, so we can't see (let alone certify)
 * what actually executes. Strip the captured bodies before counting so a `<<`
 * INSIDE a body (a bit-shift, Ruby's append operator) is never miscounted as a
 * second heredoc. `replaceAll` strips every occurrence — a body that recurs
 * earlier in the input only removes more spurious `<<`, which stays fail-safe.
 */
function dropHeredocsIfMultiple(input: string, commands: ParsedCommand[]): void {
  let skeleton = input;
  for (const cmd of commands) {
    if (cmd.heredoc) skeleton = skeleton.replaceAll(cmd.heredoc.content, '');
  }
  if ((skeleton.match(/<<(?!<)/g) ?? []).length > 1) {
    for (const cmd of commands) {
      delete cmd.heredoc;
      delete cmd.readOnlyCheck;
    }
  }
}

// A nested command more than this many levels deep (counting (, { and [)
// overflows the parser's call stack - refuse before parsing instead of
// crashing into the fatal handler.
const MAX_NESTING_DEPTH = 200;

// Too-deep result: same shape as a parse error, plus tooDeep: true so
// write-scope and the unattended fence can never allow it.
const TOO_DEEP_RESULT: ParseResult = {
  commands: [],
  hasSubshell: false,
  subshellCommands: [],
  parseError: true,
  chainAssignments: new Map(),
  tooDeep: true,
};

// Iterative, no-recursion scan of the raw input tracking the maximum
// nesting of (, { and [ (counted everywhere, including inside quotes and
// heredocs). Depth is clamped at 0 on every closer so an unmatched closer
// cannot push it negative.
function maxNestingDepth(input: string): number {
  let depth = 0;
  let max = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '#' && (i === 0 || input[i - 1] === ' ' || input[i - 1] === '\t' || input[i - 1] === '\n')) {
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      depth++;
      if (depth > max) max = depth;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      depth = depth > 0 ? depth - 1 : 0;
    }
  }
  return max;
}

/** The `-c` string of `warden probe <seconds> <shell> -c "..."`, else undefined. */
export function probeShellText(cmd: ParsedCommand): string | undefined {
  if (cmd.command !== 'warden' || !isProbe(cmd.args) || !SHELL_INTERPRETERS.has(basename(cmd.args[2]))) return;
  const args = cmd.args.slice(3);
  const index = findShellCommandStringIndex(args);
  if (index >= 0 && index < args.length) return args[index];
}

// The private-path and write-scope checks run before recursive evaluation.
export function parseProbeShell(cmd: ParsedCommand): ParseResult | undefined {
  const text = probeShellText(cmd);
  if (text !== undefined) return parseCommand(text);
}

export function parseCommand(input: string, copies: CopyCount = { used: 0 }): ParseResult {
  if (!input || !input.trim()) {
    return {
      commands: [],
      hasSubshell: false,
      subshellCommands: [],
      parseError: false,
      chainAssignments: new Map(),
    };
  }

  if (maxNestingDepth(input) > MAX_NESTING_DEPTH) {
    return TOO_DEEP_RESULT;
  }

  // Quote unquoted parentheses in path-like tokens (e.g. Next.js route groups)
  const preprocessed = preprocessPathParentheses(input);

  let ast: ReturnType<typeof parse>;
  try {
    ast = parse(preprocessed);
  } catch (err) {
    if (err instanceof RangeError) return TOO_DEEP_RESULT;
    throw err;
  }
  if (ast.errors?.length) {
    // An unclosed backtick swallows the closing quote, so unbash reports both.
    const messages = ast.errors.map(e => e.message);
    const unclosedQuotedBacktick =
      messages.includes('unterminated backtick') && messages.includes('unterminated double quote');
    return {
      commands: [],
      hasSubshell: false,
      subshellCommands: [],
      parseError: true,
      chainAssignments: new Map(),
      ...(unclosedQuotedBacktick ? { unclosedQuotedBacktick } : {}),
    };
  }

  const result: WalkResult = {
    copies,
    commands: [],
    hasSubshell: false,
    subshellCommands: [],
    chainAssignments: new Map(),
  };

  try {
    for (const stmt of ast.commands) {
      const before = result.commands.length;
      walkNode(stmt, result);
      // unbash DROPS a command-less redirect (`> f`, `2>> f`) entirely - it lands
      // on neither the Statement nor the empty Command node. Recover its write
      // targets from the statement's own source slice so the fence still sees the
      // file the shell would truncate/create.
      if (result.commands.length === before && typeof stmt.pos === 'number' && typeof stmt.end === 'number') {
        const slice = preprocessed.slice(stmt.pos, stmt.end);
        const synthetic = redirectCommand(bareRedirectTargets(slice), bareReadRedirectTargets(slice));
        if (synthetic) result.commands.push(synthetic);
      }
    }
  } catch (err) {
    if (err instanceof RangeError) return TOO_DEEP_RESULT;
    throw err;
  }

  dropHeredocsIfMultiple(input, result.commands);

  // Only a standalone invocation has a known cwd and a fixed argument list.
  // Discard any certification inherited from parsing a nested shell string.
  for (const cmd of result.commands) {
    if (cmd.command !== 'rsync') continue;
    delete cmd.localRsync;
    const stmt = ast.commands[0];
    const node = stmt.command;
    if (ast.commands.length !== 1 || node.type !== 'Command' || node.name?.text !== cmd.originalCommand ||
        node.prefix.length || node.redirects.length || stmt.redirects.length || result.hasSubshell) continue;
    const localRsync = parseLocalRsync(cmd.args);
    if (localRsync) cmd.localRsync = localRsync;
  }

  return {
    commands: result.commands,
    hasSubshell: result.hasSubshell,
    subshellCommands: result.subshellCommands,
    ...(result.subshellIndexes ? { subshellIndexes: result.subshellIndexes } : {}),
    parseError: false,
    chainAssignments: result.chainAssignments,
    incomplete: result.incomplete === true,
    incompleteNodeTypes: result.incompleteNodeTypes,
    ...(result.tooDeep ? { tooDeep: true } : {}),
    ...(result.quotedBacktickCommands ? { quotedBacktickCommands: result.quotedBacktickCommands } : {}),
    ...(result.repeats ? { repeats: true } : {}),
  };
}
