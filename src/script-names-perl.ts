// The Perl part of script-names.ts.

import { fail, Lexer, setOf, WORD } from './script-lexer';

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
  private isBehindIndex = false; // `]` or `}` is the last token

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
    // Perl reads an arrow between the brackets: `$x[0][0]` is `$x[0]->[0]`.
    if (this.isBehindIndex && '[{('.includes(char)) fail(char);
    this.isBehindIndex = false;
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
    // `ARGV` holds the files that perl opens, and opening `id |` runs it.
    if (this.take(/[$@](?!ARGV\b)(?:[A-Za-z_]\w*|\d+)(?!\w|'|::)/y) === null) fail(this.code.slice(this.pos, this.pos + 2));
    this.last = 'variable';
  }

  private takePercent(): void {
    // Behind a value it is a modulo, and a name directly behind it can be a call.
    const isHash = this.last === 'none';
    if (this.take(isHash ? /%(?!ARGV\b)[A-Za-z_]\w*(?!\w|'|::)/y : /%(?=[ \d])/y) === null) fail('%');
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
    // Not here: `&name` calls, `->` calls or uses text as a name, `*{` and `\` reach symbols, `~` can take a regex as text.
    const operator = this.take(/&&(?!&)|\+\+|--|\*\*?(?!\{)|-(?!>)|[()[\]{},.;:?+|^!=>]/y);
    if (operator === null || (operator === '?' && this.last === 'none')) fail(operator ?? this.code[this.pos]);
    // Where a value can start, `*$x` is a typeglob.
    if (operator.startsWith('*') && (this.last === 'none' || this.last === 'maybe')) fail(operator);
    // `print $x *name` prints the typeglob `*name` to the filehandle `$x`.
    if (operator.startsWith('*') && this.last === 'variable') {
      const before = this.code.charAt(this.pos - operator.length - 1);
      const after = this.code.charAt(this.pos);
      if (!/[\s\d(=-]/.test(after) && !(after === '$' && /\S/.test(before))) fail(operator);
    }
    this.isBehindIndex = operator === ']' || operator === '}';
    if (operator === ')' || operator === ']') this.last = 'value';
    else if (operator === '}' || ((operator === '++' || operator === '--') && this.last !== 'none')) this.last = 'maybe';
    else this.last = 'none';
    if (operator === ';') {
      this.atStatementStart = true;
      this.hasSlash = false;
    }
  }
}

export function checkPerl(code: string): void {
  new PerlChecker(code).check();
}
