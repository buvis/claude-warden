// Shared parts of the lexers in script-names.ts and script-names-perl.ts.

export const setOf = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

export class UnknownName extends Error {}

export function fail(name: string): never {
  throw new UnknownName(name);
}

export interface Token {
  kind: 'name' | 'number' | 'string' | 'template' | 'regex' | 'op' | 'newline';
  text: string; // strings keep their quotes, so no string equals a name or an operator
  open?: number; // closing bracket: index of its opening bracket
  newline?: boolean; // JavaScript: a line end stands before the token
}

const NUMBER = /0[xXoObB][\da-fA-F_]+n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJn]?/y;
export const WORD = /[A-Za-z_]\w*/y;
export const LINE_ENDS = '\n\r\u2028\u2029';
export const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '${': '}' };

export const textAt = (tokens: Token[], i: number): string => tokens[i]?.text ?? '';

export abstract class Lexer {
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
