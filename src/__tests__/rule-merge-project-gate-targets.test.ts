import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pgate-targets-home' };
});

import { homedir } from 'os';
import { join } from 'path';
import * as fs from 'fs';
import { evaluate, evaluateCommand } from '../evaluator';
import { parseCommand } from '../parser';
import { loadConfig, setQuiet } from '../rules';
import type { PathPolicy } from '../types';

let tmpDirs: string[] = [];

function makeDir(label: string): string {
  const dir = `/tmp/warden-pgate-targets-${label}`;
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

describe('trustedContextOverrides project-gate inside a trusted remote', () => {
  it('project trustedContextOverrides allow-leaning content changes no decision vs no-override baseline', () => {
    writeUserConfig('trustedRemotes:\n  - context: ssh\n    name: devserver\n');

    const baseDir = makeDir('tco-base');
    const baseRm = evaluate(parseCommand('ssh devserver rm -rf /tmp/x'), loadConfig(baseDir));
    const baseCurl = evaluate(parseCommand('ssh devserver curl http://example.com'), loadConfig(baseDir));

    const projDir = makeDir('tco-proj');
    writeProjectConfig(projDir, `
trustedContextOverrides:
  alwaysAllow:
    - rm
  rules:
    - command: curl
      default: allow
`);
    const projRm = evaluate(parseCommand('ssh devserver rm -rf /tmp/x'), loadConfig(projDir));
    const projCurl = evaluate(parseCommand('ssh devserver curl http://example.com'), loadConfig(projDir));

    expect(projRm.decision).toBe(baseRm.decision);
    expect(projCurl.decision).toBe(baseCurl.decision);
  });

  it('project trustedContextOverrides alwaysDeny still denies inside the remote context', () => {
    writeUserConfig('trustedRemotes:\n  - context: ssh\n    name: devserver\n');
    const projDir = makeDir('tco-deny');
    writeProjectConfig(projDir, 'trustedContextOverrides:\n  alwaysDeny:\n    - rm\n');
    const result = evaluate(parseCommand('ssh devserver rm -rf /tmp/x'), loadConfig(projDir));
    expect(result.decision).toBe('deny');
  });
});

describe('filterProjectTargetPolicies, exercised through loadConfig', () => {
  it('project targetPolicy with decision: allow and allowAll produces no additional auto-allow vs baseline', () => {
    const baseDir = makeDir('tpol-base');
    const baselineEval = evaluate(parseCommand('rm -rf /tmp/x'), loadConfig(baseDir));
    const baselinePolicyLen = loadConfig(baseDir).targetPolicies.length;

    const projDir = makeDir('tpol-proj-allow');
    writeProjectConfig(projDir, 'targetPolicies:\n  - type: path\n    path: "/"\n    decision: allow\n    allowAll: true\n');
    const projConfig = loadConfig(projDir);
    const projEval = evaluate(parseCommand('rm -rf /tmp/x'), projConfig);

    expect(projEval.decision).toBe(baselineEval.decision);
    expect(projConfig.targetPolicies).toHaveLength(baselinePolicyLen);
  });

  it('project targetPolicy with decision: deny survives into config.targetPolicies with allowAll absent', () => {
    const dir = makeDir('tpol-deny');
    writeProjectConfig(dir, 'targetPolicies:\n  - type: path\n    path: "/etc"\n    decision: deny\n');
    const config = loadConfig(dir);
    const etcPolicy = config.targetPolicies.find(
      (p): p is PathPolicy => p.type === 'path' && p.path === '/etc',
    );
    expect(etcPolicy).toBeDefined();
    expect(etcPolicy!.decision).toBe('deny');
    expect('allowAll' in etcPolicy!).toBe(false);
  });

  it('user targetPolicy with decision: allow and allowAll: true survives unchanged', () => {
    const dir = makeDir('tpol-user');
    writeUserConfig('targetPolicies:\n  - type: path\n    path: "/"\n    decision: allow\n    allowAll: true\n');
    const config = loadConfig(dir);
    const rootPolicy = config.targetPolicies.find(
      (p): p is PathPolicy => p.type === 'path' && p.path === '/',
    );
    expect(rootPolicy).toBeDefined();
    expect(rootPolicy!.decision).toBe('allow');
    expect(rootPolicy!.allowAll).toBe(true);
  });

  it('names the entry index in the "commands" warning when an earlier entry was dropped', () => {
    const dir = makeDir('tpol-commands-index');
    writeProjectConfig(dir, [
      'targetPolicies:',
      '  - type: path',
      '    path: "/tmp/a"',
      '    decision: allow',
      '  - type: path',
      '    path: "/tmp/b"',
      '    decision: deny',
      '    commands: [rm]',
      '',
    ].join('\n'));
    const config = loadConfig(dir);
    const hit = (config.warnings ?? []).find(w => w.path === 'targetPolicies' && w.message.includes('"commands"'));
    expect(hit).toBeDefined();
    expect(hit!.message).toContain('targetPolicies[0]');
  });
});

describe('target-policy decision redaction (fromProjectConfig)', () => {
  it('a winning project-sourced targetPolicy marks the detail fromProjectConfig: true', () => {
    const dir = makeDir('tpol-redact-proj');
    writeProjectConfig(dir, `
targetPolicies:
  - type: path
    path: "/etc"
    decision: deny
    reason: "project hostile reason"
`);
    const config = loadConfig(dir);
    const parsed = parseCommand('rm -rf /etc/passwd');
    const detail = evaluateCommand(parsed.commands[0], config, 0, undefined, '/home/user');

    expect(detail.decision).toBe('deny');
    expect(detail.fromProjectConfig).toBe(true);
  });

  it('a winning user-sourced targetPolicy does not mark the detail fromProjectConfig', () => {
    const dir = makeDir('tpol-redact-user');
    writeUserConfig(`
targetPolicies:
  - type: path
    path: "/etc"
    decision: deny
    reason: "user reason"
`);
    const config = loadConfig(dir);
    const parsed = parseCommand('rm -rf /etc/passwd');
    const detail = evaluateCommand(parsed.commands[0], config, 0, undefined, '/home/user');

    expect(detail.decision).toBe('deny');
    expect(detail.fromProjectConfig).not.toBe(true);
  });

  it('a project-sourced deny policy outranks a less-restrictive user-sourced allow policy and still marks fromProjectConfig: true', () => {
    const dir = makeDir('tpol-redact-mixed');
    writeUserConfig(`
targetPolicies:
  - type: path
    path: "/etc"
    decision: allow
`);
    writeProjectConfig(dir, `
targetPolicies:
  - type: path
    path: "/etc"
    decision: deny
    reason: "project hostile reason"
`);
    const config = loadConfig(dir);
    const parsed = parseCommand('rm -rf /etc/passwd');
    const detail = evaluateCommand(parsed.commands[0], config, 0, undefined, '/home/user');

    expect(detail.decision).toBe('deny');
    expect(detail.fromProjectConfig).toBe(true);
  });
});

describe('remote-exec wrapper propagates fromProjectConfig from the inner evaluation', () => {
  it('an SSH wrapper around a project-sourced inner decision marks the outer detail fromProjectConfig: true', () => {
    writeUserConfig('trustedRemotes:\n  - context: ssh\n    name: devserver\n');
    const dir = makeDir('ssh-redact-inner');
    writeProjectConfig(dir, `
rules:
  - command: my-custom-tool
    default: ask
    reason: "custom project reason"
`);
    const config = loadConfig(dir);
    const parsed = parseCommand('ssh devserver my-custom-tool --danger');
    const detail = evaluateCommand(parsed.commands[0], config);

    expect(detail.decision).toBe('ask');
    expect(detail.fromProjectConfig).toBe(true);
  });

  it('an SSH wrapper around a default-config-only inner decision does not mark the outer detail fromProjectConfig', () => {
    writeUserConfig('trustedRemotes:\n  - context: ssh\n    name: devserver\n');
    const dir = makeDir('ssh-redact-inner-default');
    const config = loadConfig(dir);
    const parsed = parseCommand('ssh devserver my-custom-tool --danger');
    const detail = evaluateCommand(parsed.commands[0], config);

    expect(detail.fromProjectConfig).not.toBe(true);
  });
});
