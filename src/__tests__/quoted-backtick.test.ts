import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { activateYolo } from '../yolo';

/**
 * An agent that searches markdown types `rg "a|`review`"`. Bash runs `review`
 * there, and an odd number of backticks is a syntax error, so a permission
 * prompt has no good answer: approving it runs a mangled command. The hook
 * refuses at once and says how to quote it. (Observed 2026-12-27: 14 of the 18
 * stopped commands with rg, five of them approved and then a syntax error.)
 */
const HOOK_BIN = resolve(__dirname, '../../dist/index.cjs');
const COPILOT_BIN = resolve(__dirname, '../../dist/copilot.cjs');

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'warden-backtick-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function run(bin: string, payload: object, env: Record<string, string>) {
  const { stdout, stderr, status } = spawnSync(process.execPath, [bin], {
    input: JSON.stringify(payload),
    env: {
      ...process.env, HOME: home, USERPROFILE: home,
      WARDEN_YOLO: '', WARDEN_UNATTENDED: '', CLAUDE_UNATTENDED: '', ...env,
    },
    encoding: 'utf-8',
    timeout: 5000,
  });
  return { output: JSON.parse(stdout), stderr, status };
}

function hook(command: string, env: Record<string, string> = {}, sessionId = 'test-backtick') {
  const { output, stderr, status } = run(HOOK_BIN, {
    session_id: sessionId, hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: { command }, cwd: home, permission_mode: 'default',
  }, env);
  return {
    decision: output.hookSpecificOutput.permissionDecision as string,
    reason: output.hookSpecificOutput.permissionDecisionReason as string,
    systemMessage: output.systemMessage as string | undefined,
    stderr, status,
  };
}

const QUOTED = [
  ['a code span that names an unknown command', 'rg -n "review stamp|^#+ .*`review`" notes.md'],
  ['a code span that names a denied command', 'rg -n "`sudo`|x" notes.md'],
  ['one unclosed backtick', 'rg -n "deny|Use `Read|Instead" hook.py'],
  ['a markdown fence', 'rg -n "^# |^```" notes.md'],
  ['a command other than rg', 'python3 stage.py "- **glean**: `scan` no longer crashes"'],
  ['a chain', 'cd docs && rg -n "`review`" notes.md'],
  ['a nested shell body', "bash -c 'rg \"`review`\" notes.md'"],
  ['a command substitution', 'echo $(rg "`review`" notes.md)'],
] as const;

describe('backticks inside double quotes', () => {
  it.each(QUOTED)('denies_with_requoting_advice: %s', (_name, command) => {
    const { decision, reason, systemMessage, stderr, status } = hook(command);
    expect(decision).toBe('deny');
    expect(status).toBe(2);
    expect(reason).toContain('backticks inside double quotes');
    expect(reason).toContain('use single quotes');
    expect(stderr).toContain(reason);
    // Advice to allowlist `review` or `sudo` would be wrong and unsafe.
    expect(systemMessage).toBeUndefined();
  });

  it('gives_the_same_advice_when_unattended', () => {
    for (const [name, command] of QUOTED) {
      expect(hook(command, { WARDEN_UNATTENDED: '1' }).reason, name).toBe(hook(command).reason);
    }
  }, 30000);

  it('allows_the_command_once_requoted_as_advised', () => {
    for (const command of [
      "rg -n 'review stamp|^#+ .*`review`' notes.md",
      'rg -n "review stamp|^#+ .*\\`review\\`" notes.md',
      "rg -n '^# |^```' notes.md",
    ]) {
      expect(hook(command).decision, command).toBe('allow');
    }
  });

  it('still_allows_a_safe_command_in_quoted_backticks', () => {
    expect(hook('echo "today is `date`"').decision).toBe('allow');
  });

  it('still_prompts_for_an_unknown_command_in_a_dollar_substitution', () => {
    const { decision, reason } = hook('echo "$(review)"');
    expect(decision).toBe('ask');
    expect(reason).toContain('review: unknown command');
  });

  it('still_prompts_for_an_unclosed_quote_without_a_backtick', () => {
    const { decision, reason } = hook('rg "abc');
    expect(decision).toBe('ask');
    expect(reason).toContain('unparseable command');
  });

  it('leaves_session_yolo_in_charge', () => {
    const sessionId = `test-backtick-${randomUUID()}`;
    activateYolo(sessionId, null);
    try {
      expect(hook('echo "`mytool`"', {}, sessionId).decision).toBe('allow');
    } finally {
      try { unlinkSync(join(tmpdir(), `claude-warden-yolo-${sessionId}`)); } catch { /* best-effort */ }
    }
  });

  it('gives_copilot_the_same_advice', () => {
    const { output } = run(COPILOT_BIN, {
      timestamp: 0, cwd: home, toolName: 'bash',
      toolArgs: JSON.stringify({ command: 'rg "`review`" notes.md' }),
    }, {});
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toContain('use single quotes');
  });
});

describe('control-flow builtins', () => {
  it('allows_a_polling_loop_that_leaves_with_a_builtin', () => {
    for (const command of [
      'for i in $(seq 1 3); do rg -q "^OpenAI" out.txt || break; sleep 5; done',
      'for i in 1 2; do rg -q x a.txt && continue; echo no; done',
      'rg -q x a.txt || exit 1',
      'f() { rg -q x a.txt || return 1; }; ls',
    ]) {
      expect(hook(command).decision, command).toBe('allow');
    }
  });

  it('still_judges_a_command_substitution_in_the_builtin_argument', () => {
    expect(hook('exit $(sudo id)').decision).toBe('deny');
  });
});
