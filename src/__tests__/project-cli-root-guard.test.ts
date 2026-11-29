import { describe, it, expect, afterEach, vi } from 'vitest';

// A sandboxed test cannot create /.git, so the filesystem boundary reports a
// fake /.git directory. Every other path hits the real filesystem. Probes
// (exists/stat/lstat/access/realpath) and directory listings of /
// (readdirSync, readdir, opendirSync and its Dir) all see the fake entry.
const fakeRootGit = vi.hoisted(() => {
  return async (importOriginal: () => Promise<unknown>) => {
    const actual = (await importOriginal()) as typeof import('fs');
    type Dirent = import('fs').Dirent;
    const FAKE = '/.git';
    const NAME = '.git';
    const isFake = (p: unknown) => p != null && String(p) === FAKE;
    const isRoot = (p: unknown) => p != null && String(p) === '/';
    const wantsTypes = (o: unknown) =>
      typeof o === 'object' && o !== null && (o as { withFileTypes?: boolean }).withFileTypes === true;
    const fakeDirent = (): Dirent => {
      const no = () => false;
      return {
        name: NAME, parentPath: '/', path: '/',
        isDirectory: () => true, isFile: no, isSymbolicLink: no,
        isBlockDevice: no, isCharacterDevice: no, isFIFO: no, isSocket: no,
      } as unknown as Dirent;
    };
    const nameOf = (e: unknown) =>
      typeof e === 'object' && e !== null && 'name' in e ? String((e as Dirent).name) : String(e);
    const withFake = (entries: unknown[], types: boolean): unknown[] =>
      entries.some((e) => nameOf(e) === NAME) ? entries : [...entries, types ? fakeDirent() : NAME];
    const readdirSync = ((p: Parameters<typeof actual.readdirSync>[0], o?: unknown) => {
      const entries = (actual.readdirSync as (p: unknown, o?: unknown) => unknown[])(p, o);
      return isRoot(p) ? withFake(entries, wantsTypes(o)) : entries;
    }) as typeof actual.readdirSync;
    const readdir = ((p: unknown, o: unknown, cb?: unknown) => {
      const done = (typeof o === 'function' ? o : cb) as (e: unknown, r?: unknown[]) => void;
      const opts = typeof o === 'function' ? undefined : o;
      (actual.readdir as (p: unknown, o: unknown, cb: (e: unknown, r: unknown[]) => void) => void)(
        p, opts, (err, r) => done(err, err || !isRoot(p) ? r : withFake(r, wantsTypes(opts))),
      );
    }) as typeof actual.readdir;
    const fakeDir = (p: unknown) => {
      const entries = readdirSync(p as string, { withFileTypes: true }) as Dirent[];
      let i = 0;
      const next = () => (i < entries.length ? entries[i++] : null);
      return {
        path: String(p),
        readSync: next,
        read: (cb?: (e: unknown, d: Dirent | null) => void) => {
          const d = next();
          if (cb) return void cb(null, d);
          return Promise.resolve(d);
        },
        closeSync: () => undefined,
        close: (cb?: (e: unknown) => void) => (cb ? void cb(null) : Promise.resolve()),
        async *[Symbol.asyncIterator]() {
          for (let d = next(); d; d = next()) yield d;
        },
      } as unknown as import('fs').Dir;
    };
    const opendirSync = ((p: Parameters<typeof actual.opendirSync>[0], o?: Parameters<typeof actual.opendirSync>[1]) =>
      isRoot(p) ? fakeDir(p) : actual.opendirSync(p, o)) as typeof actual.opendirSync;
    const realpathSync = Object.assign(
      (p: Parameters<typeof actual.realpathSync>[0], o?: Parameters<typeof actual.realpathSync>[1]) =>
        isFake(p) ? FAKE : actual.realpathSync(p, o),
      {
        native: (p: Parameters<typeof actual.realpathSync.native>[0], o?: Parameters<typeof actual.realpathSync.native>[1]) =>
          isFake(p) ? FAKE : actual.realpathSync.native(p, o),
      },
    );
    const mod = {
      ...actual,
      existsSync: (p: Parameters<typeof actual.existsSync>[0]) => isFake(p) || actual.existsSync(p),
      statSync: ((p: Parameters<typeof actual.statSync>[0], o?: Parameters<typeof actual.statSync>[1]) =>
        isFake(p) ? actual.statSync('/') : actual.statSync(p, o)) as typeof actual.statSync,
      lstatSync: ((p: Parameters<typeof actual.lstatSync>[0], o?: Parameters<typeof actual.lstatSync>[1]) =>
        isFake(p) ? actual.lstatSync('/') : actual.lstatSync(p, o)) as typeof actual.lstatSync,
      accessSync: (p: Parameters<typeof actual.accessSync>[0], m?: number) =>
        isFake(p) ? undefined : actual.accessSync(p, m),
      realpathSync,
      readdirSync,
      readdir,
      opendirSync,
    };
    return { ...mod, default: mod };
  };
});

vi.mock('fs', (importOriginal) => fakeRootGit(importOriginal));
vi.mock('node:fs', (importOriginal) => fakeRootGit(importOriginal));

import {
  accessSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdir,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import type { Dirent } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { makeCommand } from '../args';
import { findProjectRoot, resolveProjectCli } from '../project-cli';

let base = '';

afterEach(() => {
  if (base) rmSync(base, { recursive: true, force: true });
  base = '';
});

function exe(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

// Real .git entries between dir and /, excluding / itself (the faked one).
function hasGitAncestorBelowRoot(dir: string): boolean {
  let d = dir;
  while (dirname(d) !== d) {
    if (existsSync(join(d, '.git'))) return true;
    d = dirname(d);
  }
  return false;
}

describe('project root at the filesystem root', () => {
  // Positive control: every probe and listing API sees the fake /.git, and no
  // real .git sits between the test dirs and /. So a findProjectRoot without
  // the "/ is not a root" guard, walking by any of these APIs, would return
  // '/' for the cwds below; the null expectations then fail it.
  it('exposes the fake /.git to every probe and directory-listing API', async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pcli-root-')));
    expect(hasGitAncestorBelowRoot(base)).toBe(false);
    expect(existsSync('/.git')).toBe(true);
    expect(statSync('/.git').isDirectory()).toBe(true);
    expect(lstatSync('/.git').isDirectory()).toBe(true);
    expect(() => accessSync('/.git')).not.toThrow();
    expect(realpathSync('/.git')).toBe('/.git');
    expect(readdirSync('/')).toContain('.git');
    const typed = readdirSync('/', { withFileTypes: true }).find((d) => d.name === '.git');
    expect(typed?.isDirectory()).toBe(true);
    const dir = opendirSync('/');
    const viaDir: string[] = [];
    for (let d = dir.readSync(); d; d = dir.readSync()) viaDir.push(d.name);
    dir.closeSync();
    expect(viaDir).toContain('.git');
    const viaAsyncDir: string[] = [];
    for await (const d of opendirSync('/')) viaAsyncDir.push((d as Dirent).name);
    expect(viaAsyncDir).toContain('.git');
    const viaCallback = await new Promise<string[]>((res, rej) =>
      readdir('/', (err, names) => (err ? rej(err) : res(names))),
    );
    expect(viaCallback).toContain('.git');
    // Listings of other directories are untouched.
    expect(readdirSync(base)).not.toContain('.git');
  });

  it('returns null, not /, when the only .git ancestor is /', () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pcli-root-')));
    expect(existsSync('/.git')).toBe(true);
    expect(hasGitAncestorBelowRoot(base)).toBe(false);
    const work = join(base, 'work', 'deep');
    mkdirSync(work, { recursive: true });
    expect(findProjectRoot(work)).toBeNull();
    expect(findProjectRoot(base)).toBeNull();
  });

  it('does not classify an absolute path as inside a root of /', () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pcli-root-')));
    expect(hasGitAncestorBelowRoot(base)).toBe(false);
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    const bin = join(base, 'usr', 'bin');
    exe(join(bin, 'anything'));
    const env = { PATH: bin } as NodeJS.ProcessEnv;
    expect(resolveProjectCli(makeCommand('anything', []), work, env)).toBeNull();
  });

  it('still finds a real nearer root below / and classifies its binary', () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pcli-root-')));
    const proj = join(base, 'proj');
    mkdirSync(join(proj, '.git'), { recursive: true });
    const bin = join(proj, '.venv', 'bin');
    const arm = exe(join(bin, 'arm'));
    const env = { PATH: bin } as NodeJS.ProcessEnv;
    const deep = join(proj, 'a', 'b', 'c', 'd');
    mkdirSync(deep, { recursive: true });
    expect(findProjectRoot(proj)).toBe(proj);
    expect(findProjectRoot(deep)).toBe(proj);
    expect(resolveProjectCli(makeCommand('arm', []), proj, env))
      .toEqual({ realPath: arm, projectRoot: proj });
    expect(resolveProjectCli(makeCommand('arm', []), deep, env))
      .toEqual({ realPath: arm, projectRoot: proj });
  });
});
