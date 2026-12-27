import { lstatSync, readlinkSync, realpathSync, statSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { isProbe } from './probe';
import { makeCommand, skipLeadingFlags } from './args';
import { parseCommand, probeShellText } from './parser';
import { parseSearchOperands } from './search-operands';
import type { ChainAssignment, ParsedCommand, ParseResult } from './types';
import { assignmentsBefore, cdChainBases, expandVars, realpathLenient as realpathFollow } from './write-scope';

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

const HOME_PREFIX = /^(~|\$HOME|\$\{HOME\})\//;

// Bound on the number of distinct cd-chain bases judged within one parse
// result. Past this, the chain fails closed rather than pay cubic statSync
// cost (see PRD 00110).
const MAX_BASES = 64;
// Bounds on one privateHitKind call: the work units, the parts of one path or
// of all `cd` targets together, and the characters of one expanded `cd` target
// or of the path that one link resolves to.
const MAX_WORK = 16384;
const MAX_PARTS = 1024;
const MAX_TARGET = 4096;
// Links in one path. No supported kernel follows more (Linux 40, macOS 32).
const MAX_LINKS = 40;
// Without roots nothing is charged, so only the nesting of bodies is bounded.
const MAX_BODY_DEPTH = 16;

/** The hook reason for a 'limit' hit. */
export const LIMIT_REASON = '[warden] private-path: too many paths to check against the private roots';

/** 'touch': reaches a private root or rule. 'limit': too much work to tell, so it fails closed. */
export type PrivateHitKind = 'none' | 'touch' | 'limit';

interface ResolvedPath {
  real: string;     // the part that exists, with no link in it
  tail: string;     // the rest, '' when all of it exists
  dir: boolean;     // `real` is a directory
  links: number;    // links followed to get here, each one counted every time the path passes it
  loop: boolean;    // stopped at a link that leads to itself
}
const ROOT: ResolvedPath = { real: '/', tail: '', dir: true, links: 0, loop: false };

/** Work done so far, the summed parts and characters of all `cd` targets, and the lookups of the call. */
export interface Budget {
  used: number;
  parts: number;
  chars: number;
  bodies: ParseCache;
  /** Path of a component below a link-free parent, or a literal directory -> its resolution. */
  paths: Map<string, ResolvedPath>;
  /** The links being resolved now, outermost first. */
  open: string[];
  /** Link-free existing path -> its on-disk form (realpathSync.native). */
  reals: Map<string, string>;
}

export function newBudget(): Budget {
  return { used: 0, parts: 0, chars: 0, bodies: new Map(), paths: new Map(), open: [], reals: new Map() };
}

/** A path lookup went over the work budget, or met a link that has no safe answer. */
class OverBudget extends Error {}

type ClassifyResult = 'inside' | 'above' | 'outside';
type ClassifyCache = Map<string, ClassifyResult>;
type ParseCache = Map<string, ParseResult>;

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

/** Resolve `rel` from `base` part by part. What follows a file or a missing part is kept as text. */
function resolveFrom(base: ResolvedPath, rel: string, budget: Budget): ResolvedPath {
  const parts = rel.split('/').filter(part => part !== '');
  let at = base;
  for (const [i, name] of parts.entries()) {
    if (at.tail !== '' || !at.dir) {
      const rest = parts.slice(i).join('/');
      return { ...at, tail: at.tail === '' ? rest : `${at.tail}/${rest}`, dir: false };
    }
    if (name === '.') continue;
    if (name === '..') {
      // `real` holds no link, so its lexical parent is the real one.
      at = { ...at, real: dirname(at.real) };
      continue;
    }
    const next = resolveComponent(at.real, name, budget);
    // The count belongs to the path, so a cached part gives the same answer as a fresh one.
    const links = at.links + next.links;
    if (links > MAX_LINKS) throw new OverBudget();
    at = { ...next, links };
  }
  // The kernel refuses `file/`, so it must not count as an existing path.
  return rel.endsWith('/') && at.tail === '' && !at.dir ? { ...at, tail: '.' } : at;
}

/** Look up one name in a link-free directory, once per budget. */
function resolveComponent(parent: string, name: string, budget: Budget): ResolvedPath {
  const key = parent === '/' ? `/${name}` : `${parent}/${name}`;
  const cached = budget.paths.get(key);
  if (cached) return cached;
  if (budget.open.includes(key)) {
    // Which path a cycle of two or more links stands for has no answer.
    if (budget.open[budget.open.length - 1] !== key) throw new OverBudget();
    return { real: parent, tail: name, dir: false, links: 0, loop: true };
  }
  // chargeCommand paid for the parts of an operand, but not for those of a link target.
  chargeOrThrow(budget, lookupCost(key) + (budget.open.length > 0 ? 1 : 0));
  let result: ResolvedPath = { real: parent, tail: name, dir: false, links: 0, loop: false };
  let target: Buffer | null = null;
  try {
    // No realpathSync here: it costs more the deeper the path is.
    const stat = lstatSync(key);
    if (stat.isSymbolicLink()) target = readlinkSync(key, 'buffer');
    result = { real: key, tail: '', dir: stat.isDirectory(), links: 0, loop: false };
  } catch (err) {
    // Only a missing component is expected; any other lookup error must
    // reach the hook's fail-closed handler instead of yielding "outside".
    if (!isMissingComponentError(err, name)) throw err;
  }
  if (target !== null) result = resolveLink(key, parent, target, budget);
  budget.paths.set(key, result);
  return result;
}

function resolveLink(key: string, parent: string, bytes: Buffer, budget: Budget): ResolvedPath {
  const target = bytes.toString('utf8');
  // The name that Node can look up would not be the name on the disk.
  if (!Buffer.from(target).equals(bytes)) throw new OverBudget();
  const parts = pathParts(target);
  if (budget.open.length >= MAX_LINKS || parts > MAX_PARTS) throw new OverBudget();
  chargeOrThrow(budget, 1 + depthCost(parts, target.length));
  budget.open.push(key);
  let end: ResolvedPath;
  try {
    end = resolveFrom(isAbsolute(target) ? ROOT : { ...ROOT, real: parent }, target, budget);
  } finally {
    budget.open.pop();
  }
  const links = end.links + 1;
  if (links > MAX_LINKS) throw new OverBudget();
  // `l -> l/x` grows on each turn, so no fixed path stands for it.
  if (end.loop && joinLiteral(end.real, end.tail).startsWith(`${key}/`)) throw new OverBudget();
  // Every operand behind the link copies this path.
  if (end.real.length + end.tail.length > MAX_TARGET) throw new OverBudget();
  return { ...end, links };
}

/** Resolve an absolute directory once, and not again for each operand below it. */
function resolveDirectory(cwd: string, budget: Budget): ResolvedPath {
  const cached = budget.paths.get(cwd);
  if (cached) return cached;
  const result = resolveFrom(ROOT, cwd, budget);
  budget.paths.set(cwd, result);
  return result;
}

const CANNOT_OPEN: ReadonlySet<string | undefined> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG']);

/** The absolute path of a resolution, in its on-disk case. */
function realForm(at: ResolvedPath, budget: Budget): string {
  let real = budget.reals.get(at.real);
  if (real === undefined) {
    chargeOrThrow(budget, lookupCost(at.real));
    real = realpathSync.native(at.real);
    budget.reals.set(at.real, real);
  }
  if (at.tail === '') return real;
  // The kernel would answer ELOOP, but only after up to 40 walks of the target.
  if (at.loop) return join(real, at.tail);
  chargeOrThrow(budget, lookupCost(at.real) + Math.floor(at.tail.length / 1024));
  try {
    statSync(`${at.real}/${at.tail}`);
  } catch (err) {
    // ENAMETOOLONG is safe here: the lookup of the first missing part gave an
    // answer, and a long text argument must not ask.
    if (CANNOT_OPEN.has((err as NodeJS.ErrnoException)?.code)) return join(real, at.tail);
    throw err;
  }
  // The kernel opens a path that cannot be walked (macOS `/.vol/<device>/<inode>`).
  throw new Error('path opens but cannot be resolved');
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
  budget: Budget = newBudget(),
): ClassifyResult {
  if (config.roots.length === 0) return 'outside';
  const key = `${cwd}\0${candidate}`;
  const cached = classifyCache?.get(key);
  if (cached !== undefined) return cached;
  const result = classifyPathUncached(candidate, cwd, config, env, budget);
  classifyCache?.set(key, result);
  return result;
}

function classifyPathUncached(
  candidate: string,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  budget: Budget,
): ClassifyResult {
  const expanded = expandHome(candidate, env.HOME);
  if (expanded.startsWith('~')) return 'inside';
  const abs = resolve(cwd, expanded);
  // `expanded`, not `abs`: resolve() has collapsed a `..` that follows a link.
  const base = isAbsolute(expanded) ? ROOT : resolveDirectory(cwd, budget);
  const real = realForm(resolveFrom(base, expanded, budget), budget);
  const forms = [abs, real];
  const { roots, lengths, above } = rootIndexOf(config);
  const inside = (p: string) =>
    lengths.some(n => (p.length === n || p[n] === '/') && roots.has(p.slice(0, n)));
  if (forms.some(inside)) return 'inside';
  return forms.some(p => above.has(p)) ? 'above' : 'outside';
}

interface RootIndex {
  roots: Set<string>;   // every root form without its trailing '/', so '/' is ''
  lengths: number[];    // the distinct lengths in `roots`
  above: Set<string>;   // every strict ancestor of a root
}

const rootIndexes = new WeakMap<PrivatePathsConfig, RootIndex>();

// Lookups instead of a scan of every root, so the cost of one path does not
// grow with the number of roots, which the work budget does not count.
function rootIndexOf(config: PrivatePathsConfig): RootIndex {
  const cached = rootIndexes.get(config);
  if (cached) return cached;
  const roots = new Set([...config.roots, ...config.rootsReal].map(r => r.replace(/\/$/, '')));
  const above = new Set(['/']);
  for (const root of roots) {
    for (let at = root.lastIndexOf('/'); at > 0; at = root.lastIndexOf('/', at - 1)) {
      above.add(root.slice(0, at));
    }
  }
  const index = { roots, lengths: [...new Set([...roots].map(r => r.length))], above };
  rootIndexes.set(config, index);
  return index;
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
  const budget = newBudget();
  const cls = (p: unknown) =>
    (typeof p === 'string' ? classifyPath(p, cwd, config, env, undefined, budget) : 'outside');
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

// Every word of a command that may name a path.
function operandsOf(cmd: ParsedCommand): { flagValues: string[]; redirects: string[]; operands: string[] } {
  const flagValues = cmd.args
    .filter(a => a.startsWith('-') && a.includes('='))
    .map(a => a.slice(a.indexOf('=') + 1));
  const redirects = [...(cmd.writeRedirects ?? []), ...(cmd.readRedirects ?? [])];
  // luac -p (also with -l) reads luac.out when no file is named.
  const inputs = cmd.command === 'luac' && cmd.readOnlyCheck ? cmd.readOnlyCheck.files : cmd.args;
  return { flagValues, redirects, operands: [...inputs, ...flagValues, ...redirects] };
}

// Does a recursive search or listing (see isRecursive) start above or in a root?
function recursiveHit(
  cmd: ParsedCommand,
  cwd: string,
  flagValues: string[],
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  classifyCache?: ClassifyCache,
  budget: Budget = newBudget(),
): boolean {
  const cls = (p: string) => classifyPath(p, cwd, config, env, classifyCache, budget);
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
    if (roots.some(r => classifyPath(r, rootCwd, config, env, classifyCache, budget) !== 'outside')) return true;
    // On an uncertain read a "root" may be the pattern, so it proves nothing.
    hasPathArg = certain && (roots.length > 0 || searchBase !== undefined);
  } else {
    // find/tree/ls filter only on a leading '-', so a bare option value
    // (tree's `-L 2`) survives too - keep the existence check there until
    // their own walker catches up.
    hasPathArg = listingOperands(name, cmd.args)
      .some(a => resolveFrom(ROOT, resolve(cwd, expandHome(a, env.HOME)), budget).tail === '');
  }
  return !hasPathArg && cls(cwd) !== 'outside';
}

function commandRuleHit(cmd: ParsedCommand, config: PrivatePathsConfig): boolean {
  const rule = config.commands.find(r => r.command === basename(cmd.command));
  if (!rule) return false;
  const { index } = skipLeadingFlags(cmd.args, { withValue: new Set(rule.valueFlags ?? []) });
  const sub = cmd.args[index];
  return sub === undefined || !(rule.allowSubcommands ?? []).includes(sub);
}

function singleCommandHit(
  cmd: ParsedCommand,
  base: string | null,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  classifyCache?: ClassifyCache,
  budget: Budget = newBudget(),
): boolean {
  if (cmd.command === 'warden' && isProbe(cmd.args)) {
    const inner = makeCommand(cmd.args[2], cmd.args.slice(3));
    if (inner.command === 'warden' || singleCommandHit(inner, base, config, env, classifyCache, budget)) return true;
  }
  // An unfollowable cd leaves the directory unknown, so anything resolved
  // against it fails closed. With no root configured there is no directory to
  // be wrong about, so the arm stays inert.
  const unknownBase = base === null && config.roots.length > 0;
  // On the unknown-base arm only absolute/`~` candidates are classified, and
  // for those classifyPath never uses its cwd argument.
  const cwd = base ?? '/';
  const cls = (p: string) => classifyPath(p, cwd, config, env, classifyCache, budget);
  // A bare command name is a PATH lookup, not a cwd-relative file.
  if (cmd.originalPath?.includes('/') && cls(cmd.originalPath) === 'inside') return true;
  const { flagValues, redirects, operands } = operandsOf(cmd);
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
  // Every recursive hit needs a root, and its existence check reads the disk.
  if (config.roots.length > 0 && isRecursive(cmd)
    && recursiveHit(cmd, cwd, flagValues, config, env, classifyCache, budget)) return true;
  return commandRuleHit(cmd, config);
}

/** Add `n` work units. False: over the budget. */
function charge(budget: Budget, n: number): boolean {
  budget.used += n;
  return budget.used <= MAX_WORK;
}

function chargeOrThrow(budget: Budget, n: number): void {
  if (!charge(budget, n)) throw new OverBudget();
}

/** The extra cost of one system call on a path of this depth: 0 below 64 parts. */
function lookupCost(path: string): number {
  const parts = pathParts(path);
  return Math.floor((parts * parts) / 4096);
}

/** The `/`-separated parts of a path; stops counting just above MAX_PARTS. */
function pathParts(s: string): number {
  let parts = 1;
  for (let at = s.indexOf('/'); at !== -1 && parts <= MAX_PARTS; at = s.indexOf('/', at + 1)) parts++;
  return parts;
}

/** The extra cost of resolving a path of this depth and length. */
function depthCost(parts: number, chars: number): number {
  return Math.floor(parts / 16) + Math.floor((parts * chars) / 16384);
}

// The directory operand of a cd/pushd, picked the way cdChainBases picks it.
function cdOperand(cmd: ParsedCommand): string | undefined {
  return cmd.args.find(a => a === '-' || (a !== '' && !a.startsWith('-')));
}

function countAssignments(assignments: Map<string, ChainAssignment>): number {
  let n = 0;
  for (const last of assignments.values()) {
    for (let a: ChainAssignment | undefined = last; a; a = a.earlier) n++;
  }
  return n;
}

// The expanded `cd` target, or null when it would pass MAX_TARGET. The length
// is summed first, so a long value named many times is never built.
function expandTarget(
  arg: string,
  env: NodeJS.ProcessEnv,
  assignments: Map<string, ChainAssignment>,
): string | null {
  let length = arg.length;
  for (const [, bare, braced] of arg.matchAll(/\$(\w+)|\$\{(\w+)\}/g)) {
    const name = bare ?? braced;
    const assigned = assignments.get(name);
    length += (assigned ? assigned.value : env[name])?.length ?? 0;
  }
  return length > MAX_TARGET ? null : expandVars(arg, env, assignments) ?? arg;
}

/** Charge every directory change, before cdChainBases resolves any. False: over a limit. */
function chargeDirectoryChanges(parsed: ParseResult, env: NodeJS.ProcessEnv, budget: Budget): boolean {
  let expandCost: number | undefined;
  for (const [i, cmd] of parsed.commands.entries()) {
    if (cmd.command !== 'cd' && cmd.command !== 'pushd' && cmd.command !== 'popd') continue;
    if (!charge(budget, 1)) return false;
    const arg = cdOperand(cmd) ?? (cmd.command === 'cd' ? env.HOME : undefined);
    if (cmd.command === 'popd' || arg === undefined) continue;
    let target: string | null = arg;
    if (arg.includes('$')) {
      expandCost ??= Math.floor(countAssignments(parsed.chainAssignments) / 256);
      if (!charge(budget, expandCost)) return false;
      target = expandTarget(arg, env, assignmentsBefore(parsed.chainAssignments, i));
    }
    if (target === null || target.length > MAX_TARGET) return false;
    budget.parts += pathParts(target);
    budget.chars += target.length;
    if (budget.parts > MAX_PARTS || !charge(budget, depthCost(budget.parts, budget.chars))) return false;
  }
  return true;
}

/** Charge one command judged from `d` directories. False: over a limit. */
function chargeCommand(cmd: ParsedCommand, d: number, budget: Budget): boolean {
  if (!charge(budget, d - 1)) return false;
  const paths = operandsOf(cmd).operands;
  if (cmd.originalPath?.includes('/')) paths.push(cmd.originalPath);
  const sizes = paths.map(p => ({ parts: pathParts(p), chars: p.length }));
  if (sizes.some(s => s.parts > MAX_PARTS)) return false;
  // A recursive command classifies each operand twice, and may resolve it
  // against another operand (`fd -C DIR`).
  const recursive = isRecursive(cmd)
    || (isProbe(cmd.args) && isRecursive(makeCommand(cmd.args[2], cmd.args.slice(3))));
  let maxParts = 0;
  let maxChars = 0;
  if (recursive) {
    for (const s of sizes) {
      maxParts = Math.max(maxParts, s.parts);
      maxChars = Math.max(maxChars, s.chars);
    }
  }
  return sizes.every(s => charge(budget, (recursive ? 2 : 1) * d
    * (1 + depthCost(budget.parts + s.parts + maxParts, budget.chars + s.chars + maxChars))));
}

function parseOnce(text: string, cache: ParseCache): ParseResult {
  let parsed = cache.get(text);
  if (!parsed) cache.set(text, parsed = parseCommand(text));
  return parsed;
}

/** Judge a nested command text (a substitution or a probe body) from each directory. */
function bodyKind(
  text: string,
  bases: Iterable<string | null>,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  budget: Budget,
): PrivateHitKind {
  if (!charge(budget, 1 + Math.floor(text.length / 1024))) return 'limit';
  const body = parseOnce(text, budget.bodies);
  for (const base of bases) {
    const cost = 25 + depthCost(budget.parts, budget.chars) + Math.floor(body.commands.length / 64);
    if (!charge(budget, cost)) return 'limit';
    const kind = walk(body, base, config, env, budget);
    if (kind !== 'none') return kind;
  }
  return 'none';
}

/** Judge one parse result against the roots. Every step is charged before its work. */
function walk(
  parsed: ParseResult,
  cwd: string | null,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  budget: Budget,
): PrivateHitKind {
  if (parsed.parseError || parsed.tooDeep) return 'touch';
  if (!chargeDirectoryChanges(parsed, env, budget)) return 'limit';
  // The empty end command gives the directory after the last command; it is never judged.
  const bases = cdChainBases([...parsed.commands, makeCommand('', [])], cwd, env, parsed.chainAssignments, MAX_BASES);
  // Scoped to this one walk, so a symlink change between hook calls is always seen.
  const classifyCache: ClassifyCache = new Map();
  // A cd may not run (`false && cd x`, `(cd x)`, an untaken branch), so each
  // command is judged from every base the chain has passed through so far:
  // the first `counts[i]` entries of `distinct`.
  const seen = new Set<string | null>();
  const counts = bases.map(base => seen.add(base).size);
  const distinct = [...seen];
  for (const [i, cmd] of parsed.commands.entries()) {
    if (counts[i] > MAX_BASES || !chargeCommand(cmd, counts[i], budget)) return 'limit';
    const passed = distinct.slice(0, counts[i]);
    for (const base of passed) {
      if (singleCommandHit(cmd, base, config, env, classifyCache, budget)) return 'touch';
    }
    const text = probeShellText(cmd);
    if (text === undefined) continue;
    if (passed.includes(null)) return 'touch';
    const kind = bodyKind(text, passed, config, env, budget);
    if (kind !== 'none') return kind;
  }
  // A substitution runs before the command that holds it, so it is judged from
  // the bases passed up to that command (an assignment may hold it after the last one).
  for (const [k, text] of parsed.subshellCommands.entries()) {
    const count = counts[parsed.subshellIndexes?.[k] ?? parsed.commands.length];
    if (count > MAX_BASES) return 'limit';
    const kind = bodyKind(text, distinct.slice(0, count), config, env, budget);
    if (kind !== 'none') return kind;
  }
  return 'none';
}

// Without roots no path is resolved, so this reads only the text of the
// target: could cdChainBases fail to follow this command?
function leavesUnknownDirectory(cmd: ParsedCommand): boolean {
  if (cmd.command === 'popd') return true;
  if (cmd.command !== 'cd' && cmd.command !== 'pushd') return false;
  const arg = cdOperand(cmd);
  if (arg === undefined) return cmd.command === 'pushd';
  if (arg === '-' || /^~[^/]/.test(arg)) return true;
  return /[$`]/.test(arg.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, ''));
}

/** `walk` for a config with command rules only: the answer never depends on a directory. */
function walkCommandRules(
  parsed: ParseResult,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
  bodies: ParseCache = new Map(),
  depth = 0,
): PrivateHitKind {
  if (depth > MAX_BODY_DEPTH) return 'limit';
  if (parsed.parseError || parsed.tooDeep) return 'touch';
  let unknown = false;
  for (const cmd of parsed.commands) {
    if (singleCommandHit(cmd, cwd, config, env)) return 'touch';
    const text = probeShellText(cmd);
    if (text !== undefined) {
      if (unknown) return 'touch';
      const kind = walkCommandRules(parseOnce(text, bodies), cwd, config, env, bodies, depth + 1);
      if (kind !== 'none') return kind;
    }
    unknown ||= leavesUnknownDirectory(cmd);
  }
  for (const text of parsed.subshellCommands) {
    const kind = walkCommandRules(parseOnce(text, bodies), cwd, config, env, bodies, depth + 1);
    if (kind !== 'none') return kind;
  }
  return 'none';
}

/** Bash hit test, including substitutions and probe bodies. A parse error is a 'touch' (fail closed). */
export function privateHitKind(
  parsed: ParseResult,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
): PrivateHitKind {
  if (config.roots.length > 0) {
    try {
      return walk(parsed, cwd, config, env, newBudget());
    } catch (err) {
      if (err instanceof OverBudget) return 'limit';
      throw err;
    }
  }
  return config.commands.length > 0 ? walkCommandRules(parsed, cwd, config, env) : 'none';
}

/** True when `privateHitKind` finds a hit or gives up at a limit. */
export function commandPrivateHit(
  parsed: ParseResult,
  cwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  return privateHitKind(parsed, cwd, config, env) !== 'none';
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
