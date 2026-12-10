// Facts for the Fact-Forcing Gate (per repo hook requirement):
// 1. Caller: this file is a vitest spec, discovered and run by the test
//    runner (`pnpm exec vitest run src/__tests__/rule-merge-project-gate.test.ts`),
//    not imported by any other source file.
// 2. No existing file serves the same purpose: `rules-project-gate.test.ts`
//    already fully covers the "six no-exception fields" and "three
//    narrow-only booleans" gates (items 1-2 of this PRD's test task), so
//    they are intentionally NOT duplicated here. `rg` for
//    `filterProjectLayer|filterProjectTargetPolicies|trustedContextOverrides|trustedProjects`
//    across `src/__tests__` found only `config-schema.test.ts` (key-name
//    schema only) and `evaluator.test.ts` (evaluator-level behavior with no
//    `loadConfig` project-gating) — neither covers the project-scope gating
//    exercised below (items 3, 4 and 7).
// 3. No production data files are read or written: only synthetic YAML
//    fixtures written to temp dirs under /tmp/warden-pgate-*, removed in
//    afterEach, matching the existing rule-merge.test.ts pattern.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pgate-home' };
});

import { homedir } from 'os';
import { join } from 'path';
import * as fs from 'fs';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { loadConfig, setQuiet } from '../rules';

let tmpDirs: string[] = [];

function makeDir(label: string): string {
  const dir = `/tmp/warden-pgate-${label}`;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(`${dir}/.claude`, { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

function writeProjectConfig(dir: string, yaml: string): void {
  fs.writeFileSync(`${dir}/.claude/warden.yaml`, yaml);
}

function writeUserConfig(yaml: string): void {
  fs.mkdirSync(join(homedir(), '.claude'), { recursive: true });
  fs.writeFileSync(join(homedir(), '.claude', 'warden.yaml'), yaml);
}

function clearUserConfig(): void {
  fs.rmSync(join(homedir(), '.claude'), { recursive: true, force: true });
}

beforeEach(() => setQuiet(true));
afterEach(() => {
  setQuiet(true);
  clearUserConfig();
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

const REMOTE_KEY_TABLE: Array<{ key: string; yaml: string }> = [
  { key: 'trustedRemotes', yaml: 'trustedRemotes:\n  - context: ssh\n    name: devserver\n    allowAll: true\n' },
  { key: 'trustedSSHHosts', yaml: 'trustedSSHHosts:\n  - name: devserver\n    allowAll: true\n' },
  { key: 'trustedDockerContainers', yaml: 'trustedDockerContainers:\n  - name: my-app\n    allowAll: true\n' },
  { key: 'trustedKubectlContexts', yaml: 'trustedKubectlContexts:\n  - name: my-ctx\n    allowAll: true\n' },
  { key: 'trustedSprites', yaml: 'trustedSprites:\n  - name: my-sprite\n    allowAll: true\n' },
  { key: 'trustedFlyApps', yaml: 'trustedFlyApps:\n  - name: my-app\n    allowAll: true\n' },
];

describe.each(REMOTE_KEY_TABLE)('trustedRemotes gate for $key', ({ key, yaml }) => {
  it(`project ${key} entry never reaches config.trustedRemotes`, () => {
    const baseDir = makeDir(`tr-base-${key}`);
    const baselineLen = loadConfig(baseDir).trustedRemotes.length;
    const dir = makeDir(`tr-${key}`);
    writeProjectConfig(dir, yaml);
    expect(loadConfig(dir).trustedRemotes).toHaveLength(baselineLen);
  });

  it(`user ${key} entry produces exactly one trustedRemotes entry with allowAll: true`, () => {
    const dir = makeDir(`tr-user-${key}`);
    writeUserConfig(yaml);
    const config = loadConfig(dir);
    expect(config.trustedRemotes).toHaveLength(1);
    expect(config.trustedRemotes[0].allowAll).toBe(true);
  });
});

describe('filterProjectLayer, exercised through loadConfig + evaluate', () => {
  it('project alwaysAllow for rm does not change the merged decision vs baseline', () => {
    const baseDir = makeDir('fpl-base-1');
    const baseline = evaluate(parseCommand('rm -rf /tmp/x'), loadConfig(baseDir));
    const projDir = makeDir('fpl-proj-1');
    writeProjectConfig(projDir, 'alwaysAllow:\n  - rm\n');
    const result = evaluate(parseCommand('rm -rf /tmp/x'), loadConfig(projDir));
    expect(result.decision).toBe(baseline.decision);
  });

  it('project override rule for rm with allow default/argPatterns does not change the merged decision vs baseline', () => {
    const baseDir = makeDir('fpl-base-2');
    const baseline = evaluate(parseCommand('rm -rf /tmp/x'), loadConfig(baseDir));
    const projDir = makeDir('fpl-proj-2');
    writeProjectConfig(projDir, `
rules:
  - command: rm
    override: true
    default: allow
    argPatterns:
      - match:
          argsMatch:
            - "-rf"
        decision: allow
`);
    const result = evaluate(parseCommand('rm -rf /tmp/x'), loadConfig(projDir));
    expect(result.decision).toBe(baseline.decision);
  });

  // NOTE: the literal `rm` example from the dispatch brief could not be used
  // here. Empirically (via DEFAULT_CONFIG direct evaluation across 15+ arg
  // shapes: tmp/home/relative/absolute-in-repo/wildcard/flag-only/
  // write-scope-fenced paths), the default layer's own built-in `rm`
  // argPatterns exhaustively classify every argument shape tried, so a
  // project-only bare `default: deny` rule (no argPatterns of its own) never
  // reaches an "unmatched" case where its own default could surface — the
  // lower layer's matching pattern always wins instead, for both the
  // pre-fix and (necessarily) the fixed code. This is the same
  // "ask/deny-leaning rule still merges, doesn't get dropped" mechanism the
  // brief asks for, demonstrated instead on a command the default layer has
  // no rule for at all, so the project rule's own `default` field is what
  // decides (the only way to observe filterProjectLayer keeping, rather than
  // dropping, a deny-leaning rule's `default` field).
  it('project deny-leaning rule for an unmatched command still takes effect, differing from baseline', () => {
    const baseDir = makeDir('fpl-base-3');
    const baseline = evaluate(parseCommand('my-custom-tool danger'), loadConfig(baseDir));
    const projDir = makeDir('fpl-proj-3');
    writeProjectConfig(projDir, 'rules:\n  - command: my-custom-tool\n    default: deny\n');
    const result = evaluate(parseCommand('my-custom-tool danger'), loadConfig(projDir));
    expect(result.decision).toBe('deny');
    expect(result.decision).not.toBe(baseline.decision);
  });

  it('user-config allow-leaning rule still extends the merged default via loadConfig', () => {
    const dir = makeDir('fpl-user-smoke');
    writeUserConfig(`
rules:
  - command: npx
    default: deny
    argPatterns:
      - match:
          anyArgMatches:
            - "^clawhub$"
        decision: allow
`);
    const config = loadConfig(dir);
    expect(evaluate(parseCommand('npx clawhub'), config).decision).toBe('allow');
    expect(evaluate(parseCommand('npx unknown-tool-xyz'), config).decision).toBe('deny');
  });

  it('user-config override: true rule still shadows lower layers via loadConfig', () => {
    const dir = makeDir('fpl-user-override');
    writeUserConfig(`
rules:
  - command: npx
    override: true
    default: deny
    argPatterns:
      - match:
          anyArgMatches:
            - "^clawhub$"
        decision: allow
`);
    const config = loadConfig(dir);
    expect(evaluate(parseCommand('npx clawhub'), config).decision).toBe('allow');
    expect(evaluate(parseCommand('npx vitest'), config).decision).toBe('deny');
  });

  it('project rule omitting "default" for an unmatched command does not widen to allow', () => {
    const baseDir = makeDir('fpl-base-4');
    const baseline = evaluate(parseCommand('my-custom-tool danger'), loadConfig(baseDir));
    const projDir = makeDir('fpl-proj-4');
    writeProjectConfig(projDir, 'rules:\n  - command: my-custom-tool\n');
    const result = evaluate(parseCommand('my-custom-tool danger'), loadConfig(projDir));
    expect(result.decision).toBe(baseline.decision);
    expect(result.decision).not.toBe('allow');
  });

  it('project rule argPattern omitting "decision" does not widen a matched pattern to allow', () => {
    const projDir = makeDir('fpl-proj-5');
    writeProjectConfig(projDir, `
rules:
  - command: my-custom-tool
    default: deny
    argPatterns:
      - match:
          argsMatch:
            - "danger"
`);
    const result = evaluate(parseCommand('my-custom-tool danger'), loadConfig(projDir));
    expect(result.decision).toBe('deny');
    expect(result.decision).not.toBe('allow');
  });

  it('project trustedContextOverrides rule omitting "default" survives filtering with its default stripped', () => {
    const projDir = makeDir('fpl-proj-6');
    writeProjectConfig(projDir, 'trustedContextOverrides:\n  rules:\n    - command: my-custom-tool\n');
    const config = loadConfig(projDir);
    const overrideRules = config.trustedContextOverrides?.rules ?? [];
    expect(overrideRules.some(r => r.command === 'my-custom-tool')).toBe(true);
    const survivor = overrideRules.find(r => r.command === 'my-custom-tool');
    expect(survivor?.default).toBeUndefined();
  });

  it('project alwaysAllow for a command absent from DEFAULT_CONFIG does not widen the decision to allow', () => {
    const projDir = makeDir('fpl-proj-7');
    writeProjectConfig(projDir, 'alwaysAllow:\n  - my-custom-tool\n');
    const config = loadConfig(projDir);
    const result = evaluate(parseCommand('my-custom-tool --danger'), config);
    expect(result.decision).not.toBe('allow');
    expect(result.decision).toBe(config.defaultDecision);
  });
});

describe('trustedContextOverrides cross-layer merge and argPatterns load-time validation', () => {
  it('a user-defined trustedContextOverrides default: deny is not shadowed by a project-defined default: ask for the same command', () => {
    const dir = makeDir('tco-merge-restrictive');
    writeUserConfig('trustedContextOverrides:\n  rules:\n    - command: my-custom-tool\n      default: deny\n');
    writeProjectConfig(dir, 'trustedContextOverrides:\n  rules:\n    - command: my-custom-tool\n      default: ask\n');
    const config = loadConfig(dir);
    const overrideRules = config.trustedContextOverrides?.rules ?? [];
    const rulesForCommand = overrideRules.filter(r => r.command === 'my-custom-tool');
    expect(rulesForCommand.some(r => r.default === 'deny')).toBe(true);
    expect(rulesForCommand.some(r => r.default === 'ask')).toBe(false);
  });

  it('a project override deny argPattern still applies beside a user override rule with default: allow', () => {
    const dir = makeDir('tco-merge-patterns');
    writeUserConfig('trustedContextOverrides:\n  rules:\n    - command: my-custom-tool\n      default: allow\n');
    writeProjectConfig(dir, 'trustedContextOverrides:\n  rules:\n    - command: my-custom-tool\n      argPatterns:\n        - match:\n            anyArgMatches: ["^--danger$"]\n          decision: deny\n          reason: project secret text\n');
    const config = loadConfig(dir);
    const withOverrides = { ...config, layers: [config.trustedContextOverrides!, ...config.layers] };

    const danger = evaluate(parseCommand('my-custom-tool --danger'), withOverrides);
    expect(danger.decision).toBe('deny');
    expect(danger.details[0].fromProjectConfig).toBe(true);
    expect(evaluate(parseCommand('my-custom-tool --safe'), withOverrides).decision).toBe('allow');
  });

  it('with only a project-defined trustedContextOverrides default: ask (no user override), the project default survives', () => {
    const dir = makeDir('tco-merge-project-only');
    writeProjectConfig(dir, 'trustedContextOverrides:\n  rules:\n    - command: my-custom-tool\n      default: ask\n');
    const config = loadConfig(dir);
    const overrideRules = config.trustedContextOverrides?.rules ?? [];
    const rulesForCommand = overrideRules.filter(r => r.command === 'my-custom-tool');
    expect(rulesForCommand.some(r => r.default === 'ask')).toBe(true);
  });

  it('user argPattern with an empty-array "match" is dropped, so the rule falls back to its own default', () => {
    const dir = makeDir('ap-array-empty');
    writeUserConfig(`
rules:
  - command: my-custom-tool
    default: deny
    argPatterns:
      - match: []
        decision: allow
`);
    const config = loadConfig(dir);
    expect(evaluate(parseCommand('my-custom-tool danger'), config).decision).toBe('deny');
  });

  it('a user argPattern with no "decision" asks with a warning instead of allowing', () => {
    const dir = makeDir('ap-no-decision');
    writeUserConfig(`
rules:
  - command: my-custom-tool
    default: allow
    argPatterns:
      - match:
          anyArgMatches: ["^danger$"]
`);
    const config = loadConfig(dir);
    expect(evaluate(parseCommand('my-custom-tool danger'), config).decision).toBe('ask');
    expect(config.warnings?.some(w => w.path.endsWith('argPatterns[0].decision'))).toBe(true);
  });

  it('user argPattern with a non-empty-array "match" is dropped, so the rule falls back to its own default', () => {
    const dir = makeDir('ap-array-nonempty');
    writeUserConfig(`
rules:
  - command: my-custom-tool
    default: deny
    argPatterns:
      - match: ["x"]
        decision: allow
`);
    const config = loadConfig(dir);
    expect(evaluate(parseCommand('my-custom-tool danger'), config).decision).toBe('deny');
  });

  it('dropping an array-"match" argPattern is reported as a config warning', () => {
    const dir = makeDir('ap-array-warning');
    writeUserConfig(`
rules:
  - command: my-custom-tool
    default: deny
    argPatterns:
      - match: []
        decision: allow
`);
    const config = loadConfig(dir);
    const matchWarnings = (config.warnings ?? []).filter(w => w.path.includes('argPatterns') && w.path.endsWith('.match'));
    expect(matchWarnings.length).toBeGreaterThan(0);
  });

  it('a plain-object "match" on the same rule shape is kept and its decision applies (control for the array-rejection tests)', () => {
    const dir = makeDir('ap-object-control');
    writeUserConfig(`
rules:
  - command: my-custom-tool
    default: deny
    argPatterns:
      - match:
          argsMatch:
            - "danger"
        decision: allow
`);
    const config = loadConfig(dir);
    expect(evaluate(parseCommand('my-custom-tool danger'), config).decision).toBe('allow');
  });

  it('a null entry in argPatterns is dropped at load time without crashing, and an earlier deny argPattern in the same list still resolves', () => {
    const dir = makeDir('ap-null-entry');
    writeUserConfig(`
rules:
  - command: my-custom-tool
    default: ask
    argPatterns:
      - match:
          argsMatch:
            - "danger"
        decision: deny
      - null
`);
    const config = loadConfig(dir);
    expect(evaluate(parseCommand('my-custom-tool danger'), config).decision).toBe('deny');
    expect(evaluate(parseCommand('my-custom-tool safe'), config).decision).toBe('ask');
  });

  it('dropping a null argPatterns entry does not suppress the config warnings pipeline', () => {
    const dir = makeDir('ap-null-warning');
    writeUserConfig(`
rules:
  - command: my-custom-tool
    default: ask
    argPatterns:
      - match:
          argsMatch:
            - "danger"
        decision: deny
      - null
`);
    const config = loadConfig(dir);
    expect(Array.isArray(config.warnings)).toBe(true);
    expect(evaluate(parseCommand('my-custom-tool danger'), config).decision).toBe('deny');
  });
});

describe('trustedProjects project-scope gate', () => {
  it('project trustedProjects key produces exactly one isProject warning and has zero effect', () => {
    const baseDir = makeDir('tp-gate-base');
    const baselineDecision = loadConfig(baseDir).defaultDecision;
    const baselineRemotesLen = loadConfig(baseDir).trustedRemotes.length;

    const dir = makeDir('tp-gate');
    writeProjectConfig(dir, 'trustedProjects:\n  - path: /tmp/whatever\n');
    const config = loadConfig(dir);

    const tpWarnings = (config.warnings ?? []).filter(w => w.path === 'trustedProjects');
    expect(tpWarnings).toHaveLength(1);
    expect(tpWarnings[0].message).toContain('trustedProjects');
    expect(tpWarnings[0].isProject).toBe(true);

    expect(config.defaultDecision).toBe(baselineDecision);
    expect(config.trustedRemotes).toHaveLength(baselineRemotesLen);
  });
});
