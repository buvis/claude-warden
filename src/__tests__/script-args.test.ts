import { describe, it, expect } from 'vitest';
import { isHarmlessNodeOptions, readInterpreterArgs } from '../script-args';
import type { Interpreter, InterpreterArgs } from '../script-args';

type Run = Extract<InterpreterArgs, { kind: 'run' }>;
type Row = [Interpreter, string[]];
type RunRow = [Interpreter, string[], Partial<Run>];

const run = (over: Partial<Run> = {}): Run => ({
  kind: 'run',
  texts: [],
  files: [],
  testMode: false,
  ...over,
});

const rowsFor = (interpreter: Interpreter, argLists: string[][]): Row[] =>
  argLists.map((args): Row => [interpreter, args]);

const SCRIPTS: Record<Interpreter, string> = {
  python: 'app.py',
  node: 'app.js',
  perl: 'app.pl',
  ruby: 'app.rb',
  php: 'app.php',
};
const INTERPRETERS = Object.keys(SCRIPTS) as Interpreter[];

const INFO_FLAGS: Record<Interpreter, string[]> = {
  python: ['--version', '-V', '--help', '-h'],
  node: ['--version', '-v', '--help', '-h'],
  perl: ['--version', '-v', '--help', '-h'],
  ruby: ['--version', '-v', '--help', '-h'],
  php: ['--version', '-v', '--help', '-h'],
};
const INFO_ROWS = INTERPRETERS.flatMap((interpreter) =>
  INFO_FLAGS[interpreter].map((flag): [Interpreter, string] => [interpreter, flag]),
);

const INLINE_FLAG: Record<Interpreter, string> = {
  python: '-c',
  node: '-e',
  perl: '-e',
  ruby: '-e',
  php: '-r',
};

const LETTERS = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'];
// Letters with a rule of their own; every other letter must be an unknown flag.
const LISTED_LETTERS: Record<Interpreter, string> = {
  python: 'BbdEIOPqsSuvcmWX',
  node: 'ep',
  perl: 'npalwFMeEi',
  ruby: 'e',
  php: 'r',
};

const NODE_SWITCHES = [
  '--no-warnings', '--no-deprecation', '--trace-warnings', '--trace-uncaught',
  '--enable-source-maps', '--expose-gc', '--preserve-symlinks',
  '--experimental-strip-types', '--experimental-transform-types', '--test-only',
];
const NODE_VALUE_FLAGS: [string, string][] = [
  ['--input-type', 'module'],
  ['--disable-warning', 'DEP0040'],
  ['--max-old-space-size', '4096'],
  ['--stack-trace-limit', '50'],
  ['--test-name-pattern', 'parser'],
  ['--test-concurrency', '4'],
  ['--test-reporter', 'spec'],
  ['--test-reporter', 'tap'],
  ['--test-reporter', 'dot'],
  ['--test-reporter', 'junit'],
  ['--test-reporter', 'lcov'],
];

describe('readInterpreterArgs: rules shared by all interpreters', () => {
  it.each(INFO_ROWS)('%s %s alone is an info request', (interpreter, flag) => {
    expect(readInterpreterArgs(interpreter, [flag])).toEqual({ kind: 'info' });
  });

  it.each(INFO_ROWS)('%s %s before a script file is an unknown flag', (interpreter, flag) => {
    const args = [flag, SCRIPTS[interpreter]];
    expect(readInterpreterArgs(interpreter, args)).toEqual({ kind: 'unknownFlag', flag });
  });

  it.each(INFO_ROWS)('%s %s followed by any argument is an unknown flag', (interpreter, flag) => {
    const inline = INLINE_FLAG[interpreter];
    const tails = [[inline, 'system("id")'], [inline], ['--zz-unlisted'], [flag], ['-'], ['--']];
    for (const tail of tails) {
      expect(readInterpreterArgs(interpreter, [flag, ...tail])).toEqual({ kind: 'unknownFlag', flag });
    }
  });

  it.each(INFO_ROWS)('%s %s behind the script file belongs to the script', (interpreter, flag) => {
    const file = SCRIPTS[interpreter];
    expect(readInterpreterArgs(interpreter, [file, flag])).toEqual(run({ files: [file] }));
  });

  it.each(INTERPRETERS)('%s without arguments runs nothing', (interpreter) => {
    expect(readInterpreterArgs(interpreter, [])).toEqual(run());
  });

  it.each(INTERPRETERS)('%s with a lone dash runs no text, file or module', (interpreter) => {
    expect(readInterpreterArgs(interpreter, ['-'])).toEqual(run());
  });

  it.each(INTERPRETERS)('%s takes only the first operand as the script file', (interpreter) => {
    const file = `lib/${SCRIPTS[interpreter]}`;
    const args = [file, 'second.txt', '--unknown', '-e', 'code', '-i'];
    expect(readInterpreterArgs(interpreter, args)).toEqual(run({ files: [file] }));
  });

  it('php does not certify a file behind a double dash, because it may run stdin', () => {
    expect(readInterpreterArgs('php', ['--', 'app.php'])).toEqual({ kind: 'unknownFlag', flag: '--' });
  });

  it.each(INTERPRETERS.filter((name) => name !== 'php'))('%s ends its options at a double dash', (interpreter) => {
    const file = SCRIPTS[interpreter];
    expect(readInterpreterArgs(interpreter, ['--', file, '--unknown'])).toEqual(run({ files: [file] }));
    expect(readInterpreterArgs(interpreter, ['--', '-odd-name'])).toEqual(run({ files: ['-odd-name'] }));
  });

  it('reads the same flag by the rules of the given interpreter', () => {
    expect(readInterpreterArgs('python', ['-v'])).toEqual(run());
    expect(readInterpreterArgs('node', ['-v'])).toEqual({ kind: 'info' });
    expect(readInterpreterArgs('node', ['-p', 'x'])).toEqual(run({ texts: ['x'] }));
    expect(readInterpreterArgs('perl', ['-p', 'x'])).toEqual(run({ files: ['x'] }));
    expect(readInterpreterArgs('ruby', ['-p', 'x'])).toEqual({ kind: 'unknownFlag', flag: '-p' });
  });
});

describe('readInterpreterArgs: unknown flags', () => {
  it.each<[Interpreter, string]>([
    ['python', '-x'],
    ['python', '-i'],
    ['python', '-e'],
    ['python', '--versions'],
    ['python', '--check-hash-based-pycs'],
    ['node', '-r'],
    ['node', '-i'],
    ['node', '-c'],
    ['node', '--require'],
    ['node', '--import'],
    ['node', '--no-warning'],
    ['node', '--no-warnings-please'],
    ['node', '--testing'],
    ['node', '--test-update-snapshots'],
    ['node', '--test-reporter-destination'],
    ['node', '--evaluate'],
    ['node', '--inspect'],
    ['perl', '-d'],
    ['perl', '-x'],
    ['perl', '-I'],
    ['perl', '-s'],
    ['perl', '--versions'],
    ['ruby', '-r'],
    ['ruby', '-n'],
    ['ruby', '-w'],
    ['ruby', '--evaluate'],
    ['ruby', '--eva'],
    ['php', '-f'],
    ['php', '-a'],
    ['php', '-e'],
    ['php', '--run'],
    ['node', '-C'],
    ['node', '--experimental-loader'],
    ['python', '--zz-unlisted'],
    ['node', '--zz-unlisted'],
    ['perl', '--zz-unlisted'],
    ['ruby', '--zz-unlisted'],
    ['php', '--zz-unlisted'],
  ])('%s rejects %s and names it', (interpreter, flag) => {
    const args = [flag, SCRIPTS[interpreter]];
    expect(readInterpreterArgs(interpreter, args)).toEqual({ kind: 'unknownFlag', flag });
  });

  it.each(INTERPRETERS)('%s rejects every one-letter flag that is not listed', (interpreter) => {
    const unlisted = LETTERS.filter((letter) => !LISTED_LETTERS[interpreter].includes(letter));
    const results = unlisted.map((letter) =>
      readInterpreterArgs(interpreter, [`-${letter}`, SCRIPTS[interpreter]]),
    );
    expect(results).toEqual(unlisted.map((letter) => ({ kind: 'unknownFlag', flag: `-${letter}` })));
  });

  it.each<Row>([
    ['node', ['--experimental-loader=./evil.mjs']],
    ['node', ['--experimental-loader', './evil.mjs']],
    ['node', ['--env-file=evil.env']],
    ['node', ['-r./hook.js']],
    ['node', ['--zz-unlisted=1']],
    ['perl', ['-I./evil']],
    ['perl', ['-nI./evil']],
    ['perl', ['-mEvil']],
    ['ruby', ['-r./evil.rb']],
    ['ruby', ['-I./evil']],
    ['php', ['-dauto_prepend_file=evil.php']],
    ['php', ['-c./php.ini']],
    ['php', ['-zevil.so']],
  ])('%s %j rejects an unlisted flag with a value', (interpreter, flags) => {
    const args = [...flags, SCRIPTS[interpreter]];
    expect(readInterpreterArgs(interpreter, args).kind).toBe('unknownFlag');
  });

  it.each<[Interpreter, string[], string]>([
    ['python', ['-B', '-x', 'app.py'], '-x'],
    ['python', ['-W', 'ignore', '-i', 'app.py'], '-i'],
    ['node', ['--no-warnings', '--require', './hook.js', 'app.js'], '--require'],
    ['node', ['--input-type', 'module', '--import', './hook.mjs'], '--import'],
    ['node', ['-e', '1', '--require', './hook.js'], '--require'],
    ['node', ['-e', '1', '--version'], '--version'],
    ['node', ['--test', '--require', './hook.js', 'a.test.js'], '--require'],
    ['perl', ['-w', '-d', 'app.pl'], '-d'],
    ['perl', ['-e', '1', '-x'], '-x'],
    ['ruby', ['-e', '1', '-r', 'json'], '-r'],
    ['php', ['-r', '1;', '-d', 'a=b'], '-d'],
  ])('%s %j rejects the unknown flag behind accepted ones', (interpreter, args, flag) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual({ kind: 'unknownFlag', flag });
  });
});

describe('readInterpreterArgs: missing values', () => {
  it.each<[Interpreter, string[], string]>([
    ['python', ['-c'], '-c'],
    ['python', ['-m'], '-m'],
    ['python', ['-W'], '-W'],
    ['python', ['-B', '-X'], '-X'],
    ['node', ['-e'], '-e'],
    ['node', ['--eval'], '--eval'],
    ['node', ['-p'], '-p'],
    ['node', ['--print'], '--print'],
    ['node', ['-pe'], '-pe'],
    ['node', ['-e', '1', '-e'], '-e'],
    ['node', ['--input-type'], '--input-type'],
    ['node', ['--no-warnings', '--max-old-space-size'], '--max-old-space-size'],
    ['node', ['--test-reporter'], '--test-reporter'],
    ['perl', ['-e'], '-e'],
    ['perl', ['-w', '-E'], '-E'],
    ['ruby', ['-e'], '-e'],
    ['ruby', ['--eval'], '--eval'],
    ['php', ['-r'], '-r'],
  ])('%s %j reports the flag without a value', (interpreter, args, flag) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual({ kind: 'missing', flag });
  });

  it.each<Row>([
    ['python', ['-Bc']],
    ['python', ['-um']],
    ['perl', ['-ne']],
    ['perl', ['-lanE']],
  ])('%s %j reports a cluster that ends in a flag without a value', (interpreter, args) => {
    expect(readInterpreterArgs(interpreter, args).kind).toBe('missing');
  });
});

describe('readInterpreterArgs: python', () => {
  it.each([
    ['-B'], ['-b'], ['-d'], ['-E'], ['-I'], ['-O'], ['-OO'], ['-P'],
    ['-q'], ['-s'], ['-S'], ['-u'], ['-v'], ['-Bu'], ['-IBsu'], ['-B', '-OO', '-q'],
    ['-W', 'ignore'], ['-Wignore'], ['-W', 'error::DeprecationWarning'], ['-BWignore'],
    ['-X', 'dev'], ['-X', 'utf8'], ['-X', 'importtime'], ['-X', 'faulthandler'],
    ['-Xdev'], ['-Xutf8'], ['-uX', 'dev'],
  ].map((flags) => [flags]))('accepts %j before the script file', (flags) => {
    expect(readInterpreterArgs('python', [...flags, 'app.py', 'arg'])).toEqual(run({ files: ['app.py'] }));
  });

  it.each<RunRow>([
    ['python', ['-c', 'print(1)'], { texts: ['print(1)'] }],
    ['python', ['-cprint(2)'], { texts: ['print(2)'] }],
    ['python', ['-Bc', 'print(3)'], { texts: ['print(3)'] }],
    ['python', ['-Bcprint(4)'], { texts: ['print(4)'] }],
    ['python', ['-W', 'ignore', '-c', 'print(5)'], { texts: ['print(5)'] }],
    ['python', ['-m', 'pytest'], { module: 'pytest' }],
    ['python', ['-mpytest'], { module: 'pytest' }],
    ['python', ['-um', 'json.tool'], { module: 'json.tool' }],
    ['python', ['-umjson.tool'], { module: 'json.tool' }],
  ])('%s %j collects the text or the module', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });

  it.each<RunRow>([
    ['python', ['-c', 'print(1)', '-c', 'print(2)'], { texts: ['print(1)'] }],
    ['python', ['-c', 'print(1)', '-m', 'pytest', 'app.py'], { texts: ['print(1)'] }],
    ['python', ['-c', 'print(1)', '--unknown', '--version'], { texts: ['print(1)'] }],
    ['python', ['-m', 'pytest', '-c', 'print(1)'], { module: 'pytest' }],
    ['python', ['-m', 'json.tool', '-x', 'in.json'], { module: 'json.tool' }],
  ])('%s %j ends the options after the text or the module', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });

  it.each(rowsFor('python', [
    ['-W', 'ignore::pkg.Warn'],
    ['-Wignore::pkg.Warn'],
    ['-W', 'pkg.Warn'],
    ['-W', 'ignore::evil.Warn'],
    ['-Werror::a.b.C'],
    ['-X', 'presite=evil'],
    ['-Xpresite=evil'],
    ['-X', 'pycache_prefix=./evil'],
    ['-X', 'zz-unlisted'],
    ['-X', 'showrefcount'],
    ['-X', 'pycache_prefix=/tmp'],
    ['-X', 'devel'],
    ['-X', 'utf'],
    ['-Xutf8x'],
    ['-Bx'],
    ['-xB'],
    ['-ui'],
    ['-Bh'],
    ['-BV'],
    ['-xc', 'print(1)'],
  ]))('%s rejects %j', (interpreter, flags) => {
    expect(readInterpreterArgs(interpreter, [...flags, 'app.py']).kind).toBe('unknownFlag');
  });
});

describe('readInterpreterArgs: node', () => {
  it.each(NODE_SWITCHES)('accepts %s before the script file', (flag) => {
    const args = [flag, 'app.js', 'other.js'];
    expect(readInterpreterArgs('node', args)).toEqual(run({ files: ['app.js'] }));
  });

  it.each(NODE_VALUE_FLAGS)('accepts %s with the value %s in both forms', (flag, value) => {
    const expected = run({ files: ['app.js'] });
    expect(readInterpreterArgs('node', [flag, value, 'app.js'])).toEqual(expected);
    expect(readInterpreterArgs('node', [`${flag}=${value}`, 'app.js'])).toEqual(expected);
  });

  it.each<RunRow>([
    ['node', ['-e', 'a()'], { texts: ['a()'] }],
    ['node', ['--eval', 'b()'], { texts: ['b()'] }],
    ['node', ['--eval=c()'], { texts: ['c()'] }],
    ['node', ['--eval=x=1'], { texts: ['x=1'] }],
    ['node', ['-p', 'd()'], { texts: ['d()'] }],
    ['node', ['--print', 'e()'], { texts: ['e()'] }],
    ['node', ['-pe', 'g()'], { texts: ['g()'] }],
    ['node', ['-e', 'a()', '--eval=b()', '-p', 'c()'], { texts: ['a()', 'b()', 'c()'] }],
    ['node', ['-e', 'a()', '--no-warnings', '-e', 'b()'], { texts: ['a()', 'b()'] }],
  ])('%s %j collects every inline text in order', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });

  it.each(rowsFor('node', [
    ['-p', '--require', './hook.js'],
    ['--print', '-r', './hook.js'],
    ['-e', '--import', './hook.mjs'],
    ['--eval', '--zz-unlisted'],
    ['-pe', '--require', './hook.js'],
    ['-e', '1', '-p', '--require', './hook.js'],
  ]))('%s %j does not run a flag as the inline text', (interpreter, args) => {
    expect(readInterpreterArgs(interpreter, args).kind).not.toBe('run');
  });

  it.each(rowsFor('node', [
    ['--test', '--test-reporter=evil-pkg'],
    ['--test', '--test-reporter', 'evil-pkg'],
    ['--test-reporter', '/tmp/r.mjs'],
    ['--test-reporter', './reporter.js'],
    ['--test-reporter=./reporter.js'],
    ['--test-reporter=specs'],
    ['--test-reporter', 'ta'],
    ['--require=./hook.js'],
    ['--import=./hook.mjs'],
    ['--input-types=module'],
    ['--evaluate=1'],
    ['--no-warnings=1'],
    ['--test=a.test.js'],
    ['-ep', '1'],
    ['-pr', './hook.js'],
  ]))('%s rejects %j', (interpreter, flags) => {
    expect(readInterpreterArgs(interpreter, [...flags, 'app.js']).kind).toBe('unknownFlag');
  });
});

describe('readInterpreterArgs: node forms that run an operand', () => {
  it('rejects --print=, whose value node ignores', () => {
    expect(readInterpreterArgs('node', ['--print=1', 'evil.js'])).toEqual({ kind: 'unknownFlag', flag: '--print' });
  });

  it.each(rowsFor('node', [
    ['inspect', 'evil.js'],
    ['--', 'inspect', 'evil.js'],
    ['-e', '1', 'inspect', 'evil.js'],
    ['--test', 'inspect', 'a.test.js'],
  ]))('%s %j rejects the inspect subcommand', (interpreter, args) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual({ kind: 'unknownFlag', flag: 'inspect' });
  });
});

describe('readInterpreterArgs: node --test', () => {
  it.each<RunRow>([
    ['node', ['--test', 'a.test.js'], { files: ['a.test.js'] }],
    ['node', ['--test', 'a.test.js', 'b.test.js', 'c.js'], { files: ['a.test.js', 'b.test.js', 'c.js'] }],
    ['node', ['--no-warnings', '--test', 'a.test.js'], { files: ['a.test.js'] }],
    ['node', ['--test', '--test-reporter', 'tap', 'a.js', 'b.js'], { files: ['a.js', 'b.js'] }],
    ['node', ['--test', '--', 'a.js', 'b.js'], { files: ['a.js', 'b.js'] }],
  ])('%s %j takes every operand as a test file', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run({ ...expected, testMode: true }));
  });

  it.each<RunRow>([
    ['node', ['app.js', '--test'], { files: ['app.js'] }],
    ['node', ['app.js', '--test', 'b.js'], { files: ['app.js'] }],
    ['node', ['--', 'app.js', '--test'], { files: ['app.js'] }],
    ['node', ['--test-only', 'app.js', 'b.js'], { files: ['app.js'] }],
  ])('%s %j is not test mode', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });

  it.each(rowsFor('node', [
    ['--test'],
    ['--test', '--no-warnings'],
    ['--test', '--test-reporter', 'spec'],
    ['--test-name-pattern', 'a.test.js', '--test'],
  ]))('%s %j reports the missing test file', (interpreter, args) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual({ kind: 'testWithoutFile' });
  });

  it.each(rowsFor('node', [
    ['--test', '-e', '1'],
    ['--test', '-e', '1', 'a.test.js'],
    ['-e', '1', '--test'],
    ['-e', '1', '--test', 'a.test.js'],
    ['--test', '--eval=1'],
    ['--print', '1', '--test', 'a.test.js'],
    ['-pe', '1', '--no-warnings', '--test'],
  ]))('%s %j rejects --test together with inline text', (interpreter, args) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual({ kind: 'unknownFlag', flag: '--test' });
  });
});

describe('readInterpreterArgs: perl', () => {
  it.each([
    '-n', '-p', '-a', '-l', '-w', '-lanw', '-0777', '-00', '-l012', '-n0777', '-l012n',
    '-F,', '-F:', '-F/,/', '-F/\\t/', '-lanF,', '-Fi',
    '-Mstrict', '-Mwarnings', '-Mutf8', '-Mfeature', '-Mfeature=say',
    '-MList::Util', '-MList::Util=sum,max', '-wMstrict',
  ])('accepts %s before the script file', (flag) => {
    expect(readInterpreterArgs('perl', [flag, 'app.pl', 'arg'])).toEqual(run({ files: ['app.pl'] }));
  });

  it.each<RunRow>([
    ['perl', ['-e', 'print 1'], { texts: ['print 1'] }],
    ['perl', ['-E', 'say 2'], { texts: ['say 2'] }],
    ['perl', ['-eprint 3'], { texts: ['print 3'] }],
    ['perl', ['-Esay 4'], { texts: ['say 4'] }],
    ['perl', ['-ei'], { texts: ['i'] }],
    ['perl', ['-lane', 'print $F[0]'], { texts: ['print $F[0]'] }],
    ['perl', ['-neprint'], { texts: ['print'] }],
    ['perl', ['-0777ne', 'print'], { texts: ['print'] }],
    ['perl', ['-MList::Util=sum', '-F,', '-E', 'say 5'], { texts: ['say 5'] }],
    ['perl', ['-e', 'my $x = 1;', '-e', 'print $x', '-Esay 6'], { texts: ['my $x = 1;', 'print $x', 'say 6'] }],
  ])('%s %j collects every inline text in order', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });

  it.each(rowsFor('perl', [
    ['-i'],
    ['-i.bak'],
    ['-pi'],
    ['-pi.orig'],
    ['-pie', 's/a/b/'],
    ['-lani'],
    ['-0777i'],
    ['-0i'],
    ['-l012i'],
    ['-p', '-i'],
    ['-e', 's/a/b/', '-pi'],
  ]))('%s %j is an in-place edit', (interpreter, args) => {
    expect(readInterpreterArgs(interpreter, [...args, 'data.txt'])).toEqual({ kind: 'inPlace' });
  });

  it('does not take -i behind an operand as an in-place edit', () => {
    expect(readInterpreterArgs('perl', ['app.pl', '-i'])).toEqual(run({ files: ['app.pl'] }));
    expect(readInterpreterArgs('perl', ['-e', 'print', 'a.txt', '-pi'])).toEqual(run({ texts: ['print'] }));
  });

  it.each(rowsFor('perl', [
    ['-nd'],
    ['-lax'],
    ['-nv'],
    ['-Sw'],
    ['-F\''],
    ['-F"'],
    ['-F('],
    ['-F$'],
    ['-F@'],
    ['-F/'],
    ['-F\\'],
    ['-F '],
    ['-F::'],
    ['-F,e'],
    ['-F/,'],
    ['-F/(,)/'],
    ['-F/$x/'],
    ['-F/@x/'],
    ['-F/a/b/'],
    ['-MPOSIX'],
    ['-MList'],
    ['-MList::UtilsBy'],
    ['-MList::Util::XS'],
    ['-Mstrictures'],
    ['-Mutf'],
    ['-Mstrict;system(1)'],
    ['-Mfeature=say;system(1)'],
    ['-MPOSIX=floor'],
    ['-mstrict'],
    ['-MEvil'],
    ['-wMEvil'],
    ['-Mlib=./evil'],
    ['-M-strict'],
    ['-MList::Util=sum;system(1)'],
    ['-Mwarnings;system(1)'],
    ['-F/${\\system(1)}/'],
    ['-F/@{[system(1)]}/'],
    ['-F,;system(1)'],
  ]))('%s rejects %j', (interpreter, flags) => {
    expect(readInterpreterArgs(interpreter, [...flags, 'app.pl']).kind).toBe('unknownFlag');
  });
});

describe('readInterpreterArgs: perl operands', () => {
  it.each<[string[], string]>([
    [['-ne', 'print', 'ls|'], 'ls|'],
    [['-ne', 'print', '|sh'], '|sh'],
    [['-ne', 'print', 'a|b'], 'a|b'],
    [['-ne', 'print', '>out.txt'], '>out.txt'],
    [['-ne', 'print', '<in.txt'], '<in.txt'],
    [['-ne', 'print', ' a.txt'], ' a.txt'],
    [['-ne', 'print', 'a.txt '], 'a.txt '],
    [['-ne', 'print', 'a.txt', 'b.txt', 'id|'], 'id|'],
    [['-ne', 'print', 'id|', 'a.txt', 'b.txt'], 'id|'],
    [['-ne', 'print', '--', 'a.txt', 'id|'], 'id|'],
    [['app.pl', 'id|'], 'id|'],
    [['--', 'app.pl', 'id|'], 'id|'],
    [['-n', '-', 'id|'], 'id|'],
    [['-w', 'app.pl', 'a.txt', '-x', '>out.txt'], '>out.txt'],
  ])('%j reports the operand that can run a command', (args, operand) => {
    expect(readInterpreterArgs('perl', args)).toEqual({ kind: 'badOperand', operand });
  });

  it('accepts plain operands, also with a space inside', () => {
    const operands = ['a.txt', 'my file.txt', 'dir/b.txt'];
    expect(readInterpreterArgs('perl', ['-ne', 'print', ...operands])).toEqual(run({ texts: ['print'] }));
    expect(readInterpreterArgs('perl', ['app.pl', ...operands])).toEqual(run({ files: ['app.pl'] }));
  });

  it('does not take an inline text for an operand', () => {
    const text = ' print 1 if 2 > 1 || 0 ';
    expect(readInterpreterArgs('perl', ['-e', text, 'a.txt'])).toEqual(run({ texts: [text] }));
  });

  it.each<RunRow>([
    ['python', ['app.py', 'a|b', ' x'], { files: ['app.py'] }],
    ['node', ['-e', '1', '>out.txt'], { texts: ['1'] }],
    ['ruby', ['app.rb', 'id|'], { files: ['app.rb'] }],
    ['php', ['app.php', 'id|'], { files: ['app.php'] }],
  ])('%s %j has no operand rule', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });
});

describe('readInterpreterArgs: ruby and php', () => {
  it.each<RunRow>([
    ['ruby', ['-e', 'puts 1'], { texts: ['puts 1'] }],
    ['ruby', ['--eval', 'puts 2'], { texts: ['puts 2'] }],
    ['ruby', ['-e', 'x = 1', '--eval', 'puts x'], { texts: ['x = 1', 'puts x'] }],
    ['php', ['-r', 'echo 1;'], { texts: ['echo 1;'] }],
    ['php', ['-r', 'echo 2;'], { texts: ['echo 2;'] }],
  ])('%s %j collects every inline text', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });

  it.each<Row>([
    ['ruby', ['-ne', 'puts 1']],
    ['ruby', ['-we', 'puts 1']],
    ['php', ['-ar', 'echo 1;']],
    ['php', ['-nr', 'echo 1;']],
  ])('%s rejects the cluster in %j', (interpreter, args) => {
    expect(readInterpreterArgs(interpreter, args).kind).toBe('unknownFlag');
  });
});

describe('readInterpreterArgs: operands behind an inline text', () => {
  it.each<RunRow>([
    ['python', ['-c', 'print(1)', 'app.py'], { texts: ['print(1)'] }],
    ['node', ['-e', '1', 'app.js', 'b.js'], { texts: ['1'] }],
    ['node', ['-e', '1', 'app.js', '--require', './hook.js'], { texts: ['1'] }],
    ['node', ['-e', '1', 'app.js', '-e', '2'], { texts: ['1'] }],
    ['node', ['-e', '1', 'app.js', '--test'], { texts: ['1'] }],
    ['node', ['-e', '1', '--', '--require'], { texts: ['1'] }],
    ['perl', ['-e', '1', 'app.pl', '-e', '2'], { texts: ['1'] }],
    ['ruby', ['-e', '1', 'app.rb', '-r', 'json'], { texts: ['1'] }],
    ['php', ['-r', '1;', 'app.php', '-d', 'a=b'], { texts: ['1;'] }],
  ])('%s %j treats them as data', (interpreter, args, expected) => {
    expect(readInterpreterArgs(interpreter, args)).toEqual(run(expected));
  });
});

describe('isHarmlessNodeOptions', () => {
  it.each([
    ...NODE_SWITCHES,
    ...NODE_VALUE_FLAGS.map(([flag, value]) => `${flag}=${value}`),
    ...NODE_VALUE_FLAGS.map(([flag, value]) => `${flag} ${value}`),
    '--no-warnings --max-old-space-size=4096',
    '--max-old-space-size 4096 --enable-source-maps --disable-warning=DEP0040',
  ])('accepts %j', (value) => {
    expect(isHarmlessNodeOptions(value)).toBe(true);
  });

  it.each([
    '--require ./hook.js',
    '--require=./hook.js',
    '-r ./hook.js',
    '--import=./hook.mjs',
    '--loader ./hook.mjs',
    '--inspect',
    '-e 1',
    '--eval=1',
    '-p 1',
    'app.js',
    '--no-warnings --require=./hook.js',
    '--require=./hook.js --no-warnings',
    '--no-warnings --import ./hook.mjs --expose-gc',
    '--no-warnings app.js',
    '--no-warnings-please',
    '--no-warning',
    '--no-warnings=1',
    '--max-old-space-size',
    '--no-warnings --max-old-space-size',
    '--max-old-space-size=4096 8192',
    '--max-old-space-size 4096 8192',
    '--max-old-space-sizes=4096',
    '--max-old-space-size=$(id)',
    '--test-name-pattern=a/b',
    '--test-name-pattern a/b',
    '--test-reporter=./reporter.js',
    '--test-reporter ./reporter.js',
    '--test-reporter=specs',
    '--test-reporter custom',
    '--disable-warning --require ./hook.js',
    '--experimental-loader=./evil.mjs',
    '--experimental-loader ./evil.mjs',
    '--env-file=evil.env',
    '-r./hook.js',
    '-C',
    '--zz-unlisted',
    '--zz-unlisted=1',
    '--no-warnings --zz-unlisted',
    '--test-reporter=evil-pkg',
    '--test-reporter evil-pkg',
  ])('rejects %j', (value) => {
    expect(isHarmlessNodeOptions(value)).toBe(false);
  });
});
