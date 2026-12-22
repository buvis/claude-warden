import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';

// os.homedir must NOT be the expansion source: parsePrivatePaths takes env.HOME.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pp-os-home-should-not-be-used' };
});

import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join, relative } from 'path';
import { makeCommand } from '../args';
import { parseCommand } from '../parser';
import {
  parsePrivatePaths,
  classifyPath,
  toolPrivateHit,
  commandPrivateHit,
  privateDecision,
  RECURSIVE_COMMANDS,
  type PrivatePathsConfig,
} from '../private-paths';
import type { ParsedCommand, ParseResult } from '../types';

// The parsePrivatePaths config-parsing tests live in
// private-paths-parse.test.ts; this file covers matching and classification.

// Shared on-disk layout for the matching tests (all paths realpath'd):
//   base/home/{private (root A), private2 (sibling), public, link-in -> private, link-pub -> public}
//   base/home2 (a second HOME), base/vault (root B, outside home)
//   base/root-link -> base/real-root (root C, configured through the symlink)
//   base/root-link2 -> base/elsewhere/real-root2 (root D: real target under a different parent)
interface Fixture {
  base: string;
  home: string;
  home2: string;
  privA: string;
  privB: string;
  sibling: string;
  pub: string;
  realRoot: string;
  rootLink: string;
  elsewhere: string;
  realRoot2: string;
  rootLink2: string;
  linkIn: string;
  linkPub: string;
  env: NodeJS.ProcessEnv;
  env2: NodeJS.ProcessEnv;
  config: PrivatePathsConfig;
}

function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pp-match-')));
  const home = join(base, 'home');
  const home2 = join(base, 'home2');
  const privA = join(home, 'private');
  const sibling = join(home, 'private2');
  const pub = join(home, 'public');
  const privB = join(base, 'vault');
  const realRoot = join(base, 'real-root');
  const rootLink = join(base, 'root-link');
  const elsewhere = join(base, 'elsewhere');
  const realRoot2 = join(elsewhere, 'real-root2');
  const rootLink2 = join(base, 'root-link2');
  const linkIn = join(home, 'link-in');
  const linkPub = join(home, 'link-pub');
  for (const d of [privA, sibling, pub, home2, privB, realRoot, realRoot2]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(privA, 'secret.txt'), 's');
  writeFileSync(join(sibling, 'x.txt'), 'x');
  writeFileSync(join(pub, 'notes.txt'), 'n');
  writeFileSync(join(privB, 'key.txt'), 'k');
  symlinkSync(realRoot, rootLink);
  symlinkSync(realRoot2, rootLink2);
  symlinkSync(privA, linkIn);
  symlinkSync(pub, linkPub);
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const env2 = { HOME: home2 } as NodeJS.ProcessEnv;
  const { config } = parsePrivatePaths({ roots: [privA, privB, rootLink, rootLink2] }, env);
  return {
    base, home, home2, privA, privB, sibling, pub, realRoot, rootLink,
    elsewhere, realRoot2, rootLink2, linkIn, linkPub, env, env2, config,
  };
}

let fx: Fixture;

const cls = (p: string, cwd = fx.pub, env = fx.env) => classifyPath(p, cwd, fx.config, env);

const tool = (
  name: string,
  input: Record<string, unknown>,
  cwd = fx.pub,
  env = fx.env,
  config = fx.config,
) => toolPrivateHit(name, input, cwd, config, env);

const bash = (cmd: string, cwd = fx.pub, env = fx.env, config = fx.config) =>
  commandPrivateHit(parseCommand(cmd), cwd, config, env);

function result(
  commands: ParsedCommand[],
  subshellCommands: string[] = [],
  parseError = false,
): ParseResult {
  return {
    commands,
    hasSubshell: subshellCommands.length > 0,
    subshellCommands,
    parseError,
    chainAssignments: new Map(),
  };
}

const hitParsed = (parsed: ParseResult, cwd = fx.pub) =>
  commandPrivateHit(parsed, cwd, fx.config, fx.env);

function gitConfig(): PrivatePathsConfig {
  return parsePrivatePaths(
    {
      roots: [fx.privA, fx.privB],
      commands: [
        { command: 'git', allowSubcommands: ['status', 'log'], valueFlags: ['-C', '--git-dir'] },
        { command: 'op' },
      ],
    },
    fx.env,
  ).config;
}

describe('privatePaths: matching', () => {
  beforeAll(() => {
    fx = buildFixture();
  });
  afterAll(() => {
    if (fx) rmSync(fx.base, { recursive: true, force: true });
  });

  describe('classifyPath and file tools', () => {
    it('flags a read inside a private root', () => {
      expect(cls(join(fx.privA, 'secret.txt'))).toBe('inside');
      expect(cls(join(fx.privB, 'key.txt'))).toBe('inside');
      expect(cls(fx.privA)).toBe('inside');
      expect(cls(join(fx.pub, 'notes.txt'))).toBe('outside');
      expect(cls(fx.home)).toBe('above');
      expect(cls(fx.base)).toBe('above');
      for (const name of ['Read', 'Edit', 'Write', 'MultiEdit']) {
        expect(tool(name, { file_path: join(fx.privA, 'secret.txt') }), name).toBe(true);
        expect(tool(name, { file_path: join(fx.privB, 'key.txt') }), name).toBe(true);
        expect(tool(name, { file_path: join(fx.pub, 'notes.txt') }), name).toBe(false);
        // File tools hit only 'inside': an ancestor of a root is not a read of it.
        expect(tool(name, { file_path: fx.home }), name).toBe(false);
      }
      expect(tool('NotebookEdit', { notebook_path: join(fx.privB, 'n.ipynb') })).toBe(true);
      expect(tool('NotebookEdit', { notebook_path: join(fx.pub, 'n.ipynb') })).toBe(false);
      for (const name of ['Bash', 'Reader', 'read', 'WebFetch']) {
        expect(tool(name, { file_path: join(fx.privA, 'secret.txt') }), name).toBe(false);
      }
      // No roots configured: the no-op fast path.
      const empty = parsePrivatePaths(undefined, fx.env).config;
      expect(tool('Read', { file_path: join(fx.privA, 'secret.txt') }, fx.pub, fx.env, empty)).toBe(false);
      expect(tool('Grep', { pattern: 'x' }, fx.home, fx.env, empty)).toBe(false);
      expect(classifyPath(join(fx.privA, 'secret.txt'), fx.pub, empty, fx.env)).toBe('outside');
    });

    it('flags a relative path resolved against cwd', () => {
      expect(cls('secret.txt', fx.privA)).toBe('inside');
      expect(cls('secret.txt', fx.pub)).toBe('outside');
      expect(cls('../private/secret.txt', fx.pub)).toBe('inside');
      expect(cls('../private2/x.txt', fx.pub)).toBe('outside');
      expect(cls('..', fx.pub)).toBe('above');
      expect(cls('.', fx.privB)).toBe('inside');
      expect(tool('Read', { file_path: 'secret.txt' }, fx.privA)).toBe(true);
      expect(tool('Read', { file_path: 'secret.txt' }, fx.pub)).toBe(false);
      expect(bash('cat secret.txt', fx.privA)).toBe(true);
      expect(bash('cat secret.txt', fx.pub)).toBe(false);
      // The per-command base now comes from cdChainBases, never from the
      // parser's own effectiveCwd - see private-paths-cd.test.ts for the
      // chain-tracking table that replaced this override.
    });

    it('flags tilde and HOME forms', () => {
      expect(cls('~/private/secret.txt', fx.pub, fx.env)).toBe('inside');
      expect(cls('~/private/secret.txt', fx.pub, fx.env2)).toBe('outside');
      expect(cls('~', fx.pub, fx.env)).toBe('above');
      expect(cls('~', fx.pub, fx.env2)).toBe('outside');
      expect(cls('~/public', fx.pub, fx.env)).toBe('outside');
      // ~user cannot be resolved: fail closed as inside, wherever HOME points.
      expect(cls('~other/x', fx.pub, fx.env)).toBe('inside');
      expect(cls('~other', fx.pub, fx.env2)).toBe('inside');
      expect(tool('Read', { file_path: '~/private/secret.txt' }, fx.pub, fx.env)).toBe(true);
      expect(tool('Read', { file_path: '~/private/secret.txt' }, fx.pub, fx.env2)).toBe(false);
      expect(bash('cat ~/private/secret.txt', fx.pub, fx.env)).toBe(true);
      expect(bash('cat ~/private/secret.txt', fx.pub, fx.env2)).toBe(false);
      for (const form of ['$HOME/private/secret.txt', '${HOME}/private/secret.txt']) {
        expect(cls(form, fx.pub, fx.env), form).toBe('inside');
        expect(cls(form, fx.pub, fx.env2), form).toBe('outside');
        expect(tool('Read', { file_path: form }, fx.pub, fx.env), form).toBe(true);
        expect(tool('Read', { file_path: form }, fx.pub, fx.env2), form).toBe(false);
        expect(tool('mcp__fs__read', { path: form }, fx.pub, fx.env), form).toBe(true);
        expect(tool('mcp__fs__read', { path: form }, fx.pub, fx.env2), form).toBe(false);
      }
      // The parser keeps $HOME/... as a literal argument; the check expands it.
      expect(bash('cat $HOME/private/secret.txt', fx.pub, fx.env)).toBe(true);
      expect(bash('cat $HOME/private/secret.txt', fx.pub, fx.env2)).toBe(false);
    });

    it('flags a symlink into a private root', () => {
      expect(cls(join(fx.linkIn, 'secret.txt'))).toBe('inside');
      expect(cls(fx.linkIn)).toBe('inside');
      expect(cls(join(fx.linkPub, 'notes.txt'))).toBe('outside');
      // A root configured through a symlink matches both its link and its real form.
      expect(cls(join(fx.rootLink, 'x.txt'))).toBe('inside');
      expect(cls(join(fx.realRoot, 'x.txt'))).toBe('inside');
      expect(cls(join(fx.base, 'real-root-2', 'x.txt'))).toBe('outside');
      expect(cls(join(fx.base, 'root-link-2', 'x.txt'))).toBe('outside');
      // The real target's parent differs from the link's parent: 'above' must use the real form.
      expect(cls(join(fx.realRoot2, 'x.txt'))).toBe('inside');
      expect(cls(fx.elsewhere)).toBe('above');
      expect(tool('Read', { file_path: join(fx.linkIn, 'secret.txt') })).toBe(true);
      expect(tool('Read', { file_path: join(fx.linkPub, 'notes.txt') })).toBe(false);
      expect(bash('cat link-in/secret.txt', fx.home)).toBe(true);
      expect(bash('cat link-pub/notes.txt', fx.home)).toBe(false);
    });

    it('resolves a `..` that follows a symlink against the real filesystem', () => {
      // root-link2 is a symlink whose real target (real-root2) has a
      // different parent (elsewhere) than the link's own lexical parent
      // (base). Collapsing `..` lexically before resolving the symlink
      // would land on the non-existent base/real-root2 and miss the root.
      // Built by string concatenation, not `join()`/`resolve()` - both
      // would collapse the `..` before classifyPath ever saw it.
      expect(cls(`${fx.rootLink2}/../real-root2`)).toBe('inside');
    });

    it('preserves a missing leaf reached through a symlinked dir with no `..` involved', () => {
      // No `..` to lexically mis-collapse here: rootLink2's real target
      // (real-root2) has a different parent (elsewhere) than rootLink2's
      // own lexical parent (base), but the missing leaf is direct, so the
      // pre-fix `realpathFollow(abs)` fallback already agrees with the
      // kernel-correct answer. This pins that this item stays correct.
      expect(cls(join(fx.rootLink2, 'newfile.md'))).toBe('inside');
    });

    it('resolves a `..` after a symlink component to a missing leaf against the real filesystem', () => {
      // Same differing-parent symlink as above (rootLink2 -> elsewhere/real-root2),
      // but now with a `..` after the symlink AND a missing leaf, so the
      // native realpath fast path throws (ENOENT on the leaf) and the catch
      // branch's fallback runs. Pre-fix, that fallback lexically collapsed
      // `..` against the literal path (base/root-link2/.. -> base) before
      // any symlink resolution, landing on base/real-root2/missing.md -
      // nothing to do with the real root - and this misclassified as
      // 'outside'. Built by string concatenation, not `join()`/`resolve()`,
      // so the `..` survives into classifyPath uncollapsed.
      expect(cls(`${fx.rootLink2}/../real-root2/missing.md`)).toBe('inside');
    });

    it('flags a missing leaf under a private root', () => {
      expect(cls(join(fx.privA, 'no', 'such', 'file'))).toBe('inside');
      expect(cls(join(fx.linkIn, 'gone', 'leaf'))).toBe('inside');
      expect(cls(join(fx.realRoot, 'new.txt'))).toBe('inside');
      expect(cls(join(fx.pub, 'gone', 'leaf'))).toBe('outside');
      expect(cls(join(fx.linkPub, 'gone', 'leaf'))).toBe('outside');
      expect(tool('Write', { file_path: join(fx.privB, 'new', 'deep.txt') })).toBe(true);
      expect(tool('Write', { file_path: join(fx.pub, 'new', 'deep.txt') })).toBe(false);
      expect(bash(`touch ${join(fx.linkIn, 'gone.txt')}`)).toBe(true);
      expect(bash(`touch ${join(fx.linkPub, 'gone.txt')}`)).toBe(false);
    });

    it('ignores a sibling with a shared prefix', () => {
      expect(cls(join(fx.sibling, 'x.txt'))).toBe('outside');
      expect(cls(fx.sibling)).toBe('outside');
      expect(cls(`${fx.privA}x`)).toBe('outside');
      expect(cls(`${fx.privB}-old/key.txt`)).toBe('outside');
      // A string prefix of a root is not its ancestor, so not 'above' either.
      expect(cls(join(fx.home, 'priv'))).toBe('outside');
      expect(cls(join(fx.base, 'vau'))).toBe('outside');
      expect(cls(fx.privA)).toBe('inside');
      expect(tool('Read', { file_path: join(fx.sibling, 'x.txt') })).toBe(false);
      expect(tool('Grep', { pattern: 'x', path: fx.sibling })).toBe(false);
      expect(bash(`cat ${join(fx.sibling, 'x.txt')}`)).toBe(false);
      expect(bash(`cat ${join(fx.sibling, 'x.txt')} ${join(fx.privA, 'secret.txt')}`)).toBe(true);
    });
  });

  describe('toolPrivateHit search and MCP tools', () => {
    it('flags Grep without path from an ancestor cwd', () => {
      for (const name of ['Grep', 'Glob']) {
        expect(tool(name, { pattern: 'x' }, fx.home), name).toBe(true);
        expect(tool(name, { pattern: 'x' }, fx.base), name).toBe(true);
        expect(tool(name, { pattern: 'x' }, fx.privB), name).toBe(true);
        expect(tool(name, { pattern: 'x' }, fx.pub), name).toBe(false);
        expect(tool(name, { pattern: 'x' }, fx.home2), name).toBe(false);
        expect(tool(name, { pattern: 'x', path: fx.home }, fx.pub), name).toBe(true);
        // Ancestor of a root's real target only (not of its configured symlink).
        expect(tool(name, { pattern: 'x' }, fx.elsewhere), name).toBe(true);
      }
    });

    it('ignores Grep scoped to an unrelated directory', () => {
      for (const name of ['Grep', 'Glob']) {
        expect(tool(name, { pattern: 'x', path: fx.pub }, fx.home), name).toBe(false);
        expect(tool(name, { pattern: 'x', path: 'public' }, fx.home), name).toBe(false);
        expect(tool(name, { pattern: 'x', path: fx.sibling }, fx.home), name).toBe(false);
        expect(tool(name, { pattern: 'x', path: 'private' }, fx.home), name).toBe(true);
        expect(tool(name, { pattern: 'x', path: fx.privB }, fx.pub), name).toBe(true);
      }
    });

    it('flags a Glob absolute pattern into a root', () => {
      const g = (pattern: string, env = fx.env) =>
        tool('Glob', { pattern, path: fx.pub }, fx.pub, env);
      expect(g(`${fx.privA}/**/*.md`)).toBe(true);
      expect(g(`${fx.privB}/key?.txt`)).toBe(true);
      expect(g(`${fx.privB}/[ab].txt`)).toBe(true);
      expect(g(`${fx.privB}/{a,b}.txt`)).toBe(true);
      expect(g(`${fx.home}/**/secret.txt`)).toBe(true);
      // The literal `{` in the `${HOME}` token itself must not be mistaken
      // for a brace-glob start before the token is expanded.
      expect(g('${HOME}/private/{a,b}.txt')).toBe(true);
      expect(g('${HOME}/private/{a,b}.txt', fx.env2)).toBe(false);
      expect(g('~/private/*.txt', fx.env)).toBe(true);
      expect(g('~/private/*.txt', fx.env2)).toBe(false);
      expect(g(`${fx.pub}/**/*.md`)).toBe(false);
      expect(g(`${fx.sibling}/*`)).toBe(false);
      expect(g('**/*.md')).toBe(false);
      expect(g('private/**')).toBe(false);
      // The literal prefix must be cut at the last `/` before the first glob
      // character, not at the first glob character itself: `~/b*/**` must
      // keep `~` (the last complete directory segment, home itself), not
      // the mid-segment `~/b`, which matches no root and misses the hit.
      expect(g('~/b*/**')).toBe(true);
      expect(g('~/b*/**', fx.env2)).toBe(false);
      // No `/` before the first glob character at all: no complete
      // directory segment to test, so the prefix check is skipped (preserved
      // no-op behavior, not a new false positive).
      expect(g('*/foo')).toBe(false);
      // Grep's pattern is a regex, not a path: only Glob reads it.
      expect(tool('Grep', { pattern: `${fx.privA}/**`, path: fx.pub }, fx.pub)).toBe(false);
    });

    it('flags a relative Glob pattern resolved against cwd', () => {
      // cwd (fx.pub) is itself 'outside', so the `reaches(toolInput.path ??
      // cwd)` shortcut above the pattern check does not fire here - this
      // isolates the pattern branch's own cwd resolution. No absolute/home
      // anchor at all: the relative pattern must still reach classifyPath's
      // cwd resolution, not be skipped by an absolute-only gate.
      expect(tool('Glob', { pattern: '../../vault/**' }, fx.pub)).toBe(true);
      expect(tool('Glob', { pattern: '../private2/**' }, fx.pub)).toBe(false);
    });

    it('flags a nested MCP path argument', () => {
      const m = (input: Record<string, unknown>, name = 'mcp__fs__read', cwd = fx.pub) =>
        tool(name, input, cwd);
      const secret = join(fx.privA, 'secret.txt');
      expect(m({ path: secret })).toBe(true);
      expect(m({ opts: { targets: ['plain', { file: join(fx.privB, 'key.txt') }] } })).toBe(true);
      expect(m({ opts: { targets: ['plain', { file: join(fx.pub, 'notes.txt') }] } })).toBe(false);
      expect(m({ list: [join(fx.pub, 'notes.txt'), join(fx.privB, 'key.txt')] })).toBe(true);
      expect(m({ list: [], n: 5, flag: true, none: null })).toBe(false);
      expect(m({})).toBe(false);
      expect(m({ uri: `file://${secret}` })).toBe(true);
      expect(m({ uri: `file://${join(fx.pub, 'notes.txt')}` })).toBe(false);
      // Only strings that start with a path form are classified.
      expect(m({ note: `see ${secret}` })).toBe(false);
      expect(m({ query: 'secret.txt' }, 'mcp__fs__read', fx.privA)).toBe(false);
      // An unresolvable ~user fails closed.
      expect(m({ path: '~other/x' })).toBe(true);
      for (const name of ['mcp_fs_read', 'mcpx__fs', 'WebFetch']) {
        expect(m({ path: secret }, name), name).toBe(false);
      }
      // A path nested past the old 6-level depth cap must still be walked;
      // the spec requires catching a hit at any depth.
      const deep = { a1: { a2: { a3: { a4: { a5: { a6: { a7: secret } } } } } } };
      expect(m(deep)).toBe(true);
    });

    // Wraps a path-free leaf in `levels` objects, so the leaf sits at depth `levels`.
    const nested = (levels: number): Record<string, unknown> => {
      let v: unknown = 'plain';
      for (let i = 0; i < levels; i++) v = { a: v };
      return v as Record<string, unknown>;
    };
    // Root object with `n` path-free scalar children.
    const wide = (n: number): Record<string, unknown> =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

    it('forces an MCP hit when the input nests past the 64-level depth cap', () => {
      expect(tool('mcp__fs__read', nested(64))).toBe(false);
      expect(tool('mcp__fs__read', nested(65))).toBe(true);
    });

    it('forces an MCP hit instead of crashing on a very deep MCP input', () => {
      expect(() => tool('mcp__fs__read', nested(200_000))).not.toThrow();
      expect(tool('mcp__fs__read', nested(200_000))).toBe(true);
    });

    it('forces an MCP hit when a wide but shallow input exceeds the node cap', () => {
      // The root plus its children count toward the 10_000-node cap.
      expect(tool('mcp__fs__read', wide(9_999))).toBe(false);
      expect(tool('mcp__fs__read', wide(10_000))).toBe(true);
    });

    it('flags a relative MCP path argument resolved against cwd, with or without ./', () => {
      expect(tool('mcp__fs__read', { path: 'vault/x' }, fx.base)).toBe(true);
      expect(tool('mcp__fs__read', { path: './vault/x' }, fx.base)).toBe(true);
      expect(tool('mcp__fs__read', { path: 'vault/x' }, fx.pub)).toBe(false);
    });

    it('does not treat a URI-shaped MCP value as a path', () => {
      expect(tool('mcp__fs__read', { path: `scheme://${fx.privA}/secret.txt` }, fx.base)).toBe(false);
    });

    it('accepted gap: a bare slash-free MCP string is never classified as a path', () => {
      // 'vault' has no slash, so RELATIVE_PATH_LIKE does not match it and it
      // is never tested against classifyPath - even though cwd+'vault' would
      // land inside a root. Documented residual gap, not a regression.
      expect(tool('mcp__fs__read', { path: 'vault' }, fx.base)).toBe(false);
    });
  });

  describe('commandPrivateHit', () => {
    it('flags cat and an input redirect', () => {
      const secret = join(fx.privA, 'secret.txt');
      const notes = join(fx.pub, 'notes.txt');
      expect(bash(`cat ${secret}`)).toBe(true);
      expect(bash(`cat ${notes}`)).toBe(false);
      expect(bash(`cat ${notes} ${join(fx.privB, 'key.txt')}`)).toBe(true);
      // Every operand counts, not only the last one.
      expect(bash(`cat ${secret} ${notes}`)).toBe(true);
      expect(bash(`cat ${notes} ${secret} ${notes}`)).toBe(true);
      expect(bash(`wc -l < ${secret}`)).toBe(true);
      expect(bash(`wc -l < ${notes}`)).toBe(false);
      // Preserved: a named command's own `<` / `0<` redirect already asked
      // before the bare-redirect fix; these pin that existing behavior.
      expect(bash(`cat < ${secret}`)).toBe(true);
      expect(bash(`cat 0< ${secret}`)).toBe(true);
      // A bare `< f` with no command still asks for a private target.
      expect(bash(`< ${secret}`)).toBe(true);
      expect(bash(`< ${notes}`)).toBe(false);
      // Inside $(< f) command substitution, re-parsed via subshellCommands.
      expect(bash(`echo $(< ${secret})`)).toBe(true);
      expect(bash(`echo $(< ${notes})`)).toBe(false);
      // Out of scope: a herestring operand is a string value, not a path.
      expect(bash(`cat <<< ${secret}`)).toBe(false);
      expect(bash(`echo hi > ${join(fx.privB, 'out.txt')}`)).toBe(true);
      expect(bash(`echo hi > ${join(fx.pub, 'out.txt')}`)).toBe(false);
      expect(bash(`grep --file=${secret} x`)).toBe(true);
      expect(bash(`grep --file=${notes} x`)).toBe(false);
      expect(bash(`echo ok && cat ${secret}`)).toBe(true);
      // 'above' alone does not hit a non-recursive command.
      expect(bash(`cat ${fx.home}`)).toBe(false);
      // Subshell bodies are re-parsed and checked too.
      const echo = makeCommand('echo', ['x']);
      expect(hitParsed(result([echo], [`cat ${secret}`]))).toBe(true);
      expect(hitParsed(result([echo], [`cat ${notes}`]))).toBe(false);
      expect(hitParsed(result([echo], [`cat ${notes}`, `wc < ${secret}`]))).toBe(true);
      // The command's own path counts.
      const privBin = { ...makeCommand('tool', []), originalPath: join(fx.privA, 'bin', 'tool') };
      const pubBin = { ...makeCommand('tool', []), originalPath: join(fx.pub, 'bin', 'tool') };
      expect(hitParsed(result([privBin]))).toBe(true);
      expect(hitParsed(result([pubBin]))).toBe(false);
      expect(hitParsed(result([]))).toBe(false);
    });

    it('flags rg from an ancestor cwd without an operand', () => {
      expect([...RECURSIVE_COMMANDS].sort()).toEqual(['fd', 'find', 'rg', 'tree']);
      const hits = [
        'rg foo', 'fd foo', 'tree', 'find . -name x', '/opt/bin/rg foo',
        'grep -r foo', 'grep -R foo', 'grep -rn foo', 'grep -nR foo', 'grep --recursive foo',
        'grep --dereference-recursive foo', 'ls -R', 'ls -lR', 'ls --recursive',
        // Any short-flag cluster with r/R (grep) or R (ls) counts, not a fixed spelling list.
        'grep -ril foo', 'grep -Rn foo', 'ls -laR', 'ls -Ra',
      ];
      for (const cmd of hits) expect(bash(cmd, fx.home), cmd).toBe(true);
      const misses = [
        'grep foo', 'grep -n foo', 'grep --exclude=rr foo', 'ls', 'ls -la', 'ls -r',
        'rgx foo', 'cat .',
      ];
      for (const cmd of misses) expect(bash(cmd, fx.home), cmd).toBe(false);
      expect(bash('rg foo', fx.privA)).toBe(true);
      expect(bash('rg foo', fx.pub)).toBe(false);
      expect(bash('rg foo', fx.home2)).toBe(false);
      expect(bash(`rg foo ${fx.home}`, fx.pub)).toBe(true);
      expect(bash(`ls -R ${fx.base}`, fx.pub)).toBe(true);
      expect(bash(`ls ${fx.base}`, fx.pub)).toBe(false);
    });

    it('ignores rg with an operand outside the roots', () => {
      const misses = [
        `rg foo ${fx.pub}`, 'rg foo public', `rg foo ${fx.sibling}`, `fd foo ${fx.pub}`,
        `find ${fx.pub} -name x`, `tree ${fx.pub}`, `grep -r foo ${fx.pub}`, `ls -R ${fx.pub}`,
      ];
      for (const cmd of misses) expect(bash(cmd, fx.home), cmd).toBe(false);
      expect(bash('find . -name x', fx.pub)).toBe(false);
      const hits = [
        `rg foo ${fx.pub} ${fx.privB}`, `rg foo ${fx.pub} ${fx.base}`,
        'rg foo private',
      ];
      for (const cmd of hits) expect(bash(cmd, fx.home), cmd).toBe(true);
      // R10/R11: a nonexistent relative root (here, rg's 2nd positional) now
      // suppresses the fallback too, same as a nonexistent absolute one -
      // existence no longer gates whether a supplied operand counts as a root.
      expect(bash('rg foo no-such-dir', fx.home)).toBe(false);
    });

    it('does not suppress the ancestor check when the search pattern matches a sibling filename', () => {
      // 'public' is a real, non-private directory under home. Naming it as
      // rg's search PATTERN (no explicit path operand) must not be mistaken
      // for an explicit search root that narrows the walk away from privA.
      expect(bash('rg public', fx.home)).toBe(true);
    });

    it('flags a private command except an allowed subcommand', () => {
      const cfg = gitConfig();
      const run = (cmd: string) => bash(cmd, fx.pub, fx.env, cfg);
      const allowed = [
        'git status', 'git log --oneline', `git -C ${fx.pub} status`,
        `git --git-dir=${fx.pub}/.git log`, 'git --no-pager status', 'gitx push', 'ls',
      ];
      for (const cmd of allowed) expect(run(cmd), cmd).toBe(false);
      const flagged = [
        'git push', 'git -C status push', '/usr/bin/git push', 'git --version',
        'op read item', 'git status && git push',
      ];
      for (const cmd of flagged) expect(run(cmd), cmd).toBe(true);
      // Without a commands rule, git is an ordinary command.
      expect(bash('git push', fx.pub, fx.env, fx.config)).toBe(false);
    });

    it('flags an allowed subcommand with a private operand', () => {
      const cfg = gitConfig();
      const run = (cmd: string) => bash(cmd, fx.pub, fx.env, cfg);
      expect(run('git status')).toBe(false);
      expect(run(`git status ${join(fx.privA, 'x')}`)).toBe(true);
      expect(run(`git status ${join(fx.pub, 'x')}`)).toBe(false);
      expect(run(`git log -- ${join(fx.privB, 'key.txt')}`)).toBe(true);
      expect(run(`git -C ${fx.privA} status`)).toBe(true);
      expect(run(`git log --output=${join(fx.privA, 'log.txt')}`)).toBe(true);
      expect(run(`git status > ${join(fx.privB, 'out.txt')}`)).toBe(true);
      expect(run(`git status > ${join(fx.pub, 'out.txt')}`)).toBe(false);
    });

    it('flags an unparseable command as a hit', () => {
      expect(hitParsed(result([], [], true))).toBe(true);
      expect(hitParsed(result([], [], false))).toBe(false);
      // A parse error fails closed even when the recovered commands look harmless.
      const echo = makeCommand('echo', ['hi']);
      expect(hitParsed(result([echo], [], true))).toBe(true);
      expect(hitParsed(result([echo], [], false))).toBe(false);
    });
  });

  describe('recursiveSearchOperands: value-flag aware operand walk (fallback gate only)', () => {
    // Exists on disk and doubles as the search PATTERN in most cases below.
    // Pre-fix, a value-flag's consumed value shifted the naive
    // filter+slice(1) split by one, so this PATTERN token was wrongly kept
    // as a candidate root; since it exists, that wrongly suppressed the
    // implicit-cwd fallback for an ancestor cwd (fx.home).
    const patternFile = 'existing-pattern-file';

    beforeAll(() => {
      writeFileSync(join(fx.home, patternFile), 'p');
    });

    it('cd ~ && rg secret: a plain no-flag search is unaffected by the flag-aware walk', () => {
      // The home-relative cd is followed, so the search runs from fx.home -
      // an ancestor of the privA root - and must ask (R7/N1). This has no
      // flags and is unaffected by the flag-aware walk; it pins that the
      // refactor leaves the plain no-operand case alone.
      expect(bash('cd ~ && rg secret', fx.pub, fx.env)).toBe(true);
      // From an ancestor cwd, the same no-flag search still reaches the
      // implicit-cwd fallback via a chained cd to an absolute path.
      expect(bash(`cd ${fx.home} && rg secret`, fx.pub, fx.env)).toBe(true);
    });

    it("rg -t md work: a value flag's consumed value must not be promoted to the pattern slot", () => {
      writeFileSync(join(fx.home, 'work'), 'w');
      // Pre-fix, 'md' (the -t value) was wrongly dropped as "the pattern"
      // and 'work' (the real pattern) was wrongly kept as a candidate root;
      // since 'work' exists on disk, that suppressed the fallback.
      expect(bash('rg -t md work', fx.home, fx.env)).toBe(true);
      // Run from a genuinely outside cwd, the same command never asks.
      expect(bash('rg -t md work', fx.pub, fx.env)).toBe(false);
    });

    function genericValueFlagCases(cmdName: string, flags: string[], prefixArgs = ''): void {
      const prefix = prefixArgs ? `${cmdName} ${prefixArgs}` : cmdName;
      for (const flag of flags) {
        it(`${prefix} ${flag}: its value is skipped, the pattern is not promoted to a root`, () => {
          expect(bash(`${prefix} ${flag} someval ${patternFile}`, fx.home, fx.env)).toBe(true);
        });
      }
    }

    // '-e'/'--regexp' and '-f'/'--file' are pattern-supplying flags (R9/R18):
    // once their value sets patternAlreadyConsumed, a trailing bareword is a
    // real search operand/root, not "the pattern" - the opposite of every
    // other value flag below. They get their own dedicated cases, not this
    // generic one.
    genericValueFlagCases('rg', [
      '-g', '-t', '-T', '--type-add', '-m', '-A', '-B', '-C', '-j', '--glob', '--iglob',
      '--type', '--max-count', '--context', '--after-context', '--before-context',
      '--replace', '--threads', '--max-depth',
    ]);
    genericValueFlagCases('grep', [
      '-m', '-A', '-B', '-C', '--include', '--exclude', '--exclude-dir',
      '--max-count', '--context', '--after-context', '--before-context',
    ], '-r');
    genericValueFlagCases('fd', ['-e', '-E', '-t', '-d', '--max-depth']);

    it('rg -f: the pattern file is skipped, but the trailing operand is now a real root (R18)', () => {
      expect(bash(`rg -f ${patternFile} harmless-pattern`, fx.home, fx.env)).toBe(false);
    });

    it('grep -f: the pattern file is skipped, but the trailing operand is now a real root (R18)', () => {
      expect(bash(`grep -r -f ${patternFile} harmless-pattern`, fx.home, fx.env)).toBe(false);
    });

    for (const flag of ['-C', '--base-directory', '--search-path']) {
      it(`fd ${flag}: contributes its value as a root`, () => {
        expect(bash(`fd ${flag} ${fx.pub} harmless-pattern`, fx.home, fx.env)).toBe(false);
      });
    }

    for (const flag of ['-x', '-X']) {
      it(`fd ${flag}: stops the walk (no false root from the exec'd command's own args)`, () => {
        expect(bash(`fd harmless-pattern ${flag} ${fx.pub}`, fx.home, fx.env)).toBe(true);
      });
    }

    it('rg --files dir: detects dir as a root', () => {
      expect(bash(`rg --files ${fx.pub}`, fx.home, fx.env)).toBe(false);
    });

    it('rg -g --files pattern: "--files" as another flag\'s value must not be misread as the --files mode flag', () => {
      // Pre-fix, the pre-scan matched the literal substring "--files"
      // anywhere in the args, including as -g's own value, and wrongly
      // treated the mode flag as set. 'pattern' then became the first
      // "positional" instead of the real search pattern.
      expect(bash('rg -g --files pattern', fx.home, fx.env)).toBe(true);
      expect(bash('rg -g --files pattern', fx.pub, fx.env)).toBe(false);
    });

    it('rg pattern -- --files: a literal operand after `--` is a root, not the --files mode flag', () => {
      expect(bash('rg pattern -- --files', fx.home, fx.env)).toBe(false);
    });
  });

  describe('hasPathArg: find/tree/ls keep the existence-filtered fallback (their operand filter cannot tell an option value from a path)', () => {
    it('tree -L 2: a depth-option value that names no file must not suppress the implicit cwd check', () => {
      // Pre-fix, the shared length-based hasPathArg counted tree's '-L'
      // value ('2') as a path operand (its filter only excludes tokens
      // starting with '-'), wrongly suppressing the ancestor-cwd fallback.
      expect(bash('tree -L 2', fx.home, fx.env)).toBe(true);
      expect(bash('tree -L 2', fx.pub, fx.env)).toBe(false);
    });
  });

  describe('R9/R10/R11: a supplied search root suppresses the cwd fallback, even missing or named like the cwd', () => {
    it('rg -e pat work: a non-existent directory supplied as the search root still suppresses the cwd fallback', () => {
      // 'work' is a directory outside every root and need not exist on disk.
      // It was supplied as rg's search root, so the implicit-cwd fallback
      // (which would ask, since fx.home is an ancestor of privA) must not fire.
      expect(bash('rg -e pat work', fx.home)).toBe(false);
    });

    it('rg pattern: an omitted search operand still falls back to the cwd classification (regression lock)', () => {
      expect(bash('rg pattern', fx.home)).toBe(true);
      expect(bash('rg pattern', fx.pub)).toBe(false);
    });

    it('rg pattern <existing public dir>: an existing supplied root suppresses the cwd fallback (regression lock)', () => {
      expect(bash(`rg pattern ${fx.pub}`, fx.home)).toBe(false);
    });

    it('rg pattern <missing public dir>: a supplied but missing search root still suppresses the cwd fallback', () => {
      const missing = join(fx.base, 'missing-public-dir-rg');
      expect(bash(`rg pattern ${missing}`, fx.home)).toBe(false);
    });

    it('fd --search-path=<missing public dir> pattern: an inline missing root suppresses the cwd fallback', () => {
      const missing = join(fx.base, 'missing-public-dir-fd-inline');
      expect(bash(`fd --search-path=${missing} pattern`, fx.home)).toBe(false);
    });

    it('fd pattern <missing public dir>: a plain positional missing root suppresses the cwd fallback', () => {
      const missing = join(fx.base, 'missing-public-dir-fd-positional');
      expect(bash(`fd pattern ${missing}`, fx.home)).toBe(false);
    });
  });

  describe('R18: bundled grep short flags (e.g. -rf, -rn) are recognized like their separate forms', () => {
    it('grep -rf pats <inside root>: hits when the bundled flag\'s value is the search root, inside a private root', () => {
      expect(bash(`grep -rf pats ${fx.privA}`, fx.pub)).toBe(true);
    });

    it('grep -rf pats <outside>: does not hit when the search root sits outside every root', () => {
      expect(bash(`grep -rf pats ${fx.sibling}`, fx.pub)).toBe(false);
    });

    it('grep -f pat1.txt -rf patsfile: an unrecognized bundle must not let its own -f value masquerade as a supplied root', () => {
      // The pattern is already supplied by an earlier, separate `-f`, so
      // patternAlreadyConsumed is already true by the time the bundled
      // `-rf` is reached. Without bundle recognition, the bundle's own `-f`
      // value ('patsfile') falls through as a plain positional and gets
      // wrongly pushed as a search root, suppressing the ancestor-cwd
      // fallback that should otherwise fire (cwd is fx.home, an ancestor of
      // privA, with no real root supplied). Bundle recognition correctly
      // consumes 'patsfile' as the -f's own value instead, leaving no root,
      // so the fallback still asks.
      //
      // 'patsfile' is created on disk so this genuinely discriminates
      // against the pre-bundle-recognition code: there, hasPathArg was
      // exists()-filtered, and a non-existent 'patsfile' would have been
      // dropped from the root list regardless of bundle recognition,
      // producing the SAME (true) result either way (confirmed via `git
      // stash` against the pre-R18 commit) - the bug this fixture pins
      // only surfaces once the candidate root actually exists.
      writeFileSync(join(fx.home, 'patsfile'), 'x');
      expect(bash('grep -f pat1.txt -rf patsfile', fx.home)).toBe(true);
    });

    it('grep -rn pattern <existing outside dir>: a bundle with no value-taking flag consumes no extra operand', () => {
      expect(bash(`grep -rn pattern ${fx.pub}`, fx.home)).toBe(false);
    });

    it('grep -ref value <existing outside dir>: an invalid bundle (non-last char value-taking) consumes no extra operand', () => {
      expect(bash(`grep -ref value ${fx.pub}`, fx.home)).toBe(false);
    });
  });

  describe('a search flag the walker misreads must not hide the implicit cwd scan', () => {
    it.each([
      'rg -nA 3 pat', 'rg --color never pat', 'rg -ig x pat', 'fd -He md pat',
      'rg -M 80 pat', 'rg --sort path pat', 'fd --type f pat', 'fd -c never pat',
      'grep -rnA 3 pat', 'grep -r --label x pat',
      // The value is attached, so the next word is still the pattern.
      'rg -A3 pat', 'rg -g*.ts pat', 'fd -emd pat', 'grep -rA3 pat',
      // Attached pattern, no path: still scans the cwd.
      'rg -epat', 'grep -repat',
      // Bundled exec flag: the exec'd command's own words are not fd roots.
      'fd pat -Hx echo out',
    ])('asks when no search root is given: %s', cmd => {
      expect(bash(cmd, fx.home)).toBe(true);
      expect(bash(cmd, fx.pub)).toBe(false);
    });

    it.each([
      'rg --not-a-flag x pat', 'rg -nK x pat', 'fd --not-a-flag x pat',
      'grep -r --not-a-flag x pat', 'rg --not-a-flag --files pat',
    ])('asks when a flag is unknown, because its arity is unknown: %s', cmd => {
      expect(bash(cmd, fx.home)).toBe(true);
      expect(bash(cmd, fx.pub)).toBe(false);
    });

    it.each([
      'rg -nA 3 pat', 'rg --color never pat', 'rg -epat', 'rg -n --hidden --no-ignore pat',
      'rg --color=never pat', 'fd -He md pat', 'fd -HI pat', 'grep -rnA 3 pat', 'grep -r3 pat',
      'grep -rn --color --include=*.ts pat',
    ])('does not ask when a public root is given: %s <public>', cmd => {
      expect(bash(`${cmd} ${fx.pub}`, fx.home)).toBe(false);
    });

    // Written out here on purpose: importing the grammar would let a flag moved
    // to the wrong table pass its own test.
    it.each([
      ['rg', '-A -B -C -E -G -M -m -d -j -g -t -T -r --after-context --before-context --color --colors --context --context-separator --dfa-size-limit --encoding --engine --field-context-separator --field-match-separator --generate --glob --glob-not --hostname-bin --hyperlink-format --iglob --ignore-file --max-bytes --max-columns --max-count --max-depth --maxdepth --max-filesize --path-separator --pre --pre-glob --regex-size-limit --replace --sort --sortr --threads --type --type-add --type-clear --type-not'],
      ['fd', '-E -S -c -d -e -j -o -t --and --batch-size --change-newer-than --change-older-than --changed-after --changed-before --changed-within --color --exact-depth --exclude --extension --format --ignore-contain --ignore-file --max-depth --max-results --min-depth --newer --older --owner --path-separator --size --threads --type'],
      ['grep -r', '-m -A -B -C -d -D --max-count --after-context --before-context --context --binary-files --devices --directories --exclude --exclude-dir --exclude-from --group-separator --include --include-dir --label'],
    ])('%s: the word after every value flag is its value, not the pattern', (cmd, valueFlags) => {
      for (const flag of valueFlags.split(' ')) {
        expect(bash(`${cmd} ${flag} val pat`, fx.home), flag).toBe(true);
      }
    });

    it('rg --files with a search mode flag expects a pattern again', () => {
      const modes = [
        '-l', '-c', '-nl', '-lg *.md', '--count', '--count-matches',
        '--files-with-matches', '--files-without-match', '--json',
      ];
      for (const mode of modes) {
        expect(bash(`rg --files ${mode} x`, fx.home), mode).toBe(true);
      }
      expect(bash('rg --files -n x', fx.home)).toBe(false);
    });

    it('fd resolves its roots against -C, not against the cwd', () => {
      const pub = basename(fx.pub);
      const priv = relative(fx.pub, fx.privA);
      expect(bash(`fd -C ${pub} x ${priv}`, fx.home)).toBe(true);
      expect(bash(`fd -C ${pub} --search-path ${priv} x`, fx.home)).toBe(true);
      expect(bash(`fd --search-path ${priv} -C ${pub} x`, fx.home)).toBe(true);
      expect(bash(`fd -C ${pub} x sub`, fx.home)).toBe(false);
    });

    it('grep --color takes no separate value, so the word after the pattern is a root', () => {
      expect(bash('grep -r --color never pat', fx.home)).toBe(false);
      expect(bash('grep -r --color pat', fx.home)).toBe(true);
    });

    it('asks when a root attached to a short flag is private', () => {
      expect(bash(`fd -C${fx.privA} pat`, fx.pub)).toBe(true);
      expect(bash(`fd -HC${fx.home} pat`, fx.pub)).toBe(true);
      expect(bash(`fd -C${fx.pub} pat`, fx.home)).toBe(false);
    });
  });

  describe('privateDecision', () => {
    it('decides deny for codex and unattended', () => {
      expect(privateDecision('codex', {})).toBe('deny');
      expect(privateDecision('claude', {})).toBe('ask');
      expect(privateDecision('copilot', {})).toBe('ask');
      for (const v of ['1', 'true']) {
        expect(privateDecision('claude', { WARDEN_UNATTENDED: v }), v).toBe('deny');
        expect(privateDecision('copilot', { WARDEN_UNATTENDED: v }), v).toBe('deny');
      }
      for (const v of ['0', 'false', '', '10', 'truex']) {
        expect(privateDecision('claude', { WARDEN_UNATTENDED: v }), v).toBe('ask');
      }
      expect(privateDecision('codex', { WARDEN_UNATTENDED: '0' })).toBe('deny');
      expect(privateDecision('claude', { CLAUDE_UNATTENDED: '1' })).toBe('ask');
    });

    it('denies under bypassPermissions, where an ask is never shown', () => {
      expect(privateDecision('claude', {}, true)).toBe('deny');
      expect(privateDecision('copilot', {}, true)).toBe('deny');
      expect(privateDecision('codex', {}, true)).toBe('deny');
      expect(privateDecision('claude', { WARDEN_UNATTENDED: '0' }, true)).toBe('deny');
      // Without bypassPermissions the attended claude host still asks.
      expect(privateDecision('claude', {}, false)).toBe('ask');
    });
  });

  // Pins the docs/guide/private-paths.md "Literal-text matching" examples:
  // the gate classifies the literal argument text and never expands it.
  describe('Bash arguments are matched as literal text', () => {
    it('does not expand a $VAR, even one set in the environment', () => {
      const env = { ...fx.env, NOTES: fx.privA };
      expect(bash('cat $NOTES/secret.txt', fx.pub, env)).toBe(false);
      expect(bash('cat ${NOTES}/secret.txt', fx.pub, env)).toBe(false);
      // The same file named by root-shaped literal text is caught.
      expect(bash('cat ~/private/secret.txt', fx.pub, env)).toBe(true);
      // Exception: `cd $VAR` follows a literal absolute chain-local assignment.
      expect(bash(`D=${fx.privA} && cd $D && cat secret.txt`)).toBe(true);
    });

    it('does not expand a glob', () => {
      expect(bash('cat ~/priv*/secret.txt')).toBe(false);
      expect(bash('cat ~/private/*.txt')).toBe(true);
    });

    it('does not expand a brace form', () => {
      expect(bash('cat ~/{private,public}/secret.txt')).toBe(false);
      expect(bash('cat ~/private/{secret,notes}.txt')).toBe(true);
    });
  });
});
