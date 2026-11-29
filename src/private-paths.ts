import { realpathSync, statSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { skipLeadingFlags } from './args';
import { parseCommand } from './parser';
import type { ParsedCommand, ParseResult } from './types';
import { realpathLenient as realpathFollow } from './write-scope';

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

function expandHome(root: string, home: string | undefined): string {
  if (!home) return root;
  if (root === '~') return home;
  return root.replace(HOME_PREFIX, `${home}/`);
}

// Real path of the deepest existing ancestor, plus the missing tail.
function realpathLenient(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail);
    } catch {
      const parent = dirname(head);
      if (parent === head) return p;
      tail.unshift(basename(head));
      head = parent;
    }
  }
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
    config.rootsReal.push(realpathLenient(root));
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
export const MCP_WALK_MAX_DEPTH = 6;

/** Component-wise containment: `path` is `root` or lives below it. */
function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : root + '/');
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
  const forms = [abs, realpathFollow(abs)];
  const roots = [...config.roots, ...config.rootsReal];
  if (forms.some(p => roots.some(r => isInside(p, r)))) return 'inside';
  if (forms.some(p => roots.some(r => isInside(r, p)))) return 'above';
  return 'outside';
}

const PATH_LIKE = /^(\/|~|\$HOME|\$\{HOME\}|file:\/\/)/;

function mcpHit(value: unknown, depth: number, hit: (p: string) => boolean): boolean {
  if (depth > MCP_WALK_MAX_DEPTH) return false;
  if (typeof value === 'string') {
    if (!PATH_LIKE.test(value)) return false;
    return hit(value.startsWith('file://') ? value.slice('file://'.length) : value);
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(v => mcpHit(v, depth + 1, hit));
  }
  return false;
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
      if (!/^(\/|~|\$HOME|\$\{HOME\})/.test(pattern)) return false;
      return reaches(pattern.split(/[*?[{]/)[0]);
    }
  }
  if (!toolName.startsWith('mcp__')) return false;
  return mcpHit(toolInput, 0, p => cls(p) === 'inside');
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
  sessionCwd: string,
  config: PrivatePathsConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  const cwd = cmd.effectiveCwd ?? sessionCwd;
  const cls = (p: string) => classifyPath(p, cwd, config, env);
  // A bare command name is a PATH lookup, not a cwd-relative file.
  if (cmd.originalPath?.includes('/') && cls(cmd.originalPath) === 'inside') return true;
  const flagValues = cmd.args
    .filter(a => a.startsWith('-') && a.includes('='))
    .map(a => a.slice(a.indexOf('=') + 1));
  const operands = [
    ...cmd.args, ...flagValues, ...(cmd.writeRedirects ?? []), ...(cmd.readRedirects ?? []),
  ];
  if (operands.some(p => cls(p) === 'inside')) return true;

  if (isRecursive(cmd)) {
    if (cmd.args.some(a => cls(a) === 'above')) return true;
    const hasPathArg = cmd.args.some(a => exists(resolve(cwd, expandHome(a, env.HOME))));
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
  return (
    parsed.commands.some(cmd => singleCommandHit(cmd, cwd, config, env)) ||
    parsed.subshellCommands.some(s => commandPrivateHit(parseCommand(s), cwd, config, env))
  );
}

/** 'deny' for codex host or WARDEN_UNATTENDED=1/true; else 'ask'. */
export function privateDecision(
  host: 'claude' | 'codex' | 'copilot',
  env: NodeJS.ProcessEnv,
): 'ask' | 'deny' {
  if (host === 'codex') return 'deny';
  return env.WARDEN_UNATTENDED === '1' || env.WARDEN_UNATTENDED === 'true' ? 'deny' : 'ask';
}
