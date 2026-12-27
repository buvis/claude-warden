import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  classifyPath,
  newBudget,
  parsePrivatePaths,
  type Budget,
  type PrivatePathsConfig,
} from '../private-paths';

// How symlinks decide the class of one path, and what they cost.
//
// On-disk layout (all paths realpath'd):
//   base/home/priv (the only root), base/home/priv/deep
//   base/home/privx (prefix near-miss of the root)
//   base/out/{file, real/deep} (outside every root)
// Every test makes its links in its own directory below base/out.
interface Fixture {
  base: string;
  priv: string;
  privx: string;
  out: string;
  env: NodeJS.ProcessEnv;
  config: PrivatePathsConfig;
}

function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'warden-pp-res-')));
  const home = join(base, 'home');
  const priv = join(home, 'priv');
  const privx = join(home, 'privx');
  const out = join(base, 'out');
  for (const d of [join(priv, 'deep'), privx, join(out, 'real', 'deep')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(out, 'file'), 'x');
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const { config } = parsePrivatePaths({ roots: [priv] }, env);
  return { base, priv, privx, out, env, config };
}

let fx: Fixture;

const classify = (path: string, budget: Budget = newBudget(), cwd = fx.out) =>
  classifyPath(path, cwd, fx.config, fx.env, undefined, budget);

// The budget is made outside the asserted call, so only classifyPath can throw.
const expectThrow = (path: string, budget: Budget = newBudget(), message?: RegExp) => {
  const run = expect(() => classify(path, budget), path);
  if (message) run.toThrow(message);
  else run.toThrow();
};

const makeDir = (name: string) => {
  const dir = join(fx.out, name);
  mkdirSync(dir);
  return dir;
};

// links[0] -> links[1] -> ... -> end
const linkChain = (links: string[], end: string) => {
  links.forEach((link, i) => symlinkSync(links[i + 1] ?? end, link));
  return links;
};
const linkNames = (dir: string, n: number) => Array.from({ length: n }, (_, i) => join(dir, `l${i}`));

// More `..` parts than any fixture path has parts, so the join ends at `/`.
const UP = '../'.repeat(41);

beforeAll(() => {
  fx = buildFixture();
});
afterAll(() => {
  if (fx) rmSync(fx.base, { recursive: true, force: true });
});

describe('privatePaths: a link that leads to itself', () => {
  it('classifies a self-loop outside every root, and a name below it, as outside in both orders', () => {
    const loop = join(makeDir('self'), 'l');
    symlinkSync('l', loop);
    for (const order of [[loop, `${loop}/x`], [`${loop}/x`, loop]]) {
      const budget = newBudget();
      expect(order.map(p => classify(p, budget))).toEqual(['outside', 'outside']);
    }
  });

  it('joins the rest behind a self-loop lexically', () => {
    const dir = makeDir('self-rest');
    symlinkSync('l', join(dir, 'l'));
    const intoRoot = `l/${UP}${fx.priv.slice(1)}/f`;
    const nearMiss = `l/${UP}${fx.privx.slice(1)}/f`;
    expect(classify(`${dir}/${intoRoot}`)).toBe('inside');
    expect(classify(`${dir}/${nearMiss}`)).toBe('outside');
    // The same rows as relative paths depend on the passed cwd.
    expect(classify(intoRoot, newBudget(), dir)).toBe('inside');
    expect(classify(nearMiss, newBudget(), dir)).toBe('outside');
  });

  it('throws for a self-loop that grows with every hop', () => {
    const loop = join(makeDir('self-grow'), 'l');
    symlinkSync('l/x', loop);
    expectThrow(loop);
    expectThrow(`${loop}/y`);
  });

  it('throws for a link whose target starts with itself and continues into a root', () => {
    const link = join(makeDir('self-prefix'), 'g');
    symlinkSync(`g/${UP}${fx.priv.slice(1)}`, link);
    expectThrow(link);
  });
});

describe('privatePaths: a cycle of two or more links', () => {
  const cycles: [string, (dir: string) => string[]][] = [
    ['two links', dir => [join(dir, 'a'), join(dir, 'b')]],
    ['three links', dir => [join(dir, 'a'), join(dir, 'b'), join(dir, 'c')]],
    ['two links, one in a root', dir => [join(dir, 'a'), join(fx.priv, 'cycle-two')]],
    ['three links, one in a root', dir => [join(dir, 'a'), join(dir, 'b'), join(fx.priv, 'cycle-three')]],
  ];

  it.each(cycles)('throws from every start link: %s', (name, make) => {
    const links = make(makeDir(name.replace(/\W+/g, '-')));
    linkChain(links, links[0]);
    for (const link of links) expectThrow(link);
    for (const order of [links, [...links].reverse()]) {
      const budget = newBudget();
      for (const link of order) expectThrow(link, budget);
    }
  });
});

describe('privatePaths: at most 40 links in one path', () => {
  it('follows exactly 40 dangling links into a root from the first and from the 20th link', () => {
    const links = linkChain(linkNames(makeDir('chain-40'), 40), join(fx.priv, 'missing'));
    for (const order of [[links[0], links[19]], [links[19], links[0]]]) {
      const budget = newBudget();
      expect(order.map(p => classify(p, budget))).toEqual(['inside', 'inside']);
    }
  });

  it('follows exactly 40 dangling links to a missing name outside every root', () => {
    const links = linkChain(linkNames(makeDir('chain-40-out'), 40), join(fx.privx, 'missing'));
    expect(classify(links[0])).toBe('outside');
  });

  it('throws at 41 links, whatever part of the chain was classified first', () => {
    const links = linkChain(linkNames(makeDir('chain-41'), 41), join(fx.priv, 'missing'));
    expectThrow(links[0]);
    // One link later the chain is 40 long.
    expect(classify(links[1])).toBe('inside');

    const tailFirst = newBudget();
    expect(classify(links[19], tailFirst)).toBe('inside');
    expectThrow(links[0], tailFirst);

    const headFirst = newBudget();
    expectThrow(links[0], headFirst);
    expect(classify(links[19], headFirst)).toBe('inside');
  });

  it('throws at 41 links when the 40th link lies in a root and points outside', () => {
    const names = linkNames(makeDir('chain-41-via-root'), 41);
    names[39] = join(fx.priv, 'link-40');
    linkChain(names, join(fx.privx, 'missing'));
    expectThrow(names[0]);
  });

  // l0 -> l1/l1, l1 -> l2/l2, ..., the last one -> '.'
  const branching = (name: string, levels: number) => {
    const links = linkNames(makeDir(name), levels + 1);
    links.forEach((link, i) => symlinkSync(i < levels ? `l${i + 1}/l${i + 1}` : '.', link));
    return links[0];
  };

  it('throws in time for a chain that doubles its links at each of 30 levels', () => {
    const first = branching('branch-30', 30);
    const start = performance.now();
    expectThrow(first);
    expect(performance.now() - start).toBeLessThan(2000);
  }, 120_000);

  it('still resolves a doubling chain that stays below 40 links', () => {
    // 3 levels are 1 + 2 + 4 + 8 = 15 links.
    expect(classify(branching('branch-3', 3))).toBe('outside');
  });
});

describe('privatePaths: the text of a link target', () => {
  it('throws for a target with an invalid UTF-8 byte', ctx => {
    const link = join(makeDir('bad-utf8'), 'l');
    try {
      symlinkSync(Buffer.from([0x66, 0xff, 0x78]), link);
    } catch {
      ctx.skip();
    }
    expectThrow(link);
  });

  it('follows a target with a valid multi-byte character', () => {
    const dir = makeDir('good-utf8');
    symlinkSync(join(fx.priv, 'žluť'), join(dir, 'in'));
    symlinkSync(join(fx.privx, 'žluť'), join(dir, 'out'));
    expect(classify(join(dir, 'in'))).toBe('inside');
    expect(classify(join(dir, 'out'))).toBe('outside');
  });
});

describe('privatePaths: missing names and .. around links', () => {
  // Paths with `..` are template strings: join() would remove the `..`.
  it('never looks up the rest behind a file or a missing name', () => {
    const dir = makeDir('lexical-rest');
    writeFileSync(join(dir, 'file'), 'x');
    symlinkSync(join(fx.priv, 'deep'), join(dir, 'x'));
    expect(classify(`${dir}/x`)).toBe('inside');
    expect(classify(`${dir}/file/../x`)).toBe('outside');
    expect(classify(`${dir}/missing/../x`)).toBe('outside');
    // The lexical path itself can still lie in a root.
    expect(classify(`${dir}/missing/../../../home/priv/x`)).toBe('inside');
  });

  it('judges a missing leaf below a working link by the target of the link', () => {
    const dir = makeDir('working-link');
    symlinkSync(fx.priv, join(dir, 'in'));
    symlinkSync(fx.privx, join(dir, 'out'));
    expect(classify(join(dir, 'in', 'missing'))).toBe('inside');
    expect(classify(join(dir, 'out', 'missing'))).toBe('outside');
  });

  it('follows .. behind a link to the real parent', () => {
    const dir = makeDir('real-parent');
    symlinkSync(join(fx.priv, 'deep'), join(dir, 'in'));
    symlinkSync(join(fx.out, 'real', 'deep'), join(dir, 'out'));
    expect(classify(`${dir}/in/../f`)).toBe('inside');
    expect(classify(`${dir}/out/../f`)).toBe('outside');
  });

  it('classifies a text of 5000 characters with short parts without throwing', () => {
    const text = 'some/text '.repeat(500);
    expect(text).toHaveLength(5000);
    expect(classify(text)).toBe('outside');
    // The same text below the root is judged from the passed cwd.
    expect(classify(text, newBudget(), fx.priv)).toBe('inside');
  });
});

describe('privatePaths: other names of the root', () => {
  it('classifies a case variant of the root as inside on a case-insensitive disk', ctx => {
    const variant = join(fx.base, 'home', 'PRIV');
    if (!existsSync(variant)) ctx.skip();
    expect(classify(join(variant, 'f'))).toBe('inside');
    expect(classify(join(fx.base, 'home', 'PRIVX', 'f'))).toBe('outside');
  });

  it.skipIf(process.platform !== 'darwin')('throws for a /.vol path to the root and for a link to it', () => {
    const { dev, ino } = statSync(join(fx.base, 'home'));
    const vol = `/.vol/${dev}/${ino}/priv`;
    const link = join(makeDir('vol'), 'l');
    symlinkSync(vol, link);
    expectThrow(vol, undefined, /path opens but cannot be resolved/);
    expectThrow(link, undefined, /path opens but cannot be resolved/);
  });
});

describe('privatePaths: one shared budget pays for each link once', () => {
  const spend = (paths: string[], cls: string) => {
    const budget = newBudget();
    for (const p of paths) expect(classify(p, budget), p).toBe(cls);
    return budget.used;
  };

  it.each([
    ['into a root', 'cost-in', () => fx.priv, 'inside'],
    ['outside every root', 'cost-out', () => fx.privx, 'outside'],
  ])('100 missing names behind 40 links cost little more than one: %s', (_name, dirName, target, cls) => {
    const [first] = linkChain(linkNames(makeDir(dirName), 40), join(target(), 'missing'));
    const names = Array.from({ length: 100 }, (_, i) => join(first, `n${i}`));
    const one = spend(names.slice(0, 1), cls);
    // Every followed link is charged.
    expect(one).toBeGreaterThanOrEqual(40);
    // A second walk of the chain alone would add 40 units.
    expect(spend(names, cls) - one).toBeLessThan(40);
  });

  it('starts every new budget at zero', () => {
    expect(newBudget().used).toBe(0);
  });
});
