import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { makeCommand } from '../args';
import { findProjectRoot, resolveProjectCli } from '../project-cli';
import type { ParsedCommand } from '../types';

let base = '';

afterEach(() => {
  if (base) rmSync(base, { recursive: true, force: true });
  base = '';
});

function makeBase(): string {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pcli-')));
  return base;
}

function exe(path: string, mode = 0o755): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, mode);
  return path;
}

function link(target: string, path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

// A clone has a .git directory; a worktree has a .git file (contents never read).
function repo(dir: string, kind: 'dir' | 'file' = 'dir'): string {
  mkdirSync(dir, { recursive: true });
  if (kind === 'dir') mkdirSync(join(dir, '.git'));
  else writeFileSync(join(dir, '.git'), 'not a valid gitdir pointer\n');
  return dir;
}

function hasGitAncestor(dir: string): boolean {
  let d = dir;
  while (dirname(d) !== d) {
    if (existsSync(join(d, '.git'))) return true;
    d = dirname(d);
  }
  return false;
}

const cmdOf = (name: string, originalPath?: string): ParsedCommand => ({
  ...makeCommand(name, []),
  originalPath,
});

const pathEnv = (...dirs: string[]) => ({ PATH: dirs.join(':') }) as NodeJS.ProcessEnv;

describe('findProjectRoot', () => {
  it('returns the nearest root for a clone (.git dir) and a worktree (.git file)', () => {
    makeBase();
    const clone = repo(join(base, 'clone'), 'dir');
    const worktree = repo(join(base, 'worktree'), 'file');
    mkdirSync(join(clone, 'src', 'deep'), { recursive: true });
    mkdirSync(join(worktree, 'pkg'), { recursive: true });
    mkdirSync(join(clone, 'a', 'b', 'c', 'd'), { recursive: true });
    expect(findProjectRoot(join(clone, 'a', 'b', 'c', 'd'))).toBe(clone);
    expect(findProjectRoot(join(clone, 'src', 'deep'))).toBe(clone);
    expect(findProjectRoot(clone)).toBe(clone);
    expect(findProjectRoot(join(worktree, 'pkg'))).toBe(worktree);
    expect(findProjectRoot(worktree)).toBe(worktree);
  });

  it('prefers the nearest .git over an enclosing repository', () => {
    makeBase();
    const outer = repo(join(base, 'outer'));
    const inner = repo(join(outer, 'vendor', 'inner'));
    mkdirSync(join(inner, 'lib'), { recursive: true });
    mkdirSync(join(outer, 'docs'), { recursive: true });
    expect(findProjectRoot(join(inner, 'lib'))).toBe(inner);
    expect(findProjectRoot(join(outer, 'vendor'))).toBe(outer);
    expect(findProjectRoot(join(outer, 'docs'))).toBe(outer);
  });

  it('returns the symlink-resolved root when cwd is reached through a symlink', () => {
    makeBase();
    const proj = repo(join(base, 'real', 'proj'));
    mkdirSync(join(proj, 'sub'), { recursive: true });
    const viaSub = link(join(proj, 'sub'), join(base, 'links', 'to-sub'));
    const viaRoot = link(proj, join(base, 'links', 'to-root'));
    expect(findProjectRoot(viaSub)).toBe(proj);
    expect(findProjectRoot(viaRoot)).toBe(proj);
    expect(findProjectRoot(join(viaRoot, 'sub'))).toBe(proj);
  });

  it('returns null when no ancestor has a .git entry, ignoring near-miss names', () => {
    makeBase();
    expect(hasGitAncestor(base)).toBe(false);
    const plain = join(base, 'plain', 'work');
    mkdirSync(join(plain, '.git-old'), { recursive: true });
    mkdirSync(join(plain, 'x.git'));
    mkdirSync(join(base, 'plain', '.github'));
    writeFileSync(join(plain, '.gitignore'), 'node_modules\n');
    writeFileSync(join(plain, '.gitmodules'), '');
    expect(findProjectRoot(plain)).toBeNull();
    expect(findProjectRoot(base)).toBeNull();
    // A cwd that does not exist is null, not a throw.
    expect(existsSync(join(base, 'missing'))).toBe(false);
    expect(findProjectRoot(join(base, 'missing'))).toBeNull();
    // Same shape, one level up gains a real .git: now it is found.
    mkdirSync(join(base, 'plain', '.git'));
    expect(findProjectRoot(plain)).toBe(join(base, 'plain'));
  });
});

describe('resolveProjectCli: classification', () => {
  it('classifies venv, cargo target and node_modules/.bin binaries under the project root', () => {
    makeBase();
    const projA = repo(join(base, 'alpha'));
    const projB = repo(join(base, 'beta'), 'file');
    const venv = join(projA, '.venv', 'bin');
    const nm = join(projA, 'node_modules', '.bin');
    const cargo = join(projB, 'target', 'debug');
    const arm = exe(join(venv, 'arm'));
    const tsx = exe(join(nm, 'tsx'));
    const zed = exe(join(cargo, 'zed'));
    mkdirSync(join(projA, 'src'));
    const envA = pathEnv(venv, nm);
    expect(resolveProjectCli(cmdOf('arm'), projA, envA)).toEqual({ realPath: arm, projectRoot: projA });
    expect(resolveProjectCli(cmdOf('tsx'), join(projA, 'src'), envA))
      .toEqual({ realPath: tsx, projectRoot: projA });
    expect(resolveProjectCli(cmdOf('zed'), projB, pathEnv(cargo)))
      .toEqual({ realPath: zed, projectRoot: projB });
    // A bare originalPath without a slash is still a PATH lookup.
    expect(resolveProjectCli(cmdOf('arm', 'arm'), projA, envA))
      .toEqual({ realPath: arm, projectRoot: projA });
  });

  it('matches the command name literally, not by prefix, suffix or substring', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    for (const name of ['ar', 'arm2', 'farm', 'arm.sh']) exe(join(bin, name));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(bin))).toBeNull();
    const arm = exe(join(bin, 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(bin)))
      .toEqual({ realPath: arm, projectRoot: proj });
  });

  it('rejects a binary in a sibling directory that shares the project root as a string prefix', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const sibBin = join(base, 'proj-tools', 'bin');
    const sibling = exe(join(sibBin, 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(sibBin))).toBeNull();
    const inBin = join(proj, 'tools', 'bin');
    const inside = exe(join(inBin, 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(inBin)))
      .toEqual({ realPath: inside, projectRoot: proj });
    expect(sibling).not.toBe(inside);
  });
});

describe('resolveProjectCli: PATH search order', () => {
  it('resolves the first PATH match, so an outside binary earlier in PATH shadows the project one', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const outBin = join(base, 'system', 'bin');
    const inBin = join(proj, '.venv', 'bin');
    exe(join(outBin, 'arm'));
    const inside = exe(join(inBin, 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(outBin, inBin))).toBeNull();
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(inBin, outBin)))
      .toEqual({ realPath: inside, projectRoot: proj });
  });

  it('skips PATH entries that are missing, not directories, or lack an executable match', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const inBin = join(proj, 'target', 'release');
    const inside = exe(join(inBin, 'arm'));
    const noExec = join(base, 'system', 'bin');
    exe(join(noExec, 'arm'), 0o644);
    const fileEntry = exe(join(base, 'not-a-dir'));
    const missing = join(base, 'no', 'such', 'dir');
    // A directory named arm has x bits but is not an executable file.
    const dirMatch = join(base, 'dirs');
    mkdirSync(join(dirMatch, 'arm'), { recursive: true });
    chmodSync(join(dirMatch, 'arm'), 0o755);
    // A dangling arm symlink is skipped, not a throw.
    const dangling = join(base, 'dangling');
    link(join(base, 'nowhere', 'arm'), join(dangling, 'arm'));
    expect(existsSync(join(dangling, 'arm'))).toBe(false);
    const env = pathEnv(missing, fileEntry, noExec, dirMatch, dangling, inBin);
    expect(resolveProjectCli(cmdOf('arm'), proj, env)).toEqual({ realPath: inside, projectRoot: proj });
  });

  it('checks the owning user\'s execute bit, not just the presence of any exec bit on the file', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const env = pathEnv(bin);
    // The test process owns every file it creates, so only the owner bit
    // may govern here - an exec bit granted to "other" (but not owner) must
    // not qualify the file for the user actually running the shell.
    exe(join(bin, 'other-only'), 0o605); // owner rw-, other r-x
    const ownerExec = exe(join(bin, 'owner-exec'), 0o700);
    exe(join(bin, 'zed'), 0o644);
    exe(join(bin, 'nil'), 0o600);
    expect(resolveProjectCli(cmdOf('other-only'), proj, env)).toBeNull();
    expect(resolveProjectCli(cmdOf('owner-exec'), proj, env))
      .toEqual({ realPath: ownerExec, projectRoot: proj });
    expect(resolveProjectCli(cmdOf('zed'), proj, env)).toBeNull();
    expect(resolveProjectCli(cmdOf('nil'), proj, env)).toBeNull();
  });

  it('falls back to the group bit when the process does not own the file', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const env = pathEnv(bin);
    const groupExec = exe(join(bin, 'grp'), 0o070); // owner ---, group rwx, other ---
    const uidSpy = vi.spyOn(process, 'getuid' as never).mockReturnValue(999999 as never);
    try {
      expect(resolveProjectCli(cmdOf('grp'), proj, env))
        .toEqual({ realPath: groupExec, projectRoot: proj });
    } finally {
      uidSpy.mockRestore();
    }
  });

  it('falls back to the world bit when neither uid nor gid matches the file', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const env = pathEnv(bin);
    const worldExec = exe(join(bin, 'wld'), 0o007); // owner ---, group ---, other rwx
    const uidSpy = vi.spyOn(process, 'getuid' as never).mockReturnValue(999999 as never);
    const gidSpy = vi.spyOn(process, 'getgid' as never).mockReturnValue(999998 as never);
    const groupsSpy = vi.spyOn(process, 'getgroups' as never).mockReturnValue([999998] as never);
    try {
      expect(resolveProjectCli(cmdOf('wld'), proj, env))
        .toEqual({ realPath: worldExec, projectRoot: proj });
    } finally {
      uidSpy.mockRestore();
      gidSpy.mockRestore();
      groupsSpy.mockRestore();
    }
  });

  it('qualifies via a supplementary group, not just the primary gid', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const env = pathEnv(bin);
    const groupExec = exe(join(bin, 'supp'), 0o070); // owner ---, group rwx, other ---
    const realGid = statSync(groupExec).gid;
    const uidSpy = vi.spyOn(process, 'getuid' as never).mockReturnValue(999999 as never);
    const gidSpy = vi.spyOn(process, 'getgid' as never).mockReturnValue(999998 as never);
    const groupsSpy = vi.spyOn(process, 'getgroups' as never).mockReturnValue([999998, realGid] as never);
    try {
      expect(resolveProjectCli(cmdOf('supp'), proj, env))
        .toEqual({ realPath: groupExec, projectRoot: proj });
    } finally {
      uidSpy.mockRestore();
      gidSpy.mockRestore();
      groupsSpy.mockRestore();
    }
  });

  it('a supplementary-group match with no group-execute bit stays not executable', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const env = pathEnv(bin);
    const noGroupExec = exe(join(bin, 'suppnox'), 0o060); // owner ---, group rw-, other ---
    const realGid = statSync(noGroupExec).gid;
    const uidSpy = vi.spyOn(process, 'getuid' as never).mockReturnValue(999999 as never);
    const gidSpy = vi.spyOn(process, 'getgid' as never).mockReturnValue(999998 as never);
    const groupsSpy = vi.spyOn(process, 'getgroups' as never).mockReturnValue([999998, realGid] as never);
    try {
      expect(resolveProjectCli(cmdOf('suppnox'), proj, env)).toBeNull();
    } finally {
      uidSpy.mockRestore();
      gidSpy.mockRestore();
      groupsSpy.mockRestore();
    }
  });

  it('root (uid 0) bypasses the owner/group/world check and qualifies via any exec bit', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const env = pathEnv(bin);
    const worldOnlyExec = exe(join(bin, 'rootcase'), 0o001); // owner ---, group ---, other --x
    const uidSpy = vi.spyOn(process, 'getuid' as never).mockReturnValue(0 as never);
    try {
      expect(resolveProjectCli(cmdOf('rootcase'), proj, env))
        .toEqual({ realPath: worldOnlyExec, projectRoot: proj });
    } finally {
      uidSpy.mockRestore();
    }
  });

  it('returns null when PATH is empty, unset, or has no match', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    exe(join(bin, 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, {} as NodeJS.ProcessEnv)).toBeNull();
    expect(resolveProjectCli(cmdOf('arm'), proj, { PATH: '' } as NodeJS.ProcessEnv)).toBeNull();
    expect(resolveProjectCli(cmdOf('ghost'), proj, pathEnv(bin))).toBeNull();
  });

  it('resolves a relative PATH entry against the given cwd, not process.cwd()', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const arm = exe(join(proj, 'bin', 'arm'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(base);
    try {
      // A relative PATH entry of "bin" must resolve to <proj>/bin, not
      // <process.cwd()>/bin (which would miss the file entirely here).
      expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv('bin')))
        .toEqual({ realPath: arm, projectRoot: proj });
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it('searches the passed env.PATH, not the process PATH', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const other = join(base, 'elsewhere');
    mkdirSync(other, { recursive: true });
    const arm = exe(join(bin, 'arm'));
    expect(process.env.PATH ?? '').not.toContain(bin);
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(other))).toBeNull();
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(other, bin)))
      .toEqual({ realPath: arm, projectRoot: proj });
  });
});

describe('resolveProjectCli: symlink resolution', () => {
  it('rejects a project bin symlink whose real target is outside the project', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const external = exe(join(base, 'external', 'usr', 'bin', 'sudo'));
    const bin = join(proj, '.venv', 'bin');
    link(external, join(bin, 'sudo'));
    expect(resolveProjectCli(cmdOf('sudo'), proj, pathEnv(bin))).toBeNull();
    // Same shape, target inside the project: classifies with the real target path.
    const realInside = exe(join(proj, 'tools', 'real-arm'));
    link(realInside, join(bin, 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(bin)))
      .toEqual({ realPath: realInside, projectRoot: proj });
    // Contained link to a non-executable target: the target's mode decides, not the link's.
    const plainTarget = exe(join(proj, 'tools', 'plain'), 0o644);
    link(plainTarget, join(bin, 'plain'));
    expect(resolveProjectCli(cmdOf('plain'), proj, pathEnv(bin))).toBeNull();
  });

  it('follows every hop of a symlink chain before the containment check', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, '.venv', 'bin');
    const outside = join(base, 'outside');
    // inside -> inside -> outside file: escapes.
    const extTarget = exe(join(outside, 'real', 'esc'));
    link(extTarget, join(proj, 'hop', 'esc'));
    link(join(proj, 'hop', 'esc'), join(bin, 'esc'));
    expect(resolveProjectCli(cmdOf('esc'), proj, pathEnv(bin))).toBeNull();
    // inside -> outside -> inside file: contained.
    const inTarget = exe(join(proj, 'build', 'back'));
    link(inTarget, join(outside, 'hop', 'back'));
    link(join(outside, 'hop', 'back'), join(bin, 'back'));
    expect(resolveProjectCli(cmdOf('back'), proj, pathEnv(bin)))
      .toEqual({ realPath: inTarget, projectRoot: proj });
  });

  it('classifies an outside PATH shim that links into the project', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const target = exe(join(proj, 'target', 'debug', 'arm'));
    const shims = join(base, 'home', '.local', 'shims');
    link(target, join(shims, 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(shims)))
      .toEqual({ realPath: target, projectRoot: proj });
    // A relative symlink resolves against its own directory.
    link('../../proj/target/debug/arm', join(base, 'home', 'rel', 'arm'));
    expect(resolveProjectCli(cmdOf('arm'), proj, pathEnv(join(base, 'home', 'rel'))))
      .toEqual({ realPath: target, projectRoot: proj });
    // A shim to a non-executable project file does not classify.
    const plain = exe(join(proj, 'target', 'debug', 'plain'), 0o644);
    link(plain, join(shims, 'plain'));
    expect(resolveProjectCli(cmdOf('plain'), proj, pathEnv(shims))).toBeNull();
  });
});

describe('resolveProjectCli: project root and invocation form', () => {
  it('returns null without a project root, and uses the root of the given cwd', () => {
    makeBase();
    expect(hasGitAncestor(base)).toBe(false);
    const projA = repo(join(base, 'alpha'));
    const projB = repo(join(base, 'beta'));
    const noRepo = join(base, 'scratch');
    mkdirSync(noRepo, { recursive: true });
    const bin = join(projA, '.venv', 'bin');
    const arm = exe(join(bin, 'arm'));
    expect(findProjectRoot(noRepo)).toBeNull();
    expect(resolveProjectCli(cmdOf('arm'), noRepo, pathEnv(bin))).toBeNull();
    expect(resolveProjectCli(cmdOf('arm'), join(base, 'missing'), pathEnv(bin))).toBeNull();
    expect(resolveProjectCli(cmdOf('arm'), projB, pathEnv(bin))).toBeNull();
    expect(resolveProjectCli(cmdOf('arm'), projA, pathEnv(bin)))
      .toEqual({ realPath: arm, projectRoot: projA });
  });

  it('resolves a relative invocation against cwd, and skips an absolute one', () => {
    makeBase();
    const proj = repo(join(base, 'proj'));
    const bin = join(proj, 'bin');
    const debug = join(proj, 'target', 'debug');
    const x = exe(join(bin, 'x'));
    const foo = exe(join(debug, 'foo'));
    const env = pathEnv(bin, debug);
    // Controls: the bare lookups classify.
    expect(resolveProjectCli(cmdOf('x'), proj, env)).toEqual({ realPath: x, projectRoot: proj });
    expect(resolveProjectCli(cmdOf('foo'), proj, env)).toEqual({ realPath: foo, projectRoot: proj });
    // Relative invocations (`./bin/x`, `dev/local/...`) resolve against cwd
    // first, independent of PATH, and still get the project-cli classification.
    expect(resolveProjectCli(cmdOf('x', './bin/x'), proj, env)).toEqual({ realPath: x, projectRoot: proj });
    expect(resolveProjectCli(cmdOf('foo', 'target/debug/foo'), proj, env)).toEqual({ realPath: foo, projectRoot: proj });
    // A relative invocation outside the project root still fails containment.
    exe(join(base, 'elsewhere', 'x'));
    expect(resolveProjectCli(cmdOf('x', '../elsewhere/x'), proj, env)).toBeNull();
    // Absolute invocations are out of scope - handled elsewhere (write-scope),
    // never by this resolver.
    expect(resolveProjectCli(cmdOf('foo', '/repo/target/debug/foo'), proj, env)).toBeNull();
    expect(resolveProjectCli(cmdOf('foo', foo), proj, env)).toBeNull();
  });
});
