import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const fs = require('fs');
  const home = fs.mkdtempSync(actual.tmpdir() + '/warden-rules-user-home-');
  return { ...actual, homedir: () => home };
});

import { homedir } from 'os';
import { join } from 'path';
import { loadConfig, setQuiet } from '../rules';
import { DEFAULT_CONFIG } from '../defaults';

const TEST_HOME = homedir();

function writeUserConfig(yaml: string): void {
  const fs = require('fs');
  const userConfigDir = join(TEST_HOME, '.claude');
  fs.mkdirSync(userConfigDir, { recursive: true });
  fs.writeFileSync(join(userConfigDir, 'warden.yaml'), yaml);
}

function writeProjectConfig(cwd: string, yaml: string): void {
  const fs = require('fs');
  const projectConfigDir = join(cwd, '.claude');
  fs.mkdirSync(projectConfigDir, { recursive: true });
  fs.writeFileSync(join(projectConfigDir, 'warden.yaml'), yaml);
}

describe('rules.ts user-scope home resolution', () => {
  setQuiet(true);

  afterEach(() => {
    const fs = require('fs');
    fs.rmSync(join(TEST_HOME, '.claude'), { recursive: true, force: true });
  });

  it('honors_user_scope_auditPath', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    const auditPath = join(cwd, 'audit.jsonl');
    writeUserConfig(`auditPath: ${auditPath}\n`);
    try {
      const config = loadConfig(cwd);
      expect(config.auditPath).toBe(auditPath);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('ignores_project_scope_auditPath', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    const auditPath = join(cwd, 'audit.jsonl');
    writeProjectConfig(cwd, `auditPath: ${auditPath}\n`);
    try {
      const config = loadConfig(cwd);
      expect(config.auditPath).toBe(DEFAULT_CONFIG.auditPath);
      expect(config.auditPath).not.toBe(auditPath);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('expands_home_token_in_audit_path', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      const cases: Array<[string, string]> = [
        ['~/.claude/warden-audit.jsonl', join(TEST_HOME, '.claude', 'warden-audit.jsonl')],
        ['$HOME/x.jsonl', join(TEST_HOME, 'x.jsonl')],
        ['${HOME}/x.jsonl', join(TEST_HOME, 'x.jsonl')],
      ];
      for (const [input, expected] of cases) {
        writeUserConfig(`auditPath: ${input}\n`);
        const config = loadConfig(cwd);
        expect(config.auditPath).toBe(expected);
      }
      writeUserConfig(`auditPath: ~\n`);
      const bareConfig = loadConfig(cwd);
      expect(bareConfig.auditPath).toBe(TEST_HOME);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('leaves_other_audit_paths_unchanged', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      const cases = ['/abs/x.jsonl', 'rel/x.jsonl', '~other/x.jsonl'];
      for (const input of cases) {
        writeUserConfig(`auditPath: ${input}\n`);
        const config = loadConfig(cwd);
        expect(config.auditPath).toBe(input);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('project_cannot_grant_itself_the_hatch', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    const baseline = DEFAULT_CONFIG.defaultDecision;
    const wantDecision = baseline === 'allow' ? 'deny' : 'allow';
    const entryYaml = `trustedProjects:\n  - path: ${cwd}\n    defaultDecision: ${wantDecision}\n`;
    try {
      writeProjectConfig(cwd, entryYaml);
      const projectResult = loadConfig(cwd);

      fs.rmSync(join(cwd, '.claude'), { recursive: true, force: true });
      writeUserConfig(entryYaml);
      const userResult = loadConfig(cwd);

      expect(projectResult.defaultDecision).toBe(baseline);
      expect(userResult.defaultDecision).toBe(wantDecision);
      expect(projectResult.defaultDecision).not.toBe(userResult.defaultDecision);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
