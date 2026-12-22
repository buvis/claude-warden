// Operand walk for the PATTERN [path...] search tools (rg, fd, grep): finds the
// explicit search roots, so the private-path gate knows whether the implicit
// cwd is scanned.

export interface SearchOperands {
  /** Explicit search roots, relative to `base` when it is set. */
  roots: string[];
  /** The directory fd changes to first (`-C`), itself a search root. */
  base?: string;
  /**
   * False when the line could not be read with confidence (a flag of unknown
   * arity, or `rg --files` mixed with a search mode). A "root" may then really
   * be the pattern, so the caller must still check the cwd.
   */
  certain: boolean;
}

interface SearchGrammar {
  /** Flags that take a value: attached, after `=`, or as the next word. */
  value: ReadonlySet<string>;
  /** Flags that never consume the next word (an optional value needs `=`). */
  bare: ReadonlySet<string>;
  /** Value flags that supply the pattern, so no positional is the pattern. */
  pattern: ReadonlySet<string>;
  /** Value flags whose value is itself a search root. */
  root: ReadonlySet<string>;
  /** Value flags that change the directory the search starts from. */
  base: ReadonlySet<string>;
  /** Bare flags that cancel an earlier `--files`, so a pattern is expected again. */
  searchMode: ReadonlySet<string>;
  /** Flags after which every word belongs to another command. */
  exec: ReadonlySet<string>;
}

/** `shorts` is one character per short flag; `longs` is space-separated, without dashes. */
function flags(shorts: string, longs: string): string[] {
  return [
    ...[...shorts].map(c => `-${c}`),
    ...longs.split(/\s+/).filter(Boolean).map(l => `--${l}`),
  ];
}

const NONE: ReadonlySet<string> = new Set();
const RG_GREP_PATTERN = new Set(flags('ef', 'regexp file'));

// Every `--no-*` flag of these tools is bare, so those are not listed.
const GRAMMARS: Record<'rg' | 'fd' | 'grep', SearchGrammar> = {
  rg: {
    // `--in`/`--in0` are left out on purpose: they read search paths from a
    // file the gate cannot see, so they must stay uncertain.
    value: new Set(flags('efABCEGMmdjgtTr', `
      regexp file after-context before-context color colors context
      context-separator dfa-size-limit encoding engine field-context-separator
      field-match-separator generate glob glob-not hostname-bin
      hyperlink-format iglob ignore-file max-bytes max-columns max-count
      max-depth maxdepth max-filesize path-separator pre pre-glob
      regex-size-limit replace sort sortr threads type type-add type-clear
      type-not`)),
    bare: new Set(flags('abcFhHiIlLnNopPqsSuUvVwxz0.', `
      auto-hybrid-regex binary block-buffered byte-offset case-sensitive column
      count count-matches crlf debug files files-with-matches
      files-without-match fixed-strings follow glob-case-insensitive heading
      help hidden ignore ignore-case ignore-dot ignore-exclude
      ignore-file-case-insensitive ignore-files ignore-global ignore-messages
      ignore-parent ignore-vcs include-zero invert-match json line-buffered
      line-number line-regexp max-columns-preview messages mmap multiline
      multiline-dotall null null-data one-file-system only-matching passthrough
      passthru pcre2 pcre2-unicode pcre2-version pretty quiet require-git
      search-zip smart-case sort-files stats stop-on-nonmatch text trace trim
      type-list unicode unrestricted version vimgrep with-filename
      word-regexp`)),
    pattern: RG_GREP_PATTERN,
    root: NONE,
    base: NONE,
    searchMode: new Set(flags('cl', `
      count count-matches files-with-matches files-without-match json`)),
    exec: NONE,
  },
  fd: {
    value: new Set(flags('CEScdejot', `
      and base-directory batch-size change-newer-than change-older-than
      changed-after changed-before changed-within color exact-depth exclude
      extension format ignore-contain ignore-file max-depth max-results
      min-depth newer older owner path-separator search-path size threads
      type`)),
    bare: new Set(flags('01FHILVaghilpqsu', `
      absolute-path case-sensitive exact fixed-strings follow full-path glob
      has-results help hidden hyperlink ignore ignore-case ignore-parent
      ignore-vcs list-details one-file-system print0 prune quiet regex
      relative-path require-git show-errors strip-cwd-prefix unrestricted
      version`)),
    pattern: NONE,
    root: new Set(['--search-path']),
    base: new Set(flags('C', 'base-directory')),
    searchMode: NONE,
    exec: new Set(flags('xX', 'exec exec-batch')),
  },
  grep: {
    // `--context` is left out on purpose: BSD grep may treat its value as
    // optional, so only `--context=N` has a known arity.
    value: new Set(flags('efmABCdD', `
      regexp file max-count after-context before-context binary-files devices
      directories exclude exclude-dir exclude-from group-separator include
      include-dir label`)),
    bare: new Set(flags('abcEFGhHiIJlLMnoOpPqrRsSTuUvVwxyzZ0123456789', `
      basic-regexp binary byte-offset color colour count decompress
      dereference-recursive extended-regexp files-with-matches
      files-without-match fixed-strings help ignore-case initial-tab
      invert-match line-buffered line-number line-regexp mmap null null-data
      only-matching perl-regexp quiet recursive silent text version
      with-filename word-regexp`)),
    pattern: RG_GREP_PATTERN,
    root: NONE,
    base: NONE,
    searchMode: NONE,
    exec: NONE,
  },
};

interface FlagToken {
  consumed: 1 | 2;
  patternSupplied?: boolean;
  root?: string;
  base?: string;
  searchMode?: boolean;
  exec?: boolean;
  unknown?: boolean;
}

/** `attached` is the value glued to the flag, or undefined when it is the next word. */
function takeValue(g: SearchGrammar, flag: string, attached: string | undefined, next: string | undefined): FlagToken {
  const value = attached ?? next;
  return {
    consumed: attached === undefined ? 2 : 1,
    patternSupplied: g.pattern.has(flag),
    root: g.root.has(flag) ? value : undefined,
    base: g.base.has(flag) ? value : undefined,
  };
}

function readFlagToken(g: SearchGrammar, token: string, next: string | undefined): FlagToken {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    if (g.exec.has(flag)) return { consumed: 1, exec: true };
    if (g.value.has(flag)) return takeValue(g, flag, eq === -1 ? undefined : token.slice(eq + 1), next);
    // With `=` even an unknown flag cannot consume the next word.
    const unknown = eq === -1 && !g.bare.has(flag) && !flag.startsWith('--no-');
    return { consumed: 1, unknown, searchMode: g.searchMode.has(flag) };
  }
  // Short cluster: bare flags up to the first value flag, which takes the rest
  // of the token or, when it is last, the next word.
  let searchMode = false;
  for (let i = 1; i < token.length; i++) {
    const flag = `-${token[i]}`;
    if (g.exec.has(flag)) return { consumed: 1, exec: true };
    if (g.value.has(flag)) {
      const rest = token.slice(i + 1).replace(/^=/, '');
      return { ...takeValue(g, flag, i + 1 < token.length ? rest : undefined, next), searchMode };
    }
    if (!g.bare.has(flag)) return { consumed: 1, unknown: true };
    if (g.searchMode.has(flag)) searchMode = true;
  }
  return { consumed: 1, searchMode };
}

export function parseSearchOperands(name: 'rg' | 'fd' | 'grep', args: string[]): SearchOperands {
  const g = GRAMMARS[name];
  const roots: string[] = [];
  const positionals: string[] = [];
  let base: string | undefined;
  let certain = true;
  let patternSupplied = false;
  let listsFiles = false;
  let searchMode = false;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('-')) {
      positionals.push(a);
      i += 1;
      continue;
    }
    const taken = readFlagToken(g, a, args[i + 1]);
    if (taken.exec) break;
    if (taken.unknown) certain = false;
    if (taken.patternSupplied) patternSupplied = true;
    if (taken.searchMode) searchMode = true;
    if (name === 'rg' && a === '--files') listsFiles = true;
    if (taken.root !== undefined) roots.push(taken.root);
    if (taken.base !== undefined) base = taken.base;
    i += taken.consumed;
  }
  // `rg --files` has no pattern positional, unless a search mode flag overrides
  // it. Which one wins depends on their order, so do not guess.
  if (listsFiles && searchMode) certain = false;
  roots.push(...(patternSupplied || listsFiles ? positionals : positionals.slice(1)));
  return { roots, base, certain };
}
