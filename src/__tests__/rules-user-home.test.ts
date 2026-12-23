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
import { logDecision } from '../audit';
import type { HookInput, EvalResult } from '../types';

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

  let originalEnvHome: string | undefined;

  afterEach(() => {
    const fs = require('fs');
    fs.rmSync(join(TEST_HOME, '.claude'), { recursive: true, force: true });
    if (originalEnvHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalEnvHome;
    }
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
    originalEnvHome = process.env.HOME;
    process.env.HOME = TEST_HOME;
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      const cases: Array<[string, string]> = [
        ['~/.claude/warden-audit.jsonl', join(TEST_HOME, '.claude', 'warden-audit.jsonl')],
        ['$HOME/x.jsonl', join(TEST_HOME, 'x.jsonl')],
        ['${HOME}/x.jsonl', join(TEST_HOME, 'x.jsonl')],
        // Quoted, so YAML parses it as the string "~" rather than null.
        ['"~"', TEST_HOME],
      ];
      for (const [input, expected] of cases) {
        writeUserConfig(`auditPath: ${input}\n`);
        const config = loadConfig(cwd);
        expect(config.auditPath).toBe(expected);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('expands_home_token_using_env_home_not_os_homedir', () => {
    // env.HOME and os.homedir() point at different directories here, the
    // same way a sandboxed or scratch HOME diverges from the passwd home.
    // privatePaths already resolves `~` from env.HOME; auditPath must match.
    originalEnvHome = process.env.HOME;
    const fs = require('fs');
    const envHome = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-envhome-');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      process.env.HOME = envHome;
      writeUserConfig(`auditPath: ~/warden-audit.jsonl\n`);
      const config = loadConfig(cwd);
      expect(config.auditPath).toBe(join(envHome, 'warden-audit.jsonl'));
      expect(config.auditPath).not.toBe(join(TEST_HOME, 'warden-audit.jsonl'));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(envHome, { recursive: true, force: true });
    }
  });

  it('falls_back_to_os_homedir_when_env_home_unset', () => {
    originalEnvHome = process.env.HOME;
    delete process.env.HOME;
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      writeUserConfig(`auditPath: ~/warden-audit.jsonl\n`);
      const config = loadConfig(cwd);
      expect(config.auditPath).toBe(join(TEST_HOME, 'warden-audit.jsonl'));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('ignores_null_or_blank_audit_path', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      // YAML parses a bare unquoted `~`, a blank scalar, and the word `null`
      // all as the same JS `null` - none of them can be told apart from a
      // blank/unset auditPath, so none of them expand.
      for (const yaml of ['auditPath: ~\n', 'auditPath:\n', 'auditPath: null\n']) {
        writeUserConfig(yaml);
        const config = loadConfig(cwd);
        expect(config.auditPath).toBe(DEFAULT_CONFIG.auditPath);
      }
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

  it('denied_command_appends_one_line_to_expanded_audit_path', () => {
    originalEnvHome = process.env.HOME;
    process.env.HOME = TEST_HOME;
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      writeUserConfig(`auditPath: ~/.claude/warden-audit.jsonl\n`);
      const config = loadConfig(cwd);
      const expandedPath = join(TEST_HOME, '.claude', 'warden-audit.jsonl');
      expect(config.auditPath).toBe(expandedPath);
      expect(fs.existsSync(expandedPath)).toBe(false);

      const input: HookInput = {
        session_id: 'session-abc1234567890xyz',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'sudo ls' },
        cwd,
        permission_mode: 'default',
      };
      const result: EvalResult = {
        decision: 'deny',
        reason: 'sudo is always denied',
        rawReason: 'sudo is always denied',
        details: [{ command: 'sudo', args: ['ls'], decision: 'deny', reason: 'sudo is always denied', matchedRule: 'sudo:alwaysDeny' }],
      };
      logDecision(config, input, result, 1, false);

      expect(fs.existsSync(expandedPath)).toBe(true);
      const lines = fs.readFileSync(expandedPath, 'utf-8').trim().split('\n').filter(Boolean);
      expect(lines.length).toBe(1);
      expect(JSON.parse(lines[0]).decision).toBe('deny');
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

  it('flags_user_config_that_exists_but_fails_to_parse', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      const failing: Array<[string, string]> = [
        // bad indentation: one extra leading space before `rules:`
        ['bad-indent', 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n'],
        // parses, but to a list, not a plain object
        ['bare-list', '- git\n- ls\n'],
        // parses, but to a scalar, not a plain object
        ['bare-scalar', 'just a string\n'],
      ];
      // Differently broken YAML: the flag must come from the real parse error,
      // not from matching one fixture's text.
      const syntaxErrors: Array<[string, string]> = [
        ['unclosed-flow-sequence', 'alwaysDeny: [git\n'],
        ['tab-indentation', 'alwaysDeny:\n\t- git\n'],
        ['unclosed-quote', 'alwaysDeny:\n  - "git\n'],
      ];
      // Precondition: the loader itself reports a parse failure for each one.
      for (const [label, yaml] of syntaxErrors) {
        writeUserConfig(yaml);
        expect(loadConfig(cwd).warnings?.some(w => w.message.startsWith('failed to parse config ')), label).toBe(true);
      }
      for (const [label, yaml] of [...failing, ...syntaxErrors]) {
        writeUserConfig(yaml);
        expect(loadConfig(cwd).userConfigFailed, label).toBe(true);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('flags_user_json_config_that_fails_to_parse', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      const userConfigDir = join(TEST_HOME, '.claude');
      fs.mkdirSync(userConfigDir, { recursive: true });
      const failing: Array<[string, string]> = [
        ['unterminated-array', '{"alwaysDeny": ["git"'],
        ['missing-value', '{"alwaysDeny":}'],
        ['trailing-comma', '{"alwaysDeny": ["git"],}'],
      ];
      // Precondition: the loader itself reports a parse failure for each one.
      for (const [label, json] of failing) {
        fs.writeFileSync(join(userConfigDir, 'warden.json'), json);
        expect(loadConfig(cwd).warnings?.some(w => w.message.startsWith('failed to parse config ')), label).toBe(true);
      }
      for (const [label, json] of failing) {
        fs.writeFileSync(join(userConfigDir, 'warden.json'), json);
        expect(loadConfig(cwd).userConfigFailed, label).toBe(true);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('flags_a_broken_user_config_even_with_a_valid_project_config', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      writeUserConfig('alwaysDeny:\n  - git\n rules:\n  - command: ls\n');
      writeProjectConfig(cwd, 'alwaysDeny:\n  - whoami\n');
      const config = loadConfig(cwd);
      // Precondition: the valid project config loaded as its own layer.
      expect(config.layers.some(layer => layer.fromProject && layer.alwaysDeny.includes('whoami'))).toBe(true);
      // A loaded project config must not clear the failed user config flag.
      expect(config.userConfigFailed).toBe(true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does_not_flag_a_missing_or_valid_user_config', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      // No <home>/.claude at all.
      expect(fs.existsSync(join(TEST_HOME, '.claude'))).toBe(false);
      const missing = loadConfig(cwd);
      expect(missing.userConfigFailed).toBeFalsy();

      // The bad-indent fixture with correct indentation parses fine.
      writeUserConfig('alwaysDeny:\n  - git\nrules:\n  - command: ls\n');
      const valid = loadConfig(cwd);
      expect(valid.userConfigFailed).toBeFalsy();
      expect(valid.layers.some(layer => layer.alwaysDeny.includes('git'))).toBe(true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does_not_flag_a_broken_project_config_as_a_failed_user_config', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      writeProjectConfig(cwd, 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n');
      expect(loadConfig(cwd).userConfigFailed).toBeFalsy();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // findConfigFile keeps scanning candidates after a parse failure (the later
  // warden.json still loads), but the flag it returns must stay true: the
  // user's intended warden.yaml never loaded, even though a fallback did.
  it('flags_user_config_failed_even_when_a_later_candidate_loads', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      const userConfigDir = join(TEST_HOME, '.claude');
      fs.mkdirSync(userConfigDir, { recursive: true });
      // warden.yaml fails to parse; warden.json is a valid fallback candidate.
      fs.writeFileSync(join(userConfigDir, 'warden.yaml'), 'alwaysDeny:\n  - git\n rules:\n  - command: ls\n');
      fs.writeFileSync(join(userConfigDir, 'warden.json'), JSON.stringify({ alwaysDeny: ['whoami'] }));
      const config = loadConfig(cwd);
      expect(config.userConfigFailed).toBe(true);
      // The fallback still loaded as a real layer.
      expect(config.layers.some(layer => layer.alwaysDeny.includes('whoami'))).toBe(true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // An explicit top-level `null`/`~` document is not the same as a missing or
  // empty file: the user wrote something and it resolved to no usable
  // mapping. Silently treating it as "missing" would return the defaults
  // without the user's intended rules and without ever flagging the failure.
  it('flags_an_explicit_top_level_null_user_config_as_failed', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      writeUserConfig('~\n');
      const config = loadConfig(cwd);
      expect(config.userConfigFailed).toBe(true);
      expect(config.warnings?.some(w => w.message.startsWith('failed to parse config '))).toBe(true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // An empty user config file is still treated as "missing", not "failed" -
  // only an explicit null document, not the absence of content, is a failure.
  it('does_not_flag_an_empty_user_config_file', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      writeUserConfig('');
      const config = loadConfig(cwd);
      expect(config.userConfigFailed).toBeFalsy();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // A project config that parses to a YAML list is not a usable mapping. The
  // shared parser now warns about it (previously accepted silently) and lets
  // candidate lookup continue to a later project config file.
  it('warns_on_a_project_config_that_parses_to_a_list_and_tries_the_next_candidate', () => {
    const fs = require('fs');
    const cwd = fs.mkdtempSync(require('os').tmpdir() + '/warden-rules-user-home-cwd-');
    try {
      const projectConfigDir = join(cwd, '.claude');
      fs.mkdirSync(projectConfigDir, { recursive: true });
      fs.writeFileSync(join(projectConfigDir, 'warden.yaml'), '- git\n- ls\n');
      fs.writeFileSync(join(projectConfigDir, 'warden.json'), JSON.stringify({ alwaysDeny: ['whoami'] }));
      const config = loadConfig(cwd);
      expect(config.warnings?.some(w => w.message.startsWith('failed to parse config '))).toBe(true);
      expect(config.layers.some(layer => layer.fromProject && layer.alwaysDeny.includes('whoami'))).toBe(true);
      // A broken project config is not a failed user config.
      expect(config.userConfigFailed).toBeFalsy();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
