// Allow-list of names for scripts that match a safe shape. One linear lexer per language.
// Every construct that a lexer does not positively understand is unknown.

const setOf = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

class UnknownName extends Error {}

function fail(name: string): never {
  throw new UnknownName(name);
}

export function findUnknownName(code: string, language: 'python' | 'typescript' | 'perl'): string | null {
  try {
    if (code.includes('\0')) fail('null character');
    if (language === 'python') checkPython(code);
    else if (language === 'typescript') checkJavaScript(code);
    else new PerlChecker(code).check();
    return null;
  } catch (err: unknown) {
    if (err instanceof UnknownName) return err.message;
    throw err;
  }
}

// ─── Shared lexer parts ───

interface Token {
  kind: 'name' | 'number' | 'string' | 'template' | 'regex' | 'op' | 'newline';
  text: string; // strings keep their quotes, so no string equals a name or an operator
  open?: number; // closing bracket: index of its opening bracket
  newline?: boolean; // JavaScript: a line end stands before the token
}

const NUMBER = /0[xXoObB][\da-fA-F_]+n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJn]?/y;
const WORD = /[A-Za-z_]\w*/y;
const LINE_ENDS = '\n\r\u2028\u2029';
const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '${': '}' };

const textAt = (tokens: Token[], i: number): string => tokens[i]?.text ?? '';

abstract class Lexer {
  pos = 0;
  tokens: Token[] = [];
  stack: number[] = []; // indexes of the open brackets

  constructor(readonly code: string) {}

  protected abstract next(): void;

  run(): Token[] {
    while (this.pos < this.code.length) this.next();
    if (this.stack.length > 0) fail('open bracket');
    return this.tokens;
  }

  take(regex: RegExp): string | null {
    regex.lastIndex = this.pos;
    const match = regex.exec(this.code);
    if (!match) return null;
    this.pos = regex.lastIndex;
    return match[0];
  }

  takeNumber(): string | null {
    const number = this.take(NUMBER);
    if (number !== null && /[\w$]/.test(this.code.charAt(this.pos))) fail(number + this.code[this.pos]);
    return number;
  }

  push(kind: Token['kind'], text: string): void {
    this.tokens.push({ kind, text });
  }

  pushBracket(text: string): void {
    this.push('op', text);
    const i = this.tokens.length - 1;
    if (text in CLOSERS) this.stack.push(i);
    else if (CLOSERS[textAt(this.tokens, this.stack[this.stack.length - 1])] !== text) fail(text);
    else this.tokens[i].open = this.stack.pop();
  }

  /** Reads to the closing quote and returns the text between the quotes. */
  takeQuoted(quote: string, multiline: boolean): string {
    const start = this.pos;
    while (this.pos < this.code.length) {
      if (this.code.startsWith(quote, this.pos)) {
        this.pos += quote.length;
        return this.code.slice(start, this.pos - quote.length);
      }
      const char = this.code[this.pos];
      if (!multiline && LINE_ENDS.includes(char)) break;
      this.pos += char === '\\' ? 2 : 1;
    }
    return fail('unterminated string');
  }
}

// ─── Python ───

export const PY_ATTRIBUTES: ReadonlySet<string> = setOf(`
  Counter DOTALL DictReader I IGNORECASE JSONDecodeError M MULTILINE OrderedDict Path PurePath S SequenceMatcher VERBOSE X absolute abspath accumulate
  add append argv as_integer_ratio as_posix ascii_letters ascii_lowercase ascii_uppercase b64decode b64encode basename bit_length blake2b blake2s
  byteorder calcsize capitalize casefold category ceil center chain choice choices comb combinations commonpath compile conjugate copy cos count
  cpu_count cwd cycle date datetime day days decode dedent defaultdict deque difference digest digits dirname discard dumps e elements encode end
  endswith environ escape executable exists exit exp expanduser extend factorial fieldnames fill find findall finditer flags floor format fragment
  fromhex fromisoformat fromtimestamp fsum fullmatch gcd get getcwd getenv getmtime getpid getsize getsizeof glob gmtime group groupby groupdict
  groups hex hexdigest hexlify home hostname hour hypot imag implementation indent index inf intersection ip_address ip_network is_dir is_file
  is_integer is_symlink isalnum isalpha isclose isdigit isdir isfile islice islink isoformat isspace issubset issuperset items iterdir join keys lcm
  line_num linesep listdir ljust load loads localtime log log10 log2 lower lstrip machine major match maxsize md5 mean median micro minor minute mode
  monotonic month most_common name nan ndiff netloc node normalize normpath now pack parent parents parse parse_qs parse_qsl partition parts path
  perf_counter permutations pformat pi platform pop port pprint prefix processor prod product pstdev punctuation python_version query quote quote_plus
  randint random ratio read read_bytes read_text reader readline readlines real realpath reduce relative_to release relpath removeprefix removesuffix
  repeat resolve reverse rfind rglob rjust rpartition rsplit rstrip sample scandir scheme search second seconds seed sep setdefault sha1 sha224 sha256
  sha384 sha512 shorten shuffle sin sort span split splitext splitlines sqrt st_mode st_mtime st_size starmap start startswith stat stderr stdev stdin
  stdout stem strftime strip strptime sub subn suffix suffixes tan time timedelta timestamp timezone title today token_bytes token_hex token_urlsafe
  total_seconds unescape unhexlify unified_diff uniform union unpack unpack_from unquote unquote_plus update upper urlencode urljoin urlparse
  urlsafe_b64decode urlsafe_b64encode urlsplit urlunparse utc utcnow uuid1 uuid3 uuid4 uuid5 values variance version version_info walk weekday wrap
  year zfill zip_longest
`);
const PY_MODULES = setOf(`
  json re math cmath datetime time calendar collections itertools functools statistics string textwrap decimal fractions random secrets hashlib base64
  binascii uuid urllib.parse html csv pprint struct unicodedata difflib ipaddress colorsys tomllib locale platform pathlib sys os os.path __future__
`);
const PY_KEYWORDS = setOf(`
  False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not
  or pass raise return try while with yield
`);
const PY_CALLS = setOf(`
  print len str int float bool bytes sorted min max sum abs round range list dict set tuple enumerate zip repr type any all reversed ord hex bin oct
  isinstance hasattr divmod pow hash format map filter next iter open Path Counter defaultdict OrderedDict deque datetime date timedelta Decimal
  Fraction
`);
const PY_BANNED = setOf('eval exec compile breakpoint input globals locals vars setattr delattr getattr builtins help memoryview');
const PY_DUNDERS = setOf('__file__ __name__ __version__ __doc__');
const PY_PATH_WORDS = setOf('Path PurePath pathlib');
const PY_READ_MODES = setOf(`'r' 'rb' 'rt' "r" "rb" "rt"`);
const PY_OPEN_KEYWORDS = setOf('encoding errors newline');

class PythonLexer extends Lexer {
  readonly expressions: Token[][] = []; // the code of each f-string expression
  private line = 1;

  protected next(): void {
    if (this.take(/[ \t\f]+/y) !== null) return;
    if (this.take(/\r\n|\r|\n/y) !== null) {
      this.line++;
      if (this.stack.length === 0) this.push('newline', '\n');
      return;
    }
    const comment = this.take(/#[^\r\n]*/y);
    if (comment === null) return this.takeToken();
    if (this.line > 2) return;
    for (const [cookie, name] of comment.matchAll(/coding[:=][ \t]*([-\w.]*)/g)) {
      if (!/^utf-?8$/i.test(name)) fail(cookie);
    }
  }

  /** `own` is the quote of the f-string around the code, if any. */
  private takeToken(own?: string): void {
    const prefix = this.take(/(?:[bBuU]|[bB]?[rR]|[rR][bB]|[fFtT][rR]?|[rR][fFtT])?(?=['"])/y);
    if (prefix !== null) return this.takeString(prefix, own);
    const name = this.take(WORD);
    if (name !== null) return this.push('name', name);
    const number = this.takeNumber();
    if (number !== null) return this.push('number', number);
    const bracket = this.take(/[()[\]{}]/y);
    if (bracket !== null) return this.pushBracket(bracket);
    this.push('op', this.take(/\.\.\.|[.,:;+\-*/%@&|^~<>=!]/y) ?? fail(this.code[this.pos]));
  }

  private takeString(prefix: string, own?: string): void {
    const quote = this.take(/"""|'''|"|'/y) ?? fail('string');
    const formatted = /[ft]/i.test(prefix);
    if (own !== undefined) {
      if (formatted || quote.length > 1 || quote === own) fail('nested string');
      const text = this.takeQuoted(quote, false);
      if (text.includes('\\') || text.includes(own)) fail('nested string');
      this.push('string', prefix + quote + text + quote);
    } else if (formatted) {
      this.takeFormatted(quote);
      this.push('string', 'f""');
    } else {
      this.push('string', prefix + quote + this.takeQuoted(quote, quote.length > 1) + quote);
    }
  }

  private takeFormatted(quote: string): void {
    while (!this.code.startsWith(quote, this.pos)) {
      const char = this.code[this.pos];
      const next = this.code[this.pos + 1];
      if (char === undefined || (quote.length === 1 && LINE_ENDS.includes(char))) fail('unterminated string');
      if (char === '\\') {
        if (next === 'N') fail('\\N');
        this.pos += next === '{' || next === '}' ? 1 : 2; // a backslash does not escape a brace
      } else if (char === '{' && next !== '{') {
        this.pos++;
        this.takeExpression(quote[0], false);
      } else if (char === '}' && next !== '}') {
        fail('}');
      } else {
        this.pos += char === '{' || char === '}' ? 2 : 1;
      }
    }
    this.pos += quote.length;
  }

  private takeExpression(own: string, inSpec: boolean): void {
    const { tokens, stack } = this;
    this.tokens = [];
    this.stack = [];
    for (;;) {
      const char = this.code[this.pos];
      if (char === undefined || char === own || '#\\\r\n'.includes(char)) fail('f-string expression');
      if (this.stack.length === 0 && (char === '}' || char === ':')) break;
      if (this.take(/[ \t]+/y) === null) this.takeToken(own);
    }
    this.expressions.push(this.tokens);
    this.tokens = tokens;
    this.stack = stack;
    if (this.code[this.pos++] === ':') this.takeFormatSpec(own, inSpec);
  }

  private takeFormatSpec(own: string, inSpec: boolean): void {
    for (;;) {
      const char = this.code[this.pos++];
      if (char === '}') return;
      if (char === undefined || char === own || '\\\r\n'.includes(char)) fail('format specification');
      if (char !== '{') continue;
      if (inSpec) fail('format specification');
      this.takeExpression(own, true);
    }
  }
}

/** Maps each `(` to the token ranges of its arguments. A trailing comma adds no argument. */
function readArguments(tokens: Token[]): Map<number, Token[][]> {
  const result = new Map<number, Token[][]>();
  const stack: { open: number; start: number; args: Token[][] }[] = [];
  tokens.forEach(({ kind, text }, i) => {
    if (kind !== 'op') return;
    const top = stack[stack.length - 1];
    // Only the first tokens and the length matter, so a short copy keeps this linear.
    const argument = () => tokens.slice(top.start, Math.min(i, top.start + 3));
    if (text in CLOSERS) {
      stack.push({ open: i, start: i + 1, args: [] });
    } else if (text === ',' && top) {
      top.args.push(argument());
      top.start = i + 1;
    } else if (')]}'.includes(text)) {
      if (top.start < i) top.args.push(argument());
      result.set(top.open, top.args);
      stack.pop();
    }
  });
  return result;
}

const isKeywordArgument = (arg: Token[]): boolean =>
  arg[0]?.kind === 'name' && textAt(arg, 1) === '=' && textAt(arg, 2) !== '=';

const isPositional = (arg: Token[]): boolean =>
  arg.length > 0 && arg[0].text !== '*' && !isKeywordArgument(arg);

function isReadOnlyOpen(args: Token[][] | undefined): boolean {
  if (!args || args.length === 0 || !isPositional(args[0])) return false;
  const hasMode = args.length > 1 && args[1].length === 1 && PY_READ_MODES.has(args[1][0].text);
  return args.slice(hasMode ? 2 : 1).every((arg) => isKeywordArgument(arg) && PY_OPEN_KEYWORDS.has(arg[0].text));
}

class PythonChecker {
  private readonly args: Map<number, Token[][]>;

  constructor(
    private readonly tokens: Token[],
    private readonly imported: Set<string>,
    private readonly hasPath: boolean,
  ) {
    this.args = readArguments(tokens);
  }

  check(): void {
    for (let i = 0; i < this.tokens.length; i++) {
      const { kind, text } = this.tokens[i];
      if (kind !== 'name') continue;
      const before = textAt(this.tokens, i - 1);
      if (before === '.') this.checkAttribute(i, text);
      else if (text === 'import') i = this.checkImport(i);
      else if (text === 'from' && ['', '\n', ';', ':'].includes(before)) i = this.checkFromImport(i);
      else this.checkName(i, text);
    }
  }

  private checkAttribute(i: number, name: string): void {
    if (PY_ATTRIBUTES.has(name)) return;
    const owner = [5, 4, 3, 2].map((back) => textAt(this.tokens, i - back));
    if (name === 'write' && owner[0] !== '.' && /^sys \. std(?:out|err)$/.test(owner.slice(1).join(' '))) return;
    const args = this.args.get(i + 1);
    const isText = !this.hasPath && owner[3] !== 'os';
    if (name === 'replace' && isText && args?.length === 2 && args.every(isPositional)) return;
    fail(name);
  }

  private checkName(i: number, name: string): void {
    if (PY_BANNED.has(name) || (name.startsWith('_') && !PY_DUNDERS.has(name))) fail(name);
    const next = textAt(this.tokens, i + 1);
    if (name === 'os' && (next !== '.' || this.tokens[i + 2]?.kind !== 'name')) fail(name);
    if (name === 'open' && (next !== '(' || !isReadOnlyOpen(this.args.get(i + 1)))) fail(name);
    if (next === '(' && !PY_KEYWORDS.has(name) && !PY_CALLS.has(name) && !this.imported.has(name)) fail(name);
  }

  private checkStatementEnd(i: number): number {
    const text = textAt(this.tokens, i);
    return ['', '\n', ';'].includes(text) ? i : fail(text);
  }

  /** Reads a dotted module name and returns the index behind it. */
  private checkModule(i: number): number {
    let module = textAt(this.tokens, i);
    for (i++; textAt(this.tokens, i) === '.'; i += 2) module += `.${textAt(this.tokens, i + 1)}`;
    if (!PY_MODULES.has(module)) fail(module);
    return i;
  }

  private checkImport(i: number): number {
    do i = this.checkModule(i + 1);
    while (textAt(this.tokens, i) === ',');
    return this.checkStatementEnd(i);
  }

  private checkFromImport(i: number): number {
    i = this.checkModule(i + 1);
    if (textAt(this.tokens, i) !== 'import') fail('from');
    do {
      const name = textAt(this.tokens, i + 1);
      if (!PY_CALLS.has(name) && !PY_ATTRIBUTES.has(name)) fail(name || 'import');
      this.imported.add(name);
      i += 2;
    } while (textAt(this.tokens, i) === ',');
    return this.checkStatementEnd(i);
  }
}

function checkPython(code: string): void {
  const lexer = new PythonLexer(code);
  const sequences = [lexer.run(), ...lexer.expressions];
  const hasPath = sequences.some((tokens) => tokens.some(({ text }) => PY_PATH_WORDS.has(text)));
  const imported = new Set<string>();
  for (const tokens of sequences) new PythonChecker(tokens, imported, hasPath).check();
}

// ─── JavaScript / TypeScript ───

const JS_WORDS = setOf(`
  constructor Function eval mainModule getBuiltinModule binding dlopen _load Reflect globalThis global module WebAssembly __proto__ getPrototypeOf
  setPrototypeOf getOwnPropertyDescriptor getOwnPropertyDescriptors getOwnPropertyNames setEngine
`);
const JS_WORD_PATTERN = new RegExp(`\\b(?:${[...JS_WORDS].join('|')})\\b`);

// `arguments` holds require in a CommonJS file. `node -e` has every built-in module as a global.
const JS_BANNED = setOf(`
  this arguments root self window Bun Deno async_hooks cluster dgram diagnostics_channel dns domain http http2 https inspector net perf_hooks repl
  sqlite sys tls trace_events v8 vm wasi worker_threads
`);
const JS_MODULES = setOf('path url util os assert crypto fs buffer events querystring string_decoder');

// An expression starts behind these words, so a slash there starts a regex.
const JS_OPERATOR_WORDS = setOf('return typeof instanceof in new delete void throw case do else');
const JS_AMBIGUOUS_WORDS = setOf('of yield await default extends break continue debugger');
const JS_CALL_KEYWORDS = setOf('if for while switch catch function super of yield await return typeof instanceof in new delete void throw case do else');
const JS_CALLS = setOf(`
  String Number Boolean BigInt parseInt parseFloat isNaN isFinite Array Object Date Symbol Map Set require encodeURIComponent decodeURIComponent
  encodeURI decodeURI
`);
const JS_FS = setOf('readFileSync readFile existsSync statSync lstatSync readdirSync realpathSync');
const JS_FS_PROMISES = setOf('readFile stat lstat readdir realpath access');
const JS_PROCESS = setOf('version versions argv env cwd platform arch memoryUsage uptime pid hrtime');
const JS_IMPORT_CLAUSE =
  /^(?:[\w$]+|(?:[\w$]+ , )?(?:\* as [\w$]+|\{(?: [\w$]+(?: as [\w$]+)? ,)*(?: [\w$]+(?: as [\w$]+)?)? \}))$/;

const isAttribute = (tokens: Token[], i: number): boolean => ['.', '?.'].includes(textAt(tokens, i - 1));

/** Tells if token `i` ends a value. `maybe`: only a full parser can tell. */
function endsValue(tokens: Token[], i: number): 'yes' | 'no' | 'maybe' {
  let last = i;
  while (textAt(tokens, last) === '!') last--;
  // Behind a value, `!` is the non-null operator of TypeScript.
  if (last !== i) return endsValue(tokens, last) === 'no' ? 'no' : 'maybe';
  const token = tokens[i];
  if (!token) return 'no';
  if (token.kind === 'name') {
    if (isAttribute(tokens, i)) return 'yes';
    if (JS_OPERATOR_WORDS.has(token.text)) return 'no';
    return JS_AMBIGUOUS_WORDS.has(token.text) ? 'maybe' : 'yes';
  }
  if (token.kind !== 'op') return 'yes';
  if (token.text === ')') {
    const callee = (token.open ?? 0) - 1;
    const isName = tokens[callee]?.kind === 'name';
    return isName && (isAttribute(tokens, callee) || JS_CALLS.has(tokens[callee].text)) ? 'yes' : 'maybe';
  }
  return [']', '}', '++', '--'].includes(token.text) ? 'maybe' : 'no';
}

/** The end of a line and its last quote (or backtick, or comment start), slash and bracket. */
type LineMarks = { end: number; quote: number; slash: number; bracket: number; endsWithSlash: boolean };

class JavaScriptLexer extends Lexer {
  private newline = false;
  private marks: LineMarks | null = null;
  private noRegexBefore = 0;

  override push(kind: Token['kind'], text: string): void {
    this.tokens.push({ kind, text, newline: this.newline });
    this.newline = false;
  }

  protected next(): void {
    if (this.take(/[ \t\v\f]+/y) !== null || this.take(/\/\/[^\n\r\u2028\u2029]*/y) !== null) return;
    if (this.take(/[\r\n]+/y) !== null) {
      this.newline = true;
      return;
    }
    if (this.code.startsWith('/*', this.pos)) return this.skipBlockComment();
    const char = this.code[this.pos];
    if (char === '/') return this.takeSlash();
    if (char === '<') return this.takeLess();
    if (char === '"' || char === "'") return this.takeString(char);
    if (char === '`') {
      this.pos++;
      this.push('template', '`');
      return this.takeTemplateText();
    }
    const name = this.take(/[A-Za-z_$][\w$]*/y);
    if (name !== null) return this.push('name', name);
    const number = this.takeNumber();
    if (number !== null) return this.push('number', number);
    this.takeOperator();
  }

  private takeOperator(): void {
    if (this.code.startsWith('-->', this.pos)) fail('-->'); // an HTML-like comment at the start of a line
    const bracket = this.take(/[()[\]{}]/y);
    if (bracket === null) {
      const operator = this.take(/=>|\+\+|--|\?\.(?!\d)|\.\.\.|[.,;:?+\-*%&|^~!=>]/y);
      return this.push('op', operator ?? fail(this.code[this.pos]));
    }
    this.pushBracket(bracket);
    const { open } = this.tokens[this.tokens.length - 1];
    if (open !== undefined && textAt(this.tokens, open) === '${') this.takeTemplateText();
  }

  private skipBlockComment(): void {
    const end = this.code.indexOf('*/', this.pos + 2);
    if (end < 0) fail('unterminated comment');
    if (/[\n\r\u2028\u2029]/.test(this.code.slice(this.pos, end))) this.newline = true;
    this.pos = end + 2;
  }

  private checkEscapes(text: string): void {
    // Any other escape of a word character, or of a line end, can split or hide a word.
    for (const [escape, char] of text.matchAll(/\\([\s\S])/g)) {
      if (/[\w\n\r\u2028\u2029]/.test(char) && !'nrtbfv'.includes(char)) fail(escape);
    }
  }

  private takeString(quote: string): void {
    this.pos++;
    const text = this.takeQuoted(quote, false);
    this.checkEscapes(text);
    this.push('string', quote + text + quote);
  }

  /** Reads template text to the closing backtick or to the next expression. */
  private takeTemplateText(): void {
    const start = this.pos;
    for (;;) {
      const char = this.code[this.pos];
      if (char === undefined) fail('unterminated template');
      if (char === '`' || this.code.startsWith('${', this.pos)) break;
      this.pos += char === '\\' ? 2 : 1;
    }
    this.checkEscapes(this.code.slice(start, this.pos));
    if (this.take(/`/y) !== null) return this.push('template', '`end');
    this.pos += 2;
    this.pushBracket('${');
  }

  private valueBefore(): 'yes' | 'no' | 'maybe' {
    const value = endsValue(this.tokens, this.tokens.length - 1);
    return value === 'yes' && this.newline ? 'maybe' : value; // a line end can end the statement
  }

  private takeLess(): void {
    // Where an expression can start, `<` starts JSX, and JSX text hides code.
    const value = this.valueBefore();
    if (value === 'no' || this.code.startsWith('<!--', this.pos)) fail('<');
    const operator = this.take(value === 'yes' ? /<<?/y : /<<?(?==?\s*[\d(])/y);
    this.push('op', operator ?? fail('<'));
  }

  private takeSlash(): void {
    const value = this.valueBefore();
    if (value === 'no') return this.takeRegex();
    if (value === 'maybe') {
      const { end, quote, slash, bracket, endsWithSlash } = this.readLineMarks();
      // Without a second slash it is a division. With one, the text can be a regex: it is safe to
      // read it as code only when that hides nothing and leaves the brackets as they are.
      if (quote > this.pos || (slash > this.pos && (bracket > this.pos || endsWithSlash))) fail('/');
      this.noRegexBefore = end;
    }
    this.pos++;
    this.push('op', '/');
  }

  private readLineMarks(): LineMarks {
    if (this.marks && this.marks.end > this.pos) return this.marks;
    const start = this.pos;
    const [text] = this.code.slice(start).split(/[\r\n]/, 1);
    const lastOf = (regex: RegExp) => [...text.matchAll(regex)].reduce((_, match) => start + match.index, -1);
    this.marks = {
      end: start + text.length,
      quote: lastOf(/['"`]|\/(?=[*/])/g),
      slash: lastOf(/\//g),
      bracket: lastOf(/[[\]{}]/g),
      endsWithSlash: text.trimEnd().endsWith('/'),
    };
    return this.marks;
  }

  private takeRegex(): void {
    if (this.pos < this.noRegexBefore) fail('/');
    let inClass = false;
    for (this.pos++; ; this.pos++) {
      const char = this.code[this.pos];
      if (char === undefined || LINE_ENDS.includes(char)) fail('unterminated regex');
      if (char === '/' && !inClass) break;
      if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '\\' && !LINE_ENDS.includes(this.code.charAt(this.pos + 1))) this.pos++;
    }
    this.pos++;
    this.take(/[\w$]*/y);
    this.push('regex', '/regex/');
  }
}

class JavaScriptChecker {
  constructor(private readonly tokens: Token[]) {}

  check(): void {
    for (let i = 0; i < this.tokens.length; i++) {
      const { kind, text } = this.tokens[i];
      if (kind === 'name') i = this.checkName(i, text);
      else if (text === '(') this.checkCall(i);
      else if (text === '[') this.checkIndex(i);
      else if (text === ']') this.checkComputedKey(i);
      else if (text === '`' && (this.isBehindValue(i) || this.at(i - 1) === '>')) fail('tagged template');
    }
  }

  private at(i: number): string {
    return textAt(this.tokens, i);
  }

  private isBehindValue(i: number): boolean {
    return this.at(i - 1) === '?.' || endsValue(this.tokens, i - 1) !== 'no';
  }

  private checkCall(i: number): void {
    const before = this.tokens[i - 1];
    if (before?.kind === 'name') {
      const { text } = before;
      if (!isAttribute(this.tokens, i - 1) && !JS_CALL_KEYWORDS.has(text) && !JS_CALLS.has(text)) fail(text);
    } else if (before?.text === '>' || this.isBehindValue(i)) {
      fail(`${before?.text}(`); // `>` can end the type arguments of a call
    }
  }

  private startsArray(i: number): boolean {
    if (!this.isBehindValue(i)) return true;
    if (this.tokens[i - 1].kind !== 'name' || isAttribute(this.tokens, i - 1)) return false;
    const word = this.at(i - 1);
    // `of` is the keyword only behind a binding. Else it can be a variable.
    if (word === 'of') return !this.tokens[i - 1].newline && endsValue(this.tokens, i - 2) === 'yes';
    return ['const', 'let', 'var'].includes(word);
  }

  private checkIndex(i: number): void {
    if (this.startsArray(i)) return;
    const key = this.tokens[i + 1];
    if (this.at(i + 2) === ']') {
      if (key.kind === 'number') return;
      const text = key.text.slice(1, -1);
      const isPlain = key.kind === 'string' && !text.includes('\\');
      if (isPlain && !JS_WORDS.has(text) && !['require', 'process', 'fs'].includes(text)) return;
    }
    fail(`${this.at(i - 1)}[`);
  }

  private checkComputedKey(i: number): void {
    const open = this.tokens[i].open ?? 0;
    if (this.at(i + 1) === ':' && ['{', ','].includes(this.at(open - 1))) fail('computed key');
  }

  /** Returns the index of the last token that it read. */
  private checkName(i: number, name: string): number {
    if (name === 'require') this.checkRequire(i);
    else if (name === 'fs') this.checkFs(i);
    else if (name === 'process') this.checkProcess(i);
    else if (!isAttribute(this.tokens, i)) {
      if (JS_BANNED.has(name)) fail(name);
      // As a variable, `let` would make a computed member of `let[x]`.
      const isBinding = /^(?:[[{]|(?!(?:in|of|instanceof)$)[A-Za-z_$][\w$]*)$/.test(this.at(i + 1));
      if (name === 'let' && !isBinding) fail(name);
      if (name === 'import') return this.checkImport(i);
      if (name === 'from' && this.tokens[i + 1]?.kind === 'string' && this.readModule(i + 1) === 'fs') fail('fs');
    }
    return i;
  }

  private readModule(i: number): string {
    const text = this.tokens[i]?.kind === 'string' ? this.at(i).slice(1, -1) : fail('import');
    const module = text.replace(/^node:/, '');
    return JS_MODULES.has(module) ? module : fail(text);
  }

  private checkImport(i: number): number {
    const clause: string[] = [];
    for (i++; this.tokens[i] && this.tokens[i].kind !== 'string'; i++) {
      if (['from', ';', '('].includes(this.at(i))) break;
      clause.push(this.at(i));
    }
    const binding = clause.join(' ');
    if (clause.length > 0 && (this.at(i++) !== 'from' || !JS_IMPORT_CLAUSE.test(binding))) fail('import');
    const module = this.readModule(i);
    if (module === 'fs' && !['', 'fs', '* as fs'].includes(binding)) fail('fs');
    const next = this.tokens[i + 1];
    if (next && next.text !== ';' && !next.newline) fail('import');
    return i;
  }

  private checkRequire(i: number): void {
    const isCall = this.at(i + 1) === '(' && this.tokens[i + 2]?.kind === 'string' && this.at(i + 3) === ')';
    if (!isCall || isAttribute(this.tokens, i)) fail('require');
    if (/^['"]\.\.?\/[^\\]*\.json['"]$/.test(this.at(i + 2))) return;
    if (this.readModule(i + 2) !== 'fs' || this.isFsMember(i + 3)) return;
    const next = this.tokens[i + 4];
    const isEnd = !next || next.text === ';' || next.text === ',' || (next.newline && next.kind === 'name');
    if (!isEnd || !this.isFsBinding(i - 2)) fail('fs');
  }

  /** `const fs = require('fs')`, where token `i` is the name `fs`. */
  private isFsBinding(i: number): boolean {
    const words = [-1, 0, 1, 2, 3].map((offset) => this.at(i + offset)).join(' ');
    return words === 'const fs = require (' && /^['"](?:node:)?fs['"]$/.test(this.at(i + 4));
  }

  /** Token `i` is the fs module: tells if a listed member follows. */
  private isFsMember(i: number): boolean {
    if (this.at(i + 1) !== '.') return false;
    if (this.at(i + 2) !== 'promises') return JS_FS.has(this.at(i + 2));
    return this.at(i + 3) === '.' && JS_FS_PROMISES.has(this.at(i + 4));
  }

  private checkFs(i: number): void {
    if (isAttribute(this.tokens, i) || !(this.isFsMember(i) || this.isFsBinding(i))) fail('fs');
  }

  private checkProcess(i: number): void {
    const member = this.at(i + 2);
    const isWrite = /^std(?:out|err)$/.test(member) && this.at(i + 3) === '.' && this.at(i + 4) === 'write';
    const isKnown = this.at(i + 1) === '.' && (JS_PROCESS.has(member) || isWrite);
    if (isAttribute(this.tokens, i) || !isKnown) fail('process');
  }
}

function checkJavaScript(code: string): void {
  const word = JS_WORD_PATTERN.exec(code);
  if (word) fail(word[0]);
  new JavaScriptChecker(new JavaScriptLexer(code).run()).check();
}

// ─── Perl ───

const PERL_WORDS = setOf('print my join uc lc ucfirst lcfirst length sprintf scalar reverse substr abs int');
const PERL_USE =
  /use[ \t\r\n]+(?:strict|warnings|utf8|feature|List::Util)(?:[ \t\r\n]+(?:'[\w:.]*'|"[\w:.]*"|qw\([\w \t\r\n]*\)))?[ \t\r\n]*(?=;|$)/y;
const PERL_SHEBANG = /^#![\w./]*(?:\/env )?perl[\d.]*(?: -w)?[ \t\r]*(?:\n|$)/;

/** In a string and in a regex, a variable stands alone: an index or a block can hold code. */
function checkPerlSigils(text: string, inRegex: boolean): void {
  const variable = /(?:[A-Za-z_]\w*|\d+)(?!\w|\[|\{|->|'|::)/y;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') {
      if (text[i + 1] === 'c') fail('\\c'); // takes the next character, also a backslash
      i++;
    } else if (char === '$' || char === '@') {
      if (inRegex && char === '$' && /^[|)]?$/.test(text.charAt(i + 1))) continue;
      variable.lastIndex = i + 1;
      if (!variable.test(text)) fail(text.slice(i, i + 2));
      i = variable.lastIndex - 1;
    }
  }
}

class PerlChecker extends Lexer {
  private atStatementStart = true;
  private hasSlash = false; // a division stands in this statement
  // What stands before the current character. `maybe`: behind `}`, `++` or `--`.
  private last: 'none' | 'variable' | 'value' | 'maybe' = 'none';

  check(): void {
    if (this.code.startsWith('#!') && !PERL_SHEBANG.test(this.code)) fail('#!'); // perl runs what it names
    if (this.code.startsWith('=')) fail('='); // a line that starts with it starts POD
    this.run();
  }

  protected next(): void {
    if (this.take(/[ \t\r\f]+|\n(?!=)/y) !== null) return;
    if (this.code.startsWith('\n=', this.pos)) fail('=');
    if (this.hasSlash && this.code[this.pos] === '#') fail('#');
    if (this.take(/#[^\n]*/y) !== null) return;
    if (this.atStatementStart && (this.take(PERL_USE) !== null || this.takePrintIf())) return;
    this.atStatementStart = false;
    this.takeCode();
  }

  private takePrintIf(): boolean {
    if (this.take(/print[ \t]+if[ \t]*\//y) === null) return false;
    const regex = this.takeQuoted('/', false);
    if (/\(\?[?p]?\{|\(\*/.test(regex)) fail('code in a regex');
    checkPerlSigils(regex, true);
    if (this.take(/[msixpodualngc]*[ \t\r\n]*(?=;|$)/y) === null) fail('if');
    return true;
  }

  private takeCode(): void {
    const char = this.code[this.pos];
    if (char === '"' || char === "'") return this.takeString(char);
    if (char === '$' || char === '@') return this.takeVariable();
    if (char === '%') return this.takePercent();
    if (char === '/') return this.takeSlash();
    const word = this.take(WORD);
    if (word !== null) {
      if (!PERL_WORDS.has(word) || this.code[this.pos] === "'") fail(word);
      this.last = 'none';
      return;
    }
    if (this.takeNumber() === null) return this.takeOperator();
    this.last = 'value';
  }

  private takeString(quote: string): void {
    if (this.hasSlash) fail('/');
    this.pos++;
    const text = this.takeQuoted(quote, true);
    if (quote === '"') checkPerlSigils(text, false);
    this.last = 'value';
  }

  private takeVariable(): void {
    if (this.take(/[$@](?:[A-Za-z_]\w*|\d+)(?!\w|'|::)/y) === null) fail(this.code.slice(this.pos, this.pos + 2));
    this.last = 'variable';
  }

  private takePercent(): void {
    // Behind a value it is a modulo, and a name directly behind it can be a call.
    const isHash = this.last === 'none';
    if (this.take(isHash ? /%[A-Za-z_]\w*(?!\w|'|::)/y : /%(?=[ \d])/y) === null) fail('%');
    this.last = isHash ? 'variable' : 'none';
  }

  private takeSlash(): void {
    // Where a value can start it is a regex. `print $fh /x/` is one too, without the space.
    if (this.last === 'none' || this.last === 'maybe' || this.hasSlash) fail('/');
    if (this.last === 'variable' && !/[ \t]/.test(this.code.charAt(this.pos + 1))) fail('/');
    this.pos++;
    this.hasSlash = true;
    this.last = 'none';
  }

  private takeOperator(): void {
    // Not here: `&name` and `->name` call, `*{` and `\` reach symbols, `~` can take a regex as text.
    const operator = this.take(/&&(?!&)|\+\+|--|->(?=[[{])|\*(?!\{)|-(?!>)|[()[\]{},.;:?+|^!=>]/y);
    if (operator === null || (operator === '?' && this.last === 'none')) fail(operator ?? this.code[this.pos]);
    if (operator === ')' || operator === ']') this.last = 'value';
    else if (operator === '}' || ((operator === '++' || operator === '--') && this.last !== 'none')) this.last = 'maybe';
    else this.last = 'none';
    if (operator === ';') {
      this.atStatementStart = true;
      this.hasSlash = false;
    }
  }
}
