import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { scanScriptCode } from '../script-scanner';
import { MAX_TOTAL_SCAN_LENGTH } from '../script-eval';
import { parseCommand } from '../parser';
import { evaluate } from '../evaluator';
import { DEFAULT_CONFIG } from '../defaults';
import type { WardenConfig } from '../types';

// The real scanner, with its calls recorded
vi.mock('../script-scanner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../script-scanner')>();
  return { ...actual, scanScriptCode: vi.fn(actual.scanScriptCode) };
});

const SCRIPT_CAP = 32768;
const TOTAL_CAP = 262144;
const OVER_BUDGET = 'too much script text to scan';

const fill = (head: string, tail: string, length = SCRIPT_CAP) =>
  head + 'a'.repeat(length - head.length - tail.length) + tail;
const python = (length = SCRIPT_CAP) => fill('print("', '")', length);
const PERL = fill('print "', '"');
const NODE = fill('console.log("', '")');

// Newlines, not `; `: a heredoc terminator must be alone on its line
const run = (commands: string[], config: WardenConfig = DEFAULT_CONFIG) =>
  evaluate(parseCommand(commands.join('\n')), config);
const times = (count: number, command: string): string[] => Array(count).fill(command);

const INLINE = `python3 -c '${python()}'`;
const SMALL = `python3 -c 'print(1)'`;

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'warden-budget-'));
  writeFileSync(join(dir, 'safe.py'), python());
  writeFileSync(join(dir, 'safe.js'), NODE);
  writeFileSync(join(dir, 'safe.pl'), PERL);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('total scan limit of one evaluate call', () => {
  // The wrappers evaluate an inner command, which must share the budget and not reset it
  const FORMS: [string, (script: string) => string][] = [
    ['python3 -c', script => `python3 -c '${script}'`],
    ['uv run', script => `uv run python3 -c '${script}'`],
    ['command substitution', script => `echo $(python3 -c '${script}')`],
    ['xargs', script => `xargs python3 -c '${script}'`],
    ['find -exec', script => `find . -exec python3 -c '${script}' \\;`],
  ];

  it.each(FORMS)('scans_exactly_the_total_limit_and_nothing_above_it (%s)', (_name, form) => {
    expect(MAX_TOTAL_SCAN_LENGTH).toBe(TOTAL_CAP);
    // Seven full scripts, then two that bring the total to `total`; the last one is only 10 long
    const evaluateTotal = (total: number) =>
      run([...times(7, form(python())), form(python(total - 7 * SCRIPT_CAP - 10)), form(python(10))]);

    expect(evaluateTotal(TOTAL_CAP).decision).toBe('allow');
    const over = evaluateTotal(TOTAL_CAP + 1);
    expect(over.decision).toBe('ask');
    expect(over.reason).toContain(OVER_BUDGET);
  });

  it.each(FORMS)('nine_full_scripts_exceed_the_limit_and_eight_do_not (%s)', (_name, form) => {
    expect(run(times(8, form(python()))).decision).toBe('allow');
    const over = run(times(9, form(python())));
    expect(over.decision).toBe('ask');
    expect(over.reason).toContain(OVER_BUDGET);
  });

  it.each(FORMS)('hands_no_text_above_the_limit_to_the_scanner (%s)', (_name, form) => {
    const scanner = vi.mocked(scanScriptCode);
    scanner.mockClear();
    const { decision } = run(times(40, form(python())));
    const scanned = scanner.mock.calls.reduce((sum, [code]) => sum + code.length, 0);
    expect(scanned).toBeLessThanOrEqual(TOTAL_CAP);
    expect(scanned).toBe(8 * SCRIPT_CAP);
    expect(decision).toBe('ask');
  });

  // A script that fits as the eighth one and exceeds the limit as the ninth one
  it.each<[string, () => string]>([
    ['python heredoc', () => `python3 <<'EOF'\n${python(32000)}\nEOF`],
    ['python file', () => `python3 ${join(dir, 'safe.py')}`],
    ['js file', () => `node ${join(dir, 'safe.js')}`],
    ['perl file', () => `perl ${join(dir, 'safe.pl')}`],
    ['node -e', () => `node -e '${NODE}'`],
    ['node --eval=', () => `node --eval='${NODE}'`],
    ['perl -e', () => `perl -e '${PERL}'`],
  ])('counts_a_single_script_of_another_kind (%s)', (_name, command) => {
    expect(run([...times(7, INLINE), command()]).decision).toBe('allow');
    expect(run([command(), ...times(7, INLINE)]).decision).toBe('allow');

    // As the ninth script it is refused; as the first one it leaves no room for the ninth
    for (const commands of [[...times(8, INLINE), command()], [command(), ...times(8, INLINE)]]) {
      const over = run(commands);
      expect(over.decision).toBe('ask');
      expect(over.reason).toContain(OVER_BUDGET);
    }
  });

  // No Ruby or PHP script is recognized as safe, so only the reason tells the cases apart
  it.each([
    ['ruby -e', fill('puts "', '"')],
    ['php -r', fill('echo "', '";')],
  ])('counts_scripts_that_ask_anyway (%s)', (prefix, script) => {
    const command = `${prefix} '${script}'`;
    expect(run(times(8, command)).reason).not.toContain(OVER_BUDGET);
    const over = run(times(9, command));
    expect(over.decision).toBe('ask');
    expect(over.reason).toContain(OVER_BUDGET);
  });

  it('keeps_a_user_deny_rule_when_the_budget_is_used_up', () => {
    const denyPython: WardenConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      layers: [
        { alwaysAllow: [], alwaysDeny: [], rules: [{ command: 'python3', default: 'deny' as const }] },
        ...DEFAULT_CONFIG.layers,
      ],
    };
    const usedUp = times(9, `perl -e '${PERL}'`);
    const pythonCommands = [
      SMALL,
      `uv run ${SMALL}`,
      `python3 ${join(dir, 'safe.py')}`,
      `python3 <<'EOF'\nprint(1)\nEOF`,
    ];
    for (const command of pythonCommands) {
      expect(run([...usedUp, command], denyPython).decision, command.slice(0, 40)).toBe('deny');
    }

    // The budget is really used up, and the deny comes from the python3 rule only
    const withoutPython = run(usedUp, denyPython);
    expect(withoutPython.decision).toBe('ask');
    expect(withoutPython.reason).toContain(OVER_BUDGET);
  });

  it('starts_each_evaluate_call_with_a_full_budget', () => {
    expect(run(times(9, INLINE)).reason).toContain(OVER_BUDGET);
    expect(run([SMALL]).decision).toBe('allow');
    expect(run(times(8, INLINE)).decision).toBe('allow');
    expect(run(times(8, INLINE)).decision).toBe('allow');
  });

  it('does_not_charge_scripts_above_the_single_script_cap', () => {
    const tooLarge = run([...times(9, `python3 -c '${python(SCRIPT_CAP + 1)}'`), SMALL]);
    expect(tooLarge.decision).toBe('ask');
    expect(tooLarge.reason).toContain('script too large to scan');
    expect(tooLarge.reason).not.toContain(OVER_BUDGET);
  });

  it('never_accumulates_direct_scanner_calls', () => {
    for (let call = 1; call <= 10; call++) {
      expect(scanScriptCode(python(), 'python').verdict, `call ${call}`).toBe('safe');
    }
  });
});
