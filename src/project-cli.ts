import { existsSync, realpathSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { isInside } from './private-paths';
import type { ParsedCommand } from './types';

export interface ProjectCliMatch {
  /** Final resolved real path of the binary (symlinks followed). */
  realPath: string;
  /** The project root it was found contained in. */
  projectRoot: string;
}

/** Nearest symlink-resolved ancestor of `cwd` holding a `.git` entry; `/` never counts. Null if none or cwd is missing. */
export function findProjectRoot(cwd: string): string | null {
  let dir: string;
  try {
    dir = realpathSync(cwd);
  } catch {
    return null;
  }
  for (; dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
  }
  return null;
}

/**
 * Resolve a bare command through `env.PATH` (first executable match wins) and
 * return its real path when that lies inside the project root of `cwd`.
 * Path-qualified invocations are not resolved.
 */
export function resolveProjectCli(
  cmd: ParsedCommand,
  cwd: string,
  env: NodeJS.ProcessEnv,
): ProjectCliMatch | null {
  if (cmd.originalPath?.includes('/')) return null;
  const projectRoot = findProjectRoot(cwd);
  if (!projectRoot) return null;
  for (const dir of (env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, cmd.command);
    try {
      const st = statSync(candidate);
      if (!st.isFile() || (st.mode & 0o111) === 0) continue;
    } catch {
      continue;
    }
    const realPath = realpathSync(candidate);
    return isInside(realPath, projectRoot) ? { realPath, projectRoot } : null;
  }
  return null;
}
