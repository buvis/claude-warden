import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-gate-home' };
});

import { loadConfig, setQuiet } from '../rules';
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
