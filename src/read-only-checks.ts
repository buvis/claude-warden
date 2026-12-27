import { parseShellSyntaxCheck } from './shells';
import type { ParsedCommand } from './types';

/** Match complete argument tokens. Only literal local paths may follow the flags.
 * A shell expansion could supply another option, including a write flag. */
export function parseReadOnlyCheck(cmd: ParsedCommand): ParsedCommand['readOnlyCheck'] {
  const { command, args } = cmd;
  const [first, second] = args;
  if (command === 'pmset' && args.length === 2 && first === '-g' && second === 'batt') {
    return { kind: 'batteryStatus', files: [] };
  }

  const php = command === 'php' && first === '-n' && second === '-l';
  const lua = command === 'luac' && first === '-p';
  const format = (command === 'gofmt' || command === 'shfmt') && (first === '-l' || first === '-d');
  if (!php && !lua && !format) return parseShellSyntaxCheck(cmd);

  // With no input arguments luac reads luac.out. A lone '-' selects stdin.
  const files = lua && args.length === 1 ? ['luac.out'] : args.slice(php ? 2 : 1);
  for (const file of files) {
    if (lua && file === '-') continue; // standard input
    if (!file || file.startsWith('-') || /[$`*?[{]/.test(file) || file.includes('://')) return;
  }
  return { kind: format ? 'formatCheck' : 'syntaxCheck', files };
}
