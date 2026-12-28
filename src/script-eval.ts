import { statSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import type { ParsedCommand, WardenConfig, CommandEvalDetail } from './types';
import { scanScriptCode, readScriptFile, MAX_SCAN_LENGTH, type Language } from './script-scanner';
import { readInterpreterArgs, type Interpreter } from './script-args';
import { collectMergedRule, rulesAreStricter } from './evaluator';
import { startDirs, type ScriptDirs } from './script-dirs';

/** Characters scanned per top-level `evaluate` call; keeps many scripts in one command under the hook timeout. */
export const MAX_TOTAL_SCAN_LENGTH = 262144;

let scannedLength = 0;

export function resetScanBudget(): void {
  scannedLength = 0;
}

/** Scan `code` unless the scripts of this `evaluate` call exceed the total limit. */
function scanWithinBudget(code: string, language: Language): ReturnType<typeof scanScriptCode> {
  // The scanner refuses longer texts without scanning them, so they cost nothing.
  if (code.length <= MAX_SCAN_LENGTH) {
    scannedLength += code.length;
    if (scannedLength > MAX_TOTAL_SCAN_LENGTH) {
      return { verdict: 'unknown', reason: 'too much script text to scan' };
    }
  }
  return scanScriptCode(code, language);
}

/**
 * Check if user rules explicitly deny this command. Returns true only if a rule
 * sets `default: 'deny'`, meaning the script evaluator should NOT override with allow.
 * A rule with `default: 'ask'` (the built-in baseline) is fine - the script scanner
 * is providing additional info to upgrade ask → allow. Only explicit deny is a hard block.
 * Respects safety invariant: auto-allow never downgrades a user's explicit deny.
 */
function userRulesWouldRestrict(cmd: ParsedCommand, config: WardenConfig): boolean {
  const rule = collectMergedRule(cmd, config);
  return !!rule && rule.default === 'deny';
}

/** Wrap a scan reason with the inline educational nudge for `-c`/`-e`-style invocations. */
function withInlineNudge(reason: string, inline?: { lang: string; ext: string }): string {
  return inline
    ? `Inline ${inline.lang} is hard to audit. For JSON, prefer \`jq\`. For reuse, save to scripts/*.${inline.ext} and run it. (${reason})`
    : reason;
}

/**
 * Map scanScriptCode result to a CommandEvalDetail, or null if user rules should take precedence.
 *
 * Pass `inline` for `-c`/`-e`-style invocations: the reason is wrapped with an
 * educational nudge ("For JSON, prefer jq. For reuse, save to scripts/*.{ext} ...") so
 * Claude has a fresh prompt to pick the right tool, even after SessionStart guidance has
 * been compacted out of context.
 */
function mapScanResult(
  cmd: ParsedCommand,
  scanResult: ReturnType<typeof scanScriptCode>,
  matchedRule: string,
  config: WardenConfig,
  inline?: { lang: string; ext: string },
): CommandEvalDetail | null {
  if (scanResult.verdict === 'dangerous') {
    const reason = withInlineNudge(`dangerous: ${scanResult.reason}`, inline);
    return { command: cmd.command, args: cmd.args, decision: 'ask', reason, matchedRule };
  }
  if (scanResult.verdict === 'cautious') {
    const reason = withInlineNudge(scanResult.reason, inline);
    return { command: cmd.command, args: cmd.args, decision: 'ask', reason, matchedRule };
  }
  if (scanResult.verdict === 'unknown') {
    // No positive safe-shape and no danger pattern: ask. Allow now requires a `safe`
    // verdict, so absence of evidence is no longer a silent allow. A user `default: deny`
    // is stricter than ask, so defer to it (preserves "user deny still wins").
    if (userRulesWouldRestrict(cmd, config)) return null;
    const reason = withInlineNudge(scanResult.reason, inline);
    return { command: cmd.command, args: cmd.args, decision: 'ask', reason, matchedRule };
  }
  // safe: allow path (respects user deny rules)
  if (userRulesWouldRestrict(cmd, config)) return null;
  return { command: cmd.command, args: cmd.args, decision: 'allow', reason: 'script content is safe', matchedRule };
}

function ask(cmd: ParsedCommand, reason: string, rule: string): CommandEvalDetail {
  return { command: cmd.command, args: cmd.args, decision: 'ask', reason, matchedRule: rule };
}

/** Ask, or null when the rules decide more strictly on their own. */
function askUnlessStricter(cmd: ParsedCommand, reason: string, rule: string, config: WardenConfig): CommandEvalDetail | null {
  return rulesAreStricter(cmd, config) ? null : ask(cmd, reason, rule);
}

/** Allow, or null when a user `default: deny` rule should win. */
function allowUnlessDenied(cmd: ParsedCommand, reason: string, rule: string, config: WardenConfig): CommandEvalDetail | null {
  if (userRulesWouldRestrict(cmd, config)) return null;
  return { command: cmd.command, args: cmd.args, decision: 'allow', reason, matchedRule: rule };
}

function isMissing(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** The directories to read `file` from, or null when one of them is unknown. */
function readDirs(file: string, dirs: ScriptDirs): string[] | null {
  if (isAbsolute(file)) return ['/'];
  const known = (list: (string | null)[]) => list.filter((d): d is string => d !== null);
  const must = known(dirs.must);
  const may = known(dirs.may);
  if (must.length < dirs.must.length || may.length < dirs.may.length) return null;
  // The text form and the system form of a `..` path can name different files.
  return [...must, ...may.filter(dir => !isMissing(resolve(dir, file)) || !isMissing(`${dir}/${file}`))];
}

/** Read and scan every script file, in every directory. The first one that is unreadable or not safe decides. */
function scanScriptFiles(
  cmd: ParsedCommand,
  files: string[],
  language: Language,
  rule: string,
  config: WardenConfig,
  dirs: ScriptDirs,
): CommandEvalDetail | null {
  for (const file of files) {
    const from = readDirs(file, dirs);
    if (!from) return askUnlessStricter(cmd, 'script directory is unknown', rule, config);
    for (const dir of from) {
      const fileResult = readScriptFile(file, dir);
      if ('error' in fileResult) return askUnlessStricter(cmd, fileResult.error, rule, config);
      const scan = scanWithinBudget(fileResult.content, language);
      if (scan.verdict !== 'safe') return mapScanResult(cmd, scan, rule, config);
    }
  }
  return allowUnlessDenied(cmd, 'script content is safe', rule, config);
}

/**
 * Returns null when a user `default: deny` rule should win (mapScanResult defers),
 * so the dispatch falls through to command rules.
 */
function evalHeredocScan(
  cmd: ParsedCommand,
  language: Language,
  rule: string,
  config: WardenConfig,
): CommandEvalDetail | null {
  const hd = cmd.heredoc!;
  // A user `default: deny` rule is stricter than both the expansion-guard ask
  // and any scan verdict, so check it first. mapScanResult only defers to a
  // user deny on its `safe`/`unknown` branches (`dangerous`/`cautious` return
  // `ask` directly); hoisting the check here keeps user deny winning even when
  // the expansion guard below would otherwise `ask` an unquoted `$`/backtick
  // body — without it, that guard `ask` would silently downgrade the deny.
  if (userRulesWouldRestrict(cmd, config)) return null;
  // Expansion guard: an unquoted delimiter lets the shell rewrite the body
  // before the interpreter sees it, so the scanned text is not the executed
  // text — never certify it.
  if (!hd.quotedDelimiter && /[$`]/.test(hd.content)) {
    return {
      command: cmd.command,
      args: cmd.args,
      decision: 'ask',
      reason: 'heredoc body subject to shell expansion',
      matchedRule: rule,
    };
  }
  return mapScanResult(cmd, scanWithinBudget(hd.content, language), rule, config);
}

const SAFE_PYTHON_MODULES = new Set([
  'pytest', 'unittest', 'venv', 'pip', 'json.tool', 'compileall',
  'py_compile', 'black', 'ruff',
  'mypy', 'isort', 'ensurepip', 'zipfile', 'site',
  'dis', 'ast', 'tokenize', 'sysconfig',
]);

interface ScriptInterpreter {
  name: Interpreter;
  language: Language;
  scriptFile: RegExp;
  /** How the missing-code reason names the inline code flag. */
  codeFlag: string;
  inline: { lang: string; ext: string };
}

const PYTHON: ScriptInterpreter = {
  name: 'python', language: 'python', scriptFile: /\.py$/, codeFlag: '-c', inline: { lang: 'Python', ext: 'py' },
};
const NODE: ScriptInterpreter = {
  name: 'node', language: 'typescript', scriptFile: /\.(js|mjs|cjs|ts|mts|cts|tsx|jsx)$/, codeFlag: 'eval flag',
  inline: { lang: 'JavaScript', ext: 'js' },
};
const SCRIPT_INTERPRETERS = new Map<string, ScriptInterpreter>([
  ['python', PYTHON],
  ['python3', PYTHON],
  ['node', NODE],
  ['tsx', NODE],
  ['ts-node', NODE],
  ['perl', { name: 'perl', language: 'perl', scriptFile: /\.(pl|pm)$/, codeFlag: '-e', inline: { lang: 'Perl', ext: 'pl' } }],
  ['ruby', { name: 'ruby', language: 'ruby', scriptFile: /\.rb$/, codeFlag: 'eval flag', inline: { lang: 'Ruby', ext: 'rb' } }],
  ['php', { name: 'php', language: 'php', scriptFile: /\.php$/, codeFlag: '-r', inline: { lang: 'PHP', ext: 'php' } }],
]);

/** Interpreter words read per command; more count as open, so the cost stays linear. */
const MAX_INTERPRETER_WORDS = 8;

/** Tells if input words can change what the interpreter at `words[at]` runs. */
function canInputChange(name: Interpreter, words: string[], at: number, hasReplacement: boolean): boolean {
  const parsed = readInterpreterArgs(name, words.slice(at + 1));
  // Perl opens appended operands, and `id |` runs a command.
  if (name === 'perl' || parsed.kind === 'info' || parsed.kind === 'missing') return true;
  if (parsed.kind !== 'run') return false;
  // Appended words are flags behind `-e` and script files behind `--test`.
  if (name !== 'python' && (parsed.texts.length > 0 || parsed.testMode)) return true;
  const script = parsed.texts[0] ?? parsed.module ?? parsed.files[0];
  if (!hasReplacement || script === undefined) return false;
  // A replaced word behind the script is only an argument.
  const end = words.map(word => word.endsWith(script)).lastIndexOf(true) + 1;
  return words.slice(0, end).some(word => word.includes('{}'));
}

/** Tells if the words that xargs appends or replaces can change what an interpreter in `words` runs. */
export function hasOpenScript(words: string[], hasReplacement: boolean): boolean {
  let read = 0;
  // Every index counts: a wrapper flag value can be an interpreter name too.
  for (let at = 0; at < words.length; at++) {
    const interpreter = SCRIPT_INTERPRETERS.get(words[at].slice(words[at].lastIndexOf('/') + 1));
    if (!interpreter) continue;
    if (++read > MAX_INTERPRETER_WORDS) return true;
    if (canInputChange(interpreter.name, words, at, hasReplacement)) return true;
  }
  return false;
}

/**
 * Judge a script interpreter command (python/python3, node/tsx/ts-node, perl, ruby,
 * php). Returns null when the command is not a script interpreter or it defers to
 * normal rules.
 */
export function tryScriptEval(cmd: ParsedCommand, config: WardenConfig, cwd?: string, dirs: ScriptDirs = startDirs(cwd)): CommandEvalDetail | null {
  const interpreter = SCRIPT_INTERPRETERS.get(cmd.command);
  if (!interpreter) return null;
  const { name, language, scriptFile, codeFlag, inline } = interpreter;
  const rule = `${name}:script`;
  const parsed = readInterpreterArgs(name, cmd.args);

  switch (parsed.kind) {
    case 'info': return allowUnlessDenied(cmd, 'version/help flag', rule, config);
    case 'unknownFlag': return askUnlessStricter(cmd, `unknown interpreter flag ${parsed.flag}`, rule, config);
    case 'inPlace':
      return askUnlessStricter(cmd, 'Perl `-i` does in-place file edits. Save the script to scripts/*.pl and run it.', rule, config);
    case 'missing':
      return ask(cmd, parsed.flag === '-m' ? 'missing module after -m' : `missing code after ${codeFlag}`, rule);
    case 'badOperand': return askUnlessStricter(cmd, `operand can run a command: ${parsed.operand}`, rule, config);
    case 'testWithoutFile': return askUnlessStricter(cmd, 'node --test without a file', rule, config);
  }

  const { texts, files, module, testMode } = parsed;
  if (texts.length > 0) {
    const scans = texts.map(text => scanWithinBudget(text, language));
    return mapScanResult(cmd, scans.find(scan => scan.verdict !== 'safe') ?? scans[0], rule, config, inline);
  }
  if (module !== undefined) {
    return SAFE_PYTHON_MODULES.has(module)
      ? allowUnlessDenied(cmd, `safe module: ${module}`, rule, config)
      : askUnlessStricter(cmd, `unknown module: ${module}`, rule, config);
  }
  if (files.length > 0) {
    const unscannable = files.find(file => !scriptFile.test(file));
    if (unscannable === undefined) return scanScriptFiles(cmd, files, language, rule, config, dirs);
    return testMode ? askUnlessStricter(cmd, `cannot scan test file: ${unscannable}`, rule, config) : null;
  }
  if (cmd.args.length > 0) return null;
  return cmd.heredoc ? evalHeredocScan(cmd, language, rule, config) : ask(cmd, 'opens interactive REPL', rule);
}
