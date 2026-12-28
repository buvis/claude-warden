// Allow list of interpreter arguments: a flag that is not listed here is refused.
// No runtime imports: defaults.ts reaches this module through env-danger.ts.

export type Interpreter = 'python' | 'node' | 'perl' | 'ruby' | 'php';
export type InterpreterArgs =
  | { kind: 'info' } // version or help flag as the only argument
  | { kind: 'unknownFlag'; flag: string }
  | { kind: 'inPlace' } // perl -i in any cluster
  | { kind: 'missing'; flag: string } // value flag without value
  | { kind: 'badOperand'; operand: string } // perl operand with | < > or a space at an end
  | { kind: 'testWithoutFile' } // node --test with no file
  // testMode: the walker consumed `--test` as a node flag; `--test` behind the script file leaves it false
  | { kind: 'run'; texts: string[]; files: string[]; module?: string; testMode: boolean };

type Run = Extract<InterpreterArgs, { kind: 'run' }>;
/** Reads the flag at `index` into `run`. Returns the next index, or the final result. */
type FlagReader = (args: string[], index: number, run: Run) => number | InterpreterArgs;

const INFO_FLAGS: Record<Interpreter, string[]> = {
  python: ['--version', '-V', '--help', '-h'],
  node: ['--version', '-v', '--help', '-h'],
  perl: ['--version', '-v', '--help', '-h'],
  ruby: ['--version', '-v', '--help', '-h'],
  php: ['--version', '-v', '--help', '-h'],
};

const PYTHON_SWITCHES = new Set('BbdEIOPqsSuv');
const PYTHON_VALUE_FLAGS = new Set('cmWX');
const PYTHON_X_VALUES = new Set(['dev', 'utf8', 'importtime', 'faulthandler']);

// `--test` is not here: readNodeFlag handles it, and NODE_OPTIONS must not turn it on.
export const NODE_SWITCHES: ReadonlySet<string> = new Set([
  '--no-warnings', '--no-deprecation', '--trace-warnings', '--trace-uncaught',
  '--enable-source-maps', '--expose-gc', '--preserve-symlinks',
  '--experimental-strip-types', '--experimental-transform-types', '--test-only',
]);
const NODE_TEXT_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-pe']);
export const ANY_VALUE = /^/;
export const NODE_VALUE_FLAGS: ReadonlyMap<string, RegExp> = new Map([
  ['--input-type', ANY_VALUE],
  ['--disable-warning', ANY_VALUE],
  ['--max-old-space-size', ANY_VALUE],
  ['--stack-trace-limit', ANY_VALUE],
  ['--test-name-pattern', ANY_VALUE],
  ['--test-concurrency', ANY_VALUE],
  ['--test-reporter', /^(?:spec|tap|dot|junit|lcov)$/],
]);
export const NODE_OPTIONS_VALUE = /^[\w.,:-]+$/;

const PERL_SWITCHES = new Set('npaw');
// One plain character, or /.../. Perl pastes /.../ into the program and ends the -F value
// at whitespace, so an escaped closing slash or whitespace inside is refused too.
const PERL_SPLIT = /^(?:[^'"($@/\\\s]|\/(?:[^($@/\\\s]|\\[^($@/\s])+\/)$/;
const PERL_MODULE = /^(?:strict|warnings|utf8|feature|List::Util)(?:=[\w,]+)?$/;
const PERL_BAD_OPERAND = /[|<>]|^\s|\s$/;

const unknownFlag = (flag: string): InterpreterArgs => ({ kind: 'unknownFlag', flag });
const missing = (flag: string): InterpreterArgs => ({ kind: 'missing', flag });

const readPythonFlag: FlagReader = (args, index, run) => {
  const arg = args[index];
  if (arg.startsWith('--')) return unknownFlag(arg);
  for (let at = 1; at < arg.length; at++) {
    const flag = `-${arg[at]}`;
    if (PYTHON_SWITCHES.has(arg[at])) continue;
    if (!PYTHON_VALUE_FLAGS.has(arg[at])) return unknownFlag(flag);
    const attached = arg.slice(at + 1);
    const value: string | undefined = attached || args[index + 1];
    if (value === undefined) return missing(flag);
    if (flag === '-c') return { ...run, texts: [value] };
    if (flag === '-m') return { ...run, module: value };
    const harmless = flag === '-W' ? !value.includes('.') : PYTHON_X_VALUES.has(value);
    if (!harmless) return unknownFlag(flag);
    return attached ? index + 1 : index + 2;
  }
  return index + 1;
};

/** Splits `--flag=value` or `flag value`. Node refuses a detached value that starts with a dash. */
function splitNodeFlag(words: string[], index: number): { flag: string; value?: string; next: number } {
  const word = words[index];
  const equals = word.indexOf('=');
  if (word.startsWith('--') && equals !== -1) {
    return { flag: word.slice(0, equals), value: word.slice(equals + 1), next: index + 1 };
  }
  const following: string | undefined = words[index + 1];
  return { flag: word, value: following?.startsWith('-') ? undefined : following, next: index + 2 };
}

const readNodeFlag: FlagReader = (args, index, run) => {
  if (args[index] === '--test') {
    if (run.texts.length > 0) return unknownFlag('--test');
    run.testMode = true;
    return index + 1;
  }
  if (NODE_SWITCHES.has(args[index])) return index + 1;
  // Node ignores the value of --print= and runs the operand.
  if (args[index].startsWith('--print=')) return unknownFlag('--print');
  const { flag, value, next } = splitNodeFlag(args, index);
  const isText = NODE_TEXT_FLAGS.has(flag);
  const allowedValue = isText ? ANY_VALUE : NODE_VALUE_FLAGS.get(flag);
  if (!allowedValue) return unknownFlag(flag);
  if (!value) return missing(flag);
  if (!allowedValue.test(value)) return unknownFlag(flag);
  if (isText) {
    if (run.testMode) return unknownFlag('--test');
    run.texts.push(value);
  }
  return next;
};

const readPerlFlag: FlagReader = (args, index, run) => {
  const arg = args[index];
  if (arg.startsWith('--')) return unknownFlag(arg);
  for (let at = 1; at < arg.length; at++) {
    const letter = arg[at];
    if (letter === 'i') return { kind: 'inPlace' };
    if (PERL_SWITCHES.has(letter)) continue;
    if (letter === '0' || letter === 'l') {
      while (/^\d$/.test(arg.charAt(at + 1))) at++;
      continue;
    }
    const rest = arg.slice(at + 1);
    if (letter === 'F' && PERL_SPLIT.test(rest)) return index + 1;
    if (letter === 'M' && PERL_MODULE.test(rest)) return index + 1;
    if (letter !== 'e' && letter !== 'E') return unknownFlag(`-${letter}`);
    const text: string | undefined = rest || args[index + 1];
    if (text === undefined) return missing(`-${letter}`);
    run.texts.push(text);
    return rest ? index + 1 : index + 2;
  }
  return index + 1;
};

const readTextFlagOnly = (textFlags: string[]): FlagReader => (args, index, run) => {
  const flag = args[index];
  if (!textFlags.includes(flag)) return unknownFlag(flag);
  if (index + 1 >= args.length) return missing(flag);
  run.texts.push(args[index + 1]);
  return index + 2;
};

const FLAG_READERS: Record<Interpreter, FlagReader> = {
  python: readPythonFlag,
  node: readNodeFlag,
  perl: readPerlFlag,
  ruby: readTextFlagOnly(['-e', '--eval']),
  php: readTextFlagOnly(['-r']),
};

function readOperands(interpreter: Interpreter, operands: string[], run: Run): InterpreterArgs {
  if (interpreter === 'perl') {
    const operand = operands.find((candidate) => PERL_BAD_OPERAND.test(candidate));
    if (operand !== undefined) return { kind: 'badOperand', operand };
  }
  // `node inspect` is a subcommand that runs the next operand.
  if (interpreter === 'node' && operands[0] === 'inspect') return unknownFlag('inspect');
  if (run.testMode) {
    return operands.length === 0 ? { kind: 'testWithoutFile' } : { ...run, files: operands };
  }
  // Behind an inline text the operands are data; a lone dash is stdin, not a file.
  if (run.texts.length > 0 || operands.length === 0 || operands[0] === '-') return run;
  return { ...run, files: [operands[0]] };
}

export function readInterpreterArgs(interpreter: Interpreter, args: string[]): InterpreterArgs {
  if (args.length === 1 && INFO_FLAGS[interpreter].includes(args[0])) return { kind: 'info' };
  const run: Run = { kind: 'run', texts: [], files: [], testMode: false };
  let index = 0;
  while (index < args.length && args[index].startsWith('-') && args[index] !== '-') {
    if (args[index] === '--') {
      // PHP can read the program from stdin here and pass the operand to it.
      if (interpreter === 'php') return unknownFlag('--');
      index++;
      break;
    }
    const step = FLAG_READERS[interpreter](args, index, run);
    if (typeof step !== 'number') return step;
    index = step;
  }
  return readOperands(interpreter, args.slice(index), run);
}

/** True when every word of a NODE_OPTIONS value is a listed flag with a plain value. */
export function isHarmlessNodeOptions(value: string): boolean {
  const words = value.split(' ');
  let index = 0;
  while (index < words.length) {
    if (NODE_SWITCHES.has(words[index])) {
      index++;
      continue;
    }
    const { flag, value: flagValue, next } = splitNodeFlag(words, index);
    if (!flagValue || !NODE_OPTIONS_VALUE.test(flagValue)) return false;
    if (!NODE_VALUE_FLAGS.get(flag)?.test(flagValue)) return false;
    index = next;
  }
  return true;
}
