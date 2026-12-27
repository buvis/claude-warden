import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// os.homedir must NOT be the source of the home token: a home-relative `cd`
// is followed through the passed env.HOME.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pp-cd-os-home-should-not-be-used' };
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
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
import { cdChainBases } from '../write-scope';

// A command chain that changes directory before reading must be judged from
// the directory in force at the read, not from the session cwd (R7/N1).
//
// On-disk layout (all paths realpath'd):
//   base/home/{bim (the only root), bimx (prefix near-miss), outside-sibling,
//              other, link-to-bim -> bim, vault/secret.txt (the fileRoot root)}
//   base/home2 (a second HOME that holds no root)
//   base/project (the session cwd: outside every root)
//   base/abs-outside/x.md (an absolute target outside every root)
interface Fixture {
  base: string;
  home: string;
  bim: string;
  other: string;
  project: string;
  absOutside: string;
  env: NodeJS.ProcessEnv;
  env2: NodeJS.ProcessEnv;
  config: PrivatePathsConfig;
  fileRoot: PrivatePathsConfig;
  commandOnly: PrivatePathsConfig;
  unconfigured: PrivatePathsConfig;
}

function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pp-cd-')));
  const home = join(base, 'home');
  const home2 = join(base, 'home2');
  const bim = join(home, 'bim');
  const other = join(home, 'other');
  const project = join(base, 'project');
  const absOutside = join(base, 'abs-outside');
  const dirs = [bim, join(home, 'bimx'), join(home, 'outside-sibling'), other, home2, project, absOutside];
  for (const d of [...dirs, join(home, 'vault')]) mkdirSync(d, { recursive: true });
  symlinkSync(bim, join(home, 'link-to-bim'));
  writeFileSync(join(home, 'vault', 'secret.txt'), 's');
  writeFileSync(join(bim, 'secret.md'), 's');
  writeFileSync(join(absOutside, 'x.md'), 'x');
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const env2 = { HOME: home2 } as NodeJS.ProcessEnv;
  // The root is written as a home token, so the config side of the expansion
  // is under test too.
  const { config } = parsePrivatePaths({ roots: ['$HOME/bim'] }, env);
  const commandOnly = parsePrivatePaths({ roots: [], commands: [{ command: 'op' }] }, env).config;
  const unconfigured = parsePrivatePaths(undefined, env).config;
  // A FILE root: a `cd` into its directory is not a hit by itself.
  const fileRoot = parsePrivatePaths({ roots: ['~/vault/secret.txt'] }, env).config;
  return {
    base, home, bim, other, project, absOutside, env, env2, config, fileRoot, commandOnly, unconfigured,
  };
}

let fx: Fixture;

const hit = (cmd: string, cwd = fx.project, env = fx.env, config = fx.config) =>
  commandPrivateHit(parseCommand(cmd), cwd, config, env);

describe('privatePaths: a cd inside the chain moves the base', () => {
  beforeAll(() => {
    fx = buildFixture();
  });
  afterAll(() => {
    if (fx) rmSync(fx.base, { recursive: true, force: true });
  });

  describe('a home-relative cd is followed', () => {
    it('asks for a recursive search after a cd to home in every home form', () => {
      for (const cmd of [
        'cd ~ && rg secret',
        'cd $HOME && rg secret',
        'cd ${HOME} && rg secret',
        'cd && rg x',
      ]) {
        expect(hit(cmd), cmd).toBe(true);
        // The same chain under a HOME that holds no root never asks, so the
        // passed env.HOME is what decides, not a fixed or an os home.
        expect(hit(cmd, fx.project, fx.env2), cmd).toBe(false);
      }
    });

    it('judges every command after the cd, not just the last one of the chain', () => {
      expect(hit('cd ~ && rg secret && echo done')).toBe(true);
      expect(hit('cd ~ && echo start && rg secret')).toBe(true);
      expect(hit('cd ~ && wc -l bim/secret.md && echo done')).toBe(true);
      // The pre-cd command is judged at the session cwd, which holds no root.
      expect(hit('rg secret && cd ~')).toBe(false);
    });

    it('asks for every recursive-search command after cd ~', () => {
      for (const cmd of [
        'cd ~ && rg secret',
        'cd ~ && grep -r foo',
        'cd ~ && ls -R',
        'cd ~ && fd',
        'cd ~ && find',
        'cd ~ && tree',
      ]) {
        expect(hit(cmd), cmd).toBe(true);
      }
      // Same shape, non-recursive command: home is only an ancestor of the
      // root, never a read of it.
      expect(hit('cd ~ && ls')).toBe(false);
      expect(hit('cd ~ && grep foo')).toBe(false);
    });

    it('resolves an explicit relative operand against the moved base', () => {
      expect(hit('cd ~ && wc -l bim/secret.md')).toBe(true);
      expect(hit('cd ~ && cat bim/secret.md')).toBe(true);
      expect(hit('cd ~/bim && wc -l secret.md')).toBe(true);
      // A sibling that is outside every root stays outside after the cd.
      expect(hit('cd ~ && wc -l bimx/secret.md')).toBe(false);
      expect(hit('cd ~ && wc -l outside-sibling/x.md')).toBe(false);
      // Without the cd the same operands sit under the session cwd.
      expect(hit('wc -l bim/secret.md')).toBe(false);
    });

    it('asks for a cd into the root and ignores one that lands outside every root', () => {
      expect(hit('cd ~/bim && rg x')).toBe(true);
      expect(hit(`cd ${fx.absOutside} && rg secret`)).toBe(false);
      expect(hit('cd ~/outside-sibling && rg x')).toBe(false);
      // Prefix near-miss: `bimx` is not `bim`.
      expect(hit('cd ~/bimx && rg x')).toBe(false);
    });

    it('follows a cd through a symlink and through a chain assignment', () => {
      // A symlinked cd target lands in the root by its real path.
      expect(hit('cd ~/link-to-bim && rg x')).toBe(true);
      expect(hit(`cd ${join(fx.home, 'link-to-bim')} && rg x`)).toBe(true);
      // A variable assigned earlier in the chain feeds the cd too.
      expect(hit(`D=${fx.bim} && cd $D && rg x`)).toBe(true);
      expect(hit(`D=${fx.absOutside} && cd $D && rg x`)).toBe(false);
      // An unassigned variable leaves the base unknown, so it fails closed.
      expect(hit('cd $D && rg x')).toBe(true);
    });

    it('asks when a relative cd climbs above the root', () => {
      // cwd is home/other, so `..` is home, the root's parent.
      expect(hit('cd .. && rg x', fx.other)).toBe(true);
      expect(hit('cd ../bimx && rg x', fx.other)).toBe(false);
      expect(hit('rg x', fx.other)).toBe(false);
    });

    it('asks after an untaken cd branch the parser flattens (accepted limitation)', () => {
      expect(hit('if false; then cd ~; fi; rg x')).toBe(true);
    });

    it('still judges from the earlier base when a cd away from the root may not run', () => {
      // cwd is home, above the root: if the cd never runs, rg searches home.
      for (const cmd of [
        `false && cd ${fx.absOutside}; rg secret`,
        `(cd ${fx.absOutside}); rg secret`,
        `if false; then cd ${fx.absOutside}; fi; rg secret`,
      ]) {
        expect(hit(cmd, fx.home), cmd).toBe(true);
      }
      // From a session cwd outside every root the same chains stay quiet.
      expect(hit(`false && cd ${fx.absOutside}; rg secret`)).toBe(false);
    });

    it('expands a cd variable with the value in force at the cd, not a later one', () => {
      // The cd enters the root; the reassignment after it must not move the base.
      expect(hit(`D=${fx.bim} && cd $D && D=${fx.absOutside} && cat secret.md`)).toBe(true);
      // A variable assigned only after the cd was not set when the cd ran.
      expect(hit(`cd $D && D=${fx.absOutside} && rg secret`, fx.home)).toBe(true);
    });
  });

  describe('an fd search root is classified by its decoded value', () => {
    it('asks when an inline or separate --search-path names an ancestor of the root', () => {
      expect(hit(`fd --search-path=${fx.home} secret`)).toBe(true);
      expect(hit(`fd --search-path ${fx.home} secret`)).toBe(true);
      expect(hit(`fd --base-directory=${fx.home} secret`)).toBe(true);
      expect(hit(`fd --search-path=${fx.absOutside} secret`)).toBe(false);
    });
  });

  describe('an unresolvable cd fails closed, but only where it must', () => {
    const unknown = ['cd -', 'cd $UNSET_VAR', 'popd', 'pushd'];

    it('asks for a recursive search under an unknown base', () => {
      for (const pre of unknown) {
        for (const cmd of ['rg x', 'fd', 'find', 'tree', 'grep -r foo', 'ls -R']) {
          expect(hit(`${pre} && ${cmd}`), `${pre} && ${cmd}`).toBe(true);
        }
      }
      // `rg` is recursive by name, so the unknown base decides before its
      // absolute outside operand is ever looked at.
      expect(hit(`cd - && rg secret ${fx.absOutside}`)).toBe(true);
    });

    it('treats a syntax check as a file read, even for a bare name', () => {
      expect(hit('cd - && bash -n script.sh')).toBe(true);
      expect(hit('sh -n ~/bim/script.sh')).toBe(true);
      expect(hit('bash -n script.sh')).toBe(false);
    });

    it('checks every input and directories that contain private files', () => {
      expect(hit('cd - && php -n -l app.php')).toBe(true);
      expect(hit('cd - && luac -p init.lua')).toBe(true);
      expect(hit('luac -p', fx.bim)).toBe(true);
      expect(hit('luac -p -l -l', fx.bim)).toBe(true);
      expect(hit('cd - && dash -o noexec a.sh')).toBe(true);
      expect(hit('shfmt --find .', fx.home)).toBe(true);
      expect(hit('shfmt -i 2 -ln bash ~/bim/check.sh')).toBe(true);
      expect(hit('gofmt .', fx.home)).toBe(true);
      expect(hit('php -n --syntax-check ~/bim/check.php')).toBe(true);
      expect(hit('shfmt -d a.sh ~/bim/check.sh')).toBe(true);
      expect(hit('gofmt -l .', fx.home)).toBe(true);
      expect(hit('shfmt -d ~')).toBe(true);
      expect(hit('shfmt -l ~/other')).toBe(false);
    });

    it('asks for a path-shaped relative operand under an unknown base', () => {
      expect(hit('cd - && wc -l notes/x.md')).toBe(true);
      expect(hit('popd && cat sub/dir/notes.md')).toBe(true);
      // A relative redirect target asks unconditionally, slash or not.
      expect(hit('cd - && echo hi > out.txt')).toBe(true);
      expect(hit('cd - && wc -l < notes/x.md')).toBe(true);
    });

    it('asks for a relative executable path under an unknown base', () => {
      expect(hit('cd - && ./bin/tool')).toBe(true);
      expect(hit('cd - && bin/tool --flag')).toBe(true);
      // Control: an absolute executable outside every root stays quiet.
      expect(hit(`cd - && ${join(fx.absOutside, 'tool')}`)).toBe(false);
    });

    it('does not ask for a bare word under an unknown base', () => {
      for (const cmd of ['cd - && echo hi', 'cd - && git status', 'popd && npm test']) {
        expect(hit(cmd), cmd).toBe(false);
      }
      // A slash-bearing URL is not a relative path.
      expect(hit('cd - && wc -l https://example.com/a/b')).toBe(false);
    });

    it('classifies an absolute or ~ operand against the roots, never the unknown cwd', () => {
      expect(hit(`cd - && wc -l ${join(fx.absOutside, 'x.md')}`)).toBe(false);
      expect(hit(`cd - && wc -l ${join(fx.bim, 'secret.md')}`)).toBe(true);
      expect(hit('cd - && wc -l ~/bim/secret.md')).toBe(true);
      expect(hit('cd - && wc -l ~/bimx/secret.md')).toBe(false);
      expect(hit(`cd - && echo hi > ${join(fx.absOutside, 'out.txt')}`)).toBe(false);
    });

    it('is a complete no-op when no root is configured', () => {
      for (const cmd of ['cd - && rg x', 'cd - && wc -l notes/x.md', 'cd ~ && rg secret']) {
        expect(hit(cmd, fx.project, fx.env, fx.commandOnly), cmd).toBe(false);
        expect(hit(cmd, fx.project, fx.env, fx.unconfigured), cmd).toBe(false);
      }
      // The command-rule config is live, not inert: its own rule still fires.
      expect(hit('op read item', fx.project, fx.env, fx.commandOnly)).toBe(true);
      // An unconfigured session short-circuits even on a parse error.
      expect(hit('wc -l "unterminated', fx.project, fx.env, fx.unconfigured)).toBe(false);
    });

    it('small_cd_chains_keep_their_decision', () => {
      // Below the MAX_BASES (64) bound nothing changes: a chain of 10
      // distinct cd commands still resolves on its own merits.
      const chain = Array.from({ length: 10 }, (_, i) => `cd sub${i}`).join(' && ');
      expect(hit(`${chain} && cat notes.txt`)).toBe(false);
      expect(hit(`${chain} && cd ${fx.bim} && cat secret.md`)).toBe(true);
    });

    it('pins the MAX_BASES boundary at exactly 64 distinct bases', () => {
      // 63 cds plus the trailing command visit 64 distinct bases in total -
      // at the bound, not past it - so the chain still resolves on its own
      // merits (outside every root).
      const atBound = Array.from({ length: 63 }, (_, i) => `cd sub${i}`).join(' && ');
      expect(hit(`${atBound} && cat notes.txt`)).toBe(false);
      // One more cd pushes the trailing command's base to the 65th distinct
      // value, past MAX_BASES: it fails closed even though the destination
      // is still outside every root. A `>=` loosened to `>`, or a MAX_BASES
      // raised past 64, would let this slip through unnoticed.
      const pastBound = Array.from({ length: 64 }, (_, i) => `cd sub${i}`).join(' && ');
      expect(hit(`${pastBound} && cat notes.txt`)).toBe(true);
    });

    it('never fails closed on base count alone when no root is configured', () => {
      // The bound guard is gated on config.roots.length > 0: a commands-only
      // config has no path roots to bound a cd chain against, so hundreds of
      // distinct cds must not manufacture a hit by themselves.
      const manyBases = Array.from({ length: 100 }, (_, i) => `cd sub${i}`).join(' && ');
      expect(hit(`${manyBases} && echo hi`, fx.project, fx.env, fx.commandOnly)).toBe(false);
      // The command-rule config is still live underneath the long chain.
      expect(hit(`${manyBases} && op read item`, fx.project, fx.env, fx.commandOnly)).toBe(true);
    });

    it('bare_name_after_unfollowable_cd_is_a_hit', () => {
      for (const pre of unknown) {
        expect(hit(`${pre} && cat secret.txt`), `${pre} && cat secret.txt`).toBe(true);
        expect(hit(`${pre} && head a.txt`), `${pre} && head a.txt`).toBe(true);
      }
      expect(hit('cd $X && cat a.txt')).toBe(true);
      // Flags only, no operand: nothing to count as a hit.
      expect(hit('cd $UNSET_VAR && cat -n')).toBe(false);
      // With a known base the real directory still decides, as before.
      expect(hit('cd sub && cat secret.txt', fx.home)).toBe(false);
      expect(hit(`cd ${fx.bim} && cat secret.md`)).toBe(true);
      // An absolute path under an unknown base still classifies against the
      // roots rather than being swept up by the new bare-name rule.
      expect(hit('cd - && cat /etc/hosts')).toBe(false);
    });

    it('bare_name_in_inline_flag_value_after_unfollowable_cd_is_a_hit', () => {
      expect(hit('cd - && base64 --input=secret.txt')).toBe(true);
      expect(hit('cd - && grep --file=secret.txt pattern')).toBe(true);
      expect(hit('cd - && sort --files0-from=secret')).toBe(true);
      // Any inline flag value counts, not just a filename-bearing one: the
      // scan cannot tell `--color=auto` apart from `--input=secret.txt`.
      expect(hit('cd - && ls --color=auto')).toBe(true);
    });

    it.each([
      'cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'wc', 'sort',
      'uniq', 'cut', 'grep', 'egrep', 'fgrep', 'awk', 'sed', 'jq', 'yq', 'diff',
      'cmp', 'file', 'stat', 'strings', 'xxd', 'od', 'hexdump', 'base64', 'cp',
      'mv', 'scp', 'source', '.', 'tar', 'unzip', 'zip', 'ls', 'open', 'tee',
    ])('every listed file-reading command is a hit after an unfollowable cd: %s', (name) => {
      expect(hit(`cd - && ${name} secret.txt`), name).toBe(true);
    });

    it('non_file_command_after_unfollowable_cd_stays_allowed', () => {
      expect(hit('cd $UNSET_VAR && git status')).toBe(false);
      expect(hit('cd $UNSET_VAR && echo hello')).toBe(false);
      expect(hit('cd $UNSET_VAR && npm test')).toBe(false);
    });

    it('fails closed when the command cannot be parsed', () => {
      expect(hit('wc -l "unterminated')).toBe(true);
      expect(hit('wc -l notes/x.md')).toBe(false);
      // A command-rule-only config is configured too, so it fails closed as
      // well: only a wholly unconfigured session short-circuits.
      expect(hit('op read "unterminated', fx.project, fx.env, fx.commandOnly)).toBe(true);
      expect(hit('wc -l "unterminated', fx.project, fx.env, fx.commandOnly)).toBe(true);
    });
  });

  describe('a chain whose start directory is unknown', () => {
    const bases = (cmd: string, cwd: string | null = null, env = fx.env) => {
      const parsed = parseCommand(cmd);
      return cdChainBases(parsed.commands, cwd, env, parsed.chainAssignments);
    };

    it('starts from an unknown directory', () => {
      expect(bases('cd /tmp && ls')).toEqual([null, realpathSync('/tmp')]);
      expect(bases(`cd ${fx.absOutside} && ls`)).toEqual([null, fx.absOutside]);
      expect(bases(`cd ${join(fx.home, 'link-to-bim')} && ls`)).toEqual([null, fx.bim]);
      // Without a cd the base stays unknown for every command, and a cd that is
      // only an argument of another command moves nothing.
      expect(bases('ls && rg foo && wc -l x')).toEqual([null, null, null]);
      expect(bases(`echo cd ${fx.absOutside} && ls`)).toEqual([null, null]);
      expect(cdChainBases([], null, fx.env, new Map())).toEqual([]);
      // Same chain, known start: the passed cwd is still what is reported.
      expect(bases(`cd ${fx.absOutside} && ls`, fx.project)).toEqual([fx.project, fx.absOutside]);
      expect(bases('ls', fx.other)).toEqual([fx.other]);
    });

    it('stays unknown after a cd that needs the start directory or cannot be followed', () => {
      for (const cmd of ['cd sub && ls', 'cd .. && ls', 'cd - && ls', 'cd $UNSET_VAR && ls']) {
        expect(bases(cmd), cmd).toEqual([null, null]);
      }
      // Once an absolute cd anchors the chain, a relative one is followed.
      expect(bases(`cd ${fx.home} && cd bim && ls`)).toEqual([null, fx.home, fx.bim]);
      expect(bases(`cd bim && cd ${fx.home} && ls`)).toEqual([null, null, fx.home]);
    });

    it('follows a home or variable cd from an unknown start', () => {
      for (const cmd of ['cd && ls', 'cd ~ && ls', 'cd $HOME && ls']) {
        expect(bases(cmd), cmd).toEqual([null, fx.home]);
        expect(bases(cmd, null, fx.env2), cmd).toEqual([null, fx.env2.HOME]);
      }
      expect(bases(`D=${fx.bim} && cd $D && ls`)).toEqual([null, fx.bim]);
      expect(bases(`D=${fx.other} && cd $D && ls`)).toEqual([null, fx.other]);
    });

    // None of these chains needs its start directory, so only the first entry
    // may differ between a known start and an unknown one. Every known-start
    // row is checked first.
    const expectSameTail = (rows: [string, (string | null)[]][], env = fx.env) => {
      for (const start of [fx.project, null]) {
        for (const [cmd, tail] of rows) {
          expect(bases(cmd, start, env), `${start}: ${cmd}`).toEqual([start, ...tail]);
        }
      }
    };

    it('drops the anchored base after a directory change it cannot follow', () => {
      expectSameTail([
        [`cd ${fx.home} && cd $UNSET_VAR && ls`, [fx.home, null]],
        [`cd ${fx.home} && cd - && ls`, [fx.home, null]],
        [`cd ${fx.home} && popd && ls`, [fx.home, null]],
        [`cd ${fx.home} && pushd && ls`, [fx.home, null]],
      ]);
    });

    it('follows a pushd that names a directory from an unknown start', () => {
      expectSameTail([
        [`pushd ${fx.absOutside} && ls`, [fx.absOutside]],
        [`pushd ${fx.home} && pushd bim && ls`, [fx.home, fx.bim]],
      ]);
    });

    it('uses the value in force at the cd from an unknown start', () => {
      expectSameTail([
        [`D=${fx.bim} && cd $D && D=${fx.other} && ls`, [fx.bim]],
        [`D=${fx.other} && D=${fx.bim} && cd $D && ls`, [fx.bim]],
        [`cd $D && D=${fx.bim} && ls`, [null]],
      ]);
    });

    it('takes the first non-flag operand of a cd from an unknown start', () => {
      expectSameTail([
        [`cd -P ${fx.absOutside} && ls`, [fx.absOutside]],
        [`cd -- ${fx.absOutside} && ls`, [fx.absOutside]],
      ]);
    });

    it('expands every home form from env.HOME from an unknown start', () => {
      expectSameTail([
        ['cd ~/bim && ls', [fx.bim]],
        ['cd $HOME/bim && ls', [fx.bim]],
        ['cd ${HOME} && ls', [fx.home]],
        ['cd ${HOME}/bim && ls', [fx.bim]],
      ]);
    });

    it('realpaths a symlinked env.HOME from an unknown start', () => {
      const linkedHome = { HOME: join(fx.home, 'link-to-bim') } as NodeJS.ProcessEnv;
      expectSameTail([
        ['cd && ls', [fx.bim]],
        ['cd ~ && ls', [fx.bim]],
        ['cd ${HOME} && ls', [fx.bim]],
      ], linkedHome);
    });

    it('stops following at maxDistinctBases from an unknown start', () => {
      const chain = `cd ${fx.home} && cd bim && cd ${fx.other} && ls`;
      const capped = (cmd: string, cwd: string | null, max: number) => {
        const parsed = parseCommand(cmd);
        return cdChainBases(parsed.commands, cwd, fx.env, parsed.chainAssignments, max);
      };
      // An unknown base counts toward the cap like any other base.
      expect(capped(`cd - && ${chain}`, fx.project, 3))
        .toEqual([fx.project, null, fx.home, fx.bim, fx.bim]);
      for (const start of [fx.project, null]) {
        // Past the cap the walk stops, so the last base it reached is repeated.
        expect(capped(chain, start, 2), `${start}`).toEqual([start, fx.home, fx.bim, fx.bim]);
        // One higher and the same chain is followed to its end.
        expect(capped(chain, start, 3), `${start}`).toEqual([start, fx.home, fx.bim, fx.other]);
      }
    });
  });

  describe('a substitution is judged from every directory passed before it', () => {
    const cds = (n: number) => Array.from({ length: n }, (_, i) => `cd d${i}`).join(' && ');
    const expectKind = (
      kind: PrivateHitKind, cmds: string[], cwd = fx.project, env = fx.env, config = fx.fileRoot,
    ) => {
      for (const cmd of cmds) {
        const parsed = parseCommand(cmd);
        expect(privateHitKind(parsed, cwd, config, env), cmd.slice(-90)).toBe(kind);
        expect(commandPrivateHit(parsed, cwd, config, env), cmd.slice(-90)).toBe(kind !== 'none');
      }
    };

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
      expectKind('none', ['echo $(cat secret.txt); cd ~/vault', 'echo $(cat secret.txt); cd ~/vault; ls']);
      expectKind('none', ['cd ~ && echo $(cat secret.txt) && cd vault', 'echo $(cat secret.txt) && cd -']);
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
        'cd ~ && echo $(cd vault && cat secret.txt)',
        `cd ~/vault && echo $(cd ${fx.absOutside} && echo $(cat secret.txt))`,
      ]);
      expectKind('none', ['echo $(cd ~/vault) $(cat secret.txt)', 'echo $(cd ~/vault) && cat secret.txt']);
    });

    it('gives each of several substitutions the directories of its own command', () => {
      expectKind('touch', [
        'echo $(cat notes.txt) && cd ~/vault && echo $(cat secret.txt)',
        'cd ~/vault && echo $(cat secret.txt) && echo $(cat notes.txt)',
        'cd ~/vault && echo $(cat a.txt) $(cat secret.txt) $(cat b.txt)',
      ]);
      expectKind('none', ['echo $(cat a.txt) $(cat secret.txt) && cd ~/vault && echo $(cat notes.txt)']);
    });

    it('uses the position in the merged command list inside sh -c', () => {
      expectKind('touch', [
        "cd ~/vault && ls && sh -c 'echo $(cat secret.txt)'",
        "ls && sh -c 'cd ~ && echo $(cat vault/secret.txt)'",
      ]);
      expectKind('none', ["sh -c 'echo $(cat secret.txt)'; cd ~/vault", "ls; sh -c 'echo $(cat secret.txt); cd ~/vault'"]);
    });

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

  describe('privateHitKind shares one work budget across the whole call', () => {
    const SLOW = 120_000;
    const list = (n: number, make: (i: number) => string, sep = ' ') =>
      Array.from({ length: n }, (_, i) => make(i)).join(sep);
    const names = (n: number) => list(n, i => `n${i}`);
    const deep = (parts: number, first = 'p') => first + '/p'.repeat(parts - 1);
    const cds = (n: number) => list(n, i => `cd d${i}`, ' && ');
    const nested = (n: number) => `echo ${'$(echo '.repeat(n)}x${')'.repeat(n)}`;
    const probe = (body: string) => `warden probe 5 sh -c "${body}"`;

    // Every row goes through both exports: the boolean must equal kind !== 'none'.
    const expectKind = (
      cmd: string, kind: PrivateHitKind, cwd = fx.project, env = fx.env, config = fx.config,
    ) => {
      const label = `${cmd.slice(0, 80)} (${cmd.length} chars)`;
      const parsed = parseCommand(cmd);
      expect(commandPrivateHit(parsed, cwd, config, env), label).toBe(kind !== 'none');
      expect(privateHitKind(parsed, cwd, config, env), label).toBe(kind);
    };
    const expectCommandOnly = (cmd: string, kind: PrivateHitKind) =>
      expectKind(cmd, kind, fx.project, fx.env, fx.commandOnly);

    // The budget-busting commands A to D, by the shape that made each one slow.
    const slowCommands: [string, () => string][] = [
      ['63 cd and 60 cat of 60 names', () => `${cds(63)} && ${list(60, () => `cat ${names(60)}`, ' && ')}`],
      ['63 cd and 4000 input redirects', () => `${cds(63)} && cat ${list(4000, i => `< n${i}`)}`],
      ['63 cd and a probe body of 4000 names', () => `${cds(63)} && ${probe(`cat ${names(4000)}`)}`],
      ['one path of 50000 parts', () => `cat ${deep(50_000)}`],
      ['63 cd and 4000 write redirects', () => `${cds(63)} && echo hi ${list(4000, i => `> n${i}`)}`],
      ['63 cd and 4000 inline flag values', () => `${cds(63)} && cat ${list(4000, i => `--f=n${i}`)}`],
    ];

    it('tells a private read from an outside one by cwd, env and config', () => {
      expectKind('cat ~/bim/secret.md', 'touch');
      expectKind('cat ~/bim/secret.md', 'none', fx.project, fx.env2);
      expectKind('cat ~/bimx/secret.md', 'none');
      expectKind('cat secret.md', 'touch', fx.bim);
      expectKind('cat secret.md', 'none');
      expectKind('', 'none');
      expectCommandOnly('op read item', 'touch');
      expectCommandOnly('opx read item', 'none');
    });

    it('reports a parse error as touch unless nothing is configured', () => {
      expectKind('wc -l "unterminated', 'touch');
      expectCommandOnly('wc -l "unterminated', 'touch');
      expectKind('wc -l "unterminated', 'none', fx.project, fx.env, fx.unconfigured);
    });

    it('allows git add with 4097 names outside every root', () => {
      expectKind(`git add ${names(4097)}`, 'none');
      // Same shape with one private name, in last place.
      expectKind(`git add ${names(4096)} ~/bim/secret.md`, 'touch');
    }, SLOW);

    it('allows 40000 commands that name no path', () => {
      expectKind(list(40_000, () => 'ls', '; '), 'none');
    }, SLOW);

    it.each(slowCommands)('gives limit in time for %s', (_name, build) => {
      const parsed = parseCommand(build());
      const start = performance.now();
      const isHit = commandPrivateHit(parsed, fx.project, fx.config, fx.env);
      const elapsed = performance.now() - start;
      expect(isHit).toBe(true);
      expect(elapsed).toBeLessThan(2000);
      expect(privateHitKind(parsed, fx.project, fx.config, fx.env)).toBe('limit');
    }, SLOW);

    it('charges the parts of a path, not only the number of paths', () => {
      expectKind(`${cds(63)} && cat ${list(60, i => deep(300, `q${i}`))}`, 'limit');
      expectKind(`cat ${list(2, i => deep(300, `q${i}`))}`, 'none');
    }, SLOW);

    it('limits the parts of one path and the summed parts of the cd targets', () => {
      expectKind(`cat ${deep(1000)}`, 'none');
      expectKind(`cat ${deep(1025)}`, 'limit');
      const deepCds = (n: number) => list(n, i => `cd ${deep(50, `d${i}`)}`, ' && ');
      expectKind(`${deepCds(10)} && echo hi`, 'none');
      expectKind(`${deepCds(63)} && echo hi`, 'limit');
    }, SLOW);

    it('limits the length of a cd target and the number of cd directories', () => {
      const long = (parts: number) => list(parts, () => 'x'.repeat(250), '/');
      expectKind(`cd ${long(15)} && echo hi`, 'none');
      expectKind(`cd ${long(17)} && echo hi`, 'limit');
      expectKind(`${cds(63)} && cat notes.txt`, 'none');
      expectKind(`${cds(64)} && cat notes.txt`, 'limit');
    });

    it('shares the budget with substitutions and probe bodies', () => {
      // Each body stays inside the budget alone; ten of them do not.
      const body = `cat ${names(2000)}`;
      expectKind(`echo $(${body})`, 'none');
      expectKind(`echo ${list(10, () => `$(${body})`)}`, 'limit');
      expectKind(probe(body), 'none');
      expectKind(list(10, () => probe(body), ' && '), 'limit');
    }, SLOW);

    it('sums plain commands, substitutions and probe bodies into one budget', () => {
      // 4 + 3 + 3 bodies: no group passes the budget alone, only their sum does.
      const body = `cat ${names(2000)}`;
      const plain = list(4, () => body, ' && ');
      const substituted = `echo ${list(3, () => `$(${body})`)}`;
      const probed = list(3, () => probe(body), ' && ');
      expectKind(`${plain} && ${substituted} && ${probed}`, 'limit');
    }, SLOW);

    it('keeps the budget across nesting levels and sets no depth limit with roots', () => {
      const body = `cat ${names(2000)}`;
      for (const inner of [body, probe(body)]) {
        expectKind(`echo $(echo $(${inner}))`, 'none');
        expectKind(`echo ${list(10, () => `$(echo $(${inner}))`)}`, 'limit');
      }
      expectKind(nested(17), 'none');
    }, SLOW);

    it('limits the parts of a path in a flag value, a write redirect and a command name', () => {
      for (const pre of ['cat --file=', 'echo hi > ', './']) {
        expectKind(`${pre}${deep(1000)}`, 'none');
        expectKind(`${pre}${deep(1025)}`, 'limit');
      }
    });

    it('limits the target length of every directory change form', () => {
      const long = (parts: number) => list(parts, () => 'x'.repeat(250), '/');
      for (const pre of ['cd -P', 'cd --', 'pushd']) {
        expectKind(`${pre} ${long(15)} && echo hi`, 'none');
        expectKind(`${pre} ${long(17)} && echo hi`, 'limit');
      }
    });

    it('gives touch for a probe body after any unknown directory without roots', () => {
      for (const pre of ['cd -', 'popd', 'cd $UNSET_VAR', 'cd - && echo hi', 'cd `x` && echo hi']) {
        expectCommandOnly(`${pre} && ${probe('ls')}`, 'touch');
      }
      expectCommandOnly(`cd sub && echo hi && ${probe('ls')}`, 'none');
    });

    it('gives touch only when the private read comes before the budget ends', () => {
      const flood = `cat ${names(20_000)}`;
      expectKind(`cat ~/bim/secret.md && ${flood}`, 'touch');
      expectKind(`cat ~/bimx/secret.md && ${flood}`, 'limit');
      expectKind(`${flood} && cat ~/bim/secret.md`, 'limit');
    }, SLOW);

    it('charges nothing when only command rules are configured', () => {
      expectCommandOnly(`${cds(100)} && echo hi`, 'none');
      expectCommandOnly(`cat ${names(20_000)}`, 'none');
      expectCommandOnly(`cat ${deep(2000)}`, 'none');
      expectCommandOnly(`${cds(100)} && op read item`, 'touch');
    }, SLOW);

    it('still limits nested substitutions and unknown probe bodies without roots', () => {
      expectCommandOnly(nested(16), 'none');
      expectCommandOnly(nested(17), 'limit');
      expectCommandOnly('cd `x` && warden probe 5 sh -c "ls"', 'touch');
      expectCommandOnly('cd sub && warden probe 5 sh -c "ls"', 'none');
    });

    describe('answers within 2000 ms', () => {
      const manyRoots = () => {
        const roots = Array.from({ length: 15_000 }, (_, i) => join(fx.home, `root${i}`));
        const { config } = parsePrivatePaths({ roots }, fx.env);
        expect(config.roots.length).toBeGreaterThanOrEqual(15_000);
        return config;
      };
      const fdMany = () => `fd -C ${fx.absOutside} x ${list(15_000, i => `r${i}`)}`;
      const longCd = (i: number) => `cd ${list(16, () => `${i % 10}`.repeat(250), '/')}`;
      const rooted = () => fx.config;
      const commandOnly = () => fx.commandOnly;

      // The private read after the load: the row may stop at a limit or reach
      // the read, but an implementation that skips the load as 'none' fails.
      const read = 'cat ~/bim/secret.md';
      const readRoot = 'cat ~/root7/secret.md';

      const rows: [string, () => string, () => PrivatePathsConfig, PrivateHitKind | 'not none'][] = [
        ['a 901 KB path of many parts', () => `cat ${deep(450_500)}`, rooted, 'limit'],
        ['a 901 KB path of one part', () => `cat ${'x'.repeat(901_000)} && ${read}`, rooted, 'not none'],
        ['cd $a with a value past the cd limit',
          () => `a=${'x'.repeat(100_000)} && ${list(3000, () => 'cd $a', ' && ')}`, rooted, 'limit'],
        ['cd $a with a long value under the cd limit',
          () => `a=/${'x'.repeat(4000)} && ${list(3000, () => 'cd $a', ' && ')} && ${read}`, rooted, 'not none'],
        ['5000 relative command names', () => `${list(5000, i => `./x${i}`, '; ')}; ${read}`, rooted, 'not none'],
        ['40000 ls before a private read', () => `${list(40_000, () => 'ls', '; ')}; ${read}`, rooted, 'not none'],
        ['fd -C with 15000 private roots',
          () => `fd -C ${fx.absOutside} x && ${readRoot}`, manyRoots, 'not none'],
        ['a probed fd -C with 15000 private roots',
          () => probe(`fd -C ${fx.absOutside} x && ${readRoot}`), manyRoots, 'not none'],
        ['a private read among 15000 roots', () => readRoot, manyRoots, 'not none'],
        ['a probed private read among 15000 roots', () => probe(readRoot), manyRoots, 'not none'],
        ['an outside read among 15000 roots', () => 'cat ~/root7x/secret.md', manyRoots, 'none'],
        ['4000 names among 15000 roots', () => `cat ${names(4000)} && ${readRoot}`, manyRoots, 'not none'],
        ['fd -C with 15000 search roots', () => `${fdMany()} && ${read}`, rooted, 'not none'],
        ['a probed fd -C with 15000 search roots',
          () => probe(`${fdMany()} && ${read}`), rooted, 'not none'],
        ['63 long cds', () => `${list(63, longCd, ' && ')} && ${read}`, rooted, 'not none'],
        ['a 1000-part cd with 250 substitutions',
          () => `cd ${deep(1000)} && echo ${list(250, () => '$(cat x)')} && ${read}`, rooted, 'not none'],
        ['60 cds and 5000 substitutions',
          () => `${cds(60)} && echo ${list(5000, () => '$(cat x)')} && ${read}`, rooted, 'not none'],
        ['5000 pairs of a cd and a substitution',
          () => `${list(5000, () => `cd ${fx.absOutside} && echo $(cat x)`, '; ')}; ${read}`, rooted, 'not none'],
        ['110000 assignments',
          () => `${list(110_000, i => `v${i}=1`, ' && ')} && ${read}`, rooted, 'not none'],
        ['3000 cd without roots', () => list(3000, () => 'cd a', ' && '), commandOnly, 'none'],
        ['200 nested substitutions without roots', () => nested(200), commandOnly, 'limit'],
      ];

      it.each(rows)('%s', (_name, build, configOf, kind) => {
        const config = configOf();
        const parsed = parseCommand(build());
        expect(parsed.parseError).toBe(false);
        const start = performance.now();
        const actual = privateHitKind(parsed, fx.project, config, fx.env);
        expect(performance.now() - start).toBeLessThan(2000);
        if (kind === 'not none') expect(['touch', 'limit']).toContain(actual);
        else expect(actual).toBe(kind);
      }, SLOW);
    });
  });
});
