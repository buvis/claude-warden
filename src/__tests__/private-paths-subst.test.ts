import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// os.homedir must NOT be the source of the home token: a home-relative `cd`
// is followed through the passed env.HOME.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pp-subst-os-home-should-not-be-used' };
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import {
  parsePrivatePaths,
  commandPrivateHit,
  privateHitKind,
  type PrivateHitKind,
  type PrivatePathsConfig,
} from '../private-paths';

// A command substitution must be judged from every directory the chain has
// passed up to the command that holds it: a cd may not run, so an earlier
// directory stays possible, while one reached only later is not.
//
// On-disk layout (all paths realpath'd):
//   base/home/{vault/secret.txt (the only root), other}
//   base/home2 (a second HOME that holds no root)
//   base/project (the session cwd: outside every root)
//   base/abs-outside/x.md (an absolute target outside every root)
interface Fixture {
  base: string;
  home: string;
  other: string;
  project: string;
  absOutside: string;
  env: NodeJS.ProcessEnv;
  env2: NodeJS.ProcessEnv;
  config: PrivatePathsConfig;
  commandOnly: PrivatePathsConfig;
}

function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pp-subst-')));
  const home = join(base, 'home');
  const home2 = join(base, 'home2');
  const vault = join(home, 'vault');
  const other = join(home, 'other');
  const project = join(base, 'project');
  const absOutside = join(base, 'abs-outside');
  for (const d of [vault, other, home2, project, absOutside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(vault, 'secret.txt'), 's');
  writeFileSync(join(absOutside, 'x.md'), 'x');
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const env2 = { HOME: home2 } as NodeJS.ProcessEnv;
  // The root is a FILE, so a `cd` into its directory is not a hit by itself.
  const { config } = parsePrivatePaths({ roots: ['~/vault/secret.txt'] }, env);
  const commandOnly = parsePrivatePaths({ roots: [], commands: [{ command: 'op' }] }, env).config;
  return { base, home, other, project, absOutside, env, env2, config, commandOnly };
}

let fx: Fixture;

const cds = (n: number) => Array.from({ length: n }, (_, i) => `cd d${i}`).join(' && ');

// Every row goes through both exports: the boolean must equal kind !== 'none'.
const expectKind = (
  kind: PrivateHitKind, cmds: string[], cwd = fx.project, env = fx.env, config = fx.config,
) => {
  for (const cmd of cmds) {
    const parsed = parseCommand(cmd);
    expect(privateHitKind(parsed, cwd, config, env), cmd.slice(-90)).toBe(kind);
    expect(commandPrivateHit(parsed, cwd, config, env), cmd.slice(-90)).toBe(kind !== 'none');
  }
};

describe('privatePaths: a substitution is judged from every directory passed before it', () => {
  beforeAll(() => {
    fx = buildFixture();
  });
  afterAll(() => {
    if (fx) rmSync(fx.base, { recursive: true, force: true });
  });

  it('asks for a private read in a substitution after a cd', () => {
    const reads = ['cd ~ && echo $(cat vault/secret.txt)', 'cd ~ && echo `cat vault/secret.txt`'];
    expectKind('touch', reads);
    expectKind('none', reads, fx.project, fx.env2);
    expectKind('none', [
      'cd sub && echo $(cat notes.txt)',
      'cd ~ && echo $(cat vault/secret.txt.bak)',
      'cd ~ && echo $(cat secret.txt)',
      'cd ~/vault && echo $(cat notes.txt)',
      'cd ~ && echo $()',
    ]);
    // The session cwd stays one of the directories: the cd may not run.
    expectKind('touch', ['cd sub && echo $(cat vault/secret.txt)'], fx.home);
    expectKind('touch', ['cd ~ && echo $(cat "vault/secret.txt)']);
  });

  it('keeps an earlier directory and ignores one reached only later', () => {
    expectKind('touch', [
      `cd ~/vault && cd ${fx.absOutside} && echo $(cat secret.txt)`,
      `cd ~ && cd ${fx.other} && cd ${fx.absOutside} && echo $(cat vault/secret.txt)`,
    ]);
    expectKind('none', [
      'echo $(cat secret.txt); cd ~/vault',
      'echo $(cat secret.txt); cd ~/vault; ls',
      'cd ~ && echo $(cat secret.txt) && cd vault',
      'echo $(cat secret.txt) && cd -',
    ]);
  });

  it('keeps a directory from the middle of the chain', () => {
    // Neither the start, the first cd target nor the current directory.
    expectKind('touch', [
      `cd sub && cd ~/vault && cd ${fx.absOutside} && echo $(cat secret.txt)`,
      `cd sub && cd - && cd ${fx.absOutside} && echo $(cat secret.txt)`,
    ]);
    expectKind('none', [`cd sub && cd ~/vault && cd ${fx.absOutside} && echo $(cat notes.txt)`]);
  });

  it('judges an assignment from the directories passed, the last one included', () => {
    expectKind('touch', [
      'cd ~; v=$(cat vault/secret.txt)',
      'cd sub; cd ~/vault; v=$(cat secret.txt)',
      `cd ~/vault; v=$(cat secret.txt); cd ${fx.absOutside}`,
      'cd -; v=$(cat secret.txt)',
    ]);
    expectKind('none', ['v=$(cat secret.txt); cd ~/vault', 'cd ~; v=$(cat secret.txt)']);
  });

  it('follows a trailing pushd or popd before an assignment', () => {
    expectKind('touch', ['pushd ~/vault; v=$(cat secret.txt)', 'popd; v=$(cat secret.txt)']);
    expectKind('none', ['pushd ~/vault; v=$(cat notes.txt)', 'v=$(cat secret.txt); popd']);
  });

  it('judges a substitution in a cd operand from the directories passed before that cd', () => {
    expectKind('touch', [
      'cd ~/vault && cd $(cat secret.txt)',
      'cd ~ && cd "$(cat vault/secret.txt)" && ls',
    ]);
    expectKind('none', ['cd $(cat notes.txt)', 'cd $(cat secret.txt) && cd ~/vault']);
  });

  it('fails closed for a relative read once an unknown directory was passed', () => {
    expectKind('touch', [
      'cd - && echo $(cat secret.txt)',
      'popd && echo $(cat notes.txt)',
      'cd $UNSET_VAR && echo $(echo $(cat secret.txt))',
      `cd - && cd ${fx.absOutside} && echo $(cat secret.txt)`,
    ]);
    expectKind('none', [`cd -; v=$(cat ${fx.absOutside}/x.md)`, 'cd - && echo $(git status)']);
    // Without roots there is nothing to fail closed for; command rules still fire.
    expectKind('none', ['cd - && echo $(cat secret.txt)'], fx.project, fx.env, fx.commandOnly);
    expectKind('touch', ['cd - && echo $(op read item)'], fx.project, fx.env, fx.commandOnly);
  });

  it('carries the passed directories into nested substitutions, never back out', () => {
    expectKind('touch', [
      'cd ~ && echo $(echo $(cat vault/secret.txt))',
      'cd ~ && echo $(echo $(echo $(cat vault/secret.txt)))',
      'cd ~ && echo $(cd vault && cat secret.txt)',
      `cd ~/vault && echo $(cd ${fx.absOutside} && echo $(cat secret.txt))`,
    ]);
    expectKind('none', [
      'cd ~ && echo $(echo $(echo $(cat secret.txt)))',
      'echo $(cd ~/vault) $(cat secret.txt)',
      'echo $(cd ~/vault) && cat secret.txt',
    ]);
  });

  it('gives each of several substitutions the directories of its own command', () => {
    expectKind('touch', [
      'echo $(cat notes.txt) && cd ~/vault && echo $(cat secret.txt)',
      'cd ~/vault && echo $(cat secret.txt) && echo $(cat notes.txt)',
      'cd ~/vault && echo $(cat a.txt) $(cat secret.txt) $(cat b.txt)',
    ]);
    expectKind('none', ['echo $(cat a.txt) $(cat secret.txt) && cd ~/vault && echo $(cat notes.txt)']);
  });

  // A redirect after a compound command, with the substitution reading `file`.
  const compounds = (join: string, file: string) => [
    `{ ls; } > "$(cat ${file})"`,
    `{ ls; } < "$(cat ${file})"`,
    `{ ls; } >> "$(cat ${file})"`,
    `{ ls; } <<< "$(cat ${file})"`,
    `(ls) > "$(cat ${file})"`,
    `for f in a b; do ls; done > "$(cat ${file})"`,
    `while read l; do ls; done <<< "$(cat ${file})"`,
  ].map(compound => `cd ~/vault ${join} ${compound}`);

  it.each(['&&', '||', ';'])('judges a compound redirect substitution after a cd joined by %s', (join) => {
    expectKind('touch', compounds(join, 'secret.txt'));
    expectKind('none', compounds(join, 'notes.txt'));
    expectKind('none', compounds(join, 'secret.txt.bak'));
    // The home directory comes from the passed env.
    expectKind('none', compounds(join, 'secret.txt'), fx.project, fx.env2);
  });

  it('judges a compound redirect substitution at the end of a longer chain', () => {
    expectKind('touch', [
      'cd ~/vault && ls || { ls; pwd; } > "$(cat secret.txt)"',
      `cd ~/vault && cd ${fx.absOutside} && { ls; } > "$(cat secret.txt)"`,
      'cd ~/vault && { ls; } < "$(cat notes.txt)" > "$(cat secret.txt)"',
      'cd - && { ls; } > "$(cat secret.txt)"',
    ]);
    expectKind('none', [
      '{ ls; } > "$(cat secret.txt)"; cd ~/vault',
      `cd ${fx.absOutside} && { ls; } > "$(cat secret.txt)"`,
      'cd ~/vault && { ls; } > "$()"',
    ]);
  });

  it('uses the position in the merged command list inside sh -c', () => {
    expectKind('touch', [
      "cd ~/vault && ls && sh -c 'echo $(cat secret.txt)'",
      "ls && sh -c 'cd ~ && echo $(cat vault/secret.txt)'",
    ]);
    expectKind('none', [
      "sh -c 'echo $(cat secret.txt)' && cd ~/vault",
      "ls && sh -c 'echo $(cat secret.txt); cd ~/vault'",
    ]);
  });

  it('judges a substitution in a probe body from the directories passed', () => {
    expectKind('touch', [
      "cd ~ && warden probe 5 sh -c 'echo $(cat vault/secret.txt)'",
      "warden probe 5 sh -c 'cd ~ && echo $(cat vault/secret.txt)'",
    ]);
    expectKind('none', [
      "cd ~ && warden probe 5 sh -c 'echo $(cat vault/notes.txt)'",
      "warden probe 5 sh -c 'echo $(cat secret.txt); cd ~/vault'",
    ]);
  });

  it('charges the shared budget for every directory a substitution is judged from', () => {
    // An assignment has no outer words, so only the substitutions are charged:
    // 300 reads fit the budget from one directory, not from 31.
    const reads = `v="${'$(cat x) '.repeat(300)}"`;
    expectKind('none', [reads, `cd d0; ${reads}`, `${cds(30)}; v="$(cat x)"`]);
    expectKind('limit', [`${cds(30)}; ${reads}`]);  });

  it('gives limit past 64 distinct directories', () => {
    expectKind('none', [
      `${cds(63)}; v=$(cat notes.txt)`,
      `echo $(cat notes.txt) && ${cds(64)}`,
      // Distinct directories count, not cd commands.
      `${'cd /; '.repeat(100)}v=$(cat notes.txt)`,
    ]);
    expectKind('limit', [`${cds(64)}; v=$(cat notes.txt)`, `${cds(64)} && echo $(cat notes.txt)`]);
  });
});
