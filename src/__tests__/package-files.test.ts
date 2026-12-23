import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { resolve } from 'path';
import packageJson from '../../package.json';

const REPO_ROOT = resolve(__dirname, '../..');

interface PackResult {
  files: Array<{ path: string }>;
}

function npmPackDryRun(): PackResult {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    timeout: 30000,
  });
  const parsed: unknown = JSON.parse(output);
  return Array.isArray(parsed)
    ? (parsed[0] as PackResult)
    : ((parsed as Record<string, PackResult>)[packageJson.name]);
}

describe('package.json files list', () => {
  it('npm_pack_includes_the_slash_commands', () => {
    const { files } = npmPackDryRun();
    const paths = files.map((f) => f.path);
    expect(paths).toContain('commands/allow.md');
    expect(paths).toContain('commands/diagnose.md');
    expect(paths).toContain('commands/review-decisions.md');
    expect(paths).toContain('commands/yolo.md');
    expect(paths).toContain('dist/index.cjs');
    expect(paths).toContain('dist/cli.cjs');
    expect(paths).toContain('hooks/hooks.json');
    expect(paths).toContain('.claude-plugin/plugin.json');
  });

  it('every_files_entry_exists', () => {
    for (const entry of packageJson.files) {
      if (entry.includes('*')) continue;
      expect(existsSync(resolve(REPO_ROOT, entry)), `${entry} should exist`).toBe(true);
    }
  });
});
