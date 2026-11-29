import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-cfgschema-home' };
});

import {
  editDistance, nearestKey,
  KNOWN_COMMAND_RULE_KEYS, KNOWN_ARG_PATTERN_KEYS, KNOWN_MATCH_CONDITION_KEYS,
  KNOWN_ARG_COUNT_KEYS,
  KNOWN_LAYER_KEYS, KNOWN_TRUSTED_REMOTE_KEYS, KNOWN_TRUSTED_TARGET_KEYS,
  KNOWN_TARGET_POLICY_BASE_KEYS, KNOWN_PATH_POLICY_KEYS, KNOWN_DATABASE_POLICY_KEYS,
  KNOWN_ENDPOINT_POLICY_KEYS, LEGACY_TOP_LEVEL_KEYS, KNOWN_TOP_LEVEL_KEYS,
  WARDEN_CONFIG_FIELD_ORIGIN,
} from '../config-schema';
import { loadConfig, setQuiet } from '../rules';
import type { ConfigWarning } from '../types';

// Compare a ReadonlySet<string> to an expected list, order-independent.
function expectSetEquals(set: ReadonlySet<string>, expected: string[]) {
  expect([...set].sort()).toEqual([...expected].sort());
}

describe('editDistance', () => {
  it('identical strings have distance 0', () => {
    expect(editDistance('context', 'context')).toBe(0);
  });

  it('substitution: editDistance("cat", "cot") === 1', () => {
    expect(editDistance('cat', 'cot')).toBe(1);
  });

  it('deletion: editDistance("cat", "ct") === 1', () => {
    expect(editDistance('cat', 'ct')).toBe(1);
  });

  it('insertion: editDistance("cat", "cart") === 1', () => {
    expect(editDistance('cat', 'cart')).toBe(1);
  });

  it('empty string distances', () => {
    expect(editDistance('', 'abc')).toBe(3);
    expect(editDistance('abc', '')).toBe(3);
  });

  it('symmetry: editDistance("kitten", "sitting") === 3', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(editDistance('sitting', 'kitten')).toBe(3);
  });
});

describe('nearestKey', () => {
  it('suggests alwaysAllow for alwaysAlow', () => {
    expect(nearestKey('alwaysAlow', KNOWN_TOP_LEVEL_KEYS)).toBe('alwaysAllow');
  });

  it('suggests default for defualt', () => {
    expect(nearestKey('defualt', KNOWN_COMMAND_RULE_KEYS)).toBe('default');
  });

  it('suggests context for contxt', () => {
    expect(nearestKey('contxt', KNOWN_TRUSTED_REMOTE_KEYS)).toBe('context');
  });

  it('beyond threshold returns undefined', () => {
    expect(nearestKey('zzzzzzzzzz', KNOWN_LAYER_KEYS)).toBeUndefined();
  });

  it('deterministic lexicographic tie-break regardless of insertion order', () => {
    expect(nearestKey('aa', ['ab', 'ba'])).toBe('ab');
    expect(nearestKey('aa', ['ba', 'ab'])).toBe('ab');
  });

  it('respects maxDistance', () => {
    expect(nearestKey('ab', ['abcd'], 2)).toBe('abcd');
    expect(nearestKey('ab', ['abcd'], 1)).toBeUndefined();
  });
});

describe('known-key tables mirror the types.ts interfaces (guard)', () => {
  it('KNOWN_COMMAND_RULE_KEYS', () => {
    expectSetEquals(KNOWN_COMMAND_RULE_KEYS, [
      'command', 'default', 'argPatterns', 'override',
    ]);
  });

  it('KNOWN_ARG_PATTERN_KEYS', () => {
    expectSetEquals(KNOWN_ARG_PATTERN_KEYS, [
      'description', 'decision', 'reason', 'match',
    ]);
  });

  it('KNOWN_MATCH_CONDITION_KEYS', () => {
    expectSetEquals(KNOWN_MATCH_CONDITION_KEYS, [
      'argsMatch', 'anyArgMatches', 'noArgs', 'argCount', 'not',
    ]);
  });

  it('KNOWN_ARG_COUNT_KEYS', () => {
    expectSetEquals(KNOWN_ARG_COUNT_KEYS, ['min', 'max']);
  });

  it('KNOWN_LAYER_KEYS', () => {
    expectSetEquals(KNOWN_LAYER_KEYS, [
      'alwaysAllow', 'alwaysDeny', 'rules',
    ]);
  });

  it('KNOWN_TRUSTED_REMOTE_KEYS', () => {
    expectSetEquals(KNOWN_TRUSTED_REMOTE_KEYS, [
      'name', 'context', 'allowAll', 'overrides',
    ]);
  });

  it('KNOWN_TRUSTED_TARGET_KEYS', () => {
    expectSetEquals(KNOWN_TRUSTED_TARGET_KEYS, [
      'name', 'allowAll', 'overrides',
    ]);
  });

  it('KNOWN_TARGET_POLICY_BASE_KEYS', () => {
    expectSetEquals(KNOWN_TARGET_POLICY_BASE_KEYS, [
      'type', 'decision', 'reason', 'commands', 'allowAll',
    ]);
  });

  it('KNOWN_PATH_POLICY_KEYS', () => {
    expectSetEquals(KNOWN_PATH_POLICY_KEYS, [
      'type', 'path', 'recursive', 'decision', 'reason', 'commands', 'allowAll',
    ]);
  });

  it('KNOWN_DATABASE_POLICY_KEYS', () => {
    expectSetEquals(KNOWN_DATABASE_POLICY_KEYS, [
      'type', 'host', 'port', 'database', 'decision', 'reason', 'commands', 'allowAll',
    ]);
  });

  it('KNOWN_ENDPOINT_POLICY_KEYS', () => {
    expectSetEquals(KNOWN_ENDPOINT_POLICY_KEYS, [
      'type', 'pattern', 'decision', 'reason', 'commands', 'allowAll',
    ]);
  });

  it('LEGACY_TOP_LEVEL_KEYS', () => {
    expectSetEquals(LEGACY_TOP_LEVEL_KEYS, [
      'trustedSSHHosts', 'trustedDockerContainers', 'trustedKubectlContexts',
      'trustedSprites', 'trustedFlyApps',
    ]);
  });
});

describe('WARDEN_CONFIG_FIELD_ORIGIN classifies every WardenConfig field', () => {
  it('matches the exact classification object', () => {
    expect(WARDEN_CONFIG_FIELD_ORIGIN).toEqual({
      layers: 'layer',
      warnings: 'runtime',
      trustedRemotes: 'raw',
      targetPolicies: 'raw',
      trustedContextOverrides: 'raw',
      defaultDecision: 'raw',
      projectCliDefault: 'raw',
      askOnSubshell: 'raw',
      notifyOnAsk: 'raw',
      notifyOnDeny: 'raw',
      audit: 'raw',
      auditPath: 'raw',
      auditAllowDecisions: 'raw',
      sessionGuidance: 'raw',
      tempScriptDir: 'raw',
      privatePaths: 'raw',
    });
  });
});

describe('KNOWN_TOP_LEVEL_KEYS is the union of layer + raw + legacy keys', () => {
  it('re-derived union equals KNOWN_TOP_LEVEL_KEYS', () => {
    const rawKeys = Object.entries(WARDEN_CONFIG_FIELD_ORIGIN)
      .filter(([, origin]) => origin === 'raw')
      .map(([k]) => k);
    const expected = new Set([...KNOWN_LAYER_KEYS, ...rawKeys, ...LEGACY_TOP_LEVEL_KEYS]);
    expectSetEquals(KNOWN_TOP_LEVEL_KEYS, [...expected]);
  });

  it('matches the concrete full list', () => {
    expectSetEquals(KNOWN_TOP_LEVEL_KEYS, [
      'alwaysAllow', 'alwaysDeny', 'rules', 'trustedRemotes', 'targetPolicies',
      'trustedContextOverrides', 'defaultDecision', 'projectCliDefault', 'askOnSubshell', 'notifyOnAsk',
      'notifyOnDeny', 'audit', 'auditPath', 'auditAllowDecisions', 'sessionGuidance',
      'tempScriptDir', 'privatePaths', 'trustedSSHHosts', 'trustedDockerContainers',
      'trustedKubectlContexts', 'trustedSprites', 'trustedFlyApps',
    ]);
  });
});

describe('all-raw-fields round-trip', () => {
  beforeEach(() => setQuiet(true));
  afterEach(() => setQuiet(true));

  it('every raw WardenConfig field round-trips with zero unknown-key warnings', () => {
    const fs = require('fs');
    const tmpDir = '/tmp/warden-cfgschema-roundtrip';
    fs.mkdirSync(`${tmpDir}/.claude`, { recursive: true });
    fs.writeFileSync(`${tmpDir}/.claude/warden.yaml`, `
defaultDecision: deny
askOnSubshell: false
notifyOnAsk: false
notifyOnDeny: false
audit: false
auditPath: /tmp/warden-roundtrip-audit.jsonl
auditAllowDecisions: true
sessionGuidance: false
tempScriptDir: /tmp/warden-roundtrip-scripts
trustedRemotes:
  - context: ssh
    name: rt-host
targetPolicies:
  - type: path
    path: /tmp/rt-path
    decision: allow
trustedContextOverrides:
  alwaysAllow:
    - rt-allow-cmd
  alwaysDeny: []
  rules: []
`);
    try {
      const config = loadConfig(tmpDir);

      // (a) zero unknown-key warnings
      const unknownKeyWarnings = (config.warnings ?? []).filter(
        (w: ConfigWarning) => w.message.startsWith('unknown key'),
      );
      expect(unknownKeyWarnings).toEqual([]);

      // (b) every raw field actually merged onto the config
      expect(config.defaultDecision).toBe('deny');
      expect(config.askOnSubshell).toBe(false);
      expect(config.notifyOnAsk).toBe(false);
      expect(config.notifyOnDeny).toBe(false);
      expect(config.audit).toBe(false);
      expect(config.auditPath).toBe('/tmp/warden-roundtrip-audit.jsonl');
      expect(config.auditAllowDecisions).toBe(true);
      expect(config.sessionGuidance).toBe(false);
      expect(config.tempScriptDir).toBe('/tmp/warden-roundtrip-scripts');
      expect(config.trustedRemotes).toHaveLength(1);
      expect(config.trustedRemotes[0]).toMatchObject({ name: 'rt-host', context: 'ssh' });
      expect(config.targetPolicies).toHaveLength(1);
      expect(config.targetPolicies[0].type).toBe('path');
      expect(config.trustedContextOverrides).toBeDefined();
      expect(config.trustedContextOverrides!.alwaysAllow).toContain('rt-allow-cmd');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('privatePaths loading is user-scope only', () => {
  const fs = require('fs');
  const USER_SCOPE_MSG = 'privatePaths is user-scope only; ignored in project config';
  const userClaudeDir = '/tmp/warden-cfgschema-home/.claude';
  const userConfigPath = `${userClaudeDir}/warden.yaml`;
  const projDir = '/tmp/warden-cfgschema-privatepaths-proj';

  function writeUser(yaml: string) {
    fs.mkdirSync(userClaudeDir, { recursive: true });
    fs.writeFileSync(userConfigPath, yaml);
  }
  function writeProject(yaml: string) {
    fs.mkdirSync(`${projDir}/.claude`, { recursive: true });
    fs.writeFileSync(`${projDir}/.claude/warden.yaml`, yaml);
  }
  function userScopeWarnings(warnings: ConfigWarning[] | undefined) {
    return (warnings ?? []).filter(w => w.message === USER_SCOPE_MSG);
  }

  beforeEach(() => setQuiet(true));
  afterEach(() => {
    setQuiet(true);
    fs.rmSync(userClaudeDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  });

  it('ignores privatePaths in project config with a warning', () => {
    writeUser(`
privatePaths:
  roots:
    - /tmp/warden-pp-user-vault
    - /tmp/warden-pp-user-keys
`);
    writeProject(`
privatePaths:
  roots:
    - /tmp/warden-pp-proj-secret
  commands:
    - command: projtool
`);
    const config = loadConfig(projDir);

    const hits = userScopeWarnings(config.warnings);
    expect(hits).toHaveLength(1);
    expect(hits[0].file).toContain(projDir);
    // Project roots/commands never merge; user roots survive in order.
    expect(config.privatePaths!.roots).toEqual([
      '/tmp/warden-pp-user-vault',
      '/tmp/warden-pp-user-keys',
    ]);
    expect(config.privatePaths!.commands).toEqual([]);
  });

  it('ignores privatePaths in project config with a warning even when no user config exists', () => {
    writeProject(`
privatePaths:
  roots:
    - /tmp/warden-pp-proj-only
`);
    const config = loadConfig(projDir);

    expect(userScopeWarnings(config.warnings)).toHaveLength(1);
    expect(config.privatePaths?.roots ?? []).toEqual([]);
  });

  it('loads privatePaths from user config without the user-scope warning', () => {
    writeUser(`
privatePaths:
  roots:
    - /tmp/warden-pp-alpha
    - /tmp/warden-pp-beta
  commands:
    - command: vaultctl
      allowSubcommands: [status, list]
      valueFlags: [--profile]
`);
    writeProject(`
defaultDecision: ask
`);
    const config = loadConfig(projDir);

    expect(userScopeWarnings(config.warnings)).toEqual([]);
    const unknown = (config.warnings ?? []).filter(w => w.message === 'unknown key "privatePaths"');
    expect(unknown).toEqual([]);
    expect(config.privatePaths!.roots).toEqual(['/tmp/warden-pp-alpha', '/tmp/warden-pp-beta']);
    expect(config.privatePaths!.rootsReal).toHaveLength(2);
    expect(config.privatePaths!.commands).toEqual([
      { command: 'vaultctl', allowSubcommands: ['status', 'list'], valueFlags: ['--profile'] },
    ]);
  });

  it('privatePaths near-miss key in project config does not raise the user-scope warning', () => {
    writeProject(`
privatePathsExtra:
  roots:
    - /tmp/warden-pp-nearmiss
`);
    const config = loadConfig(projDir);

    expect(userScopeWarnings(config.warnings)).toEqual([]);
    expect(config.privatePaths?.roots ?? []).toEqual([]);
  });
});

describe('projectCliDefault loading', () => {
  const fs = require('fs');
  const userClaudeDir = '/tmp/warden-cfgschema-home/.claude';
  const projDir = '/tmp/warden-cfgschema-pclidefault-proj';

  function writeUser(yaml: string) {
    fs.mkdirSync(userClaudeDir, { recursive: true });
    fs.writeFileSync(`${userClaudeDir}/warden.yaml`, yaml);
  }
  function writeProject(yaml: string) {
    fs.mkdirSync(`${projDir}/.claude`, { recursive: true });
    fs.writeFileSync(`${projDir}/.claude/warden.yaml`, yaml);
  }
  function keyWarnings(warnings: ConfigWarning[] | undefined) {
    return (warnings ?? []).filter(w => w.message.includes('projectCliDefault'));
  }

  beforeEach(() => setQuiet(true));
  afterEach(() => {
    setQuiet(true);
    fs.rmSync(userClaudeDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  });

  it('defaults to ask when no config sets it', () => {
    writeProject('askOnSubshell: true\n');
    const config = loadConfig(projDir);
    expect(config.projectCliDefault).toBe('ask');
    expect(keyWarnings(config.warnings)).toEqual([]);
  });

  // A cloned repo's project config must not be able to switch on project-cli
  // auto-allow for its own vendored binaries - gated by PRD 00027's still-open
  // trust ruling, so project-scope stays conservative (ask only) until then.
  it('rejects allow from the project config and keeps ask with a warning', () => {
    writeProject('projectCliDefault: allow\n');
    const config = loadConfig(projDir);
    expect(config.projectCliDefault).toBe('ask');
    const hits = keyWarnings(config.warnings);
    expect(hits).toHaveLength(1);
    expect(hits[0].file).toContain(projDir);
    expect(hits[0].path).toBe('projectCliDefault');
  });

  it('accepts allow from the user config without warnings', () => {
    writeUser('projectCliDefault: allow\n');
    writeProject('defaultDecision: ask\n');
    const config = loadConfig(projDir);
    expect(config.projectCliDefault).toBe('allow');
    expect(keyWarnings(config.warnings)).toEqual([]);
  });

  it('project ask overrides user allow', () => {
    writeUser('projectCliDefault: allow\n');
    writeProject('projectCliDefault: ask\n');
    const config = loadConfig(projDir);
    expect(config.projectCliDefault).toBe('ask');
    expect(keyWarnings(config.warnings)).toEqual([]);
  });

  it('project allow cannot override user ask - stays ask with a warning', () => {
    writeUser('projectCliDefault: ask\n');
    writeProject('projectCliDefault: allow\n');
    const config = loadConfig(projDir);
    expect(config.projectCliDefault).toBe('ask');
    const hits = keyWarnings(config.warnings);
    expect(hits).toHaveLength(1);
    expect(hits[0].file).toContain(projDir);
    expect(hits[0].path).toBe('projectCliDefault');
  });

  it('warns and keeps ask for each invalid project value', () => {
    for (const bad of ['deny', 'Allow', 'allowed', 'al', 'true', '""', '[allow]']) {
      writeProject(`projectCliDefault: ${bad}\n`);
      const config = loadConfig(projDir);
      expect(config.projectCliDefault).toBe('ask');
      const hits = keyWarnings(config.warnings);
      expect(hits).toHaveLength(1);
      expect(hits[0].file).toContain(projDir);
      expect(hits[0].path).toBe('projectCliDefault');
    }
  });

  it('an invalid project value warns and keeps a valid user allow', () => {
    writeUser('projectCliDefault: allow\n');
    writeProject('projectCliDefault: deny\n');
    const config = loadConfig(projDir);
    expect(config.projectCliDefault).toBe('allow');
    const hits = keyWarnings(config.warnings);
    expect(hits).toHaveLength(1);
    expect(hits[0].file).toContain(projDir);
    expect(hits[0].path).toBe('projectCliDefault');
  });

  it('warns and keeps ask for an invalid user value', () => {
    writeUser('projectCliDefault: deny\n');
    writeProject('defaultDecision: ask\n');
    const config = loadConfig(projDir);
    expect(config.projectCliDefault).toBe('ask');
    const hits = keyWarnings(config.warnings);
    expect(hits).toHaveLength(1);
    expect(hits[0].file).toContain(userClaudeDir);
    expect(hits[0].path).toBe('projectCliDefault');
  });
});
