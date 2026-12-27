import { parseShellSyntaxCheck, SHFMT_DIALECTS } from './shells';
import type { ParsedCommand } from './types';

type Check = NonNullable<ParsedCommand['readOnlyCheck']>;

const POWER_QUERIES = new Set(['live', 'cap', 'custom', 'sched', 'therm', 'assertions']);
const GO_FLAGS = new Set(['-l', '-d', '-s', '-e']);
const SH_FLAGS = new Set(['-l', '-d', '-s', '--list', '--diff', '--find']);

// An expansion could supply a write flag. Only accept literal local operands.
function checkFiles(kind: Check['kind'], files: string[]): Check | undefined {
  for (const file of files) {
    if (!file || file.startsWith('-') || /[$`*?[{]/.test(file) || file.includes('://')) return;
  }
  return { kind, files };
}

function parseFormatCheck({ command, args }: ParsedCommand): Check | undefined {
  const shell = command === 'shfmt';
  const flags = shell ? SH_FLAGS : GO_FLAGS;
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (flags.has(arg)) i++;
    else if (shell && arg === '-i' && /^\d+$/.test(args[i + 1] ?? '')) i += 2;
    else if (shell && arg === '-ln' && SHFMT_DIALECTS.has(args[i + 1])) i += 2;
    else break;
  }
  if (shell && args[i] === '-' && i === args.length - 1) return { kind: 'formatCheck', files: [] };
  return checkFiles('formatCheck', args.slice(i));
}

function parseLuaCheck(args: string[]): Check | undefined {
  if (args.length === 1 && args[0] === '-v') return { kind: 'toolInfo', files: [] };
  // Listing alone can still write luac.out. Require -p before any -l flags.
  if (args[0] !== '-p') return;
  let i = 1;
  while (i <= 2 && args[i] === '-l') i++;
  // With no arguments luac reads luac.out. A lone '-' selects stdin.
  const files = i === args.length ? ['luac.out'] : args.slice(i).filter(file => file !== '-');
  return checkFiles(i === 1 ? 'syntaxCheck' : 'bytecodeListing', files);
}

export function parseReadOnlyCheck(cmd: ParsedCommand): Check | undefined {
  const { command, args } = cmd;
  const [first, second] = args;
  switch (command) {
    case 'pmset':
      if (first !== '-g' || args.length > 2) return;
      if (second === 'batt' || second === 'ps') return { kind: 'batteryStatus', files: [] };
      if (args.length === 1 || POWER_QUERIES.has(second)) return { kind: 'powerStatus', files: [] };
      return;
    case 'php':
      if (first !== '-n') return;
      if (args.length === 2 && (second === '-m' || second === '--ini')) return { kind: 'toolInfo', files: [] };
      if (second === '-l' || second === '--syntax-check') return checkFiles('syntaxCheck', args.slice(2));
      return;
    case 'luac':
      return parseLuaCheck(args);
    case 'shfmt':
      if (args.length === 1 && first === '--version') return { kind: 'toolInfo', files: [] };
      return parseFormatCheck(cmd);
    case 'gofmt':
      return parseFormatCheck(cmd);
    default:
      return parseShellSyntaxCheck(cmd);
  }
}
