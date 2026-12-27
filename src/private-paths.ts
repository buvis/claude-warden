import { lstatSync, readlinkSync, realpathSync, statSync } from 'fs';
import { basename, isAbsolute, join, resolve } from 'path';
import { isProbe } from './probe';
import { makeCommand, skipLeadingFlags } from './args';
import { parseCommand, parseProbeShell } from './parser';
import { parseSearchOperands } from './search-operands';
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

// Bound on the number of distinct cd-chain bases judged within one
// commandPrivateHit call. Past this, the chain fails closed rather than pay
// cubic statSync cost (see PRD 00110).
const MAX_BASES = 64;

type ClassifyResult = 'inside' | 'above' | 'outside';
type ClassifyCache = Map<string, ClassifyResult>;
type ExistsCache = Map<string, boolean>;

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
function longestExistingAncestorRealpath(
  litAbsPath: string,
  existsCache?: ExistsCache,
  hops = 0,
): string {
  const parts = litAbsPath.split('/');
  let i = parts.length;
  let existing: string | null = null;
  for (; i > 0; i--) {
    const candidate = parts.slice(0, i).join('/') || '/';
    if (exists(candidate, existsCache)) { existing = candidate; break; }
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
      if (!isMissingComponentError(err, missingTail[0])) throw err;
    }
    if (target !== null) {
      return longestExistingAncestorRealpath(
        [target, ...missingTail.slice(1)].join('/'), existsCache, hops + 1,
      );
    }
  }
  return join(real, ...missingTail);
}

function isMissingComponentError(err: unknown, component?: string): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return true;
  // ENAMETOOLONG also fires when the whole path exceeds PATH_MAX, which does
  // not mean this component is missing - only a too-long component itself
  // (over the 255-byte filename limit) is safe to treat as missing.
  if (code === 'ENAMETOOLONG') return component !== undefined && Buffer.byteLength(component) > 255;
  return false;
}

/** 'inside' | 'above' | 'outside'. '~user' (unresolvable) counts as 'inside'. */
export function classifyPath(
  candidate: string,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  classifyCache?: ClassifyCache,
  existsCache?: ExistsCache,
): ClassifyResult {
  if (config.roots.length === 0) return 'outside';
  const key = `${cwd}\0${candidate}`;
  const cached = classifyCache?.get(key);
  if (cached !== undefined) return cached;
  const result = classifyPathUncached(candidate, cwd, config, env, existsCache);
  classifyCache?.set(key, result);
  return result;
}

function classifyPathUncached(
  candidate: string,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  existsCache?: ExistsCache,
): ClassifyResult {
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
    real = longestExistingAncestorRealpath(litAbs, existsCache);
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
const SCHEME_URL = /^\w[\w+.-]*:\/\//;

// Commands whose operands are file names: on the unknown-base arm, a bare
// operand (no slash, not path-like, not a URL) still counts as a hit for
// these, because the operand is a file read even without a `/`.
const FILE_READING_COMMANDS = [
  'cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'wc', 'sort',
  'uniq', 'cut', 'grep', 'egrep', 'fgrep', 'awk', 'sed', 'jq', 'yq', 'diff',
  'cmp', 'file', 'stat', 'strings', 'xxd', 'od', 'hexdump', 'base64', 'cp',
  'mv', 'scp', 'source', '.', 'tar', 'unzip', 'zip', 'ls', 'open', 'tee',
];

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
      // Expand the home token before splitting on glob metacharacters - the
      // `{` in `${HOME}` would otherwise be mistaken for a brace-glob start.
      const pattern = toolName === 'Glob' && typeof toolInput.pattern === 'string'
        ? expandHome(toolInput.pattern, env.HOME)
        : null;
      // An absolute Glob pattern never searches the implicit cwd. A `..` can
      // leave the literal prefix judged below, so it keeps the cwd check.
      const ignoresCwd = pattern !== null && isAbsolute(pattern) && !pattern.includes('..');
      if (reaches(toolInput.path ?? (ignoresCwd ? undefined : cwd))) return true;
      if (pattern === null) return false;
      // Glob.pattern is always a path by this switch arm's own contract, so
      // no absolute/home-only gate here: a relative pattern must still reach
      // classifyPath's cwd resolution below.
      const prefix = globLiteralPrefix(pattern);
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

// The path operands of a find/tree/ls command.
function listingOperands(name: string, args: string[]): string[] {
  if (name !== 'find') return args.filter(a => !a.startsWith('-'));
  // find [path...] [expression...] - expression flags start with '-'.
  const end = args.findIndex(a => a.startsWith('-'));
  return end === -1 ? args : args.slice(0, end);
}

function exists(p: string, cache?: ExistsCache): boolean {
  const cached = cache?.get(p);
  if (cached !== undefined) return cached;
  let result: boolean;
  try {
    statSync(p);
    result = true;
  } catch {
    result = false;
  }
  cache?.set(p, result);
  return result;
}

function singleCommandHit(
  cmd: ParsedCommand,
  base: string | null,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  classifyCache?: ClassifyCache,
  existsCache?: ExistsCache,
): boolean {
  if (cmd.command === 'warden' && isProbe(cmd.args)) {
    const body = parseProbeShell(cmd);
    if (body && (base === null || commandPrivateHit(body, base, config, env))) return true;
    const inner = makeCommand(cmd.args[2], cmd.args.slice(3));
    if (inner.command === 'warden' || singleCommandHit(inner, base, config, env, classifyCache, existsCache)) return true;
  }
  // An unfollowable cd leaves the directory unknown, so anything resolved
  // against it fails closed. With no root configured there is no directory to
  // be wrong about, so the arm stays inert.
  const unknownBase = base === null && config.roots.length > 0;
  // On the unknown-base arm only absolute/`~` candidates are classified, and
  // for those classifyPath never uses its cwd argument.
  const cwd = base ?? '/';
  const cls = (p: string) => classifyPath(p, cwd, config, env, classifyCache, existsCache);
  // A bare command name is a PATH lookup, not a cwd-relative file.
  if (cmd.originalPath?.includes('/') && cls(cmd.originalPath) === 'inside') return true;
  const flagValues = cmd.args
    .filter(a => a.startsWith('-') && a.includes('='))
    .map(a => a.slice(a.indexOf('=') + 1));
  const redirects = [...(cmd.writeRedirects ?? []), ...(cmd.readRedirects ?? [])];
  // luac -p (also with -l) reads luac.out when no file is named.
  const inputs = cmd.command === 'luac' && cmd.readOnlyCheck ? cmd.readOnlyCheck.files : cmd.args;
  const operands = [...inputs, ...flagValues, ...redirects];
  // Archive copies can read or populate a directory above a private root.
  if (cmd.localRsync?.paths.some(p => unknownBase || cls(p) === 'above')) return true;
  if (unknownBase) {
    // A recursive search from an unknown directory may descend into a root.
    if (isRecursive(cmd)) return true;
    // A relative executable path (`./bin/x`) resolves against the unknown base.
    if (cmd.originalPath && !PATH_LIKE.test(cmd.originalPath)) return true;
    if (cmd.readOnlyCheck?.files.some(file => !PATH_LIKE.test(file))) return true;
    // A redirect operand is always a path, so a relative one counts even
    // without a slash; any other operand must look like a relative path.
    if (redirects.some(p => !PATH_LIKE.test(p))) return true;
    if (operands.some(p => !PATH_LIKE.test(p) && RELATIVE_PATH_LIKE.test(p))) return true;
    if (FILE_READING_COMMANDS.includes(basename(cmd.command))) {
      if ([...cmd.args, ...flagValues].some(a => !a.startsWith('-') && !PATH_LIKE.test(a) && !SCHEME_URL.test(a))) return true;
    }
  }
  if (operands.some(p => cls(p) === 'inside')) return true;
  // Both formatters walk directory arguments recursively.
  if (cmd.readOnlyCheck?.kind === 'formatCheck' && cmd.readOnlyCheck.files.some(file => cls(file) === 'above')) return true;

  if (isRecursive(cmd)) {
    // Inline flag values (`--search-path=DIR`) are search roots too.
    if ([...cmd.args, ...flagValues].some(a => cls(a) === 'above')) return true;
    const name = basename(cmd.command);
    let hasPathArg: boolean;
    if (name === 'rg' || name === 'fd' || name === 'grep') {
      const { roots, base: searchBase, certain } = parseSearchOperands(name, cmd.args);
      // A directory attached to a short flag (`fd -CDIR`) is in no operand above.
      if (searchBase !== undefined && cls(searchBase) !== 'outside') return true;
      // fd resolves its other roots against `-C`, not against the cwd.
      const rootCwd = searchBase === undefined ? cwd : joinLiteral(cwd, expandHome(searchBase, env.HOME));
      if (roots.some(r => classifyPath(r, rootCwd, config, env, classifyCache, existsCache) !== 'outside')) return true;
      // On an uncertain read a "root" may be the pattern, so it proves nothing.
      hasPathArg = certain && (roots.length > 0 || searchBase !== undefined);
    } else {
      // find/tree/ls filter only on a leading '-', so a bare option value
      // (tree's `-L 2`) survives too - keep the existence check there until
      // their own walker catches up.
      hasPathArg = listingOperands(name, cmd.args)
        .some(a => exists(resolve(cwd, expandHome(a, env.HOME)), existsCache));
    }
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
  // cdChainBases pays its realpath/resolveTarget cost per cd it resolves, so
  // pass the same distinct-base bound this function enforces below - past it,
  // every later cd is judged as a fail-closed hit anyway (seenBases.size
  // check further down), so resolving it would only burn time for no answer.
  const bases = cdChainBases(
    parsed.commands,
    cwd,
    env,
    parsed.chainAssignments,
    config.roots.length > 0 ? MAX_BASES : undefined,
  );
  // A cd may not run (`false && cd x`, `(cd x)`, an untaken branch), so each
  // command is judged from every base the chain has passed through so far.
  // The running set is built once while walking the chain (linear in the
  // number of commands) instead of re-slicing and re-deduping `bases` for
  // every command, which cost n(n+1)/2 work on an n-command chain.
  // classifyCache/existsCache are scoped to this one call and discarded on
  // return, so a symlink change between hook calls is always seen.
  const classifyCache: ClassifyCache = new Map();
  const existsCache: ExistsCache = new Map();
  const seenBases = new Set<string | null>();
  // Bound the total (base, operand) pairs one command can make us judge, not
  // just the distinct bases: a long operand list (e.g. `cat` with thousands
  // of args) judged against many bases multiplies the same way a long cd
  // chain does. Past this, fail closed rather than pay the growing cost.
  const MAX_WORK = MAX_BASES * MAX_BASES;
  const hitFromAnyBase = (cmd: ParsedCommand, i: number) => {
    const base = bases[i];
    if (!seenBases.has(base)) {
      // Bound the distinct bases a chain can make us judge from: past this,
      // fail closed rather than pay the growing classifyPath/statSync cost of
      // an ever-longer cd chain.
      if (config.roots.length > 0 && seenBases.size >= MAX_BASES) return true;
      seenBases.add(base);
    }
    // cmd.args.length is a cheap proxy for singleCommandHit's real operand
    // count (args + flagValues + redirects): undercounting by that small
    // constant factor only makes the bound a little looser, never wrong.
    if (config.roots.length > 0 && seenBases.size * cmd.args.length > MAX_WORK) return true;
    for (const b of seenBases) {
      if (singleCommandHit(cmd, b, config, env, classifyCache, existsCache)) return true;
    }
    return false;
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
