import { describe, it, expect } from 'vitest';
import { scanScriptCode } from '../script-scanner';
import { PY_ATTRIBUTES, findUnknownName } from '../script-names';

type Lang = 'python' | 'typescript' | 'perl';
type Row = [rule: string, code: string];

const words = (text: string): string[] => text.trim().split(/\s+/);

function expectKnown(language: Lang, rows: Row[]) {
  it.each(rows)('knows %s: %s', (_rule, code) => {
    expect(findUnknownName(code, language)).toBeNull();
  });
}

function expectUnknown(language: Lang, rows: Row[]) {
  it.each(rows)('rejects %s: %s', (_rule, code) => {
    expect(findUnknownName(code, language)).not.toBeNull();
  });
}

const EXPECTED_ATTRIBUTES = words(`
  Counter DOTALL DictReader I IGNORECASE JSONDecodeError M MULTILINE OrderedDict Path PurePath S
  SequenceMatcher VERBOSE X absolute abspath accumulate add append argv as_integer_ratio as_posix
  ascii_letters ascii_lowercase ascii_uppercase b64decode b64encode basename bit_length blake2b
  blake2s byteorder calcsize capitalize casefold category ceil center chain choice choices comb
  combinations commonpath compile conjugate copy cos count cpu_count cwd cycle date datetime day
  days decode dedent defaultdict deque difference digest digits dirname discard dumps e elements
  encode end endswith environ escape executable exists exit exp expanduser extend factorial
  fieldnames fill find findall finditer flags floor format fragment fromhex fromisoformat
  fromtimestamp fsum fullmatch gcd get getcwd getenv getmtime getpid getsize getsizeof glob gmtime
  group groupby groupdict groups hex hexdigest hexlify home hostname hour hypot imag
  implementation indent index inf intersection ip_address ip_network is_dir is_file is_integer
  is_symlink isalnum isalpha isclose isdigit isdir isfile islice islink isoformat isspace issubset
  issuperset items iterdir join keys lcm line_num linesep listdir ljust load loads localtime log
  log10 log2 lower lstrip machine major match maxsize md5 mean median micro minor minute mode
  monotonic month most_common name nan ndiff netloc node normalize normpath now pack parent parents
  parse parse_qs parse_qsl partition parts path perf_counter permutations pformat pi platform pop
  port pprint prefix processor prod product pstdev punctuation python_version query quote
  quote_plus randint random ratio read read_bytes read_text reader readline readlines real realpath
  reduce relative_to release relpath removeprefix removesuffix repeat resolve reverse rfind rglob
  rjust rpartition rsplit rstrip sample scandir scheme search second seconds seed sep setdefault
  sha1 sha224 sha256 sha384 sha512 shorten shuffle sin sort span split splitext splitlines sqrt
  st_mode st_mtime st_size starmap start startswith stat stderr stdev stdin stdout stem strftime
  strip strptime sub subn suffix suffixes tan time timedelta timestamp timezone title today
  token_bytes token_hex token_urlsafe total_seconds unescape unhexlify unified_diff uniform union
  unpack unpack_from unquote unquote_plus update upper urlencode urljoin urlparse urlsafe_b64decode
  urlsafe_b64encode urlsplit urlunparse utc utcnow uuid1 uuid3 uuid4 uuid5 values variance version
  version_info walk weekday wrap year zfill zip_longest
`);

const FORBIDDEN_ATTRIBUTES = words(`
  system popen spawn fork kill remove unlink rmdir rmtree rename touch mkdir makedirs chmod chown
  symlink_to hardlink_to link symlink truncate write write_text write_bytes writelines writer dump
  open extract extractall run call Popen os sys subprocess shutil modules PosixPath namedtuple
  Template
`);

const PROBLEM_SCRIPTS: [Lang, string][] = [
  ['python', "import os as o; print(o.system('id'))"],
  ['python', "from os import system; print(system('id'))"],
  ['python', 'import evil; print(1)'],
  ['python', "print(open('f','r+').write('x'))"],
  ['python', "print(list(map(eval,['1'])))"],
  ['python', "print(list(map(Path.unlink,[Path('x')])))"],
  ['python', "print(Path('a').replace('b',))"],
  ['python', "print(f'{foo(1)}')"],
  ['typescript', "console.log(process.mainModule.require('child_'+'process'))"],
  ['typescript', "import './evil.js'"],
  ['typescript', "console.log(require('fs').copyFileSync('a','b'))"],
  ['typescript', "console.log([]['constructor']['constructor']('...')())"],
  ['typescript', "console.log(['a'].map(fs.rmSync))"],
  ['typescript', "console.log(fs.promises.rename('a','b'))"],
  ['perl', 'print qx/id/'],
  ['perl', 'use evil'],
  ['perl', 'print system "id"'],
  ['perl', 'print "$x[system q(id)]"'],
];

const SAFE_SCRIPTS: [Lang, string][] = [
  ['python', "print('a b'.replace(' ', '-'))"],
  ['python', 'import json\njson.loads(data)'],
  ['typescript', "console.log(JSON.parse(require('fs').readFileSync('a','utf8')).x)"],
  ['typescript', "console.log(require('./package.json').version)"],
  ['perl', 'print "hello\\n"'],
  ['perl', 'print if /foo/'],
];

describe('scanScriptCode with unknown names', () => {
  it.each(PROBLEM_SCRIPTS)('returns unknown with the name for the %s script %s', (language, code) => {
    const name = findUnknownName(code, language);
    expect(name).not.toBeNull();
    expect(scanScriptCode(code, language)).toEqual({ verdict: 'unknown', reason: `unknown name: ${name}` });
  });

  it.each(SAFE_SCRIPTS)('keeps the %s script safe: %s', (language, code) => {
    expect(findUnknownName(code, language)).toBeNull();
    expect(scanScriptCode(code, language).verdict).toBe('safe');
  });

  it('does not test names in a language without safe shapes', () => {
    expect(scanScriptCode('puts 1', 'ruby').reason).not.toContain('unknown name');
    expect(scanScriptCode('echo 1;', 'php').reason).not.toContain('unknown name');
  });
});

describe('findUnknownName', () => {
  it.each(['python', 'typescript', 'perl'] as const)('knows empty %s code', (language) => {
    expect(findUnknownName('', language)).toBeNull();
  });

  it('reports the first unknown name, not a later one', () => {
    const python = findUnknownName('print(alpha(1), beta(2))', 'python');
    expect(python).toContain('alpha');
    expect(python).not.toContain('beta');
    const perl = findUnknownName('print gamma, delta', 'perl');
    expect(perl).toContain('gamma');
    expect(perl).not.toContain('delta');
  });

  it('reports an unknown name behind known ones', () => {
    expect(findUnknownName('print(len(a), str(b), omega(c))', 'python')).toContain('omega');
    expect(findUnknownName('console.log(String(a), omega(c))', 'typescript')).toContain('omega');
  });

  it.each([
    ['print(len(1))', 'python'],
    ['String(1)', 'typescript'],
    ['print length 1', 'perl'],
  ] as [string, Lang][])('applies the names of the given language to %s', (code, own) => {
    expect(findUnknownName(code, own)).toBeNull();
    const other = own === 'perl' ? 'typescript' : 'perl';
    const foreign = own === 'perl' ? 'print(length(1))' : code;
    expect(findUnknownName(foreign, other)).not.toBeNull();
  });

  it.each([
    ['python', 'x.replace(a, b)\n'.repeat(15000)],
    ['typescript', `x = ${'(a) / '.repeat(40000)}1`],
    ['perl', 'print 4 / 2;\n'.repeat(15000)],
  ] as [Lang, string][])('reads long %s code in linear time', (language, code) => {
    const start = performance.now();
    expect(findUnknownName(code, language)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('PY_ATTRIBUTES', () => {
  it('holds exactly the 319 triaged names', () => {
    expect(PY_ATTRIBUTES.size).toBe(319);
    expect([...PY_ATTRIBUTES].sort()).toEqual([...EXPECTED_ATTRIBUTES].sort());
  });

  it('makes every listed attribute known, called or not', () => {
    const rejected = EXPECTED_ATTRIBUTES.filter(
      (name) =>
        findUnknownName(`print(x.${name})`, 'python') !== null ||
        findUnknownName(`print(x.${name}(1))`, 'python') !== null,
    );
    expect(rejected).toEqual([]);
  });

  it.each(FORBIDDEN_ATTRIBUTES)('leaves out %s', (name) => {
    expect(PY_ATTRIBUTES.has(name)).toBe(false);
    expect(findUnknownName(`print(x.${name}(1))`, 'python')).not.toBeNull();
    expect(findUnknownName(`print(x.${name})`, 'python')).not.toBeNull();
  });
});

const PY_MODULES = words(`
  json re math cmath datetime time calendar collections itertools functools statistics string
  textwrap decimal fractions random secrets hashlib base64 binascii uuid urllib.parse html csv
  pprint struct unicodedata difflib ipaddress colorsys tomllib locale platform pathlib sys os
  os.path __future__
`);

const PY_CALLS = words(`
  print len str int float bool bytes sorted min max sum abs round range list dict set tuple
  enumerate zip repr type any all reversed ord hex bin oct isinstance hasattr divmod pow hash format
  map filter next iter open Path Counter defaultdict OrderedDict deque datetime date timedelta
  Decimal Fraction
`);

const PY_BANNED = words(`
  eval exec compile breakpoint input globals locals vars setattr delattr getattr builtins help
  memoryview
`);

describe('findUnknownName: Python imports', () => {
  it.each(PY_MODULES)('knows import %s', (module) => {
    expect(findUnknownName(`import ${module}\nprint(1)`, 'python')).toBeNull();
  });

  expectKnown('python', [
    ['several listed modules', 'import json, math; print(1)'],
    ['a call through an imported module', "import os, sys\nprint(os.path.join('a', 'b'))"],
    ['a from-imported attribute name that is called', 'from math import sqrt, floor\nprint(floor(sqrt(5)))'],
    ['a from-imported bare-call name', "from collections import Counter\nprint(Counter('aab'))"],
    ['a from-import of a dotted module', "from os.path import join\nprint(join('a', 'b'))"],
  ]);

  expectUnknown('python', [
    ['an unlisted module', 'import subprocess\nprint(1)'],
    ['a module that starts like a listed one', 'import jsonx\nprint(1)'],
    ['the start of a listed module', 'import js\nprint(1)'],
    ['the parent of a listed module', 'import urllib\nprint(1)'],
    ['a sibling of a listed submodule', 'import urllib.request\nprint(1)'],
    ['an unlisted submodule', 'import json.tool\nprint(1)'],
    ['an unlisted module behind a listed one', 'import json, evil\nprint(1)'],
    ['a later unlisted import', 'import json; import evil'],
    ['import with as', 'import json as j\nprint(1)'],
    ['from-import with as', 'from json import loads as l\nprint(1)'],
    ['a from-import of an unlisted name', 'from os import system\nprint(1)'],
    ['an unlisted name behind a listed one', 'from json import loads, evil\nprint(1)'],
    ['a listed name of an unlisted module', 'from evil import loads\nprint(1)'],
    ['a star import', 'from json import *\nprint(1)'],
    ['a relative import', 'from . import json\nprint(1)'],
    ['a relative module import', 'from .json import loads\nprint(1)'],
    ['a call of an attribute name that was not imported', 'print(sqrt(4))'],
  ]);
});

describe('findUnknownName: Python names', () => {
  it.each(PY_CALLS)('knows a call of %s', (name) => {
    expect(findUnknownName(`x = ${name}(a)`, 'python')).toBeNull();
  });

  it.each(PY_BANNED)('rejects the bare name %s without a call', (name) => {
    expect(findUnknownName(`print(list(map(${name}, a)))`, 'python')).not.toBeNull();
    expect(findUnknownName(`print(list(map(${name}x, a)))`, 'python')).toBeNull();
  });

  expectKnown('python', [
    ['keywords before a parenthesis', 'print(1 if (a) else (b), not (a), a and (b or (c)), a in (1, 2))'],
    ['a banned name behind a dot that is listed', "import re\nprint(re.compile('a'))"],
    ['the allowed dunder names', 'print(__file__, __name__, __version__, __doc__)'],
    ['an underscore inside a name', 'print(a_b)'],
    ['spaces around the dot', 'print(x . upper())'],
    ['numbers with a dot', 'print(1.5 + 0.25)'],
  ]);

  expectUnknown('python', [
    ['an unlisted call', 'print(foo(1))'],
    ['an unlisted call with a space', 'print(foo (1))'],
    ['a call that starts like a listed one', 'printf(1)'],
    ['a call that ends like a listed one', 'print(xlen(a))'],
    ['a name starting with an underscore', 'print(_x)'],
    ['an attribute starting with an underscore', 'print(x._y)'],
    ['a dunder attribute', 'print(x.__class__)'],
    ['an unlisted dunder name', 'print(__builtins__)'],
    ['an unlisted attribute', 'print(x.frobnicate)'],
    ['an attribute that starts like a listed one', 'print(x.uppercase())'],
    ['an unlisted attribute behind a spaced dot', 'print(x . system(1))'],
    ['an unlisted attribute behind listed ones', 'print(x.lower().strip().frobnicate())'],
  ]);
});

describe('findUnknownName: Python os, write and replace', () => {
  expectKnown('python', [
    ['os before a listed attribute', "import os\nprint(os.getcwd(), os.environ.get('HOME'))"],
    ['names that contain os', 'print(pos, oss)'],
    ['write behind sys.stdout', "import sys\nsys.stdout.write('a')"],
    ['write behind sys.stderr', "import sys\nsys.stderr.write('a')"],
    ['replace with two arguments', "print('a b'.replace(' ', '-'))"],
    ['replace with two arguments and a trailing comma', "print('a b'.replace(' ', '-',))"],
    ['replace with a nested comma', "print(x.replace(str(a, b), 'c'))"],
    ['replace next to Path in a string', "print('Path'.replace('a', 'b'))"],
    ['replace next to Path in a comment', "# Path pathlib\nprint('a'.replace('a', 'b'))"],
    ['replace on a lower-case path variable', "print(path.replace('a', 'b'))"],
  ]);

  expectUnknown('python', [
    ['os as a value', 'import os\nprint(os)'],
    ['os in a list', 'import os\nprint([os][0].getcwd())'],
    ['os under another name', 'import os\nx = os'],
    ['write behind another stdout', "print(x.stdout.write('a'))"],
    ['write behind a bare stdout', "print(stdout.write('a'))"],
    ['write behind sys.stdin', "import sys\nsys.stdin.write('a')"],
    ['write behind a deeper attribute', "import sys\nsys.stdout.buffer.write('a')"],
    ['replace with one argument', "print(x.replace('b'))"],
    ['replace with one argument and a trailing comma', "print(x.replace('b',))"],
    ['replace with one argument that holds a comma', 'print(x.replace((a, b)))'],
    ['replace with three arguments', "print(x.replace('a', 'b', 1))"],
    ['replace with a starred argument', 'print(x.replace(*a, b))'],
    ['replace with a keyword argument', "print(x.replace('a', new='b'))"],
    ['replace without a call', 'print(x.replace)'],
    ['replace next to an imported Path', "from pathlib import Path\nprint('a b'.replace(' ', '-'))"],
    ['replace next to pathlib', "import pathlib\nprint('a b'.replace(' ', '-'))"],
    ['replace next to PurePath', "print(PurePath, 'a b'.replace(' ', '-'))"],
  ]);
});

describe('findUnknownName: Python open', () => {
  expectKnown('python', [
    ['open with a file only', "print(open('f').read())"],
    ['open with r', "print(open('f', 'r').read())"],
    ['open with rb in double quotes', 'print(open("f", "rb").read())'],
    ['open with rt', "print(open('f', 'rt').read())"],
    ['open with encoding only', "print(open('f', encoding='utf-8').read())"],
    ['open with all allowed keywords', "print(open('f', 'r', encoding='utf8', errors='ignore', newline=''))"],
    ['open with a comma inside the first argument', "print(open(str(a, 'w')).read())"],
  ]);

  expectUnknown('python', [
    ['open with w', "print(open('f', 'w'))"],
    ['open with a', "print(open('f', 'a'))"],
    ['open with x', "print(open('f', 'x'))"],
    ['open with r+', "print(open('f', 'r+'))"],
    ['open with rb+', "print(open('f', 'rb+'))"],
    ['open with adjacent mode literals', "print(open('f', 'r' '+'))"],
    ['open with a computed mode', "print(open('f', 'r' + m))"],
    ['open with a mode variable', "print(open('f', m))"],
    ['open with mode=', "print(open('f', mode='w'))"],
    ['open with mode= behind an allowed keyword', "print(open('f', encoding='utf8', mode='w'))"],
    ['open with opener=', "print(open('f', opener=x))"],
    ['open with a third positional', "print(open('f', 'r', 1))"],
    ['open with a starred first argument', 'print(open(*a))'],
    ['open with a starred second argument', "print(open('f', *a))"],
    ['open with keyword expansion', "print(open('f', **k))"],
    ['open without arguments', 'print(open())'],
    ['open with only a keyword', "print(open(file='f'))"],
    ['open without a call', 'print(list(map(open, a)))'],
    ['open under another name', 'x = open'],
    ['open behind a dot', "print(x.open('f'))"],
  ]);
});

describe('findUnknownName: Python text and lines', () => {
  expectKnown('python', [
    ['a call inside a string', "print('foo(1)')"],
    ['a call inside a triple-quoted string', "print('''foo(1)\nx.system(2)''')"],
    ['a call inside a comment', 'print(1) # foo(1)'],
    ['a call behind an escaped quote in a string', String.raw`print('\'foo(1)')`],
    ['a backslash inside a string', String.raw`print('a\n')`],
    ['a comment that ends with a carriage return', '# foo(1)\rprint(1)'],
    ['a utf-8 cookie', '# -*- coding: utf-8 -*-\nprint(1)'],
    ['a utf8 cookie on line 2', '#!/usr/bin/python\n# coding=utf8\nprint(1)'],
    ['a cookie on line 3', '# a\n# b\n# coding: latin-1\nprint(1)'],
    ['cookie text in a string', "x = 'coding: latin-1'"],
    ['non-ASCII in a string', "print('\u00e9')"],
    ['non-ASCII in a comment', '# \u00e9\nprint(1)'],
  ]);

  expectUnknown('python', [
    ['a call behind a hash in a string', "print('#', foo(1))"],
    ['a call behind an escaped quote', String.raw`print('a\'', foo(1))`],
    ['a call behind a comment ended by LF', '# a\nfoo(1)'],
    ['a call behind a comment ended by CR', '# a\rfoo(1)'],
    ['a call behind a comment ended by CRLF', '# a\r\nfoo(1)'],
    ['a foreign cookie on line 1', '# coding: latin-1\nprint(1)'],
    ['a foreign cookie on line 2', '#!/usr/bin/python\n# coding=utf-7\nprint(1)'],
    ['a foreign cookie on line 2 behind a CR', '# a\r# coding=utf-7\rprint(1)'],
    ['a cookie that starts like utf-8', '# coding: utf-8-sig\nprint(1)'],
    ['a backslash outside a string', 'x = 1 + \\\n2'],
    ['a full-width name', '\uff45\uff56\uff41\uff4c'],
    ['a non-ASCII name', 'print(\u00e9)'],
    ['an unterminated string', "print('a"],
    ['a string broken by LF', "print('a\nb')"],
    ['a string broken by CR', "print('a\rb')"],
    ['an unterminated triple-quoted string', "print('''a')"],
  ]);
});

describe('findUnknownName: Python f-strings', () => {
  expectKnown('python', [
    ['a name in an f-string', "print(f'{x}')"],
    ['a listed call in an f-string', "print(f'{len(x)}')"],
    ['a call in the literal text', "print(f'foo(1) x.system eval {x}')"],
    ['non-ASCII literal text', "print(f'\u00e9 {x}')"],
    ['doubled braces around a call', "print(f'{{foo(1)}}')"],
    ['doubled braces around an expression', "print(f'{{{x}}}')"],
    ['a nested literal with the other quote', `print(f'{x["a"]}')`],
    ['a brace in a nested literal', `print(f'{x["}"]}')`],
    ['a format specification', "print(f'{x:.2f} {y:>10}')"],
  ]);

  expectUnknown('python', [
    ['a call in an f-string', "print(f'{foo(1)}')"],
    ['a call in an upper-case F-string', "print(F'{foo(1)}')"],
    ['a call in an rf-string', "print(rf'{foo(1)}')"],
    ['a call in an fr-string', "print(fr'{foo(1)}')"],
    ['a call in a triple-quoted f-string', "print(f'''a\n{foo(1)}''')"],
    ['a call in the second expression', "print(f'{x} {foo(1)}')"],
    ['a call behind doubled braces', "print(f'{{{foo(1)}}}')"],
    ['a call behind a brace in a nested literal', `print(f'{x["}"]} {foo(1)}')`],
    ['a call in a nested format specification', "print(f'{x:{foo(1)}}')"],
    ['an unlisted attribute in an f-string', "print(f'{x.system}')"],
    ['the own quote inside an expression', "print(f'{x['a']}')"],
    ['an open brace at the closing quote', "print(f'{x')"],
    ['an open nested literal at the closing quote', `print(f'{x["a}')`],
  ]);
});

const JS_WORDS = words(`
  constructor Function eval mainModule getBuiltinModule binding dlopen _load Reflect globalThis
  global module WebAssembly __proto__ getPrototypeOf setPrototypeOf getOwnPropertyDescriptor
  getOwnPropertyDescriptors getOwnPropertyNames setEngine
`);

// `fs` has its own binding rules.
const JS_MODULES = words('path url util os assert crypto buffer events querystring string_decoder');

const JS_CALLS = words(`
  String Number Boolean BigInt parseInt parseFloat isNaN isFinite Array Object Date Symbol Map Set
  encodeURIComponent decodeURIComponent encodeURI decodeURI
`);

describe('findUnknownName: JavaScript words and escapes', () => {
  it.each(JS_WORDS)('rejects %s in code, strings and comments', (word) => {
    expect(findUnknownName(`console.log(a.${word})`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`console.log('${word}')`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`// ${word}\nconsole.log(1)`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`console.log('${word}x')`, 'typescript')).toBeNull();
  });

  expectKnown('typescript', [
    ['plain escapes', String.raw`console.log('a\n\t', "b\n")`],
    ['this in a string', "console.log('this')"],
    ['this in a comment', '// this\nconsole.log(1)'],
    ['a name that starts with this', 'console.log(thisOne)'],
  ]);

  expectUnknown('typescript', [
    ['a hex escape', String.raw`console.log('\x41')`],
    ['a unicode escape', String.raw`console.log("\u0041")`],
    ['a unicode code point escape', String.raw`console.log('\u{41}')`],
    ['an octal escape', String.raw`console.log('\101')`],
    ['a hex escape in a template', 'console.log(`\\x41`)'],
    ['a unicode escape in a template', 'console.log(`\\u0041`)'],
    ['the identifier this', 'console.log(this)'],
  ]);
});

describe('findUnknownName: JavaScript imports', () => {
  it.each(JS_MODULES)('knows the module %s with and without node:', (module) => {
    expect(findUnknownName(`const m = require('${module}')`, 'typescript')).toBeNull();
    expect(findUnknownName(`const m = require("node:${module}")`, 'typescript')).toBeNull();
    expect(findUnknownName(`import m from '${module}'`, 'typescript')).toBeNull();
    expect(findUnknownName(`import * as m from "node:${module}"`, 'typescript')).toBeNull();
  });

  expectKnown('typescript', [
    ['a relative JSON file', "console.log(require('./package.json').version)"],
    ['a JSON file in the parent directory', "console.log(require('../a/b.json').c)"],
    ['named imports', "import { join, sep } from 'path'"],
    ['a re-export of a listed module', "export { join } from 'path'"],
  ]);

  expectUnknown('typescript', [
    ['an unlisted module', "const m = require('child_process')"],
    ['an unlisted node: module', "const m = require('node:child_process')"],
    ['a module that starts like a listed one', "const m = require('paths')"],
    ['a submodule of a listed one', "const m = require('path/evil')"],
    ['a relative script', "const m = require('./evil.js')"],
    ['a script with .json inside the name', "const m = require('./a.json.js')"],
    ['a JSON file without a relative path', "const m = require('package.json')"],
    ['an absolute JSON file', "const m = require('/a/package.json')"],
    ['a computed module name', "const m = require('pa' + 'th')"],
    ['a module name from a variable', 'const m = require(x)'],
    ['a module name in a template', 'const m = require(`path`)'],
    ['require as a value', "console.log(['path'].map(require))"],
    ['require under another name', 'const r = require'],
    ['an attribute of require', 'console.log(require.cache)'],
    ['a side-effect import of a script', "import './evil.js'"],
    ['an import of an unlisted module', "import m from 'evil'"],
    ['an import of a relative JSON file', "import m from './a.json'"],
    ['a later unlisted import', "import p from 'path'\nimport m from 'evil'"],
    ['a dynamic import', "import('path')"],
    ['a re-export of a script', "export { a } from './evil.js'"],
    ['a star re-export of an unlisted module', "export * from 'evil'"],
  ]);
});

const FS_MEMBERS = words('readFileSync readFile existsSync statSync lstatSync readdirSync realpathSync');
const FS_PROMISES = words('readFile stat lstat readdir realpath access');
const FS_UNKNOWN = words('rmSync writeFileSync copyFileSync unlinkSync readFileSyncs readFil rename');
const PROCESS_MEMBERS = words(`
  version versions argv env cwd platform arch memoryUsage uptime pid hrtime stdout.write stderr.write
`);
const PROCESS_UNKNOWN = words('exit kill chdir envs versio stdout stdout.end stdin.write');

describe('findUnknownName: JavaScript fs and process', () => {
  it.each(FS_MEMBERS)('knows fs.%s', (member) => {
    expect(findUnknownName(`console.log(fs.${member}('a'))`, 'typescript')).toBeNull();
    expect(findUnknownName(`console.log(require('fs').${member}('a'))`, 'typescript')).toBeNull();
    expect(findUnknownName(`console.log(require('node:fs').${member}('a'))`, 'typescript')).toBeNull();
  });

  it.each(FS_UNKNOWN)('rejects fs.%s, called or not', (member) => {
    expect(findUnknownName(`console.log(fs.${member}('a'))`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`console.log(fs.${member})`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`console.log(require('fs').${member}('a'))`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`console.log(require('node:fs').${member}('a'))`, 'typescript')).not.toBeNull();
  });

  it.each(FS_PROMISES)('knows fs.promises.%s', (member) => {
    expect(findUnknownName(`console.log(fs.promises.${member}('a'))`, 'typescript')).toBeNull();
  });

  it.each(['rename', 'unlink', 'rm', 'writeFile', 'stats'])('rejects fs.promises.%s', (member) => {
    expect(findUnknownName(`console.log(fs.promises.${member}('a'))`, 'typescript')).not.toBeNull();
  });

  it.each(PROCESS_MEMBERS)('knows process.%s', (member) => {
    expect(findUnknownName(`console.log(process.${member})`, 'typescript')).toBeNull();
  });

  it.each(PROCESS_UNKNOWN)('rejects process.%s', (member) => {
    expect(findUnknownName(`console.log(process.${member})`, 'typescript')).not.toBeNull();
  });

  expectKnown('typescript', [
    ['fs bound as fs by require', "const fs = require('fs')\nconsole.log(fs.existsSync('a'))"],
    ['fs bound as fs from node:fs', "const fs = require('node:fs')\nconsole.log(fs.existsSync('a'))"],
    ['fs bound as fs by a default import', "import fs from 'fs'"],
    ['fs bound as fs by a namespace import', "import * as fs from 'node:fs'"],
    ['names that contain fs or process', 'console.log(fsx, offs, processed)'],
  ]);

  expectUnknown('typescript', [
    ['fs bound to another name', "const f = require('fs')"],
    ['node:fs bound to another name', "const f = require('node:fs')"],
    ['fs members taken by destructuring', "const { rmSync } = require('fs')"],
    ['fs imported under another name', "import f from 'fs'"],
    ['a namespace import under another name', "import * as f from 'node:fs'"],
    ['a named import from fs', "import { rmSync } from 'fs'"],
    ['fs as a value', 'console.log(fs)'],
    ['required fs as a value', "console.log(require('fs'))"],
    ['fs with a quoted member', "console.log(fs['rmSync']('a'))"],
    ['fs.promises as a value', 'console.log(fs.promises)'],
    ['process as a value', 'console.log(process)'],
    ['process with a quoted member', "console.log(process['env'])"],
  ]);
});

describe('findUnknownName: JavaScript calls and brackets', () => {
  it.each(JS_CALLS)('knows a call of %s', (name) => {
    expect(findUnknownName(`console.log(${name}(a))`, 'typescript')).toBeNull();
    expect(findUnknownName(`console.log(${name}s(a))`, 'typescript')).not.toBeNull();
  });

  it.each(['require', 'process', 'fs', 'constructor'])('rejects the quoted key %s', (key) => {
    expect(findUnknownName(`console.log(a['${key}'])`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`console.log(a['${key}ed'])`, 'typescript')).toBeNull();
  });

  expectKnown('typescript', [
    ['keywords before a parenthesis', 'if (a) console.log(1)\nfor (const b of c) console.log(typeof (b))'],
    ['a while loop', 'while (a) console.log(1)'],
    ['new with a listed name', 'console.log(new Date(1), new Map(a))'],
    ['a number in brackets', 'console.log(a[0], String(a)[1])'],
    ['a quoted text in brackets', `console.log(a['b'], a["c"])`],
    ['a number behind a string', "console.log('abc'[0])"],
    ['array literals', 'console.log([a, b], [[a], [b]], { c: [a] })'],
  ]);

  expectUnknown('typescript', [
    ['an unlisted call', 'console.log(foo(1))'],
    ['an unlisted call with a space', 'console.log(foo (1))'],
    ['an unlisted call with a comment', 'console.log(foo/**/(1))'],
    ['new with an unlisted name', 'console.log(new Foo(1))'],
    ['a computed member', 'console.log(a[b])'],
    ['a computed member behind a comment', 'console.log(a/**/[b])'],
    ['a computed member on the next line', 'x = a\n[b]'],
    ['a computed optional member', 'console.log(a?.[b])'],
    ['a joined member name', "console.log(a['b' + 'c'])"],
    ['a template member name', 'console.log(a[`b`])'],
    ['a computed member behind a parenthesis', 'console.log(String(1)[b])'],
    ['a computed member behind a bracket', 'console.log(a[0][b])'],
    ['a computed member behind a string', "console.log('abc'[b])"],
    ['a call behind a bracket', 'console.log(a[0](1))'],
    ['a call behind a quoted key', "console.log(a['b'](1))"],
    ['a computed key', 'console.log({[a]: 1})'],
    ['a computed key behind another key', 'console.log({ b: 1, [a]: 2 })'],
    ['a tagged template', 'console.log(a`b`)'],
    ['a tagged template behind a parenthesis', 'console.log((a)`b`)'],
    ['a tagged template behind a bracket', 'console.log(a[0]`b`)'],
    ['a backslash in a name', String.raw`console.log(ab\u0063)`],
  ]);
});

describe('findUnknownName: JavaScript text and regexes', () => {
  // As a regex the middle call is code. Read as division, the quotes hide it.
  const HIDING = "/'/, foo(1), /'/";
  const PLAIN = "/'/, String(1), /'/";

  it.each([
    '@', 'x = @', 'console.log(@)', 'x = [@]', '{ @ }', 'x = a, @', 'x = 1; @', 'x = a + @', 'x = !@',
    ...words('return typeof instanceof in new delete void throw case do else').map((word) => `${word} @`),
  ])('starts a regex in %s', (context) => {
    expect(findUnknownName(context.replace('@', HIDING), 'typescript')).not.toBeNull();
    expect(findUnknownName(context.replace('@', PLAIN), 'typescript')).toBeNull();
  });

  it.each(['a', '1', "'a'"])('divides behind %s', (left) => {
    expect(findUnknownName(`x = ${left} /foo(1)/ 2`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`x = ${left} /String(1)/ 2 + 'b'`, 'typescript')).toBeNull();
  });

  it.each(['(a)', 'a[0]', '{}', 'a++', 'a--', 'of', 'yield', 'await'])(
    'rejects an ambiguous slash behind %s only when the line holds a quote or comment',
    (left) => {
      expect(findUnknownName(`x = ${left} / 2\ny = 'b'`, 'typescript')).toBeNull();
      for (const rest of ["'b'", '"b"', '`b`', '/* b */ 1', '1 // b']) {
        expect(findUnknownName(`x = ${left} / 2 + ${rest}`, 'typescript')).not.toBeNull();
      }
    },
  );

  expectKnown('typescript', [
    ['a call in a string', `console.log('foo(1)', "foo(2)")`],
    ['a call in template text', 'console.log(`foo(1) ${a}`)'],
    ['a listed call in a template expression', 'console.log(`${String(1)}`)'],
    ['a call in a line comment', '// foo(1)\nconsole.log(1)'],
    ['a call in a block comment', '/* foo(1)\n a[b] */ console.log(1)'],
    ['a backslash in a regex', String.raw`console.log(/\d+\/'/.test(a))`],
    ['a slash in a regex class', "console.log(/[/']/.test(a))"],
    ['non-ASCII in a string', "console.log('\u00e9')"],
  ]);

  expectUnknown('typescript', [
    ['a call in a template expression', 'console.log(`${foo(1)}`)'],
    ['a call in a nested template', 'console.log(`${`${foo(1)}`}`)'],
    ['a call behind a brace in a template string', "console.log(`${'}'}${foo(1)}`)"],
    ['a call behind a comment ended by U+2028', '// a\u2028foo(1)'],
    ['a call behind a comment ended by U+2029', '// a\u2029foo(1)'],
    ['a call behind a comment marker in a string', "console.log('//', foo(1))"],
    ['a non-ASCII name', 'console.log(\u00e9)'],
    ['an unterminated string', "console.log('a"],
    ['a string broken by a line end', "console.log('a\nb')"],
    ['an unterminated template', 'console.log(`a)'],
    ['an unterminated template expression', 'console.log(`${a`)'],
    ['an unterminated block comment', 'console.log(1) /* a'],
    ['an unterminated regex', 'x = /a'],
  ]);
});

const PERL_WORDS = words('print my join uc lc ucfirst lcfirst length sprintf scalar reverse substr abs int');

describe('findUnknownName: Perl words and use', () => {
  it.each(PERL_WORDS)('knows the word %s', (word) => {
    expect(findUnknownName(`print ${word} $a`, 'perl')).toBeNull();
    expect(findUnknownName(`print ${word}x $a`, 'perl')).not.toBeNull();
  });

  expectKnown('perl', [
    ['use strict and use warnings', 'use strict;\nuse warnings;\nprint "a"'],
    ['use utf8', 'use utf8; print 1'],
    ['use with a quoted string', "use feature 'say'; print 1"],
    ['use with a word list', 'use List::Util qw(sum max); print 1'],
    ['an unlisted word behind a sigil', 'print $system, @exec, %open'],
    ['numbers with letters', 'print 1e5, 0x1f, 1.5'],
  ]);

  expectUnknown('perl', [
    ['use of an unlisted module', 'use evil; print 1'],
    ['use of a module that starts like a listed one', 'use strictly; print 1'],
    ['use of the parent of a listed module', 'use List; print 1'],
    ['use of an unlisted path pragma', "use lib 'a'; print 1"],
    ['use with two strings', "use feature 'say', 'state'; print 1"],
    ['use with a variable in the word list', 'use List::Util qw(sum $a); print 1'],
    ['a call of a word that use imported', 'use List::Util qw(sum); print sum 1'],
    ['require', 'require strict; print 1'],
    ['system', "print system 'id'"],
    ['a quote-like word', 'print q(id)'],
    ['an unlisted word behind listed ones', 'print join ",", uc $a, unlink $b'],
    ['an unlisted word in a later statement', "print 1; exec 'id'"],
    ['a method call', 'print $a->foo'],
  ]);
});

describe('findUnknownName: Perl print if', () => {
  expectKnown('perl', [
    ['a plain regex', 'print if /foo/'],
    ['a regex with flags', 'print if /foo/i'],
    ['an unlisted word in the regex', 'print if /system/'],
    ['a dollar at the end', 'print if /^a$/'],
    ['a dollar before a bar', 'print if /a$|b/'],
    ['a dollar before a parenthesis', 'print if /(a$)/'],
    ['a plain variable in the regex', 'print if /$a/'],
  ]);

  expectUnknown('perl', [
    ['a code block in the regex', 'print if /(?{ system 1 })/'],
    ['a postponed code block in the regex', 'print if /(??{ system 1 })/'],
    ['an index in the regex', 'print if /$a[0]/'],
    ['a hash key in the regex', 'print if /$a{b}/'],
    ['an arrow in the regex', 'print if /$a->b/'],
    ['an array block in the regex', 'print if /@{[ 1 ]}/'],
    ['a dollar before another character', 'print if /$ a/'],
    ['a longer condition', "print if /foo/ or system 'id'"],
    ['a statement behind it', "print if /foo/; system 'id'"],
    ['an unterminated regex', 'print if /foo'],
  ]);
});

describe('findUnknownName: Perl sigils in strings', () => {
  expectKnown('perl', [
    ['plain variables', 'print "$a @b $1"'],
    ['a dash behind a variable', 'print "$a-b"'],
    ['code in a single-quoted string', "print '$a[system 1] @{[1]}'"],
    ['an unlisted word in a string', 'print "system", \'exec\''],
  ]);

  expectUnknown('perl', [
    ['an index', 'print "$a[0]"'],
    ['an index behind an escaped backslash', String.raw`print "\\$a[0]"`],
    ['a hash key', 'print "$a{b}"'],
    ['an arrow', 'print "$a->[0]"'],
    ['an array index', 'print "@a[0]"'],
    ['an array block', 'print "@{[system 1]}"'],
    ['a scalar block', 'print "${a}"'],
    ['a dollar before a dollar', 'print "$$a"'],
    ['a second variable with an index', 'print "$a $b[0]"'],
    ['a quote behind a variable', `print "$a'b"`],
  ]);
});

describe('findUnknownName: Perl code outside strings', () => {
  expectKnown('perl', [
    ['variables with each sigil', 'print $a, @b, %c, $1'],
    ['modulo', 'print 7 % 3'],
    ['one division', 'print 4 / 2'],
    ['a quote in the statement behind a division', 'print 4 / 2; print "a"'],
    ['a second division in another statement', 'print 4 / 2; print 6 / 3'],
    ['an equals sign inside a line', 'my $a = 1'],
    ['an unlisted word in a comment', "# system 'id'\nprint 1"],
    ['a less-than sign in a string', 'print "<a>"'],
    ['non-ASCII in a string', 'print "\u00e9"'],
  ]);

  expectUnknown('perl', [
    ['a scalar block', 'print ${a}'],
    ['an array block', 'print @{$a}'],
    ['a scalar dereference', 'print $$a'],
    ['an array dereference', 'print @$a'],
    ['a hash dereference', 'print %$a'],
    ['a dollar before a hash sign', 'print $#a'],
    ['a quote behind a variable', "print $a'b"],
    ['a read from a handle', 'print <STDIN>'],
    ['a less-than sign', 'print 1 < 2'],
    ['a backtick', 'print `id`'],
    ['a line that starts with an equals sign', 'print 1;\n=pod\n\n=cut\n'],
    ['a second slash in the statement', 'print 4 / 2 / 1'],
    ['a double quote behind a slash', 'print 4 / 2, "a"'],
    ['a single quote behind a slash', "print 4 / 2, 'a'"],
    ['a hash sign behind a slash', 'print 4 / 2 # a'],
    ['a non-ASCII word', 'print \u00e9'],
    ['an unterminated string', 'print "a'],
    ['an unterminated single-quoted string', "print 'a"],
  ]);
});
