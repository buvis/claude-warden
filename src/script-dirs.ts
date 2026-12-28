import type { ParsedCommand, ParseResult } from './types';
import { makeCommand } from './args';
import { cdChainBases } from './write-scope';

/** `must`: the file has to exist there. `may`: judged when the file exists there. null is unknown. */
export interface ScriptDirs { must: (string | null)[]; may: (string | null)[] }

export const UNKNOWN_DIRS: ScriptDirs = { must: [null], may: [] };

const MAX_DIRS = 64;

/** The directories of a command line that starts in `cwd`. */
export function startDirs(cwd?: string): ScriptDirs {
  return { must: [cwd ?? process.cwd()], may: [] };
}

// `command [-p] [--] NAME ARGS` runs NAME in the current shell; `-v`/`-V` only
// look NAME up, so they yield no name.
export function unwrapCommandBuiltin(name: string, args: string[]): [string, string[]] {
  let i = 0;
  while (name === 'command') {
    for (; i < args.length && args[i].startsWith('-') && args[i] !== '--'; i++) {
      if (/[vV]/.test(args[i])) return ['', []];
    }
    if (args[i] === '--') i++;
    if (i >= args.length) return ['', []];
    name = args[i++];
  }
  return [name, args.slice(i)];
}

/** The command the current shell runs behind `command`, `builtin` and the `time` keyword. */
function unwrapCommand(cmd: ParsedCommand): ParsedCommand {
  let [name, args] = unwrapCommandBuiltin(cmd.command, cmd.args);
  while (name === 'builtin' || name === 'time') {
    const i = args.findIndex(a => !a.startsWith('-'));
    if (i === -1) return makeCommand('', []);
    [name, args] = unwrapCommandBuiltin(args[i], args.slice(i + 1));
  }
  return { ...cmd, command: name, args };
}

const DIR_CHANGES = new Set(['cd', 'pushd', 'popd']);
const DIR_CHANGE_WORD = /\b(cd|pushd|popd)\b/;

/** Every variable name that a command may set: `export D=x`, `read D`, `printf -vD`, `declare -n ref=D`, `D=x cmd`. */
function namesSetByCommands(commands: ParsedCommand[]): Set<string> {
  const names = new Set<string>();
  for (const cmd of commands) {
    for (const word of [...cmd.args, ...cmd.envPrefixes]) {
      for (const m of word.matchAll(/(?:^|=|-v)([A-Za-z_]\w*)(?=\+?=|\[|$)/g)) names.add(m[1]);
    }
  }
  return names;
}

/**
 * True when a substitution or an argument of a wrapper holds a directory change. Its own
 * evaluation does not see the variables that this command line sets.
 */
function nestsDirChange(parsed: ParseResult): boolean {
  return [...parsed.commands.map(c => c.raw), ...parsed.subshellCommands]
    .some(text => DIR_CHANGE_WORD.test(text.replace(/[\\'"]/g, '')));
}

// A directory without anything the shell may expand. `~` counts only as the home directory.
const PLAIN_DIR = /^(?![-+=]|$)(?:~(?=\/|$))?[\p{L}\p{N}_.\/@%+,:= -]*$/u;
// The shell itself sets PWD, OLDPWD and names that start with `_`.
const VARIABLE = /^(?!\$\{?(?:OLD)?PWD\b)\$(?:([A-Za-z]\w*)|\{([A-Za-z]\w*)\})$/;

/**
 * Every form the directory change at `index` can take, with a plain target and the
 * intended form first. null when the target is not certain.
 */
function readDirChange(cmd: ParsedCommand, index: number, parsed: ParseResult, setNames: Set<string>, env: NodeJS.ProcessEnv): ParsedCommand[] | null {
  const args = cmd.args[0] === '--' ? cmd.args.slice(1) : cmd.args;
  if (cmd.command === 'popd' || args.length > 1) return null;
  if (args.length === 0) return cmd.command === 'cd' ? [makeCommand('cd', [])] : null;
  if (PLAIN_DIR.test(args[0])) return [makeCommand(cmd.command, args)];

  const variable = VARIABLE.exec(args[0]);
  if (!variable) return null;
  const name = variable[1] ?? variable[2];
  const assignment = parsed.chainAssignments.get(name);
  if (!assignment || assignment.isDynamic || assignment.value === null) return null;
  // Another value may be in force: the assignment may not have run, or a command replaced it.
  if (assignment.earlier || (assignment.from ?? 0) > index || env[name] !== undefined || setNames.has(name)) return null;
  if (!PLAIN_DIR.test(assignment.value) || /[~ ]/.test(assignment.value)) return null;
  // When the assignment did not run, `cd $D` is `cd`.
  return [makeCommand(cmd.command, [assignment.value]), makeCommand('cd', [])];
}

/** Every directory the shell can be in when any of the changes may not run. null above MAX_DIRS. */
function reachableDirs(start: string[], changes: ParsedCommand[][], env: NodeJS.ProcessEnv): Set<string | null> | null {
  const all = new Set<string | null>(start);
  for (const change of changes.flat()) {
    for (const dir of [...all]) {
      if (dir !== null) all.add(cdChainBases([change, makeCommand('', [])], dir, env, new Map(), MAX_DIRS)[1]);
    }
    if (all.size > MAX_DIRS) return null;
  }
  return all;
}

/** The directories in which each command, and after the last one the end of the line, may run. */
export function dirsPerCommand(parsed: ParseResult, start: ScriptDirs, env: NodeJS.ProcessEnv): ScriptDirs[] {
  const same = (dirs: ScriptDirs) => Array.from({ length: parsed.commands.length + 1 }, () => dirs);
  const setNames = namesSetByCommands(parsed.commands);
  const commands = parsed.commands.map(unwrapCommand);
  const changesDir = commands.some(c => DIR_CHANGES.has(c.command));
  // CDPATH and HOME move the target of a `cd`.
  const movesTargets = ['CDPATH', 'HOME'].some(name => setNames.has(name) || parsed.chainAssignments.has(name));
  if (movesTargets && (changesDir || nestsDirChange(parsed))) return same(UNKNOWN_DIRS);
  if (!changesDir) return same(start);
  if (parsed.repeats || env.CDPATH) return same(UNKNOWN_DIRS);

  const changes: ParsedCommand[][] = [];
  for (const [i, cmd] of commands.entries()) {
    if (!DIR_CHANGES.has(cmd.command)) continue;
    const forms = readDirChange(cmd, i, parsed, setNames, env);
    if (!forms) return same(UNKNOWN_DIRS);
    changes.push(forms);
    commands[i] = forms[0];
  }

  const known = (dirs: (string | null)[]) => dirs.filter((d): d is string => d !== null);
  const starts = known([...start.must, ...start.may]);
  if (starts.length < start.must.length + start.may.length) return same(UNKNOWN_DIRS);
  const all = reachableDirs(starts, changes, env);
  if (!all) return same(UNKNOWN_DIRS);

  // The targets are plain now, so no assignment is needed to follow them. `all` holds every
  // directory of these chains, so they are within MAX_DIRS already.
  const chains = known(start.must).map(dir => cdChainBases([...commands, makeCommand('', [])], dir, env, new Map(), Infinity));
  return same(start).map((_, i) => {
    const must = [...new Set(chains.map(bases => bases[i]))];
    return { must, may: [...all].filter(dir => !must.includes(dir)) };
  });
}
