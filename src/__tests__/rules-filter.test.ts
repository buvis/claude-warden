import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-filter-home' };
});

import { loadConfig, setQuiet } from '../rules';
import type { ConfigWarning } from '../types';

describe('project config filtering: rules, argPatterns, targetPolicies', () => {
  const fs = require('fs');
  const homeDir = '/tmp/warden-filter-home';
  const projDir = '/tmp/warden-filter-proj';

  function writeProject(yaml: string) {
    fs.mkdirSync(`${projDir}/.claude`, { recursive: true });
    fs.writeFileSync(`${projDir}/.claude/warden.yaml`, yaml);
  }
  function projectWarnings(warnings: ConfigWarning[] | undefined) {
    return (warnings ?? []).filter(w => w.file.includes(projDir));
  }

  beforeEach(() => setQuiet(true));
  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  });

  it('keeps a project rule without default, stripped to its ask/deny patterns', () => {
    writeProject([
      'rules:',
      '  - command: mytool',
      '    argPatterns:',
      '      - match: { anyArgMatches: ["^safe$"] }',
      '        decision: allow',
      '      - match: { anyArgMatches: ["^risky$"] }',
      '        decision: ask',
      '      - match: { anyArgMatches: ["^boom$"] }',
      '        decision: deny',
      '',
    ].join('\n'));
    const config = loadConfig(projDir);
    const projectLayer = config.layers[0];
    expect(projectLayer.fromProject).toBe(true);
    const rule = projectLayer.rules.find(r => r.command === 'mytool');
    expect(rule).toBeDefined();
    expect('default' in rule!).toBe(false);
    expect(rule!.override).toBe(false);
    expect(rule!.argPatterns!.map(p => p.decision)).toEqual(['ask', 'deny']);
  });

  it('stamps fromProject on the project trustedContextOverrides layer', () => {
    writeProject([
      'trustedContextOverrides:',
      '  rules:',
      '    - command: mytool',
      '      default: deny',
      '',
    ].join('\n'));
    const config = loadConfig(projDir);
    expect(config.trustedContextOverrides?.fromProject).toBe(true);
    expect(config.trustedContextOverrides?.rules.map(r => r.command)).toEqual(['mytool']);
  });

  it('strips "commands" from a project targetPolicies entry and warns', () => {
    writeProject([
      'targetPolicies:',
      '  - type: path',
      '    path: /tmp/warden-filter-target',
      '    decision: deny',
      '    commands: [rm]',
      '',
    ].join('\n'));
    const config = loadConfig(projDir);
    const policy = config.targetPolicies.find(
      p => p.type === 'path' && p.path === '/tmp/warden-filter-target',
    );
    expect(policy).toBeDefined();
    expect('commands' in policy!).toBe(false);
    expect(policy!.fromProject).toBe(true);
    const hits = projectWarnings(config.warnings).filter(w => w.path === 'targetPolicies');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain('"commands"');
    expect(hits[0].isProject).toBe(true);
  });

  it('does not warn for a project targetPolicies entry without "commands"', () => {
    writeProject([
      'targetPolicies:',
      '  - type: path',
      '    path: /tmp/warden-filter-target',
      '    decision: deny',
      '',
    ].join('\n'));
    const config = loadConfig(projDir);
    expect(projectWarnings(config.warnings)).toEqual([]);
  });

  it('drops an argPattern without "match" with a warning and keeps the others', () => {
    writeProject([
      'rules:',
      '  - command: mytool',
      '    default: ask',
      '    argPatterns:',
      '      - decision: deny',
      '      - match: { anyArgMatches: ["^boom$"] }',
      '        decision: deny',
      '',
    ].join('\n'));
    const config = loadConfig(projDir);
    const rule = config.layers[0].rules.find(r => r.command === 'mytool');
    expect(rule!.argPatterns).toHaveLength(1);
    expect(rule!.argPatterns![0].match).toEqual({ anyArgMatches: ['^boom$'] });
    const hits = projectWarnings(config.warnings).filter(w => w.path === 'rules[0].argPatterns[0].match');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain('mytool');
  });

  it('drops a null and a scalar argPattern entry, each warned with its original index, and keeps the valid one', () => {
    writeProject([
      'rules:',
      '  - command: mytool',
      '    default: ask',
      '    argPatterns:',
      '      - null',
      '      - "oops"',
      '      - match: { anyArgMatches: ["^boom$"] }',
      '        decision: deny',
      '',
    ].join('\n'));
    const config = loadConfig(projDir);
    const rule = config.layers[0].rules.find(r => r.command === 'mytool');
    expect(rule!.argPatterns).toHaveLength(1);
    expect(rule!.argPatterns![0].match).toEqual({ anyArgMatches: ['^boom$'] });

    const hits = projectWarnings(config.warnings).filter(w => w.path.startsWith('rules[0].argPatterns['));
    expect(hits).toHaveLength(2);
    expect(hits.map(h => h.path)).toEqual(['rules[0].argPatterns[0]', 'rules[0].argPatterns[1]']);
    for (const hit of hits) {
      expect(hit.message).toContain('mytool');
      expect(hit.message).toContain('not an object');
    }
  });

  it('does not shift a later dropped entry index when an earlier entry is dropped first', () => {
    writeProject([
      'rules:',
      '  - command: mytool',
      '    default: ask',
      '    argPatterns:',
      '      - null',
      '      - match: { anyArgMatches: ["^safe$"] }',
      '        decision: ask',
      '      - "oops"',
      '',
    ].join('\n'));
    const config = loadConfig(projDir);
    const rule = config.layers[0].rules.find(r => r.command === 'mytool');
    expect(rule!.argPatterns).toHaveLength(1);
    expect(rule!.argPatterns![0].decision).toBe('ask');

    const hits = projectWarnings(config.warnings).filter(w => w.path.startsWith('rules[0].argPatterns['));
    expect(hits.map(h => h.path)).toEqual(['rules[0].argPatterns[0]', 'rules[0].argPatterns[2]']);
  });
});
