import { describe, it, expect } from 'vitest';
import { findUnknownName } from '../script-names';

type Lang = 'typescript' | 'perl';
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

const JS_WORDS = words(`
  constructor Function eval mainModule getBuiltinModule binding dlopen _load Reflect globalThis
  global module WebAssembly __proto__ getPrototypeOf setPrototypeOf getOwnPropertyDescriptor
  getOwnPropertyDescriptors getOwnPropertyNames setEngine prepareStackTrace getThis getFunction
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
    expect(findUnknownName(`console.log('a ${word} b')`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`console.log(\`\${1} ${word}\`)`, 'typescript')).not.toBeNull();
    expect(findUnknownName(`/* a ${word} */ console.log(1)`, 'typescript')).not.toBeNull();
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
    ['a word split by an escape', String.raw`console.log([]['at']['con\structor'].call(0, 'return 1').call())`],
    ['another word split by an escape', String.raw`console.log('ev\al')`],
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
    ['a default and named import of an unlisted module', "import a, { b } from 'evil'"],
    ['a change through fs/promises', "console.log(require('fs/promises').chmod('a', 0))"],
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

const FS_READS = words('readFileSync readFile promises.readFile');
const FS_READ_CALLS = ['fs', "require('fs')", "require('node:fs')"].flatMap((fs) =>
  FS_READS.map((member) => `${fs}.${member}`));

describe('findUnknownName: JavaScript fs read arguments', () => {
  // `~` marks the read.
  const forEachRead = (rows: Row[]): Row[] => FS_READ_CALLS.flatMap((read) =>
    rows.map(([rule, code]): Row => [rule, code.replace('~', read)]));

  expectKnown('typescript', forEachRead([
    ['a quoted path', "console.log(~('f'))"],
    ['a path from a variable', 'console.log(~(a))'],
    ['a path and an encoding', "console.log(~('f', 'utf8'))"],
    ['another path and encoding', 'console.log(~("g", "latin1"))'],
    ['a comma behind the encoding', "console.log(~('f', 'utf8',))"],
    ['a template path and an encoding', "console.log(~(`${a}`, 'utf8'))"],
  ]));

  expectUnknown('typescript', forEachRead([
    ['no argument', 'console.log(~())'],
    ['a variable as options', "console.log(~('f', o))"],
    ['a write flag', "console.log(~('f', {flag:'w'}))"],
    ['another write flag', "console.log(~('f', {flag:'w+'}))"],
    ['an encoding in options', "console.log(~('f', {encoding:'utf8'}))"],
    ['null as options', "console.log(~('f', null))"],
    ['a spread as the first argument', 'console.log(~(...a))'],
    ['a spread behind the path', "console.log(~('f', ...a))"],
    ['a read as a value', 'console.log(~)'],
    ['a read as a callback', "['a'].map(~)"],
    ['a spread before an encoding', "console.log(~(...a, 'utf8'))"],
    ['a read under a listed name', "const String = ~; String('f', {flag:'w'})"],
    ['a read in a list', 'console.log([~, 1])'],
    ['options behind a template path', "console.log(~(`${a}`, {flag:'w'}))"],
    ['a joined encoding', "console.log(~('f', 'ut' + 'f8'))"],
    ['options behind an encoding and an operator', "console.log(~('f', 'utf8' && {flag:'w'}))"],
  ]));

  expectKnown('typescript', [
    ['a joined path', `fs.readFileSync(a + 'b', "utf8")`],
    ['a comma in the text of the path', "fs.readFileSync('a,b', 'utf8')"],
    ['a comma in a call in the path', "fs.readFileSync(String(a, b), 'utf8')"],
    ['a callback with two parameters', "fs.readFile('a',(e,d)=>console.log(d))"],
    ['a callback with a bare parameter', "fs.readFile('a',d=>console.log(d))"],
    ['a callback without parameters', "fs.readFile('a',()=>console.log(1))"],
    ['a callback with one parameter', "fs.readFile('a',(e)=>console.log(e))"],
    ['a callback behind an encoding', "fs.readFile('a','utf8',(e,d)=>console.log(d))"],
    ['a variable behind an encoding', "fs.readFile('a','utf8',b)"],
    ['a second argument of another member', "fs.statSync('a', o)"],
    ['options of another member', "fs.readdirSync('a', {withFileTypes:true})"],
    ['options of another promises member', "fs.promises.stat('a', {bigint:true})"],
    ['a reference to another member', "['a'].map(fs.existsSync)"],
    ['a read in the path of a read', "fs.readFileSync(fs.readFileSync('a','utf8'),'utf8')"],
  ]);

  expectUnknown('typescript', [
    ['a write flag behind a default import', "import fs from 'fs'\nfs.readFileSync('f',{flag:'w'})"],
    ['a write flag before a callback', "fs.readFile('f',{flag:'w'},String)"],
    ['options from parsed text', `fs.readFileSync('f', JSON.parse('{"fl'+'ag":"w"}'))`],
    ['a third argument of readFileSync', "fs.readFileSync('f', 'utf8', o)"],
    ['a third argument of promises.readFile', "fs.promises.readFile('f', 'utf8', o)"],
    ['a variable behind an encoding and an operator', "fs.readFileSync('f', 'utf8' && o)"],
    ['a template as encoding', "fs.readFileSync('f', `utf8`)"],
    ['options behind a call with a comma in the path', "fs.readFileSync(String('a', 'utf8'), o)"],
    ['a spread behind an encoding', "fs.readFile('f', 'utf8', ...a)"],
    ['a read through call', "fs.readFileSync.call(null,'f',o)"],
    ['a function callback', "fs.readFile('f', function (e, d) { console.log(d) })"],
    ['an async callback', "fs.readFile('f', async (e, d) => console.log(d))"],
    ['an async callback with a bare parameter', "fs.readFile('f', async d => console.log(d))"],
    ['a callback with three parameters', "fs.readFile('f', (a, b, c) => 1)"],
    ['a list in parentheses without an arrow', "fs.readFile('f', (a, b))"],
    ['one name in parentheses without an arrow', "fs.readFile('f', (o))"],
    ['an arrow in options', "fs.readFile('f', {a:x=>1, flag:'w'})"],
    ['an arrow behind an operator', "fs.readFile('f', o || (x=>1))"],
    ['an operator behind an encoding before a callback', "fs.readFile('f', 'utf8' && {flag:'w'}, (e,d)=>1)"],
    ['a read assigned to another member', "fs.existsSync = fs.readFileSync\nfs.existsSync('f')"],
    ['an argument behind a callback', "fs.readFile('f', (e,d)=>1, 2)"],
    ['an argument behind an encoding and a callback', "fs.readFile('f', 'utf8', (e,d)=>1, 2)"],
    ['a callback of readFileSync', "fs.readFileSync('f', d=>1)"],
    ['a callback of promises.readFile', "fs.promises.readFile('f', d=>1)"],
    ['options in a read in the path of a read', "fs.readFileSync(fs.readFileSync('a',{flag:'w'}),'utf8')"],
    ['options in a read in a callback', "fs.readFile('a',(e,d)=>fs.readFileSync('b',{flag:'w'}))"],
    ['options in the first of two reads', "fs.readFileSync('a', o)\nfs.readFileSync('b')"],
    ['options in the second of two reads', "fs.readFileSync('a')\nfs.readFileSync('b', o)"],
  ]);

  it('judges 20000 nested reads in linear time', () => {
    const nest = (inner: string) => 'fs.readFileSync('.repeat(20000) + inner + ')'.repeat(20000);
    for (const [inner, known] of [["'a'", true], ["'a', o", false]] as const) {
      const start = performance.now();
      const unknown = findUnknownName(nest(inner), 'typescript');
      expect(performance.now() - start).toBeLessThan(2000);
      expect(unknown === null).toBe(known);
    }
  });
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
    ['a call behind a parenthesis', 'console.log((foo)(1))'],
    ['an optional call', 'console.log(foo?.(1))'],
    ['a computed key', 'console.log({[a]: 1})'],
    ['a computed key behind another key', 'console.log({ b: 1, [a]: 2 })'],
    ['a tagged template', 'console.log(a`b`)'],
    ['a tagged template behind a parenthesis', 'console.log((a)`b`)'],
    ['a tagged template behind a bracket', 'console.log(a[0]`b`)'],
    ['a backslash in a name', String.raw`console.log(ab\u0063)`],
  ]);
});

const JS_MODULE_ATTRIBUTES = words('cluster inspector repl sqlite trace_events v8 vm wasi worker_threads');

describe('findUnknownName: JavaScript attributes that name a module', () => {
  describe.each(JS_MODULE_ATTRIBUTES)('%s', (name) => {
    expectUnknown('typescript', [
      ['the attribute', `console.log(x.${name})`],
      ['the optional attribute', `console.log(x?.${name})`],
      ['the single-quoted index', `console.log(x['${name}'])`],
      ['the double-quoted index', `console.log(x["${name}"])`],
      ['the optional quoted index', `console.log(x?.['${name}'])`],
      ['an attribute of the attribute', `console.log(x.${name}.y)`],
      ['the attribute behind a known one', `console.log(x.domain, x.${name})`],
      ['the attribute behind a space', `console.log(x. ${name})`],
      ['the attribute behind a comment', `console.log(x./* a */${name})`],
      ['the attribute behind a line end', `console.log(x.\n${name})`],
      ['the quoted index with spaces', `console.log(x[ '${name}' ])`],
      ['the attribute of a call', `console.log(String(1).${name})`],
      ['the index of a call', `console.log(String(1)['${name}'])`],
      ['a call of the attribute', `console.log(x.${name}(1))`],
      ['the attribute of an attribute', `console.log(x.y.${name})`],
      ['the index of an attribute', `console.log(x.y['${name}'])`],
      ['the index of an index', `console.log(x[0]['${name}'])`],
      ['the attribute of an index', `console.log(x[0].${name})`],
      ['the attribute of a string', `console.log('a'.${name})`],
      ['the attribute behind a line comment', `console.log(x.// a\n${name})`],
      ['the attribute with its dot behind a line end', `console.log(x\n.${name})`],
      ['the attribute in a template', `console.log(\`\${x.${name}}\`)`],
      ['the index in a template', `console.log(\`\${x['${name}']}\`)`],
    ]);

    expectKnown('typescript', [
      ['an attribute that starts with the name', `console.log(x.${name}s)`],
      ['an attribute that ends with the name', `console.log(x.a${name})`],
      ['a quoted index that starts with the name', `console.log(x['${name}s'])`],
      ['a quoted index that ends with the name', `console.log(x['a${name}'])`],
      ['the name in a string', `console.log('${name}')`],
      ['the name in a list', `console.log(['${name}'])`],
      ['the attribute in a string', `console.log('x.${name}')`],
      ['the attribute in a comment', `// x.${name}\nconsole.log(1)`],
      ['an attribute with a dollar sign behind the name', `console.log(x.${name}$)`],
    ]);
  });

  expectKnown('typescript', [['attributes that name other modules', 'console.log(x.domain, x.http)']]);

  it.each(['root', 'self', 'window', 'dns', 'net', 'tls', 'https', 'sys', ...JS_MODULES])('knows the attribute %s', (name) => {
    expect(findUnknownName(`console.log(x.${name}, x['${name}'])`, 'typescript')).toBeNull();
  });

  expectUnknown('typescript', [
    ['a method name of a stack frame in a string', "console.log('getThis')"],
    [
      'the global object through a stack frame',
      'console.log(Error.prepareStackTrace = (e, s) => s, (new Error).stack[0].getThis().vm.runInThisContext(1))',
    ],
  ]);
});

describe('findUnknownName: JavaScript text and regexes', () => {
  // As a regex the middle call is code. Read as division, the quotes hide it.
  const HIDING = "/'/, foo(1), /'/";
  const PLAIN = "/'/, String(1), /'/";

  it.each([
    '@', 'x = @', 'console.log(@)', 'x = [@]', '{ @ }', 'x = a, @', 'x = 1; @', 'x = a + @', 'x = !@',
    'x = a ? @ : b', 'x = a ? b : @', 'x = a && @', 'x = a || @', 'x = a => @',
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
    ['a call between HTML-like comments', 'console.log(1) <!-- `\nconsole.log(foo(1)) <!-- `'],
    ['a call behind a comment opener in a shebang', '#!/usr/bin/env node /*\nconsole.log(foo(1)) /**/'],
    ['a call between regexes in a conditional', "console.log(a ? /'/ : foo(1) + /'/)"],
    ['a call behind a regex that follows a condition', "if (JSON.parse('1')) /'/.test(foo(1), /'/)"],
    ['a call between divisions behind a keyword attribute', 'console.log(a.in /foo(1)/ 2)'],
    ['a non-ASCII name', 'console.log(\u00e9)'],
    ['an unterminated string', "console.log('a"],
    ['a string broken by a line end', "console.log('a\nb')"],
    ['an unterminated template', 'console.log(`a)'],
    ['an unterminated template expression', 'console.log(`${a`)'],
    ['an unterminated block comment', 'console.log(1) /* a'],
    ['an unterminated regex', 'x = /a'],
  ]);

  it.each(['1 as Array<number>', '1 as Array<Array<number>>', '1 as void'])(
    'divides behind %s only when the line hides nothing',
    (left) => {
      expect(findUnknownName(`x = ${left} / 2`, 'typescript')).toBeNull();
      expect(findUnknownName(`x = ${left} / 2 / 1\ny = 'b'`, 'typescript')).toBeNull();
      expect(findUnknownName(`x = ${left} / String(1) / 2`, 'typescript')).toBeNull();
      expect(findUnknownName(`x = ${left} / foo(1) / 2`, 'typescript')).not.toBeNull();
      for (const rest of ["'b'", '"b"', '`b`', '/* b */ 1', '1 // b']) {
        expect(findUnknownName(`x = ${left} / 2 / 1 + ${rest}`, 'typescript')).not.toBeNull();
      }
      expect(findUnknownName(`x = ${left} / 2 / [1]`, 'typescript')).not.toBeNull();
    },
  );

  expectKnown('typescript', [
    ['a regex behind an arrow', "console.log(['a'].map(x => /a/.test(x)))"],
    ['a quote in a regex behind an arrow', "x = a => /'/.test(a)"],
    ['a comparison', 'console.log(3 > 2)'],
    ['an array behind a generic type and an equals sign', 'const x: Array<number> = [1]'],
    ['an array behind an arrow', 'x = a => [b]'],
    ['a regex behind void as the first token', "void /'/.test(a)"],
    ['a regex behind void that follows a semicolon', "x = 1; void /'/.test(a)"],
    ['a call in a regex behind void as the first token', 'void /foo(1)/.test(a)'],
  ]);

  expectUnknown('typescript', [
    ['a require between divisions behind a generic type', "console.log(0 as Array<number> / 1, require('evil'), 2 / 1)"],
    ['a require between divisions behind void', 'console.log(1 as void / require("evil") / 1)'],
    ['a require between divisions behind a nested generic type', 'console.log(1 as Array<Array<number>> / require("evil") / 1)'],
    ['a joined module name behind a generic type', "console.log(0 as Array<number> / 1, require('child_' + 'process').exec('id'), 2 / 1)"],
    ['an unlisted call in a list behind a generic type', 'console.log(0 as Array<number> / 1, foo(1), 2 / 1)'],
    ['an unlisted call on the second of two divided lines', 'x = 1 as void / 2 / 1\ny = 1 as void / foo(1) / 2'],
    ['a quote in a slash pair behind a comparison', "x = a > /'/.test(b)"],
    ['a quote in a slash pair behind void on a new line', "x = 1\nvoid /'/.test(a)"],
    ['a quote in a slash pair behind void in a parenthesis', "x = (void /'/.test(a))"],
    ['a less-than sign behind a generic type', 'const x = 1 as Array<number> < (2)'],
    ['a less-than sign before a digit behind a generic type', 'const x = 1 as Array<number> < 2'],
    ['a less-than sign behind void', 'const x = 1 as void < (2)'],
    ['a less-than sign before a digit behind void', 'const x = 1 as void < 2'],
    ['a bracket behind a greater-than sign', 'x = a > [b]'],
    ['a require between divisions when the first slash starts a line', 'x = a\n/require("evil")/ 1'],
    ['a require between divisions behind void at the end of a union type', 'console.log(1 as number | void / require("evil") / 1)'],
    ['a require between divisions behind a string type argument', 'console.log(1 as Array<"a"> / require("evil") / 1)'],
    ['a require between divisions behind an array type argument', 'console.log(1 as Array<number[]> / require("evil") / 1)'],
    ['a require between divisions behind a tuple type argument', 'console.log(1 as Array<[number]> / require("evil") / 1)'],
    ['a require between divisions behind a non-null generic type', 'console.log(1 as Array<number>! / require("evil") / 1)'],
    ['a require between divisions behind a non-null void', 'console.log(1 as void! / require("evil") / 1)'],
    ['an unlisted call behind a regex that follows a condition', 'if (a) /=/.test(b), foo(1) / 2'],
    ['an unlisted call on the line below a regex that ends its line', 'if (a) /b/\n/ foo(1) / 2'],
    ['an unlisted call behind a brace in a regex in a template', 'x = `${function(){ {\nif (a) /}/.test(b)\n} }, foo(1)}`'],
    ['an unlisted call behind a brace in a divided regex in a template', 'x = `${function(){ {\nif (a) /}/.test(b) / 1\n} }, foo(1)}`'],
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
    ['a call behind use without a semicolon', "use strict system 'id'"],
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
    ['a call in an array index in the regex', 'print if /@a[system 1]/'],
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
    ['a product of numbers', 'print 2 * 3'],
    ['a power of numbers', 'print 2**3'],
    ['a product of variables', 'print $a * $b'],
    ['a power of variables', 'print $a ** $b'],
    ['a product behind an index', 'print $F[1]*2'],
    ['a power behind an index', 'print $F[1]**2'],
    ['a product behind a parenthesis', 'print((1) * 2)'],
    ['one index', 'print $F[0]'],
    ['one hash key', 'print $h{"a"}'],
    ['an index in each operand', 'print $x[0] + $y[1], ($h{"a"})'],
    ['a bracket in a comment behind an index', 'print $x[0] # [0]\n, 1'],
    ['an index behind a parenthesis', 'print((1,2)[0])'],
    ['the current file name in a string', 'print "$ARGV: $_"'],
    ['the current file name in a regex', 'print if /$ARGV/'],
    ['names that start with ARGV', 'print $ARGVX, @ARGVX, %ARGVX'],
    ['a name that ends with ARGV', 'print $XARGV, @XARGV, %XARGV'],
    ['the operand array and an arrow in a single-quoted string', "print '@ARGV $x->[0]'"],
    ['an arrow and a second bracket in a string', 'print "a->b ][ **"'],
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
    ['a call behind a semicolon and hash sign in a regex', 'print /;#/, system "id"'],
    ['a call between single-quote variables', `print $'; print system "id"; print $'`],
    ['a call between double-quote variables', 'print $"; print system "id"; print $"'],
    ['a non-ASCII word', 'print \u00e9'],
    ['an unterminated string', 'print "a'],
    ['an unterminated single-quoted string', "print 'a"],
    ['a change of the operand array', 'print @ARGV="id |"'],
    ['a change of the operand array to the fields', 'print @ARGV = @F'],
    ['a change of one operand', 'print $ARGV[0]="id |"'],
    ['the operand array', 'print @ARGV'],
    ['the current file name', 'print $ARGV'],
    ['the hash ARGV', 'print %ARGV'],
    ['an index behind an arrow', 'my $x="ARGV"; print $x->[0]="id |"'],
    ['an index behind an arrow with spaces', 'my $x="ARGV"; print $x -> [0]="id |"'],
    ['a hash key behind an arrow', 'print $x->{a}'],
    ['a quoted hash key behind an arrow', 'print $x->{"a"}'],
    ['a typeglob behind print', 'my $x="ARGV"; print *$x=["id |"]'],
    ['a typeglob with a space behind print', 'my $x="ARGV"; print * $x=["id |"]'],
    ['two asterisks behind print', 'print **$x'],
    ['a typeglob at the start of the code', '*$x=["id |"]'],
    ['a typeglob at the start of a statement', 'my $x="ARGV"; *$x=["id |"]'],
    ['a typeglob behind a parenthesis', 'print(*$x)'],
    ['a typeglob behind a comma', 'print 1, *$x'],
    ['a typeglob behind an equals sign', 'my $y = *$x'],
    ['a typeglob behind a plus sign', 'print 1 + *$x'],
    ['a typeglob behind a product sign', 'print 2 * *$x'],
    ['a typeglob behind another word', 'my $x="ARGV"; print scalar *$x=["id |"]'],
    ['two asterisks behind another word', 'print uc **$x'],
    ['a product behind a hash key', 'print $h{"a"} * 2'],
    ['a power behind a hash key', 'print $h{"a"} ** 2'],
    ['a typeglob in a block', 'my $x="ARGV"; print {*$x=["id |"]} 1'],
    ['a typeglob in a list', 'print [*$x]'],
    ['a typeglob behind a dot', 'print 1 . *$x'],
    ['a typeglob behind a power sign', 'print 2 ** *$x'],
    ['a typeglob directly behind a power sign', 'my $x="ARGV"; print 2***$x'],
    ['an arrow behind a string', 'print "ARGV"->[0]="id |"'],
    ['an arrow behind an index', 'print $x[0]->[0]="id |"'],
    ['a call behind an arrow', 'print $x->("id")'],
    ['a method name from a variable', 'print $x->$y("id")'],
    ['an index behind the index of a list', 'print(("ARGV")[0][0]="id |")'],
    ['a regex behind a block', 'my $y="id"; print {$x} /;print "/, system $y, /"/'],
    ['the operand array through its package', 'print $main::{"ARGV"}=["id |"]'],
  ]);

  // `~` marks the gap between the two brackets.
  const GAPS: Row[] = [
    ['nothing', ''], ['a space', ' '], ['a tab', '\t'], ['a line end', '\n'], ['a comment and a line end', ' # a\n'],
    ['two comments', ' # a\n # b\n '],
  ];
  const BRACKETS: Row[] = [
    ['an index behind an index', 'print @x="ARGV"; print $x[0]~[0]="id |"'],
    ['a hash key behind an index', 'print $x[0]~{"a"}'],
    ['a call behind an index', 'print $x[0]~("a")'],
    ['an index behind a hash key', 'print $h{"a"}~[0]'],
    ['a hash key behind a hash key', 'print $h{"a"}~{"b"}'],
    ['a call behind a hash key', 'print $h{"a"}~("b")'],
  ];

  expectUnknown('perl', GAPS.flatMap(([gap, text]) =>
    BRACKETS.map(([rule, code]): Row => [`${rule} with ${gap} between`, code.replace('~', text)])));
});

// Perl reads `print $x *name` as a print of the typeglob `*name` to the filehandle `$x`, not as a product.
describe('findUnknownName: Perl asterisks behind a variable', () => {
  expectKnown('perl', [
    ['a product with spaces', 'print $a * $b'],
    ['a product without spaces', 'print $a*$b'],
    ['a power with spaces', 'print $a ** $b'],
    ['a power without spaces', 'print $a**$b'],
    ['a chain of products and powers', 'print $a*$b**$c * $d'],
    ['a product with a space only behind the operator', 'print $a* $b'],
    ['a product with a tab behind the operator', 'print $a *\t$b'],
    ['a power with a line end behind the operator', 'print $a **\n$b'],
    ['a power with a digit', 'print $a**2'],
    ['a product with a space before the operator and a digit behind it', 'print $a *2'],
    ['a product with a number', 'print $a * 3'],
    ['a product with a parenthesis', 'print $a*(1+2)'],
    ['a power with a parenthesis', 'print $a **(1+2)'],
    ['a product with a minus sign', 'print $a*-1'],
    ['a power with a minus sign', 'print $a **-1'],
    ['a product assignment', 'my $b=2; print $b *= 2'],
    ['a power assignment', 'my $b=2; print $b **= 2'],
    ['a product of an index and a digit', 'print $F[1]*2'],
    ['a variable behind a number and a space', 'print 2 *$y'],
    ['a variable behind an index and a space', 'print $F[1] *$y'],
    ['a variable behind a parenthesis and a space', 'print((1) *$y)'],
    ['a word behind a number', 'print 2 *int'],
    ['a product with a digit other than two', 'print $a*0.5'],
    ['a power with a digit other than two', 'print $a**0'],
    ['a product behind an array', 'print @x * 2'],
    ['a product of an array and a variable without spaces', 'print @x*$y'],
    ['a product behind a hash', 'print %h * 2'],
    ['a product behind a string', 'print "2" * 3'],
    ['a variable behind a string and a space', 'print "2" *$y'],
  ]);

  expectUnknown('perl', [
    ['a typeglob with a listed name', 'my $x="STDOUT"; print $x *int="ARGV"'],
    ['a typeglob in the parentheses of print', 'my $x="STDOUT"; print($x *print="ARGV")'],
    ['the typeglob of the default variable', 'print $x *_'],
    ['a name without a space before the operator', 'print $x*int'],
    ['a name behind two asterisks', 'print $x **int'],
    ['a name behind two asterisks without a space', 'print $x**int'],
    ['a typeglob from a variable', 'print $x *$y="ARGV"'],
    ['a typeglob of the main package', 'print $x *::int'],
    ['a typeglob behind an array', 'print @x *int'],
    ['a typeglob behind a hash', 'print %h *int'],
    ['a typeglob behind a declared variable', 'my $x *int="ARGV"'],
    ['a string directly behind the operator', 'print $x *"2"'],
    ['an array directly behind the operator', 'print $x*@y'],
    ['a typeglob behind a known product', 'print $a*$b *$c'],
    ['a typeglob in a later statement', 'print $a * $b; print $x *int="ARGV"'],
    ['code that ends behind one asterisk', 'print $x *'],
    ['code that ends behind two asterisks', 'print $x **'],
    ['code that ends behind an asterisk without a space', 'print $x*'],
    ['a tab before one asterisk and a variable', 'print $x\t*$y'],
    ['a line end before one asterisk and a variable', 'print $x\n*$y'],
    ['a space before two asterisks and a variable', 'print $x **$y'],
    ['a tab before two asterisks and a variable', 'print $x\t**$y'],
    ['a line end before two asterisks and a variable', 'print $x\n**$y'],
    ['a single-quoted string directly behind the operator', "print $x *'a'"],
    ['a hash directly behind the operator', 'print $x *%y'],
    ['a semicolon directly behind the operator', 'print $x *;'],
    ['a carriage return before one asterisk and a variable', 'print $x\r*$y'],
    ['a form feed before one asterisk and a variable', 'print $x\f*$y'],
    ['a carriage return before two asterisks and a variable', 'print $x\r**$y'],
    ['a typeglob behind a variable and a comment', 'print $x # a\n*int="ARGV"'],
    ['a typeglob from a variable behind an array', 'print @x *$y'],
    ['a typeglob from a variable behind a hash', 'print %h *$y'],
    ['a typeglob behind the default variable', 'print $_ *int="ARGV"'],
    ['a typeglob behind a capture variable', 'print $1 *int'],
  ]);
});
