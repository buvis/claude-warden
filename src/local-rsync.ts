import { lstatSync, opendirSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative, resolve } from 'path';

export interface LocalRsync {
  paths: string[];
  destination?: string;
}

// Only options that take no argument. In particular, never infer safety from
// finding -n somewhere in a cluster: -e and other options take attached values.
const SHORT_FLAGS = /^-[arRltvzhqicunPx]+$/;
const LONG_FLAGS = new Set([
  '--archive', '--recursive', '--relative', '--links', '--times', '--verbose',
  '--compress', '--human-readable', '--quiet', '--itemize-changes', '--checksum',
  '--update', '--ignore-existing', '--dry-run', '--list-only', '--one-file-system',
  '--progress', '--stats', '--safe-links',
]);

function isLiteralPath(arg: string): boolean {
  return /^[\w./+@ ,%-]+$/u.test(arg) && !arg.startsWith('-') && !arg.split('/').includes('..');
}

export function parseLocalRsync(args: string[]): LocalRsync | undefined {
  if (args.length === 1 && ['--version', '--help', '-V'].includes(args[0])) return { paths: [] };
  let preview = false;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i++];
    if (flag === '--') break;
    if (flag === '--exclude' || flag.startsWith('--exclude=')) {
      const pattern = flag === '--exclude' ? args[i++] : flag.slice('--exclude='.length);
      if (!pattern || !isLiteralPath(pattern)) return;
    } else if (SHORT_FLAGS.test(flag)) {
      if (flag.includes('n')) preview = true;
    } else if (LONG_FLAGS.has(flag)) {
      if (flag === '--dry-run' || flag === '--list-only') preview = true;
    } else return;
  }
  const paths = args.slice(i);
  if (!paths.length || !paths.every(isLiteralPath)) return;
  // A single source without a destination is a listing.
  return preview || paths.length === 1 ? { paths } : { paths, destination: paths.at(-1) };
}

/** Refuse existing files, populated directories, hidden destinations and
 * symlinks below the chosen root. Inspect at most one directory entry. */
export function isFreshDestination(destination: string, cwd: string): boolean {
  const path = resolve(cwd, destination);
  try {
    if (path.split('/').some(part => part.startsWith('.'))) return false;
    const parent = realpathSync.native(dirname(path));
    const inside = [cwd, '/tmp', tmpdir()].some(root => {
      // Accept both /tmp and its physical name on macOS, but no links below it.
      const real = realpathSync.native(root);
      if (real === '/') return false;
      return [root, real].some(base => {
        const suffix = relative(base, path);
        return suffix && !suffix.startsWith('..') && parent === join(real, dirname(suffix));
      });
    });
    if (!inside) return false;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
    const dir = opendirSync(path);
    try {
      return dir.readSync() === null;
    } finally {
      dir.closeSync();
    }
  } catch {
    return false; // Missing parent or unreadable destination: keep the prompt.
  }
}
