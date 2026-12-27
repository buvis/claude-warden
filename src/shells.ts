import type { ParsedCommand } from './types';

/**
 * POSIX-family shells with identical `-c "<command>"` and `<script>` semantics.
 * Single source of truth: every `-c`/script recursion gate imports this set.
 * Out of scope (different invocation semantics): fish, rc, busybox sh applet.
 */
export const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
]);

/** Accepted values for shfmt -ln, including names that are not executables. */
export const SHFMT_DIALECTS: ReadonlySet<string> = new Set([
  'auto', 'bash', 'posix', 'sh', 'mksh', 'bats', 'zsh',
]);

/** Match only leading no-execution forms. A later -n can be a script argument,
 * and further options such as -i or +n can enable execution. */
export function parseShellSyntaxCheck(cmd: ParsedCommand): ParsedCommand['readOnlyCheck'] {
  if (cmd.command !== 'sh' && cmd.command !== 'bash' && cmd.command !== 'dash') return;
  const args = cmd.command === 'dash' && cmd.args[0] === '-o' && cmd.args[1] === 'noexec'
    ? ['-n', ...cmd.args.slice(2)] : cmd.args;
  const [first, second] = args;
  if (first !== '-n' && first !== '-nc' && first !== '-cn') return;
  const inline = first !== '-n' || second === '-c';
  const index = first === '-n' && second === '-c' ? 2 : 1;
  const terminated = args[index] === '--';
  const operand = args[terminated ? index + 1 : index];
  if (inline && operand === undefined) return;
  // Only -- guarantees that a leading expansion cannot become an option.
  if (!terminated && operand && operand !== '-' && /^[-+$`*?[{]/.test(operand)) return;
  return { kind: 'shellSyntaxCheck', files: inline || !operand || operand === '-' ? [] : [operand] };
}
