import { describe, it, expect } from 'vitest';
import { DANGEROUS_EXEC_ENV, matchesDangerousEnv, DANGEROUS_EXEC_ENV_PATTERN } from '../env-danger';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';

const CODE_LOADING_NAMES = ['RUBYOPT', 'RUBYLIB', 'PERL5LIB', 'PYTHONHOME'];

const HARMLESS_NODE_OPTIONS = [
  '--no-warnings',
  '--no-deprecation',
  '--trace-warnings',
  '--trace-uncaught',
  '--enable-source-maps',
  '--expose-gc',
  '--preserve-symlinks',
  '--experimental-strip-types',
  '--experimental-transform-types',
  '--test-only',
  '--input-type=module',
  '--input-type commonjs',
  '--disable-warning=DEP0040',
  '--disable-warning ExperimentalWarning',
  '--max-old-space-size=4096',
  '--max-old-space-size 8192',
  '--stack-trace-limit=50',
  '--stack-trace-limit 100',
  '--test-name-pattern=a.b,c:d-e_f',
  '--test-name-pattern login',
  '--test-concurrency=4',
  '--test-concurrency 1',
  '--test-reporter=spec',
  '--test-reporter=tap',
  '--test-reporter=dot',
  '--test-reporter=junit',
  '--test-reporter=lcov',
  '--test-reporter spec',
  '--no-warnings --max-old-space-size=4096 --stack-trace-limit 50 --expose-gc',
  '"--max-old-space-size=4096 --no-warnings"',
  "'--max-old-space-size 4096'",
];

const RISKY_NODE_OPTIONS = [
  // Flags that load code, alone
  '--require=./x.js',
  '--require ./x.js',
  '--import=./x.mjs',
  '--import ./x.mjs',
  '--loader=./x.mjs',
  '--loader ./x.mjs',
  '-r ./x.js',
  // The same flags beside harmless ones: last, first, in the middle
  '--max-old-space-size=4096 --require x',
  '--no-warnings --import x',
  '--max-old-space-size 4096 --loader x',
  '--no-warnings -r x',
  '--require=x --no-warnings',
  '--no-warnings --require=x --expose-gc',
  // Surrounding quotes do not hide a flag
  '"--require=./x.js"',
  "'--max-old-space-size=4096 --require x'",
  // Only a space separates flags
  '--no-warnings\n--require=./x.js',
  // A flag that takes a value does not swallow the flag after it
  '--input-type --require=./x.js',
  // Flags that are not on the list, some close to one that is
  '--test',
  '--no-warnings --test',
  '--no-warnings-x',
  '--max-old-space-size-x=4096',
  '--experimental-loader=./x.mjs',
  // Values outside the permitted characters
  '--input-type=./x.js',
  '--max-old-space-size=$(id)',
  '--disable-warning a/b',
  // Reporters outside the built-in ones are modules that node loads
  '--test-reporter=./x.js',
  '--test-reporter=custom',
  '--test-reporter=specs',
  '--test-reporter custom',
  // A built-in reporter name at the start does not make the rest harmless
  '--test-reporter=spec-evil',
  '--test-reporter spec-evil',
  '--test-reporter=spec.js',
  '--test-reporter=spec,evil',
  // A variable can expand to any flag
  '$EVIL',
  '${EVIL}',
  '--no-warnings $EVIL',
  // A flag that takes a value does not swallow a loader written with a bare name
  '--input-type --require=evil',
  '--max-old-space-size --require=evil',
  // Only the two listed experimental flags are harmless
  '--experimental-zz',
  '--experimental-vm-modules',
  // A word that is not a flag
  'x.js',
];

const APPENDED_NAMES = ['GIT_PAGER', 'PERL5OPT', 'RUBYOPT', 'LD_PRELOAD'];

// Appended text joins a value that is not known, so no text is harmless
const APPENDED_NODE_OPTIONS = ['--no-warnings', '--max-old-space-size=4096', '" --require=./evil.js"'];

function decide(cmd: string): string {
  return evaluate(parseCommand(cmd), DEFAULT_CONFIG).decision;
}

describe('DANGEROUS_EXEC_ENV', () => {
  it('contains LD_PRELOAD (library-injection family)', () => {
    expect(DANGEROUS_EXEC_ENV.has('LD_PRELOAD')).toBe(true);
  });

  it('contains GIT_PAGER (git-exec family)', () => {
    expect(DANGEROUS_EXEC_ENV.has('GIT_PAGER')).toBe(true);
  });

  it('contains BASH_ENV (shell-init family)', () => {
    expect(DANGEROUS_EXEC_ENV.has('BASH_ENV')).toBe(true);
  });

  it('contains exactly 27 names', () => {
    expect(DANGEROUS_EXEC_ENV.size).toBe(27);
  });

  it.each(['NODE_OPTIONS', 'PYTHONPATH', 'NODE_PATH'])('does not contain %s', (name) => {
    expect(DANGEROUS_EXEC_ENV.has(name)).toBe(false);
  });

  it('contains all 27 required names', () => {
    const required = [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'DYLD_LIBRARY_PATH',
      'DYLD_FRAMEWORK_PATH',
      'PAGER',
      'GIT_PAGER',
      'MANPAGER',
      'MANOPT',
      'LESSOPEN',
      'LESSCLOSE',
      'GIT_EXTERNAL_DIFF',
      'GIT_SEQUENCE_EDITOR',
      'GIT_EDITOR',
      'GIT_SSH_COMMAND',
      'BASH_ENV',
      'ENV',
      'PROMPT_COMMAND',
      'PERL5OPT',
      'PYTHONSTARTUP',
      'FZF_DEFAULT_OPTS',
      'FZF_DEFAULT_COMMAND',
      'RIPGREP_CONFIG_PATH',
      'RUBYOPT',
      'RUBYLIB',
      'PERL5LIB',
      'PYTHONHOME',
    ];
    for (const name of required) {
      expect(DANGEROUS_EXEC_ENV.has(name), `expected set to contain ${name}`).toBe(true);
    }
  });
});

describe('matchesDangerousEnv', () => {
  it('returns var name for GIT_PAGER=x', () => {
    expect(matchesDangerousEnv('GIT_PAGER=x')).toBe('GIT_PAGER');
  });

  it('returns var name for LD_PRELOAD=/a/b', () => {
    expect(matchesDangerousEnv('LD_PRELOAD=/a/b')).toBe('LD_PRELOAD');
  });

  it('returns var name when value contains = (splits on first = only)', () => {
    expect(matchesDangerousEnv('GIT_SSH_COMMAND=ssh -o X=Y')).toBe('GIT_SSH_COMMAND');
  });

  it('returns null for safe var NODE_ENV=production', () => {
    expect(matchesDangerousEnv('NODE_ENV=production')).toBeNull();
  });

  it('returns null for ENVISIONED=x — ENV prefix must not match longer name', () => {
    expect(matchesDangerousEnv('ENVISIONED=x')).toBeNull();
  });

  it('returns null for bare word with no = sign', () => {
    expect(matchesDangerousEnv('git')).toBeNull();
  });

  it('returns var name for BASH_ENV=/tmp/x', () => {
    expect(matchesDangerousEnv('BASH_ENV=/tmp/x')).toBe('BASH_ENV');
  });

  it('returns var name for GIT_EDITOR=vim', () => {
    expect(matchesDangerousEnv('GIT_EDITOR=vim')).toBe('GIT_EDITOR');
  });

  it('returns var name for PAGER=less', () => {
    expect(matchesDangerousEnv('PAGER=less')).toBe('PAGER');
  });

  it('returns var name for ENV= (empty value)', () => {
    expect(matchesDangerousEnv('ENV=')).toBe('ENV');
  });

  it('returns null for token that is only =', () => {
    expect(matchesDangerousEnv('=')).toBeNull();
  });

  it.each(CODE_LOADING_NAMES)('returns %s for any value, also an empty one', (name) => {
    expect(matchesDangerousEnv(`${name}=x`)).toBe(name);
    expect(matchesDangerousEnv(`${name}=/opt/lib:/a=b`)).toBe(name);
    expect(matchesDangerousEnv(`${name}=`)).toBe(name);
  });

  it.each(HARMLESS_NODE_OPTIONS)('returns null for harmless NODE_OPTIONS=%s', (value) => {
    expect(matchesDangerousEnv(`NODE_OPTIONS=${value}`)).toBeNull();
  });

  it.each(RISKY_NODE_OPTIONS)('returns NODE_OPTIONS for NODE_OPTIONS=%s', (value) => {
    expect(matchesDangerousEnv(`NODE_OPTIONS=${value}`)).toBe('NODE_OPTIONS');
  });

  it.each(APPENDED_NAMES)('returns %s without the plus sign when the value is appended', (name) => {
    expect(matchesDangerousEnv(`${name}+=x`)).toBe(name);
  });

  it.each(APPENDED_NODE_OPTIONS)('returns NODE_OPTIONS for NODE_OPTIONS+=%s', (value) => {
    expect(matchesDangerousEnv(`NODE_OPTIONS+=${value}`)).toBe('NODE_OPTIONS');
  });

  it.each([
    'PYTHONPATH=src',
    'NODE_PATH=lib',
    'RUBYOPTS=x',
    'MY_RUBYLIB=x',
    'NODE_OPTIONS_EXTRA=--require=./x.js',
    'MY_NODE_OPTIONS=--require=./x.js',
  ])('returns null for %s, a name that is not listed', (token) => {
    expect(matchesDangerousEnv(token)).toBeNull();
  });
});

describe('DANGEROUS_EXEC_ENV_PATTERN', () => {
  it('matches GIT_PAGER=cat', () => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test('GIT_PAGER=cat')).toBe(true);
  });

  it('matches LD_PRELOAD=x', () => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test('LD_PRELOAD=x')).toBe(true);
  });

  it('does not match NODE_ENV=x', () => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test('NODE_ENV=x')).toBe(false);
  });

  it('does not match ENVISIONED=x — ENV prefix must be bounded by =', () => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test('ENVISIONED=x')).toBe(false);
  });

  it('pattern requires = immediately after the var name', () => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test('PAGER')).toBe(false);
  });

  it.each(CODE_LOADING_NAMES)('matches %s with any value', (name) => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test(`${name}=x`)).toBe(true);
    expect(re.test(`${name}=/opt/lib`)).toBe(true);
  });

  it.each(HARMLESS_NODE_OPTIONS)('does not match harmless NODE_OPTIONS=%s', (value) => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test(`NODE_OPTIONS=${value}`)).toBe(false);
  });

  it.each(RISKY_NODE_OPTIONS)('matches NODE_OPTIONS=%s', (value) => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test(`NODE_OPTIONS=${value}`)).toBe(true);
  });

  it.each(APPENDED_NAMES)('matches %s when the value is appended', (name) => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test(`${name}+=x`)).toBe(true);
  });

  it.each(APPENDED_NODE_OPTIONS)('matches NODE_OPTIONS+=%s', (value) => {
    const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
    expect(re.test(`NODE_OPTIONS+=${value}`)).toBe(true);
  });

  it.each(['PYTHONPATH=src', 'NODE_PATH=lib', 'RUBYOPTS=x', 'NODE_OPTIONS_EXTRA=--require=./x.js'])(
    'does not match %s, a name that is not listed',
    (token) => {
      const re = new RegExp(DANGEROUS_EXEC_ENV_PATTERN);
      expect(re.test(token)).toBe(false);
    },
  );
});

describe('commands that set a code-loading variable', () => {
  // Each prefix case below runs a command that is allowed without the prefix,
  // so an ask can come only from the variable.
  it.each(['ls', 'node --version', 'node -e "console.log(1)"'])('allows %s without a prefix', (cmd) => {
    expect(decide(cmd)).toBe('allow');
  });

  it.each(CODE_LOADING_NAMES)('asks for %s as a prefix and in export', (name) => {
    expect(decide(`${name}=x ls`)).toBe('ask');
    expect(decide(`export ${name}=x`)).toBe('ask');
    expect(decide(`export FOO=1 ${name}=/opt/lib`)).toBe('ask');
  });

  it.each(APPENDED_NAMES)('asks for %s with an appended value, as a prefix and in export', (name) => {
    expect(decide(`${name}+=x ls`)).toBe('ask');
    expect(decide(`export ${name}+=x`)).toBe('ask');
  });

  it.each(APPENDED_NODE_OPTIONS)('asks for NODE_OPTIONS+=%s as a prefix and in export', (value) => {
    expect(decide(`NODE_OPTIONS+=${value} node --version`)).toBe('ask');
    expect(decide(`export NODE_OPTIONS+=${value}`)).toBe('ask');
  });

  it.each([
    'RUBYOPT=x ruby -e 1',
    'NODE_OPTIONS=--require=./evil.js node -e "console.log(1)"',
    'NODE_OPTIONS="--max-old-space-size=4096 --require ./evil.js" node --version',
    'FOO=1 NODE_OPTIONS=--import=./evil.mjs node --version',
    'export NODE_OPTIONS=--require=./evil.js',
    'export NODE_OPTIONS="--max-old-space-size=4096 --require ./evil.js"',
    'export FOO=1 NODE_OPTIONS=--require=./evil.js',
    'NODE_OPTIONS="$EVIL" node --version',
    'export NODE_OPTIONS="$EVIL"',
  ])('asks for %s', (cmd) => {
    expect(decide(cmd)).toBe('ask');
  });

  it.each([
    'NODE_OPTIONS=--max-old-space-size=4096 node --version',
    'NODE_OPTIONS="--no-warnings --stack-trace-limit 50" node --version',
    'export NODE_OPTIONS=--max-old-space-size=4096',
    'export NODE_OPTIONS="--no-warnings --stack-trace-limit 50"',
    'PYTHONPATH=src python3 -m pytest',
    'export PYTHONPATH=src',
    'NODE_PATH=lib node --version',
    'export NODE_PATH=lib',
  ])('allows %s', (cmd) => {
    expect(decide(cmd)).toBe('allow');
  });
});
