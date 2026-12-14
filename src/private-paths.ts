import { lstatSync, readlinkSync, realpathSync, statSync } from 'fs';
import { basename, isAbsolute, join, resolve } from 'path';
import { skipLeadingFlags } from './args';
import { parseCommand } from './parser';
import type { ParsedCommand, ParseResult } from './types';
import { cdChainBases, realpathLenient as realpathFollow } from './write-scope';

export interface PrivateCommandRule {
  command: string;
  allowSubcommands?: string[];
  valueFlags?: string[];
}

export interface PrivatePathsConfig {
  roots: string[];           // home-expanded, lexical absolute form
  rootsReal: string[];       // realpathLenient() of each root, same order/index
  commands: PrivateCommandRule[];
}

const MAX_DANGLING_HOPS = 40;
const HOME_PREFIX = /^(~|\$HOME|\$\{HOME\})\//;

function expandHome(root: string, home: string | undefined): string {
  if (!home) return root;
  if (root === '~') return home;
  return root.replace(HOME_PREFIX, `${home}/`);
}

/** Parse `raw.privatePaths`; returns the config plus any warnings (empty roots/commands is a no-op config). */
export function parsePrivatePaths(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): { config: PrivatePathsConfig; warnings: string[] } {
  const config: PrivatePathsConfig = { roots: [], rootsReal: [], commands: [] };
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object') return { config, warnings };
  const obj = raw as Record<string, unknown>;

  const roots = Array.isArray(obj.roots) ? obj.roots : [];
  roots.forEach((entry, i) => {
    if (typeof entry !== 'string') {
      warnings.push(`privatePaths.roots[${i}]: root is not a string, skipping`);
      return;
    }
    const expanded = expandHome(entry, env.HOME);
    if (!isAbsolute(expanded)) {
      warnings.push(`privatePaths.roots[${i}]: root ${JSON.stringify(entry)} is not absolute, skipping`);
      return;
    }
    const root = resolve(expanded);
    config.roots.push(root);
    config.rootsReal.push(realpathFollow(root));
  });

  const commands = Array.isArray(obj.commands) ? obj.commands : [];
  for (const entry of commands) {
    if (!entry || typeof entry !== 'object') continue;
    const rule = entry as Record<string, unknown>;
    if (typeof rule.command !== 'string' || rule.command === '') continue;
    config.commands.push({
      command: rule.command,
      allowSubcommands: Array.isArray(rule.allowSubcommands) ? rule.allowSubcommands : [],
      valueFlags: Array.isArray(rule.valueFlags) ? rule.valueFlags : [],
    });
  }

  return { config, warnings };
}

export const RECURSIVE_COMMANDS: ReadonlySet<string> = new Set(['rg', 'fd', 'find', 'tree']);

/** Component-wise containment: `path` is `root` or lives below it. */
export function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : root + '/');
}

// Join without lexically collapsing `..` or `.`, so a `..` that follows a
// symlink component still reaches the real filesystem resolver below.
function joinLiteral(cwd: string, p: string): string {
  if (isAbsolute(p)) return p;
  return cwd.endsWith('/') ? cwd + p : `${cwd}/${p}`;
}

// Walks the literal path by existence (not lexical `dirname()`), so the
// kernel resolves any symlink or embedded `..` in each candidate as part of
// the `statSync` syscall - this finds the kernel-correct longest existing
// ancestor even when a `..` crosses a symlink boundary. The missing tail is
// then appended literally onto the ancestor's realpath.
// A missing component that is a dangling symlink is followed (readlink) and
// the walk restarts on its target, so a link into a root stays inside.
function longestExistingAncestorRealpath(litAbsPath: string, hops = 0): string {
  const parts = litAbsPath.split('/');
  let i = parts.length;
  let existing: string | null = null;
  for (; i > 0; i--) {
    const candidate = parts.slice(0, i).join('/') || '/';
    if (exists(candidate)) { existing = candidate; break; }
  }
  if (existing === null) return resolve(litAbsPath);
  const real = realpathSync.native(existing);
  const missingTail = parts.slice(i);
  if (missingTail.length === 0) return real;
  if (hops < MAX_DANGLING_HOPS) {
    const first = join(real, missingTail[0]);
    let target: string | null = null;
    try {
      // joinLiteral, not resolve: a `..` after a symlinked component of the
      // target must reach the kernel, not collapse lexically.
      if (lstatSync(first).isSymbolicLink()) target = joinLiteral(real, readlinkSync(first));
    } catch (err) {
      // Only a missing component is expected; any other lookup error must
      // reach the hook's fail-closed handler instead of yielding "outside".
      if (!isMissingComponentError(err)) throw err;
    }
    if (target !== null) {
      return longestExistingAncestorRealpath([target, ...missingTail.slice(1)].join('/'), hops + 1);
    }
  }
  return join(real, ...missingTail);
}

function isMissingComponentError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** 'inside' | 'above' | 'outside'. '~user' (unresolvable) counts as 'inside'. */
export function classifyPath(
  candidate: string,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
): 'inside' | 'above' | 'outside' {
  if (config.roots.length === 0) return 'outside';
  const expanded = expandHome(candidate, env.HOME);
  if (expanded.startsWith('~')) return 'inside';
  const abs = resolve(cwd, expanded);
  const litAbs = joinLiteral(cwd, expanded);
  let real: string;
  try {
    // Native realpath resolves symlinks and `..` against the actual
    // filesystem, honoring a `..` that follows a symlink component -
    // `resolve()` above would have collapsed it away lexically first.
    real = realpathSync.native(litAbs);
  } catch {
    real = longestExistingAncestorRealpath(litAbs);
  }
  const forms = [abs, real];
  const roots = [...config.roots, ...config.rootsReal];
  if (forms.some(p => roots.some(r => isInside(p, r)))) return 'inside';
  if (forms.some(p => roots.some(r => isInside(r, p)))) return 'above';
  return 'outside';
}

const PATH_LIKE = /^(\/|~|\$HOME|\$\{HOME\}|file:\/\/)/;
// src/private-paths.ts
const RELATIVE_PATH_LIKE = /^(?!\w[\w+.-]*:\/\/).*\//;

const MCP_WALK_MAX_DEPTH = 64;
const MCP_WALK_MAX_NODES = 10_000; // total stack pushes across the whole walk

function mcpHit(root: unknown, hit: (p: string) => boolean): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    visited++;
    if (depth > MCP_WALK_MAX_DEPTH || visited > MCP_WALK_MAX_NODES) return true; // ask/deny
    if (typeof value === 'string') {
      if (!PATH_LIKE.test(value) && !RELATIVE_PATH_LIKE.test(value)) continue;
      const p = value.startsWith('file://') ? value.slice('file://'.length) : value;
      if (hit(p)) return true;
      continue;
    }
    if (value && typeof value === 'object') {
      // Size the children before reading any, so a wide input fails closed
      // without reading every child. Object.keys still lists every key, which
      // costs no more than the size-capped JSON.parse that built the object.
      const keys: Array<string | number> = Array.isArray(value)
        ? Array.from({ length: Math.min(value.length, MCP_WALK_MAX_NODES + 1) }, (_, k) => k)
        : Object.keys(value);
      if (visited + stack.length + keys.length > MCP_WALK_MAX_NODES) return true;
      for (const k of keys) stack.push({ value: (value as Record<string | number, unknown>)[k], depth: depth + 1 });
    }
  }
  return false;
}

// Cuts a glob pattern's literal prefix at the last `/` before the first glob
// metacharacter, so a mid-segment cut (e.g. `b` from `b*`) never gets treated
// as a real, complete directory segment. Expects an already home-expanded
// pattern (see the Glob branch below) so a `{` inside a `${HOME}` token is
// never mistaken for a brace-glob start.
function globLiteralPrefix(pattern: string): string | null {
  const cut = pattern.search(/[*?[{]/);
  if (cut === -1) return pattern; // wildcard-free: the full path is the literal
  const literal = pattern.slice(0, cut);
  const lastSlash = literal.lastIndexOf('/');
  if (lastSlash === -1) return null; // no complete directory segment at all
  return lastSlash === 0 ? '/' : literal.slice(0, lastSlash);
}

/** Non-Bash tool_input hit test (Read/Edit/Write/MultiEdit/NotebookEdit/Grep/Glob/mcp__*). */
export function toolPrivateHit(
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  if (config.roots.length === 0) return false;
  const cls = (p: unknown) => (typeof p === 'string' ? classifyPath(p, cwd, config, env) : 'outside');
  const reaches = (p: unknown) => cls(p) !== 'outside';
  switch (toolName) {
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
      return cls(toolInput.file_path) === 'inside';
    case 'NotebookEdit':
      return cls(toolInput.notebook_path) === 'inside';
    case 'Grep':
    case 'Glob': {
      if (reaches(toolInput.path ?? cwd)) return true;
      const pattern = toolInput.pattern;
      if (toolName !== 'Glob' || typeof pattern !== 'string') return false;
      // Glob.pattern is always a path by this switch arm's own contract, so
      // no absolute/home-only gate here: a relative pattern must still reach
      // classifyPath's cwd resolution below.
      // Expand the home token before splitting on glob metacharacters - the
      // `{` in `${HOME}` would otherwise be mistaken for a brace-glob start.
      const prefix = globLiteralPrefix(expandHome(pattern, env.HOME));
      return prefix !== null && reaches(prefix);
    }
  }
  if (!toolName.startsWith('mcp__')) return false;
  return mcpHit(toolInput, p => cls(p) === 'inside');
}

function isRecursive(cmd: ParsedCommand): boolean {
  const name = basename(cmd.command);
  if (RECURSIVE_COMMANDS.has(name)) return true;
  const cluster = (a: string, re: RegExp) => /^-[^-]/.test(a) && !a.includes('=') && re.test(a);
  if (name === 'grep') {
    return cmd.args.some(a =>
      a === '--recursive' || a === '--dereference-recursive' || cluster(a, /[rR]/));
  }
  if (name === 'ls') return cmd.args.some(a => a === '--recursive' || cluster(a, /R/));
  return false;
}

const RG_VALUE_FLAGS = new Set([
  '-e', '--regexp', '-f', '--file', '-g', '-t', '-T', '--type-add', '-m',
  '-A', '-B', '-C', '-j', '--glob', '--iglob', '--type', '--max-count',
  '--context', '--after-context', '--before-context', '--replace',
  '--threads', '--max-depth',
]);
const GREP_VALUE_FLAGS = new Set([
  '-e', '--regexp', '-f', '--file', '-m', '-A', '-B', '-C', '--include',
  '--exclude', '--exclude-dir', '--max-count', '--context',
  '--after-context', '--before-context',
]);
const FD_VALUE_FLAGS = new Set(['-e', '-E', '-t', '-d', '--max-depth']);
const FD_EXEC_FLAGS = new Set(['-x', '-X', '--exec', '--exec-batch']);
const FD_ROOT_FLAGS = new Set(['-C', '--base-directory', '--search-path']);
const PATTERN_SUPPLYING_FLAGS = new Set(['-e', '--regexp', '-f', '--file']);

// rg's --files has no pattern positional. Detect it only at an actual flag
// position (before `--`, and not consumed as a preceding value-flag's
// value) - a naive substring/includes() scan would also match "--files"
// when it is itself the VALUE of another value-taking flag (e.g. `-g`).
function rgHasFilesFlag(args: string[]): boolean {
  const dashDashAt = args.indexOf('--');
  const scan = dashDashAt === -1 ? args : args.slice(0, dashDashAt);
  let i = 0;
  while (i < scan.length) {
    const a = scan[i];
    if (a === '--files') return true;
    const flagKey = a.split('=')[0];
    if (RG_VALUE_FLAGS.has(flagKey) && !a.includes('=')) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return false;
}

// fd's root flags (`-C`, `--base-directory`, `--search-path`) take a value
// that is itself a search root. Extracted out of walkSearchOperands to keep
// that function under the file's line-budget convention.
function takeFdRootFlag(
  a: string,
  next: string | undefined,
): { consumed: 1 | 2; root?: string } | null {
  const flagKey = a.split('=')[0];
  if (!FD_ROOT_FLAGS.has(flagKey)) return null;
  if (a.includes('=')) return { consumed: 1, root: a.slice(a.indexOf('=') + 1) };
  if (next !== undefined) return { consumed: 2, root: next };
  return { consumed: 1 };
}

// Bundled grep short flags (`-rf`, `-rn`): only the LAST character may take a
// value. Returns null when the arg isn't a bundle or has a non-last
// value-taking character, so the caller falls through to the generic flag skip.
function takeBundledGrepFlag(
  a: string,
  valueFlags: ReadonlySet<string>,
  patternFlags: ReadonlySet<string>,
): { consumed: 1 | 2; patternSupplied: boolean } | null {
  if (a.includes('=') || !/^-[A-Za-z]{2,}$/.test(a)) return null;
  const chars = a.slice(1).split('');
  const lastFlag = `-${chars[chars.length - 1]}`;
  if (chars.slice(0, -1).some(c => valueFlags.has(`-${c}`))) return null;
  if (!valueFlags.has(lastFlag)) return { consumed: 1, patternSupplied: false };
  return { consumed: 2, patternSupplied: patternFlags.has(lastFlag) };
}

// rg, fd, grep: PATTERN [path...] - the first non-flag operand is the
// pattern, except for `rg --files` which has no pattern positional, and
// `-e`/`--regexp`/`-f`/`--file` (rg/grep), which supply the pattern. Also
// splits bundled grep short flags (`-rf`) so a trailing value-taking
// character is recognized like its separate form. Walks the args so a
// value-taking flag's value is skipped instead of shifting which operand is
// the pattern vs. a root.
// Single-flag-token decision for walkSearchOperands below, extracted to keep
// that function under the file's line-budget convention. Returns null for a
// positional (non-flag) token.
function tryConsumeFlagToken(
  name: string,
  a: string,
  next: string | undefined,
  valueFlags: ReadonlySet<string>,
): { consumed: number; root?: string; patternSupplied?: boolean; stopWalk?: boolean } | null {
  if (name === 'fd' && FD_EXEC_FLAGS.has(a)) return { consumed: 0, stopWalk: true };
  if (name === 'fd') {
    const taken = takeFdRootFlag(a, next);
    if (taken) return { consumed: taken.consumed, root: taken.root };
  }
  if (name === 'grep') {
    const bundle = takeBundledGrepFlag(a, valueFlags, PATTERN_SUPPLYING_FLAGS);
    if (bundle) return { consumed: bundle.consumed, patternSupplied: bundle.patternSupplied };
  }
  const flagKey = a.split('=')[0];
  const patternSupplied = name !== 'fd' && PATTERN_SUPPLYING_FLAGS.has(flagKey);
  if (valueFlags.has(flagKey) && !a.includes('=')) return { consumed: 2, patternSupplied };
  if (a.startsWith('-')) return { consumed: 1, patternSupplied };
  return null;
}

function walkSearchOperands(name: string, args: string[]): string[] {
  const valueFlags = name === 'grep' ? GREP_VALUE_FLAGS : name === 'fd' ? FD_VALUE_FLAGS : RG_VALUE_FLAGS;
  const roots: string[] = [];
  let patternAlreadyConsumed = name === 'rg' && rgHasFilesFlag(args);
  let flagParsingDisabled = false;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (!flagParsingDisabled && a === '--') {
      flagParsingDisabled = true;
      i += 1;
      continue;
    }
    if (!flagParsingDisabled) {
      const taken = tryConsumeFlagToken(name, a, args[i + 1], valueFlags);
      if (taken) {
        if (taken.stopWalk) break;
        if (taken.patternSupplied) patternAlreadyConsumed = true;
        if (taken.root !== undefined) roots.push(taken.root);
        i += taken.consumed;
        continue;
      }
    }
    // positional
    if (!patternAlreadyConsumed) {
      patternAlreadyConsumed = true;
    } else {
      roots.push(a);
    }
    i += 1;
  }
  return roots;
}

// The path operands of a recursive-search command, excluding its search
// pattern/expression - so a pattern that happens to name an existing sibling
// file is never mistaken for an explicit search root.
function recursiveSearchOperands(cmd: ParsedCommand): string[] {
  const name = basename(cmd.command);
  if (name === 'find') {
    // find [path...] [expression...] - expression flags start with '-'.
    const paths: string[] = [];
    for (const a of cmd.args) {
      if (a.startsWith('-')) break;
      paths.push(a);
    }
    return paths;
  }
  if (name === 'tree' || name === 'ls') {
    return cmd.args.filter(a => !a.startsWith('-'));
  }
  return walkSearchOperands(name, cmd.args);
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

function singleCommandHit(
  cmd: ParsedCommand,
  base: string | null,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  // An unfollowable cd leaves the directory unknown, so anything resolved
  // against it fails closed. With no root configured there is no directory to
  // be wrong about, so the arm stays inert.
  const unknownBase = base === null && config.roots.length > 0;
  // On the unknown-base arm only absolute/`~` candidates are classified, and
  // for those classifyPath never uses its cwd argument.
  const cwd = base ?? '/';
  const cls = (p: string) => classifyPath(p, cwd, config, env);
  // A bare command name is a PATH lookup, not a cwd-relative file.
  if (cmd.originalPath?.includes('/') && cls(cmd.originalPath) === 'inside') return true;
  const flagValues = cmd.args
    .filter(a => a.startsWith('-') && a.includes('='))
    .map(a => a.slice(a.indexOf('=') + 1));
  const redirects = [...(cmd.writeRedirects ?? []), ...(cmd.readRedirects ?? [])];
  const operands = [...cmd.args, ...flagValues, ...redirects];
  if (unknownBase) {
    // A recursive search from an unknown directory may descend into a root.
    if (isRecursive(cmd)) return true;
    // A relative executable path (`./bin/x`) resolves against the unknown base.
    if (cmd.originalPath && !PATH_LIKE.test(cmd.originalPath)) return true;
    // A redirect operand is always a path, so a relative one counts even
    // without a slash; any other operand must look like a relative path.
    if (redirects.some(p => !PATH_LIKE.test(p))) return true;
    if (operands.some(p => !PATH_LIKE.test(p) && RELATIVE_PATH_LIKE.test(p))) return true;
  }
  if (operands.some(p => cls(p) === 'inside')) return true;

  if (isRecursive(cmd)) {
    // Inline flag values (`--search-path=DIR`) are search roots too.
    if ([...cmd.args, ...flagValues].some(a => cls(a) === 'above')) return true;
    const name = basename(cmd.command);
    const ops = recursiveSearchOperands(cmd);
    // rg/fd/grep's walker now distinguishes a flag's value from a real
    // operand, so any survivor is a genuine root. find/tree/ls still filter
    // only on a leading '-', so a bare option value (tree's `-L 2`) survives
    // too - keep the existence check there until their own walker catches up.
    const hasPathArg = name === 'rg' || name === 'fd' || name === 'grep'
      ? ops.length > 0
      : ops.some(a => exists(resolve(cwd, expandHome(a, env.HOME))));
    if (!hasPathArg && cls(cwd) !== 'outside') return true;
  }

  const rule = config.commands.find(r => r.command === basename(cmd.command));
  if (rule) {
    const { index } = skipLeadingFlags(cmd.args, { withValue: new Set(rule.valueFlags ?? []) });
    const sub = cmd.args[index];
    if (sub === undefined || !(rule.allowSubcommands ?? []).includes(sub)) return true;
  }
  return false;
}

/** Bash ParsedCommand[] hit test, including subshellCommands re-parse. A parse error is a hit (fail closed). */
export function commandPrivateHit(
  parsed: ParseResult,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  if (config.roots.length === 0 && config.commands.length === 0) return false;
  if (parsed.parseError) return true;
  const bases = cdChainBases(parsed.commands, cwd, env, parsed.chainAssignments);
  // A cd may not run (`false && cd x`, `(cd x)`, an untaken branch), so each
  // command is judged from every base the chain has passed through so far.
  // The running set is built once while walking the chain (linear in the
  // number of commands) instead of re-slicing and re-deduping `bases` for
  // every command, which cost n(n+1)/2 work on an n-command chain.
  const seenBases: (string | null)[] = [];
  const seenBasesSet = new Set<string | null>();
  const hitFromAnyBase = (cmd: ParsedCommand, i: number) => {
    const base = bases[i];
    if (!seenBasesSet.has(base)) {
      seenBasesSet.add(base);
      seenBases.push(base);
    }
    return seenBases.some(b => singleCommandHit(cmd, b, config, env));
  };
  // A command substitution is classified from the session `cwd` regardless of
  // any `cd` the enclosing command chain already executed. Known gap (PRD
  // 00063 R19); closing it needs `subshellCommands` to carry the index of the
  // command it was extracted from so the matching `cdChainBases` entry can be
  // looked up. No tracking reference exists yet — left for a future PRD.
  return (
    parsed.commands.some(hitFromAnyBase) ||
    parsed.subshellCommands.some(s => commandPrivateHit(parseCommand(s), cwd, config, env))
  );
}

/** 'deny' for codex host, bypassPermissions (an ask is never shown), or WARDEN_UNATTENDED=1/true; else 'ask'. */
export function privateDecision(
  host: 'claude' | 'codex' | 'copilot',
  env: NodeJS.ProcessEnv,
  bypassPermissions = false,
): 'ask' | 'deny' {
  if (host === 'codex' || bypassPermissions) return 'deny';
  return env.WARDEN_UNATTENDED === '1' || env.WARDEN_UNATTENDED === 'true' ? 'deny' : 'ask';
}
