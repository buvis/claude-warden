import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mutable so one test can move home and re-import rules with vi.resetModules.
// The default never changes, so every statically imported test sees this home.
const mockHome = vi.hoisted(() => ({ dir: '/tmp/warden-gate-home' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => mockHome.dir };
});

import { loadConfig, setQuiet } from '../rules';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import type { ConfigWarning, WardenConfig } from '../types';

describe('mergeNonLayerFields: project-config gating', () => {
  const fs = require('fs');
  const userClaudeDir = '/tmp/warden-gate-home/.claude';
  const projDir = '/tmp/warden-gate-proj';
  const baselineDir = '/tmp/warden-gate-baseline';

  function writeUser(yaml: string) {
    fs.mkdirSync(userClaudeDir, { recursive: true });
    fs.writeFileSync(`${userClaudeDir}/warden.yaml`, yaml);
  }
  function writeProject(yaml: string) {
    fs.mkdirSync(`${projDir}/.claude`, { recursive: true });
    fs.writeFileSync(`${projDir}/.claude/warden.yaml`, yaml);
  }
  function projectWarnings(warnings: ConfigWarning[] | undefined) {
    return (warnings ?? []).filter(w => w.file.includes(projDir));
  }
  function userWarnings(warnings: ConfigWarning[] | undefined) {
    return (warnings ?? []).filter(w => w.file.includes(userClaudeDir));
  }

  beforeEach(() => {
    setQuiet(true);
    fs.mkdirSync(baselineDir, { recursive: true });
  });
  afterEach(() => {
    setQuiet(true);
    fs.rmSync(userClaudeDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(baselineDir, { recursive: true, force: true });
  });

  type GatedField =
    | 'defaultDecision'
    | 'sessionGuidance'
    | 'auditPath'
    | 'audit'
    | 'auditAllowDecisions'
    | 'tempScriptDir';

  interface GatedCase {
    field: GatedField;
    validYaml: string;
    invalidYaml: string;
    /** Whether the *current* (pre-gating) merge code reports a warning for an
     *  invalid value of this field when it comes from the user config.
     *  defaultDecision/sessionGuidance/tempScriptDir warn; audit/auditPath/
     *  auditAllowDecisions silently no-op on a type mismatch (no else branch). */
    warnsOnInvalidFromUser: boolean;
  }

  const cases: GatedCase[] = [
    { field: 'defaultDecision', validYaml: 'defaultDecision: deny\n', invalidYaml: 'defaultDecision: nonsense\n', warnsOnInvalidFromUser: true },
    { field: 'sessionGuidance', validYaml: 'sessionGuidance: "custom text"\n', invalidYaml: 'sessionGuidance: 42\n', warnsOnInvalidFromUser: true },
    { field: 'tempScriptDir', validYaml: 'tempScriptDir: "/tmp/scripts"\n', invalidYaml: 'tempScriptDir: ""\n', warnsOnInvalidFromUser: true },
    { field: 'auditPath', validYaml: 'auditPath: "/tmp/audit.log"\n', invalidYaml: 'auditPath: true\n', warnsOnInvalidFromUser: false },
    { field: 'audit', validYaml: 'audit: false\n', invalidYaml: 'audit: "yes"\n', warnsOnInvalidFromUser: false },
    { field: 'auditAllowDecisions', validYaml: 'auditAllowDecisions: true\n', invalidYaml: 'auditAllowDecisions: "yes"\n', warnsOnInvalidFromUser: false },
  ];

  describe.each(cases)('six no-exception fields: $field', ({ field, validYaml, invalidYaml, warnsOnInvalidFromUser }) => {
    it('project-set with a valid value has zero effect and emits no warning', () => {
      const baseline = loadConfig(baselineDir);
      writeProject(validYaml);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).toEqual(baseline[field]);
      expect(projectWarnings(config.warnings)).toEqual([]);
    });

    it('project-set with an invalid value is still silently dropped (no warning at all)', () => {
      const baseline = loadConfig(baselineDir);
      writeProject(invalidYaml);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).toEqual(baseline[field]);
      expect(projectWarnings(config.warnings)).toEqual([]);
    });

    it('user-set with a valid value still overrides the default', () => {
      const baseline = loadConfig(baselineDir);
      writeUser(validYaml);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).not.toEqual(baseline[field]);
      expect(userWarnings(config.warnings)).toEqual([]);
    });

    if (warnsOnInvalidFromUser) {
      it('user-set with an invalid value still warns and the value stays at default', () => {
        const baseline = loadConfig(baselineDir);
        writeUser(invalidYaml);
        const config: WardenConfig = loadConfig(projDir);
        expect(config[field]).toEqual(baseline[field]);
        const hits = userWarnings(config.warnings);
        expect(hits).toHaveLength(1);
        expect(hits[0].path).toBe(field);
        expect(hits[0].isProject).toBe(false);
      });
    } else {
      it('user-set with an invalid value is silently ignored (pre-existing, unchanged behavior) and the value stays at default', () => {
        const baseline = loadConfig(baselineDir);
        writeUser(invalidYaml);
        const config: WardenConfig = loadConfig(projDir);
        expect(config[field]).toEqual(baseline[field]);
        expect(userWarnings(config.warnings)).toEqual([]);
      });
    }
  });

  it('a project config setting all six gated fields at once has zero effect for every one of them', () => {
    const baseline = loadConfig(baselineDir);
    writeProject(cases.map(c => c.validYaml).join(''));
    const config: WardenConfig = loadConfig(projDir);
    for (const { field } of cases) {
      expect(config[field]).toEqual(baseline[field]);
    }
    expect(projectWarnings(config.warnings)).toEqual([]);
  });

  it('an empty project config leaves every gated field at its baseline with no warnings', () => {
    const baseline = loadConfig(baselineDir);
    writeProject('{}\n');
    const config: WardenConfig = loadConfig(projDir);
    for (const { field } of cases) {
      expect(config[field]).toEqual(baseline[field]);
    }
    expect(projectWarnings(config.warnings)).toEqual([]);
  });

  type BoolField = 'askOnSubshell' | 'notifyOnAsk' | 'notifyOnDeny';
  const boolFields: BoolField[] = ['askOnSubshell', 'notifyOnAsk', 'notifyOnDeny'];

  describe('reports_dropped_project_allow_entries', () => {
    it('alwaysAllow: project config cannot allow; entry ignored, warned at alwaysAllow[0]', () => {
      writeProject('alwaysAllow:\n  - terraform\n');
      const config: WardenConfig = loadConfig(projDir);
      const hits = projectWarnings(config.warnings);
      expect(hits).toHaveLength(1);
      expect(hits[0].path).toBe('alwaysAllow[0]');
      expect(hits[0].message).toContain('project config cannot allow; entry ignored');
    });

    it('rules[].default: allow is dropped, warned at rules[0].default', () => {
      writeProject('rules:\n  - command: mytool\n    default: allow\n');
      const config: WardenConfig = loadConfig(projDir);
      const hits = projectWarnings(config.warnings);
      expect(hits).toHaveLength(1);
      expect(hits[0].path).toBe('rules[0].default');
    });

    it('trustedRemotes[].allowAll: project entry is dropped, warned at trustedRemotes[0]', () => {
      writeProject('trustedRemotes:\n  - context: ssh\n    name: prod\n    allowAll: true\n');
      const config: WardenConfig = loadConfig(projDir);
      const hits = projectWarnings(config.warnings);
      expect(hits).toHaveLength(1);
      expect(hits[0].path).toBe('trustedRemotes[0]');
    });
  });

  describe.each(boolFields)('narrow-only boolean merge: %s', (field) => {
    it('project true with no user value yields true', () => {
      writeProject(`${field}: true\n`);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).toBe(true);
    });

    it('project false against user true leaves it true (project false never overrides)', () => {
      writeUser(`${field}: true\n`);
      writeProject(`${field}: false\n`);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).toBe(true);
    });

    it('project true against user false wins (project true always fires)', () => {
      writeUser(`${field}: false\n`);
      writeProject(`${field}: true\n`);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).toBe(true);
    });

    it('user false with no project value stays false (ordinary user-scope behavior)', () => {
      writeUser(`${field}: false\n`);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).toBe(false);
    });

    it('project false with no user value has zero effect and stays at the (true) default', () => {
      writeProject(`${field}: false\n`);
      const config: WardenConfig = loadConfig(projDir);
      expect(config[field]).toBe(true);
    });
  });
});

describe('loadConfig(cwd): project config lookup from a subdirectory', () => {
  const fs = require('fs');
  const rootDir = '/tmp/warden-gate-walk-root';
  const subDir = `${rootDir}/src`;
  const userClaudeDir = '/tmp/warden-gate-home/.claude';
  const homeSubDir = '/tmp/warden-gate-home/sub';

  const homeRepoDir = '/tmp/warden-gate-home/repo';
  const aboveHomeDir = '/tmp/warden-gate-walk-above-home';

  function writeConfig(dir: string, yaml: string) {
    fs.mkdirSync(`${dir}/.claude`, { recursive: true });
    fs.writeFileSync(`${dir}/.claude/warden.yaml`, yaml);
  }
  function writeJsonConfig(dir: string, json: string) {
    fs.mkdirSync(`${dir}/.claude`, { recursive: true });
    fs.writeFileSync(`${dir}/.claude/warden.json`, json);
  }
  function projectLayers(config: WardenConfig) {
    return config.layers.filter((l: { fromProject?: boolean }) => l.fromProject);
  }

  beforeEach(() => {
    setQuiet(true);
  });
  afterEach(() => {
    setQuiet(true);
    mockHome.dir = '/tmp/warden-gate-home';
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(userClaudeDir, { recursive: true, force: true });
    fs.rmSync(`${rootDir}-nogit`, { recursive: true, force: true });
    fs.rmSync('/tmp/warden-gate-home/.git', { recursive: true, force: true });
    fs.rmSync(homeSubDir, { recursive: true, force: true });
    fs.rmSync(homeRepoDir, { recursive: true, force: true });
    fs.rmSync(aboveHomeDir, { recursive: true, force: true });
  });

  it('finds_project_config_from_a_subdirectory', () => {
    fs.mkdirSync(`${rootDir}/.git`, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(`${rootDir}/a/b/c`, { recursive: true });
    writeConfig(rootDir, 'rules:\n  - command: git\n    default: deny\n');

    const rootResult = evaluate(parseCommand('git status'), loadConfig(rootDir));
    const subResult = evaluate(parseCommand('git status'), loadConfig(subDir));
    const deepResult = evaluate(parseCommand('git status'), loadConfig(`${rootDir}/a/b/c`));

    expect(rootResult.decision).toBe('deny');
    expect(subResult.decision).toBe('deny');
    expect(deepResult.decision).toBe('deny');
  });

  it('finds_a_json_only_project_config_from_a_subdirectory', () => {
    fs.mkdirSync(`${rootDir}/.git`, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    writeJsonConfig(rootDir, '{"rules":[{"command":"toolJson","default":"deny"}]}\n');

    const config = loadConfig(subDir);

    expect(evaluate(parseCommand('toolJson x'), config).decision).toBe('deny');
    expect(projectLayers(config)).toHaveLength(1);
  });

  it('nearer_json_config_beats_farther_yaml_config', () => {
    fs.mkdirSync(`${rootDir}/.git`, { recursive: true });
    fs.mkdirSync(`${rootDir}/a/b`, { recursive: true });
    writeConfig(rootDir, 'rules:\n  - command: toolYaml\n    default: deny\n');
    writeJsonConfig(`${rootDir}/a`, '{"rules":[{"command":"toolJson","default":"deny"}]}\n');

    const config = loadConfig(`${rootDir}/a/b`);

    expect(evaluate(parseCommand('toolJson x'), config).decision).toBe('deny');
    expect(evaluate(parseCommand('toolYaml x'), config).decision).not.toBe('deny');
  });

  it('git_file_marks_the_repository_root_like_a_git_directory', () => {
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(`${rootDir}/.git`, 'gitdir: /somewhere\n');
    writeConfig(rootDir, 'rules:\n  - command: git\n    default: deny\n');

    const config = loadConfig(subDir);

    expect(evaluate(parseCommand('git status'), config).decision).toBe('deny');
    expect(projectLayers(config)).toHaveLength(1);
  });

  it('nearest_project_config_wins', () => {
    fs.mkdirSync(`${rootDir}/.git`, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    writeConfig(rootDir, 'rules:\n  - command: toolA\n    default: deny\n');
    writeConfig(subDir, 'rules:\n  - command: toolB\n    default: deny\n');

    const config = loadConfig(subDir);
    const toolBResult = evaluate(parseCommand('toolB x'), config);
    const toolAResult = evaluate(parseCommand('toolA x'), config);

    expect(toolBResult.decision).toBe('deny');
    expect(toolAResult.decision).not.toBe('deny');

    // A config in a middle directory (not cwd, not the root) is found and wins.
    fs.mkdirSync(`${rootDir}/a/b`, { recursive: true });
    writeConfig(`${rootDir}/a`, 'rules:\n  - command: toolC\n    default: deny\n');

    const middleConfig = loadConfig(`${rootDir}/a/b`);

    expect(evaluate(parseCommand('toolC x'), middleConfig).decision).toBe('deny');
    expect(evaluate(parseCommand('toolA x'), middleConfig).decision).not.toBe('deny');
  });

  it('a_malformed_nearest_project_config_stops_the_walk_rather_than_falling_through', () => {
    fs.mkdirSync(`${rootDir}/.git`, { recursive: true });
    fs.mkdirSync(`${rootDir}/a/b`, { recursive: true });
    // Farther ancestor: a valid project config.
    writeConfig(rootDir, 'rules:\n  - command: toolRoot\n    default: deny\n');
    // Nearest ancestor: a non-mapping document (a list, not an object) -
    // this is a malformed project config, not "no project config".
    writeConfig(`${rootDir}/a`, '- just\n- a\n- list\n');

    const config = loadConfig(`${rootDir}/a/b`);

    // The walk must stop at the nearest, malformed candidate - it must not
    // silently hand control to the farther ancestor's config.
    expect(evaluate(parseCommand('toolRoot x'), config).decision).not.toBe('deny');
    expect(projectLayers(config)).toHaveLength(0);
  });

  it('does_not_read_config_above_the_repository_root', () => {
    const noGitRoot = `${rootDir}-nogit`;
    const noGitSub = `${noGitRoot}/src`;
    fs.mkdirSync(noGitSub, { recursive: true });
    writeConfig(noGitRoot, 'rules:\n  - command: git\n    default: deny\n');

    const result = evaluate(parseCommand('git status'), loadConfig(noGitSub));

    expect(result.decision).not.toBe('deny');

    // `.git` sits at rootDir/inner; the config one directory above it is not read.
    fs.mkdirSync(`${rootDir}/inner/.git`, { recursive: true });
    fs.mkdirSync(`${rootDir}/inner/src`, { recursive: true });
    writeConfig(rootDir, 'rules:\n  - command: git\n    default: deny\n');

    const innerConfig = loadConfig(`${rootDir}/inner/src`);

    expect(evaluate(parseCommand('git status'), innerConfig).decision).not.toBe('deny');
    expect(projectLayers(innerConfig)).toHaveLength(0);
  });

  it('never_loads_the_user_config_as_a_project_config', () => {
    writeConfig('/tmp/warden-gate-home', 'rules:\n  - command: git\n    default: deny\n');

    const homeConfig = loadConfig('/tmp/warden-gate-home');
    expect(evaluate(parseCommand('git status'), homeConfig).decision).toBe('deny');
    expect(homeConfig.layers.filter((l: { fromProject?: boolean }) => l.fromProject)).toHaveLength(0);

    fs.mkdirSync('/tmp/warden-gate-home/.git', { recursive: true });
    fs.mkdirSync(homeSubDir, { recursive: true });
    const subConfig = loadConfig(homeSubDir);

    expect(evaluate(parseCommand('git status'), subConfig).decision).toBe('deny');
    expect(subConfig.layers.filter((l: { fromProject?: boolean }) => l.fromProject)).toHaveLength(0);

    // A real repository below home still gets its own project config.
    fs.mkdirSync(`${homeRepoDir}/.git`, { recursive: true });
    fs.mkdirSync(`${homeRepoDir}/src`, { recursive: true });
    writeConfig(homeRepoDir, 'rules:\n  - command: toolRepo\n    default: deny\n');

    const repoConfig = loadConfig(`${homeRepoDir}/src`);

    expect(evaluate(parseCommand('toolRepo x'), repoConfig).decision).toBe('deny');
    expect(projectLayers(repoConfig)).toHaveLength(1);
  });

  it('never_resolves_a_symlinked_project_claude_dir_to_the_user_config', () => {
    writeConfig('/tmp/warden-gate-home', 'rules:\n  - command: git\n    default: deny\n');

    const linkedRepoDir = '/tmp/warden-gate-walk-linked-repo';
    fs.mkdirSync(`${linkedRepoDir}/.git`, { recursive: true });
    fs.mkdirSync(`${linkedRepoDir}/src`, { recursive: true });
    fs.symlinkSync('/tmp/warden-gate-home/.claude', `${linkedRepoDir}/.claude`);

    try {
      const config = loadConfig(`${linkedRepoDir}/src`);

      // The symlinked `.claude` resolves to the user's own config, so it must
      // not be loaded as a second, project-sourced layer - only the real
      // user config (loaded independently via the unresolved home path)
      // supplies the `deny`.
      expect(evaluate(parseCommand('git status'), config).decision).toBe('deny');
      expect(projectLayers(config)).toHaveLength(0);
    } finally {
      fs.rmSync(linkedRepoDir, { recursive: true, force: true });
    }
  });

  it('never_reads_a_project_config_above_the_home_directory', async () => {
    // home is one level below a `.git` root. A fresh rules module reads the
    // moved home whether it calls homedir() at load time or at call time.
    const home = `${aboveHomeDir}/home`;
    fs.mkdirSync(`${aboveHomeDir}/.git`, { recursive: true });
    fs.mkdirSync(`${home}/sub`, { recursive: true });
    writeConfig(aboveHomeDir, 'rules:\n  - command: toolAbove\n    default: deny\n');
    writeConfig(home, 'rules:\n  - command: toolUser\n    default: deny\n');
    mockHome.dir = home;
    vi.resetModules();
    const fresh = await import('../rules');
    fresh.setQuiet(true);

    const config = fresh.loadConfig(`${home}/sub`);

    // Proves the fresh module sees the moved home: its user config loads.
    expect(evaluate(parseCommand('toolUser x'), config).decision).toBe('deny');
    expect(evaluate(parseCommand('toolAbove x'), config).decision).not.toBe('deny');
    expect(projectLayers(config)).toHaveLength(0);
  });
});
