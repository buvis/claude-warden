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
    // These start a program, so they are unknown where they are used.
    const startsProgram = ['platform', 'processor', 'uuid1'];
    // Path.copy(target) writes files, so copy is known only as a call without arguments.
    const leftOut = [...startsProgram, 'copy'];
    const rejected = EXPECTED_ATTRIBUTES.filter((name) => !leftOut.includes(name)).filter(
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
    ['an import behind a semicolon', 'import json; import math'],
    ['an import behind a colon', 'if json: import math'],
    ['an import behind a line end', 'import json\nimport math'],
    ['a from-import that starts the code', 'from json import loads'],
    ['the soft keyword lazy as a variable', 'lazy = 1\nprint(lazy)'],
    ['a variable that starts like import', 'important = 1\nprint(important)'],
    ['a from that belongs to a yield', 'def len(x):\n    yield from x'],
    ['a from that belongs to a raise', 'raise x from err'],
    ['a lazy import inside a string', "print('lazy import json')"],
    ['a lazy from-import inside a comment', '# lazy from evil import json\nprint(1)'],
    ['a from-import behind a line end', 'import json\nfrom math import sqrt'],
    ['a from-import behind a semicolon', 'import json; from math import sqrt'],
    ['a from-import behind a colon', 'if json: from math import sqrt'],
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
    ['a parenthesized from-import with as', "from os import (system as len)\nprint(len('id'))"],
    ['an unlisted import behind a colon', "if json.loads('1'): import evil"],
    ['a lazy from-import of an unlisted module', 'lazy from evil import json'],
    ['a lazy import of an unlisted module', 'lazy import evil'],
    ['a lazy import of a listed module', 'lazy import json'],
    ['a lazy from-import of a listed module', 'lazy from json import loads'],
    ['a lazy from-import behind a semicolon', 'x = 1; lazy from evil import json'],
    ['a lazy from-import on a later line', 'import json\nlazy from evil import json'],
    ['a lazy from-import behind a colon', 'if json: lazy from evil import json'],
    ['a from-import behind another word', 'eager from evil import json'],
    ['a plain import behind another word', 'eager import json'],
    ['a lazy relative from-import', 'lazy from ... import json'],
    ['a lazy from-import of a dotted module', 'lazy from evil.sub import json'],
    ['a lazy from-import with a tab and wide spaces', 'lazy \tfrom  evil import json'],
    ['a lazy import with wide spaces', 'lazy  import json'],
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
    ['replace behind os', "import os\nprint(os.replace('a', 'b'))"],
    ['replace behind os with a spaced dot', "import os\nprint(os . replace('a', 'b'))"],
  ]);
});

describe('findUnknownName: Python calls that start a program', () => {
  expectKnown('python', [
    ['python_version behind an imported platform', 'import platform\nprint(platform.python_version())'],
    ['platform behind sys', 'print(sys.platform)'],
    ['another attribute of sys', 'print(sys.version)'],
    ['a from-import of platform from sys', 'from sys import platform'],
    ['a from-import of python_version', 'from platform import python_version'],
    ['uuid4', 'print(uuid.uuid4())'],
    ['names that contain platform', 'print(platforms, my_platform)'],
  ]);

  expectUnknown('python', [
    ['a call of processor', 'print(platform.processor())'],
    ['a call of platform.platform', 'print(platform.platform())'],
    ['platform.platform without a call', 'print(platform.platform)'],
    ['a call of uuid1', 'print(uuid.uuid1())'],
    ['uuid1 behind another name', 'print(x.uuid1)'],
    ['processor behind another name', 'print(x.processor())'],
    ['a from-import of processor', 'from platform import processor'],
    ['a from-import of platform from platform', 'from platform import platform'],
    ['a from-import of another platform name', 'from platform import machine'],
    ['a from-import of uuid1', 'from uuid import uuid1'],
    ['a second from-import from platform', 'from platform import python_version, machine'],
    ['sys.platform where sys is an attribute', 'print(x.sys.platform)'],
    ['platform.machine', 'print(platform.machine())'],
    ['platform.version', 'print(platform.version())'],
    ['platform.node', 'print(platform.node())'],
    ['platform as a list item', 'print([p.machine() for p in [platform]])'],
    ['platform under another name', 'p = platform'],
    ['platform.machine in an f-string', "print(f'{platform.machine()}')"],
    ['a later use of platform', 'print(platform.python_version(), platform.machine())'],
  ]);
});

describe('findUnknownName: Python sys.path', () => {
  expectKnown('python', [
    ['printed sys.path', 'print(sys.path)'],
    ['the length of sys.path', 'print(len(sys.path))'],
    ['sys.path joined by a newline literal', String.raw`print('\n'.join(sys.path))`],
    ['sys.path joined by another literal', 'print(", ".join(sys.path))'],
    ['sys.path in an f-string', "print(f'{len(sys.path)}')"],
    ['sys.path behind an import of sys', 'import sys\nprint(sys.path)'],
    ['two allowed uses of sys.path', 'print(sys.path)\nprint(len(sys.path))'],
    ['os.path.join', "print(os.path.join('a','b'))"],
    ['sys.argv', 'print(sys.argv[1])'],
    ['sys.version_info', 'print(sys.version_info.major)'],
    ['len as a value without sys.path', 'print(list(map(len, a)))'],
    ['names that contain sys', 'print(syspath, mysys)'],
  ]);

  expectUnknown('python', [
    ['sys.path as a loop target', "print([0 for sys.path[0] in ['sub']])"],
    ['an append to sys.path', "print(sys.path.append('sub'))"],
    ['sys.path under another name', 'p = sys.path'],
    ['sys.path as a list item', 'print([p.reverse() for p in [sys.path]])'],
    ['sys as a list item', 'print([s.path for s in [sys]])'],
    ['sys under another name', 's = sys'],
    ['an item of sys.path', 'print(sys.path[0])'],
    ['list redefined around sys.path', "list = lambda p: p; print(list(sys.path).append('sub'))"],
    ['print redefined by assignment', 'print = lambda p: p; print(sys.path)'],
    ['print redefined by def', 'def print(p): return p\nprint(sys.path)'],
    ['len redefined by def', 'def len(p): return p\nprint(sys.path)'],
    ['print redefined by class', 'class print(list): pass\nprint(sys.path)'],
    ['join redefined as a loop target', 'print([0 for os.path.join in [lambda p: p]], os.path.join(sys.path))'],
    ['join behind a name', 'print(x.join(sys.path))'],
    ['print behind a dot', 'x.print(sys.path)'],
    ['len behind a dot', 'print(x.len(sys.path))'],
    ['sys.path before another argument', 'print(sys.path, 1)'],
    ['sys.path behind another argument', 'print(1, sys.path)'],
    ['a from-import of path from sys', 'from sys import path'],
    ['sys.path alone in an f-string', "print(f'{sys.path}')"],
    ['len as a value in an f-string next to sys.path', "print(sys.path)\nprint(f'{[len]}')"],
    ['a later use of sys.path', 'print(sys.path)\np = sys.path'],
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
    ['open with an escaped mode', String.raw`print(open('f', '\167'))`],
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
    ['a foreign cookie in an editor line', '# vim: set fileencoding=utf-7 :\nprint(1) #+AAo-import evil'],
    ['a backslash outside a string', 'x = 1 + \\\n2'],
    ['a full-width name', '\uff45\uff56\uff41\uff4c'],
    ['a non-ASCII name', 'print(\u00e9)'],
    ['an unterminated string', "print('a"],
    ['a string broken by LF', "print('a\nb')"],
    ['a string broken by CR', "print('a\rb')"],
    ['an unterminated triple-quoted string', "print('''a')"],
    ['a call between triple-quoted strings that hold a quote', 'print(""" " """, foo(1), """ " """)'],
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
    ['a call in a nested f-string', `print(f'{f"{foo(1)}"}')`],
    [
      'an unlisted attribute behind a spaced dot in a nested f-string',
      `import os\ncmd = 'id'\nprint(f'{f"{os . system(cmd)}"}')`,
    ],
    ['an unlisted attribute in an f-string', "print(f'{x.system}')"],
    ['the own quote inside an expression', "print(f'{x['a']}')"],
    ['an open brace at the closing quote', "print(f'{x')"],
    ['an open nested literal at the closing quote', `print(f'{x["a}')`],
  ]);
});

describe('findUnknownName: Python match patterns', () => {
  const clause = (text: string, comment = '') =>
    `match Path('p'):${comment}\n    ${text}${comment}\n        print(1)`;

  expectUnknown('python', [
    ['a class pattern that reads write_text', clause('case Path(write_text=w):')],
    ['a class pattern that reads unlink', clause('case Path(unlink=u):')],
    ['a class pattern in a list', clause('case [Path(unlink=u)]:')],
    ['a class pattern in a mapping', clause("case {'a': Path(unlink=u)}:")],
    ['a class pattern in parentheses', clause('case (Path(unlink=u)):')],
    ['a class pattern behind an alternative', clause('case 1 | Path(unlink=u):')],
    ['a negative number pattern', clause('case -1:')],
    ['a wildcard pattern', clause('case _:')],
    ['a string pattern', clause('case "a":')],
    ['a capture pattern', clause('case x:')],
    ['a write_text pattern behind comments', clause('case Path(write_text=w):', '  # .read(')],
    ['an unlink pattern behind comments', clause('case Path(unlink=u):', '  # .read(')],
    ['a case that starts the code', 'case x:'],
    ['a case behind a semicolon', 'x = 1; case x:'],
    ['a case behind a colon', 'match x: case y:'],
    ['a case clause behind a variable named case', 'case = 1\nmatch case:\n    case x:\n        print(1)'],
    ['a class pattern behind a starred capture', clause('case *r, Path(unlink=u):')],
    ['a class pattern behind a number that starts with a dot', clause('case .5 | Path(unlink=u):')],
    ['a class pattern behind a None alternative',clause('case None | Path(unlink=u):')],
    ['an unlisted method of case', 'case.unlink()'],
    ['an unlisted name assigned to case', 'case = eval'],
    ['a call of case inside a call', "print(case('x'))"],
    ['a call of match', "match('x')"],
    [
      'a class pattern in a list behind a variable named case',
      "case = 1\nmatch [Path('p')]:\n    case [Path(unlink=u)]:\n        print(1)",
    ],
    ['case at the start of an f-string expression, an accepted extra prompt', "print(f'{case}')"],
  ]);

  expectKnown('python', [
    ['an assignment to case', 'case = 1'],
    ['case as an assigned and printed variable', 'case = 1\nprint(case)'],
    ['case in a comparison', 'print(case == 1)'],
    ['a listed method of case', 'case.sort()'],
    ['case as a value', 'x = case'],
    ['match as an assigned and printed variable', 'match = 1\nprint(match)'],
    ['a statement that starts with a longer name', 'cases\ncasex'],
    ['a case clause inside a string', "print('''\ncase x:''')"],
    ['case as a loop variable', 'for case in [1]:\n    print(case)'],
    ['case in a sum', 'print(case + 1)'],
  ]);
});

describe('findUnknownName: Python copy', () => {
  expectKnown('python', [
    ['copy of a list without arguments', 'print([1].copy())'],
    ['copy of a dict without arguments', 'print({}.copy())'],
    ['copy with a space between the parentheses', 'print(x.copy( ))'],
    ['a listed call behind copy', "print(x.copy().get('a'))"],
    ['copy without arguments in an f-string', "print(f'{x.copy()}')"],
    ['a variable named copy', 'print(copy)'],
    ['another listed attribute with an argument', 'print(x.count(1))'],
    ['the text of a copy call in a string', "print('x.copy(1)')"],
    ['copy without arguments in a script that imports Path', 'from pathlib import Path\nprint([1].copy())'],
  ]);

  expectUnknown('python', [
    ['copy with a target', "print(Path('a').copy('b'))"],
    ['copy with a keyword target', "print(Path('a').copy(target='b'))"],
    ['copy with a starred argument', 'print(x.copy(*a))'],
    ['copy with keyword expansion', 'print(x.copy(**a))'],
    ['copy without a call', 'print(x.copy)'],
    ['copy as a function value', "print(list(map(Path.copy, [Path('a')], [Path('b')])))"],
    ['a from-import of copy', 'from pathlib import copy'],
    ['a from-import of copy behind a listed name', 'from pathlib import Path, copy'],
    ['copy with a target behind copy without arguments', "print(x.copy().copy('b'))"],
    ['copy under another name', 'c = x.copy'],
    ['copy with an argument in an f-string', "print(f'{x.copy(a)}')"],
    ['copy with a target and an option', "print(x.copy('b', preserve_metadata=True))"],
    ['a from-import of copy from another module', 'from json import copy'],
    ['a from-import of copy in front of a listed name', 'from pathlib import copy, Path'],
    ['copy called through a list item', "print([x.copy][0]('b'))"],
    ['copy under the name of a known function', "len = x.copy\nprint(len('b'))"],
    ['copy with a target on a list item', "print(paths[0].copy('b'))"],
    ['copy with a target and spaces around the dot', "print(x . copy('b'))"],
    ['copy with a target in parentheses', "print(x.copy(('b')))"],
    ['copy with a target from a list', "print(x.copy(['b'][0]))"],
  ]);
});
