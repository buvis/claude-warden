import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { wardenEvalWithConfig } from '../core';
import { DEFAULT_CONFIG } from '../defaults';
import { parseCommand } from '../parser';
import { commandPrivateHit, parsePrivatePaths } from '../private-paths';
import { writeScopeBreach } from '../write-scope';
import type { WardenConfig } from '../types';

const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'warden-rsync-')));
const staging = mkdtempSync('/tmp/warden-rsync-');
const judge = (line: string, config: Partial<WardenConfig> = {}) =>
  wardenEvalWithConfig(line, { ...DEFAULT_CONFIG, ...config }, cwd).decision;

beforeAll(() => {
  mkdirSync(join(cwd, 'empty'));
  mkdirSync(join(cwd, 'used'));
  writeFileSync(join(cwd, 'used', 'file'), 'keep');
  symlinkSync('empty', join(cwd, 'link'));
});
afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
});

describe('local rsync', () => {
  it.each([
    'rsync --help', 'rsync --version', 'rsync --list-only src/',
    'rsync -ani src/ used/', 'rsync --dry-run src/ used/file',
    'rsync src new', 'rsync -avzh src/ empty/', '/usr/bin/rsync -aR a b c ./new/',
    `rsync -aR /work/./src/a /work/./src/b ${realpathSync(staging)}/`,
    `rsync -a a b c ${staging}/new/`,
    'rsync --archive --progress --exclude=.git -- "my files/" new/',
    'rsync -rtv --exclude node_modules src/ new/',
  ])('allows %s', line => expect(judge(line)).toBe('allow'));

  it.each([
    'rsync', 'rsync -av', 'rsync -a src/ used/', 'rsync src used/file',
    'rsync -a src/ link/', 'rsync -a src/ link/new', 'rsync -a src/ .git/hooks/',
    'rsync src /', 'rsync src .', 'rsync src ..', 'rsync src ../new',
    'rsync -a src/ /etc/new/', 'rsync -a src/ ~/.ssh/', 'rsync src /tmp/',
    'rsync -a src/ host:dest', 'rsync user@host:src new', 'rsync host::module new',
    'rsync rsync://host/module new', 'rsync -a src/ host:src new',
    'rsync -a --delete src/ new/', 'rsync -an --delete-after src/ new/',
    'rsync -a src/ new/ --remove-source-files', 'rsync --inplace src new',
    'rsync -aL src/ new/', 'rsync -avessh src/ new/', 'rsync --rsh ssh src new',
    'rsync --rsync-path=other src new', 'rsync --files-from=list src new',
    'rsync --log-file=out -n src new', 'rsync --unknown src new',
    'rsync --exclude --dry-run src used/', 'rsync --exclude=$pattern src new',
    'rsync -a $src new', 'rsync -a * new', 'rsync -a src "$(pwd)"',
    'rsync src new > out', 'rsync src new 2>err', 'rsync src new && echo ok',
    "sh -c 'rsync src new'", 'rsync --exclude=*.log src new', './rsync src new', 'bash rsync src new',
    'PATH=/work rsync src new', 'TOOL=rsync && $TOOL src new',
    'xargs rsync src new', 'cd used && rsync src new',
  ])('keeps approval for %s', line => expect(judge(line)).toBe('ask'));

  it('keeps command and target restrictions', () => {
    const line = 'rsync -a src new';
    const layer = { alwaysAllow: [], alwaysDeny: [], rules: [] };
    expect(judge(line, { defaultDecision: 'deny' })).not.toBe('allow');
    expect(judge(line, { layers: [{ ...layer, alwaysDeny: ['rsync'] }, ...DEFAULT_CONFIG.layers] })).toBe('deny');
    expect(judge(line, { layers: [{ ...layer, rules: [{ command: 'rsync', default: 'ask' }] }, ...DEFAULT_CONFIG.layers] })).toBe('ask');
    expect(judge(line, { layers: [{ ...layer, fromProject: true, rules: [{ command: 'rsync',
      argPatterns: [{ match: { anyArgMatches: ['^-a$'] }, decision: 'deny' }],
    }] }, ...DEFAULT_CONFIG.layers] })).toBe('deny');
    expect(judge(line, { targetPolicies: [{ type: 'path', path: 'new', decision: 'deny' }] })).toBe('deny');
    expect(judge('rsync --delete src new', { targetPolicies: [{ type: 'path', path: 'new', decision: 'allow' }] })).toBe('ask');
    expect(wardenEvalWithConfig(line, { ...DEFAULT_CONFIG, targetPolicies: [
      { type: 'path', path: 'new', commands: ['rsync'], decision: 'deny' },
    ] }).decision).toBe('deny');
    expect(judge('rsync src new && sudo example')).toBe('deny');
  });

  it('keeps private trees private even when the argument names their parent', () => {
    const { config } = parsePrivatePaths({ roots: [join(cwd, 'src', 'private')] }, process.env);
    const hit = (line: string) => commandPrivateHit(parseCommand(line), cwd, config, process.env);
    expect(hit('rsync -a src/ new/')).toBe(true);
    expect(hit('rsync --recursive --dry-run src/ new/')).toBe(true);
    expect(hit('rsync -a src/public/ new/')).toBe(false);
  });

  it('fences the actual destination only for writes', () => {
    const breach = (line: string) => writeScopeBreach(parseCommand(line).commands, [cwd], cwd);
    expect(breach('rsync -aR a b /outside/')).toContain('outside the allowed scope');
    expect(breach('rsync -a /outside/ empty/')).toBeNull();
    expect(breach('rsync -an src/ /outside/')).toBeNull();
  });
});
