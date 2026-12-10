import type { ParsedCommand } from './types';

/** Build a bare ParsedCommand from a command name + args (no env/path metadata). */
/** The name the shell runs: `\sudo` and `s\udo` both run `sudo` (quote removal). */
export function unescapeCommandName(word: string): string {
  return word.replace(/\\(.)/gs, '$1');
}

export function makeCommand(word: string, args: string[]): ParsedCommand {
  const command = unescapeCommandName(word);
  const isPathQualified = command.includes('/');
  const basename = isPathQualified ? command.slice(command.lastIndexOf('/') + 1) : command;
  return {
    command: basename,
    originalCommand: command,
    args,
    envPrefixes: [],
    raw: [command, ...args].join(' '),
    ...(isPathQualified ? { originalPath: command } : {}),
  };
}

export interface FlagWalkSpec {
  /** Flags that consume the following token as their value. */
  withValue: Set<string>;
  /** Known boolean flags (no value). Only consulted when `strictUnknown` is set. */
  noValue?: Set<string>;
  /** When true, bail (unresolved) on a flag not in `withValue`/`noValue`. */
  strictUnknown?: boolean;
}

export interface FlagWalkResult {
  /** Index of the first positional argument (or args.length if none). */
  index: number;
  /** True when an unknown flag prevented safe resolution (`strictUnknown` only). */
  unresolved: boolean;
}

/**
 * Walk leading flags and return the index of the first positional argument.
 * Handles `--flag=value`, value-consuming flags, and `--` terminators.
 * Shared by the package-runner evaluators (uv, npx/bunx/pnpx).
 */
export function skipLeadingFlags(args: string[], spec: FlagWalkSpec): FlagWalkResult {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];

    if (arg === '--') {
      return { index: i + 1, unresolved: false };
    }
    if (!arg.startsWith('-') || arg === '-') {
      break;
    }

    // --flag=value form
    if (arg.startsWith('--') && arg.includes('=')) {
      const flag = arg.slice(0, arg.indexOf('='));
      if (spec.withValue.has(flag) || spec.noValue?.has(flag)) {
        i++;
        continue;
      }
      if (spec.strictUnknown) return { index: i, unresolved: true };
      i++;
      continue;
    }

    if (spec.withValue.has(arg)) {
      if (i + 1 >= args.length) return { index: i, unresolved: true };
      i += 2;
      continue;
    }

    if (spec.noValue?.has(arg) || !spec.strictUnknown) {
      i++;
      continue;
    }

    return { index: i, unresolved: true };
  }
  return { index: i, unresolved: false };
}

export interface TargetWalkSpec extends FlagWalkSpec {
  /** Bare positional that must appear before `stopTokens` can match (fly: `ssh`). */
  prefixToken?: string;
  /** Bare positionals that gate the walk into its "found" state. Omit for no gate (always found). */
  stopTokens?: Set<string>;
  /** With `stopTokens`: a non-matching positional before the gate bails (`found: false`) instead of being ignored. */
  bailOnUnmatchedPositional?: boolean;
  /**
   * Once found, the first positional ends the walk. Ungated: it is the target and
   * `remaining` starts after it. Gated: `remaining` starts at it.
   */
  stopAtFirstPositional: boolean;
  /** A bare `--` ends the walk; `remaining` starts after it. */
  respectDoubleDash?: boolean;
  /** Flags (consuming a value) whose value is captured, last occurrence wins. */
  captureFlags?: Set<string>;
  /** Like `captureFlags`, but only captured once a `stopTokens` entry has matched. */
  captureFlagsAfter?: Set<string>;
  /**
   * Alias groups for `captureFlags`/`captureFlagsAfter`: flags in the same group are
   * captured under one canonical key (the group's first member), so the last
   * occurrence wins across spelling, not just within one spelling. Flags not listed
   * in any group keep their own literal spelling as the key.
   */
  captureAliasGroups?: Set<string>[];
  /** `'generic'`: any `--xxx=value` is one token (captured when `--xxx` is a capture flag). */
  inlineEquals?: 'generic' | 'none';
  /** Restricts `inlineEquals: 'generic'` recognition to these flags. Omit to recognize any `--xxx=value`. */
  inlineEqualsFlags?: Set<string>;
}

export interface TargetWalkResult {
  /** True when there is no gate, or a `stopTokens` entry matched. False means the walk bailed or never opened the gate. */
  found: boolean;
  /** True only when `bailOnUnmatchedPositional` actually triggered the bail. */
  bailed: boolean;
  /** First bare positional seen once found (the target for ungated specs). */
  firstPositional: string | null;
  /** The `stopTokens` entry that matched, or null. */
  matchedStopToken: string | null;
  /** Captured flag values, keyed by the exact flag spelling (or the alias group's canonical key). */
  captured: Map<string, string>;
  /** Verbatim args after the walk's stop point. */
  remaining: string[];
}

/** Resolves a flag's canonical capture key: the alias group's first member, or the flag itself. */
function canonicalCaptureKey(flag: string, groups?: Set<string>[]): string {
  for (const group of groups ?? []) {
    if (group.has(flag)) return [...group][0];
  }
  return flag;
}

/**
 * Consume one flag token (`arg.startsWith('-')` already established) at index `i`:
 * recognizes `--flag=value` per `inlineEquals`/`inlineEqualsFlags`,
 * a value-consuming flag's separate-token value, or a bare/unknown flag. Mutates
 * `captured` in place and returns the next index.
 */
function consumeFlagToken(
  args: string[],
  i: number,
  spec: TargetWalkSpec,
  captured: Map<string, string>,
  matchedStopToken: string | null,
): number {
  const arg = args[i];
  const capturable = (flag: string) =>
    spec.captureFlags?.has(flag) || (matchedStopToken !== null && spec.captureFlagsAfter?.has(flag));

  if (spec.inlineEquals === 'generic' && arg.startsWith('--') && arg.includes('=')) {
    const eq = arg.indexOf('=');
    const flag = arg.slice(0, eq);
    if (!spec.inlineEqualsFlags || spec.inlineEqualsFlags.has(flag)) {
      if (capturable(flag)) {
        captured.set(canonicalCaptureKey(flag, spec.captureAliasGroups), arg.slice(eq + 1));
      }
      return i + 1;
    }
  }
  if (spec.withValue.has(arg) || spec.captureFlags?.has(arg) || spec.captureFlagsAfter?.has(arg)) {
    if (capturable(arg)) {
      const key = canonicalCaptureKey(arg, spec.captureAliasGroups);
      if (i + 1 < args.length) {
        captured.set(key, args[i + 1]);
      } else {
        captured.delete(key);
      }
    }
    return i + 2;
  }
  return i + 1;
}

/**
 * Walk a remote-exec CLI's argv to locate its target token and the remaining
 * command argv, per a declarative per-CLI spec.
 * Shared by ssh, docker exec, kubectl exec, sprite exec, and fly ssh console.
 */
export function walkToTarget(args: string[], spec: TargetWalkSpec): TargetWalkResult {
  let found = !spec.stopTokens;
  let prefixSeen = !spec.prefixToken;
  let firstPositional: string | null = null;
  let matchedStopToken: string | null = null;
  const captured = new Map<string, string>();
  let remaining: string[] = [];

  let i = 0;
  while (i < args.length) {
    const arg = args[i];

    if (arg === '--' && spec.respectDoubleDash) {
      remaining = args.slice(i + 1);
      break;
    }

    if (arg.startsWith('-')) {
      i = consumeFlagToken(args, i, spec, captured, matchedStopToken);
      continue;
    }

    if (!found) {
      if (!prefixSeen && arg === spec.prefixToken) {
        prefixSeen = true;
      } else if (prefixSeen && spec.stopTokens?.has(arg)) {
        found = true;
        matchedStopToken = arg;
      } else if (spec.bailOnUnmatchedPositional) {
        return { found: false, bailed: true, firstPositional: null, matchedStopToken: null, captured: new Map(), remaining: [] };
      }
      i++;
      continue;
    }

    firstPositional ??= arg;
    if (spec.stopAtFirstPositional) {
      remaining = args.slice(spec.stopTokens ? i : i + 1);
      break;
    }
    i++;
  }

  return { found, bailed: false, firstPositional, matchedStopToken, captured, remaining };
}
