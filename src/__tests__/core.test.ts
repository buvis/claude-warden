import { describe, it, expect } from 'vitest';
import { wardenEvalWithConfig, USER_CONFIG_FAILED_REASON } from '../core';
import { DEFAULT_CONFIG } from '../defaults';

describe('wardenEvalWithConfig', () => {
  it('allows safe commands', () => {
    const result = wardenEvalWithConfig('ls -la', DEFAULT_CONFIG);
    expect(result.decision).toBe('allow');
  });

  it('denies dangerous commands', () => {
    const result = wardenEvalWithConfig('sudo rm -rf /', DEFAULT_CONFIG);
    expect(result.decision).toBe('deny');
  });

  it('handles pipelines', () => {
    const result = wardenEvalWithConfig('cat file | grep pattern | wc -l', DEFAULT_CONFIG);
    expect(result.decision).toBe('allow');
  });

  it('returns details for each command in pipeline', () => {
    const result = wardenEvalWithConfig('ls | grep foo', DEFAULT_CONFIG);
    expect(result.details.length).toBe(2);
  });

  it('accepts cwd parameter', () => {
    const result = wardenEvalWithConfig('ls', DEFAULT_CONFIG, '/tmp');
    expect(result.decision).toBe('allow');
  });

  it('returns reason string', () => {
    const result = wardenEvalWithConfig('ls', DEFAULT_CONFIG);
    expect(result.reason).toBeTruthy();
  });

  // The exported constant is the exact reason the allow->ask upgrade uses -
  // src/index.ts matches it with `===`, not a "failed to parse" substring
  // check, so an unrelated ask reason that happens to contain that text
  // cannot misfire into the upgrade's systemMessage help text.
  it('upgrades allow to ask with exactly USER_CONFIG_FAILED_REASON when userConfigFailed', () => {
    const config = { ...DEFAULT_CONFIG, userConfigFailed: true };
    const result = wardenEvalWithConfig('ls -la', config);
    expect(result.decision).toBe('ask');
    expect(result.reason).toBe(USER_CONFIG_FAILED_REASON);
  });

  it('does not upgrade an existing ask or deny when userConfigFailed', () => {
    const config = { ...DEFAULT_CONFIG, userConfigFailed: true };
    const deny = wardenEvalWithConfig('sudo rm -rf /', config);
    expect(deny.decision).toBe('deny');
    expect(deny.reason).not.toBe(USER_CONFIG_FAILED_REASON);
  });
});
