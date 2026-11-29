import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => '/tmp/warden-pgate-targets-home' };
});

import { homedir } from 'os';
import { join } from 'path';
import * as fs from 'fs';
import { evaluate } from '../evaluator';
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
});
