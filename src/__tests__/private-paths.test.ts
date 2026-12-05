import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';

// os.homedir must NOT be the expansion source: parsePrivatePaths takes env.HOME.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pp-os-home-should-not-be-used' };
});

import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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

const envA = { HOME: '/home/alpha' } as NodeJS.ProcessEnv;
const envB = { HOME: '/srv/beta' } as NodeJS.ProcessEnv;

function mentionsIndex(warning: string, index: number): boolean {
  return new RegExp(`\\b${index}\\b`).test(warning);
}

// A bare index digit is not a usable warning: it must say it is about a root.
function namesRoot(warning: string): boolean {
  return /root/i.test(warning);
}

describe('privatePaths: parsePrivatePaths absent and empty input', () => {
  it('returns a no-op config with no warnings when the privatePaths key is absent', () => {
    const { config, warnings } = parsePrivatePaths(undefined, envA);
    expect(config).toEqual({ roots: [], rootsReal: [], commands: [] });
    expect(warnings).toEqual([]);
  });

  it('returns empty roots, rootsReal and commands for empty arrays', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: [], commands: [] },
      envA,
    );
    expect(config).toEqual({ roots: [], rootsReal: [], commands: [] });
    expect(warnings).toEqual([]);
  });
});

describe('privatePaths: parsePrivatePaths home expansion', () => {
  const roots = ['~', '~/notes', '$HOME/keys', '${HOME}/vault', '/opt/shared/vault'];

  it('expands ~, ~/, $HOME/ and ${HOME}/ with env.HOME', () => {
    const { config, warnings } = parsePrivatePaths({ roots }, envA);
    expect(warnings).toEqual([]);
    expect(config.roots).toEqual([
      '/home/alpha',
      '/home/alpha/notes',
      '/home/alpha/keys',
      '/home/alpha/vault',
      '/opt/shared/vault',
    ]);
    expect(config.rootsReal).toHaveLength(5);
  });

  it('expansion follows the passed env.HOME, not a fixed or os home', () => {
    const { config } = parsePrivatePaths({ roots }, envB);
    expect(config.roots).toEqual([
      '/srv/beta',
      '/srv/beta/notes',
      '/srv/beta/keys',
      '/srv/beta/vault',
      '/opt/shared/vault',
    ]);
    expect(config.roots.join(' ')).not.toContain('should-not-be-used');
  });

  it('does not expand near-miss home forms; they are relative and skipped with a warning', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['/opt/keep', '~other/x', '$HOMEDIR/x', 'home/alpha'] },
      envA,
    );
    expect(config.roots).toEqual(['/opt/keep']);
    expect(config.rootsReal).toHaveLength(1);
    expect(warnings).toHaveLength(3);
    for (const idx of [1, 2, 3]) {
      expect(warnings.some(w => mentionsIndex(w, idx))).toBe(true);
    }
    expect(warnings.every(namesRoot)).toBe(true);
  });
});

describe('privatePaths: parsePrivatePaths root validation', () => {
  it('rejects a relative root with a warning', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['/abs/one', 'relative/two', '/abs/three'] },
      envA,
    );
    expect(config.roots).toEqual(['/abs/one', '/abs/three']);
    expect(config.rootsReal).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(mentionsIndex(warnings[0], 1)).toBe(true);
    expect(mentionsIndex(warnings[0], 0)).toBe(false);
    expect(mentionsIndex(warnings[0], 2)).toBe(false);
    expect(namesRoot(warnings[0])).toBe(true);
  });

  it('rejects relative roots at first and last index, each with its own warning', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['first/rel', '/abs/mid', './last'] },
      envA,
    );
    expect(config.roots).toEqual(['/abs/mid']);
    expect(warnings).toHaveLength(2);
    expect(warnings.some(w => mentionsIndex(w, 0))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 2))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 1))).toBe(false);
    expect(warnings.every(namesRoot)).toBe(true);
  });

  it('rejects non-string roots with a warning naming each index', () => {
    const { config, warnings } = parsePrivatePaths(
      { roots: ['/abs/one', true, { p: 'x' }, '/abs/two'] },
      envA,
    );
    expect(config.roots).toEqual(['/abs/one', '/abs/two']);
    expect(config.rootsReal).toHaveLength(2);
    expect(warnings).toHaveLength(2);
    expect(warnings.some(w => mentionsIndex(w, 1))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 2))).toBe(true);
    expect(warnings.some(w => mentionsIndex(w, 3))).toBe(false);
    expect(warnings.every(namesRoot)).toBe(true);
  });

  it('treats a non-array roots value as no roots, without throwing', () => {
    const { config } = parsePrivatePaths({ roots: '/abs/one' }, envA);
    expect(config.roots).toEqual([]);
    expect(config.rootsReal).toEqual([]);
  });
});

describe('privatePaths: parsePrivatePaths rootsReal', () => {
  let tmp = '';
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  });

  it('rootsReal holds the resolved real path of each kept root, index-aligned with roots', () => {
    tmp = mkdtempSync(join(tmpdir(), 'warden-pp-real-'));
    const realA = join(tmp, 'real-a');
    const realB = join(tmp, 'real-b');
    const link = join(tmp, 'link-to-a');
    mkdirSync(realA);
    mkdirSync(realB);
    symlinkSync(realA, link);

    const { config } = parsePrivatePaths(
      { roots: [link, 'skip/me', realB] },
      envA,
    );
    // roots stay lexical: the symlink path is kept as written.
    expect(config.roots).toEqual([link, realB]);
    expect(config.rootsReal).toEqual([realpathSync(realA), realpathSync(realB)]);
    expect(config.rootsReal[0]).not.toBe(link);
  });

  it('rootsReal resolves a non-existent root leniently: real existing prefix plus the missing tail', () => {
    tmp = mkdtempSync(join(tmpdir(), 'warden-pp-real-'));
    const realA = join(tmp, 'real-a');
    const link = join(tmp, 'link-to-a');
    mkdirSync(realA);
    symlinkSync(realA, link);
    const missingUnderTmp = join(tmp, 'no-such-dir', 'deeper');
    const missingUnderLink = join(link, 'gone', 'leaf');

    const { config } = parsePrivatePaths(
      { roots: [missingUnderTmp, missingUnderLink] },
      envA,
    );
    expect(config.roots).toEqual([missingUnderTmp, missingUnderLink]);
    expect(config.rootsReal).toEqual([
      join(realpathSync(tmp), 'no-such-dir', 'deeper'),
      join(realpathSync(realA), 'gone', 'leaf'),
    ]);
  });
});

describe('privatePaths: parsePrivatePaths commands', () => {
  it('keeps valid command rules and defaults allowSubcommands/valueFlags to []', () => {
    const { config } = parsePrivatePaths(
      {
        roots: ['/abs/one'],
        commands: [
          'git',
          null,
          { command: '' },
          { command: 5 },
          { allowSubcommands: ['status'] },
          { command: 'gitx' },
          { command: 'git', allowSubcommands: ['status', 'log'], valueFlags: ['-C', '--git-dir'] },
          { command: 'rg', allowSubcommands: 'status', valueFlags: null },
        ],
      },
      envA,
    );
    expect(config.commands).toEqual([
      { command: 'gitx', allowSubcommands: [], valueFlags: [] },
      { command: 'git', allowSubcommands: ['status', 'log'], valueFlags: ['-C', '--git-dir'] },
      { command: 'rg', allowSubcommands: [], valueFlags: [] },
    ]);
    expect(config.roots).toEqual(['/abs/one']);
  });

  it('returns empty commands when the commands key is absent', () => {
    const { config } = parsePrivatePaths({ roots: ['/abs/one'] }, envA);
    expect(config.commands).toEqual([]);
  });

  it('treats a non-array commands value as no commands, without throwing', () => {
    const { config } = parsePrivatePaths({ roots: [], commands: {} }, envA);
    expect(config.commands).toEqual([]);
    expect(config.roots).toEqual([]);
  });
});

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
      // A command's own effectiveCwd overrides the session cwd.
      const inPriv = { ...makeCommand('cat', ['secret.txt']), effectiveCwd: fx.privA };
      const inPub = { ...makeCommand('cat', ['secret.txt']), effectiveCwd: fx.pub };
      expect(hitParsed(result([inPriv]), fx.pub)).toBe(true);
      expect(hitParsed(result([inPub]), fx.privA)).toBe(false);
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
        'rg foo no-such-dir', 'rg foo private',
      ];
      for (const cmd of hits) expect(bash(cmd, fx.home), cmd).toBe(true);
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
      // '~' is not resolved by the parser's cd-chain tracking, so
      // effectiveCwd falls back to the session cwd (fx.pub, outside all
      // roots) here. This has no flags and is unaffected by this fix; it
      // pins that the refactor leaves the plain no-operand case alone.
      expect(bash('cd ~ && rg secret', fx.pub, fx.env)).toBe(false);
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

    genericValueFlagCases('rg', [
      '-e', '-g', '-t', '-T', '--type-add', '-m', '-A', '-B', '-C', '-j', '--glob', '--iglob',
    ]);
    genericValueFlagCases('grep', [
      '-e', '-m', '-A', '-B', '-C', '--include', '--exclude', '--exclude-dir',
    ], '-r');
    genericValueFlagCases('fd', ['-e', '-E', '-t', '-d', '--max-depth']);

    it('rg -f: the root-flag branch takes priority over the generic value-flag table', () => {
      expect(bash(`rg -f ${patternFile} harmless-pattern`, fx.home, fx.env)).toBe(false);
    });

    it('grep -f: the root-flag branch takes priority over the generic value-flag table', () => {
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
