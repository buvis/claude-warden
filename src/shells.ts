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

/** Match only leading no-execution forms. A later -n can be a script argument,
 * and further options such as -i or +n can enable execution. */
export function parseShellSyntaxCheck(cmd: ParsedCommand): ParsedCommand['readOnlyCheck'] {
  if (cmd.command !== 'sh' && cmd.command !== 'bash' && cmd.command !== 'dash') return;
  const [first, second] = cmd.args;
  if (first !== '-n' && first !== '-nc' && first !== '-cn') return;
  const inline = first !== '-n' || second === '-c';
  const index = first === '-n' && second === '-c' ? 2 : 1;
  const terminated = cmd.args[index] === '--';
  const operand = cmd.args[terminated ? index + 1 : index];
  if (inline && operand === undefined) return;
  // Only -- guarantees that a leading expansion cannot become an option.
  if (!terminated && operand && operand !== '-' && /^[-+$`*?[{]/.test(operand)) return;
  return { kind: 'shellSyntaxCheck', files: inline || !operand || operand === '-' ? [] : [operand] };
}
