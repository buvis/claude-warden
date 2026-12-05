import { existsSync, statSync, type Stats } from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import { isInside } from './private-paths';
import { realpathLenient } from './write-scope';
import type { ParsedCommand } from './types';

export interface ProjectCliMatch {
  realPath: string;
  projectRoot: string;
}

/** Nearest symlink-resolved ancestor of `cwd` holding a `.git` entry; `/` never counts. Null if none or cwd is missing. */
export function findProjectRoot(cwd: string): string | null {
  let dir = realpathLenient(cwd);
  if (!existsSync(dir)) return null;
  for (; dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
  }
  return null;
}

// Mirrors the shell's own execute-permission check (POSIX access(2)): the
// owner bit governs when the process owns the file, the group bit when its
// gid matches, the world bit otherwise - not "any execute bit is set",
// which can qualify a file the invoking shell itself could not run.
function isExecutableForUser(st: Stats): boolean {
  if (typeof process.getuid !== 'function') return (st.mode & 0o111) !== 0;
  const uid = process.getuid();
  if (uid === 0) return (st.mode & 0o111) !== 0;
  if (st.uid === uid) return (st.mode & 0o100) !== 0;
  if (isInGroup(st.gid)) return (st.mode & 0o010) !== 0;
  return (st.mode & 0o001) !== 0;
}

// Never uses accessSync: macOS ACLs can pass accessSync for a file the invoking
// shell's POSIX permission bits would actually refuse to execute, which would
// make this check MORE permissive than the shell - the opposite of its purpose.
function isInGroup(gid: number): boolean {
  if (typeof process.getgid === 'function' && gid === process.getgid()) return true;
  if (typeof process.getgroups !== 'function') return false;
  try {
    return process.getgroups().includes(gid);
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string): boolean {
  let st: Stats;
  try {
    st = statSync(candidate);
  } catch {
    return false;
  }
  return st.isFile() && isExecutableForUser(st);
}

// `realpathLenient` tolerates a path removed or made unreadable between the
// `isExecutableFile` stat above and this call (a PATH race), unlike a bare
// `realpathSync`, which would throw out of the evaluator.
function classify(candidate: string, projectRoot: string): ProjectCliMatch | null {
  const realPath = realpathLenient(candidate);
  return isInside(realPath, projectRoot) ? { realPath, projectRoot } : null;
}

/**
 * Resolve `cmd` to a project-owned CLI and return its real path when that
 * lies inside the project root of `cwd`.
 *
 * A path-qualified invocation (`cmd.originalPath` contains `/`) resolves
 * against `cwd` directly when relative (`./bin/x`, `dev/local/x`); an
 * absolute invocation is out of scope and returns null. A bare command
 * (`cmd.originalPath` absent, or present without a `/`) is resolved through
 * `env.PATH`, first executable match wins - PATH entries are themselves
 * resolved against `cwd`, not the hook process's own working directory, so a
 * relative PATH entry can't be misattributed to the wrong project.
 */
export function resolveProjectCli(
  cmd: ParsedCommand,
  cwd: string,
  env: NodeJS.ProcessEnv,
): ProjectCliMatch | null {
  const projectRoot = findProjectRoot(cwd);
  if (!projectRoot) return null;

  if (cmd.originalPath?.includes('/')) {
    if (isAbsolute(cmd.originalPath)) return null;
    const candidate = resolve(cwd, cmd.originalPath);
    return isExecutableFile(candidate) ? classify(candidate, projectRoot) : null;
  }

  for (const dir of (env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const resolvedDir = isAbsolute(dir) ? dir : resolve(cwd, dir);
    const candidate = join(resolvedDir, cmd.command);
    if (!isExecutableFile(candidate)) continue;
    return classify(candidate, projectRoot);
  }
  return null;
}
