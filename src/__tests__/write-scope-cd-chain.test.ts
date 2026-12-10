import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// A bare `cd` must take env.HOME, not the process owner's home directory.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-cd-chain-os-home-should-not-be-used' };
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import { cdChainBases, writeScopeBreach } from '../write-scope';
import type { ChainAssignment } from '../types';

// cdChainBases reports the effective cwd in force BEFORE each command of a
// chain, and `null` wherever it cannot follow the directory change.
//
// On-disk layout (all paths realpath'd):
//   base/project/sub (the session cwd and a relative cd target)
//   base/vault, base/link-to-vault -> base/vault
//   base/link-to-project -> base/project
//   base/home/vault-home (a home-relative cd target), base/home2 (a second HOME)
interface Fixture {
  base: string;
  home: string;
  home2: string;
  homeVault: string;
  project: string;
  sub: string;
  vault: string;
  linkToProject: string;
  linkToVault: string;
  env: NodeJS.ProcessEnv;
  env2: NodeJS.ProcessEnv;
}

function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-cd-chain-')));
  const home = join(base, 'home');
  const home2 = join(base, 'home2');
  const homeVault = join(home, 'vault-home');
  const project = join(base, 'project');
  const sub = join(project, 'sub');
  const vault = join(base, 'vault');
  const linkToProject = join(base, 'link-to-project');
  const linkToVault = join(base, 'link-to-vault');
  for (const d of [homeVault, home2, sub, vault]) mkdirSync(d, { recursive: true });
  symlinkSync(project, linkToProject);
  symlinkSync(vault, linkToVault);
  return {
    base, home, home2, homeVault, project, sub, vault, linkToProject, linkToVault,
    env: { HOME: home } as NodeJS.ProcessEnv,
    env2: { HOME: home2 } as NodeJS.ProcessEnv,
  };
}

let fx: Fixture;

const bases = (cmd: string, cwd = fx.project, env = fx.env): (string | null)[] => {
  const parsed = parseCommand(cmd);
  return cdChainBases(parsed.commands, cwd, env, parsed.chainAssignments);
};

const breachOf = (cmd: string, roots: string[] = []) =>
  writeScopeBreach(parseCommand(cmd).commands, roots, fx.project);

beforeAll(() => {
  fx = buildFixture();
});
afterAll(() => {
  if (fx) rmSync(fx.base, { recursive: true, force: true });
});

describe('cdChainBases', () => {
  it('starts at the realpath of the session cwd and keeps it for non-cd commands', () => {
    expect(bases('ls', fx.linkToProject)).toEqual([fx.project]);
    expect(bases('ls && rg foo && wc -l x')).toEqual([fx.project, fx.project, fx.project]);
    expect(cdChainBases([], fx.linkToProject, fx.env, new Map())).toEqual([]);
  });

  it('resolves a bare cd to the realpath of env.HOME', () => {
    expect(bases('cd && ls')).toEqual([fx.project, fx.home]);
    expect(bases('cd && ls', fx.project, fx.env2)).toEqual([fx.project, fx.home2]);
  });

  it('returns null for a directory change it cannot follow', () => {
    for (const cmd of [
      'cd - && ls',
      'pushd && ls',
      'popd && ls',
      'cd $UNSET_DIR && ls',
      'cd ~someuser && ls',
      // A partially expandable operand is unresolved, never a fabricated path:
      // only a whole `$VAR`/`${VAR}` is expanded.
      'cd ${HOME:-/etc} && ls',
      'cd $HOME/x/$UNSET && ls',
    ]) {
      expect(bases(cmd), cmd).toEqual([fx.project, null]);
    }
    // Once unknown, a later relative cd cannot recover the base.
    expect(bases('cd - && cd sub && ls')).toEqual([fx.project, null, null]);
    // An absolute or home cd needs no base, so it re-anchors the walk.
    expect(bases(`cd - && cd ${fx.vault} && ls`)).toEqual([fx.project, null, fx.vault]);
    expect(bases('cd - && cd && ls')).toEqual([fx.project, null, fx.home]);
  });

  it('joins a relative operand onto the base and realpaths an absolute one', () => {
    expect(bases('cd sub && ls')).toEqual([fx.project, fx.sub]);
    expect(bases('cd sub/../sub && ls')).toEqual([fx.project, fx.sub]);
    expect(bases(`cd ${fx.linkToVault} && ls`)).toEqual([fx.project, fx.vault]);
    expect(bases('cd ~/vault-home && ls')).toEqual([fx.project, fx.homeVault]);
    expect(bases('cd $HOME/vault-home && ls')).toEqual([fx.project, fx.homeVault]);
    expect(bases('cd ${HOME}/vault-home && ls')).toEqual([fx.project, fx.homeVault]);
    expect(bases('cd ~/vault-home && ls', fx.project, fx.env2))
      .toEqual([fx.project, join(fx.home2, 'vault-home')]);
    // The directory is the first non-flag operand, not simply the first word.
    expect(bases('cd -P sub && ls')).toEqual([fx.project, fx.sub]);
    expect(bases('cd -- sub && ls')).toEqual([fx.project, fx.sub]);
  });

  it('follows a pushd that names a directory', () => {
    expect(bases(`pushd ${fx.linkToVault} && ls`)).toEqual([fx.project, fx.vault]);
    expect(bases('pushd sub && ls')).toEqual([fx.project, fx.sub]);
    expect(bases('pushd ~/vault-home && ls')).toEqual([fx.project, fx.homeVault]);
  });

  it('reports the base BEFORE each command, so a cd carries its own pre-cd base', () => {
    expect(bases('ls && cd sub && rg foo')).toEqual([fx.project, fx.project, fx.sub]);
    expect(bases('cd sub && cd .. && rg foo')).toEqual([fx.project, fx.sub, fx.project]);
  });

  it('expands a cd operand from the assignments it is handed', () => {
    const commands = parseCommand('cd $D && ls').commands;
    const assigned = new Map<string, ChainAssignment>([['D', { value: fx.vault, isDynamic: false }]]);
    const dynamic = new Map<string, ChainAssignment>([['D', { value: null, isDynamic: true }]]);
    // A dynamic assignment stays unresolved even when a value rides along.
    const dynamicWithValue = new Map<string, ChainAssignment>([
      ['D', { value: fx.vault, isDynamic: true }],
    ]);
    expect(cdChainBases(commands, fx.project, fx.env, assigned)).toEqual([fx.project, fx.vault]);
    expect(cdChainBases(commands, fx.project, fx.env, dynamic)).toEqual([fx.project, null]);
    expect(cdChainBases(commands, fx.project, fx.env, dynamicWithValue)).toEqual([fx.project, null]);
    expect(cdChainBases(commands, fx.project, fx.env, new Map())).toEqual([fx.project, null]);
    // Any variable name, and a relative value is joined onto the base.
    const named = parseCommand('cd $TARGET_DIR && ls').commands;
    const relative = new Map<string, ChainAssignment>([
      ['TARGET_DIR', { value: 'sub', isDynamic: false }],
    ]);
    expect(cdChainBases(named, fx.project, fx.env, relative)).toEqual([fx.project, fx.sub]);
  });

  it('uses only the assignments made before the cd', () => {
    // Assigned after the cd: the cd ran with D unset, so the base is unknown.
    expect(bases(`cd $D && D=${fx.vault} && ls`)).toEqual([fx.project, null]);
    // Reassigned after the cd: the cd used the earlier value.
    expect(bases(`D=${fx.vault} && cd $D && D=${fx.sub} && ls`)).toEqual([fx.project, fx.vault]);
    // Reassigned before the cd: the cd uses the later value.
    expect(bases(`D=${fx.sub} && D=${fx.vault} && cd $D && ls`)).toEqual([fx.project, fx.vault]);
  });
});

describe('write-scope fence: a later assignment cannot move an earlier write', () => {
  it('does not judge a write by a value assigned after it', () => {
    const breach = (cmd: string) => {
      const parsed = parseCommand(cmd);
      return writeScopeBreach(parsed.commands, [fx.project], fx.project, fx.env, parsed.chainAssignments);
    };
    expect(breach(`D=${fx.vault} && cd $D && D=${fx.project} && echo hi > out.txt`)).not.toBeNull();
    expect(breach(`echo hi > $D/out.txt && D=${fx.project}`)).not.toBeNull();
    expect(breach(`D=${fx.project} && echo hi > $D/out.txt`)).toBeNull();
  });

  it('judges a backslash-escaped redirect target as the path the shell writes', () => {
    // `\/x` is the absolute path /x, not a relative file named `\/x`.
    expect(breachOf(`echo hi > \\${fx.vault}/out.txt`, [fx.project])).not.toBeNull();
    expect(breachOf('echo hi > out\\.txt', [fx.project])).toBeNull();
  });
});

describe('write-scope fence: a directory-change command owns no write target', () => {
  it('never judges the redirect of cd, pushd or popd, while a real writer still breaches', () => {
    // An empty root list rejects every judged write, so a null breach proves
    // these commands' own redirects are never judged at all.
    expect(breachOf('cd /x > out.txt')).toBeNull();
    expect(breachOf('popd > log')).toBeNull();
    expect(breachOf('pushd /x > log')).toBeNull();
    // Same shape, a real writer: the fence does judge this one.
    expect(breachOf('echo hi > out.txt')).toContain('no usable write scope');
  });

  it('keeps the exemption when a root list is configured', () => {
    expect(breachOf('cd /x > out.txt', [fx.project])).toBeNull();
    expect(breachOf('popd > log', [fx.project])).toBeNull();
    expect(breachOf('pushd /x > log', [fx.project])).toBeNull();
    // The configured fence is live: a writer outside the root still breaches.
    expect(breachOf(`echo hi > ${join(fx.vault, 'out.txt')}`, [fx.project])).not.toBeNull();
  });
});
