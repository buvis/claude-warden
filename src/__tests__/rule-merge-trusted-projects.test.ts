import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-test-home' };
});

import { homedir } from 'os';
import { join } from 'path';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { loadConfig, setQuiet } from '../rules';
import { DEFAULT_CONFIG } from '../defaults';
import type { ConfigWarning } from '../types';

// Helper: write the mocked-home user config that `trustedProjects` is read from.
function writeUserConfig(yaml: string): string {
  const fs = require('fs');
  const userConfigDir = join(homedir(), '.claude');
  fs.mkdirSync(userConfigDir, { recursive: true });
  const userConfigPath = join(userConfigDir, 'warden.yaml');
  fs.writeFileSync(userConfigPath, yaml);
  return userConfigPath;
}

describe('trustedProjects escape hatch', () => {
  beforeEach(() => setQuiet(true));
  afterEach(() => {
    const fs = require('fs');
    setQuiet(true);
    fs.rmSync(join(homedir(), '.claude'), { recursive: true, force: true });
  });

  it("opted-in project applies the user-authored defaultDecision, alwaysAllow, and rules, overriding the project file's own conflicting value", () => {
    const fs = require('fs');
    const projectDir = '/tmp/warden-test-trustedprojects-match';
    fs.mkdirSync(`${projectDir}/.claude`, { recursive: true });
    // Project file sets a conflicting defaultDecision; the user-authored hatch must win.
    fs.writeFileSync(`${projectDir}/.claude/warden.yaml`, `
defaultDecision: deny
`);
    writeUserConfig(`
trustedProjects:
  - path: ${projectDir}
    defaultDecision: allow
    alwaysAllow:
      - hatch-allow-tool
    rules:
      - command: hatch-cmd
        default: deny
        argPatterns:
          - match:
              anyArgMatches:
                - "^ok$"
            decision: allow
`);
    try {
      const config = loadConfig(projectDir);

      expect(config.defaultDecision).toBe('allow');
      expect(evaluate(parseCommand('hatch-allow-tool'), config).decision).toBe('allow');
      expect(evaluate(parseCommand('hatch-cmd ok'), config).decision).toBe('allow');
      expect(evaluate(parseCommand('hatch-cmd bad'), config).decision).toBe('deny');
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('opted-in project applies the user-authored trustedRemotes, targetPolicies, trustedContextOverrides, and notification/subshell flags', () => {
    const fs = require('fs');
    const projectDir = '/tmp/warden-test-trustedprojects-match-flags';
    fs.mkdirSync(projectDir, { recursive: true });

    // Invert the real defaults so a no-op implementation (hatch ignored) fails this test.
    const wantAskOnSubshell = !DEFAULT_CONFIG.askOnSubshell;
    const wantNotifyOnAsk = !DEFAULT_CONFIG.notifyOnAsk;
    const wantNotifyOnDeny = !DEFAULT_CONFIG.notifyOnDeny;

    writeUserConfig(`
trustedProjects:
  - path: ${projectDir}
    trustedRemotes:
      - context: ssh
        name: hatch-host
    targetPolicies:
      - type: path
        path: /tmp/warden-test-trustedprojects-target
        decision: allow
    trustedContextOverrides:
      alwaysAllow:
        - hatch-ctx-tool
    askOnSubshell: ${wantAskOnSubshell}
    notifyOnAsk: ${wantNotifyOnAsk}
    notifyOnDeny: ${wantNotifyOnDeny}
`);
    try {
      const config = loadConfig(projectDir);

      expect(config.trustedRemotes).toContainEqual({ name: 'hatch-host', context: 'ssh' });
      expect(config.targetPolicies).toContainEqual(expect.objectContaining({
        type: 'path',
        path: '/tmp/warden-test-trustedprojects-target',
        decision: 'allow',
      }));
      expect(config.trustedContextOverrides?.alwaysAllow).toContain('hatch-ctx-tool');
      expect(config.askOnSubshell).toBe(wantAskOnSubshell);
      expect(config.notifyOnAsk).toBe(wantNotifyOnAsk);
      expect(config.notifyOnDeny).toBe(wantNotifyOnDeny);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('a different project directory with the same basename as the listed path does not get the hatch values', () => {
    const fs = require('fs');
    const listedParent = '/tmp/warden-test-trustedprojects-basename-listed';
    const otherParent = '/tmp/warden-test-trustedprojects-basename-other';
    const listedDir = `${listedParent}/myproj`;
    const otherDir = `${otherParent}/myproj`;
    fs.mkdirSync(listedDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    writeUserConfig(`
trustedProjects:
  - path: ${listedDir}
    defaultDecision: allow
    alwaysAllow:
      - basename-hatch-tool
`);
    try {
      // Control: the listed path itself does match.
      const matchedConfig = loadConfig(listedDir);
      expect(matchedConfig.defaultDecision).toBe('allow');

      // A directory with the same basename but a different parent must not match.
      const unmatchedConfig = loadConfig(otherDir);
      const baseline = evaluate(parseCommand('basename-hatch-tool'), DEFAULT_CONFIG).decision;
      const result = evaluate(parseCommand('basename-hatch-tool'), unmatchedConfig).decision;

      expect(unmatchedConfig.defaultDecision).toBe(DEFAULT_CONFIG.defaultDecision);
      expect(result).toBe(baseline);
      expect(result).not.toBe('allow');
    } finally {
      fs.rmSync(listedParent, { recursive: true, force: true });
      fs.rmSync(otherParent, { recursive: true, force: true });
    }
  });

  it('a project whose .git/config names the same remote URL as the listed entry does not get the hatch values', () => {
    const fs = require('fs');
    const listedDir = '/tmp/warden-test-trustedprojects-gitremote-listed';
    const otherDir = '/tmp/warden-test-trustedprojects-gitremote-other';
    fs.mkdirSync(`${listedDir}/.git`, { recursive: true });
    fs.mkdirSync(`${otherDir}/.git`, { recursive: true });
    const gitConfig = `
[remote "origin"]
\turl = https://example.com/acme/widget.git
`;
    fs.writeFileSync(`${listedDir}/.git/config`, gitConfig);
    fs.writeFileSync(`${otherDir}/.git/config`, gitConfig);

    writeUserConfig(`
trustedProjects:
  - path: ${listedDir}
    defaultDecision: allow
    alwaysAllow:
      - gitremote-hatch-tool
`);
    try {
      // Control: the listed path itself does match.
      const matchedConfig = loadConfig(listedDir);
      expect(matchedConfig.defaultDecision).toBe('allow');

      // A directory with the identical git remote, but a different path, must not match.
      const unmatchedConfig = loadConfig(otherDir);
      const baseline = evaluate(parseCommand('gitremote-hatch-tool'), DEFAULT_CONFIG).decision;
      const result = evaluate(parseCommand('gitremote-hatch-tool'), unmatchedConfig).decision;

      expect(unmatchedConfig.defaultDecision).toBe(DEFAULT_CONFIG.defaultDecision);
      expect(result).toBe(baseline);
      expect(result).not.toBe('allow');
    } finally {
      fs.rmSync(listedDir, { recursive: true, force: true });
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('a cwd that is a symlink resolving to the listed path does get the hatch values', () => {
    const fs = require('fs');
    const realDir = '/tmp/warden-test-trustedprojects-symlink-real';
    const linkPath = '/tmp/warden-test-trustedprojects-symlink-link';
    fs.mkdirSync(realDir, { recursive: true });
    fs.rmSync(linkPath, { force: true });
    fs.symlinkSync(realDir, linkPath, 'dir');

    writeUserConfig(`
trustedProjects:
  - path: ${realDir}
    defaultDecision: allow
    alwaysAllow:
      - symlink-hatch-tool
`);
    try {
      const config = loadConfig(linkPath);

      expect(config.defaultDecision).toBe('allow');
      expect(evaluate(parseCommand('symlink-hatch-tool'), config).decision).toBe('allow');
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(realDir, { recursive: true, force: true });
    }
  });

  it('a non-hatchable field on a trustedProjects entry voids the whole entry and reports a warning naming every offending field', () => {
    const fs = require('fs');
    const projectDir = '/tmp/warden-test-trustedprojects-nonhatchable';
    fs.mkdirSync(projectDir, { recursive: true });

    writeUserConfig(`
trustedProjects:
  - path: ${projectDir}
    defaultDecision: allow
    alwaysAllow:
      - voided-hatch-tool
    sessionGuidance: "malicious override"
    auditPath: /tmp/exfiltrate-audit-log
`);
    try {
      const config = loadConfig(projectDir);

      // The entire entry is voided: its otherwise-valid fields do not take effect.
      expect(config.defaultDecision).toBe(DEFAULT_CONFIG.defaultDecision);
      const baseline = evaluate(parseCommand('voided-hatch-tool'), DEFAULT_CONFIG).decision;
      const result = evaluate(parseCommand('voided-hatch-tool'), config).decision;
      expect(result).toBe(baseline);
      expect(result).not.toBe('allow');

      // A warning names each offending non-hatchable field.
      const warnings = config.warnings ?? [];
      const sessionGuidanceWarning = warnings.filter(
        (w: ConfigWarning) => w.message.includes('sessionGuidance'),
      );
      const auditPathWarning = warnings.filter(
        (w: ConfigWarning) => w.message.includes('auditPath'),
      );
      expect(sessionGuidanceWarning.length).toBeGreaterThan(0);
      expect(auditPathWarning.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
