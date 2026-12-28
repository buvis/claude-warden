import { ANY_VALUE, isHarmlessNodeOptions, NODE_OPTIONS_VALUE, NODE_SWITCHES, NODE_VALUE_FLAGS } from './script-args';

/**
 * Dangerous environment variable names that trigger arbitrary code execution.
 * NODE_OPTIONS is not here: only some of its values load code.
 */
export const DANGEROUS_EXEC_ENV: ReadonlySet<string> = new Set([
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
]);

/**
 * If `token` is `NAME=value` or `NAME+=value` where `NAME` is a dangerous env var, return `NAME`.
 * NODE_OPTIONS is dangerous unless every flag in its value is known to be harmless.
 * Splits on the first `=` only; returns `null` otherwise.
 */
export function matchesDangerousEnv(token: string): string | null {
  const idx = token.indexOf('=');
  if (idx === -1) return null;
  const appends = token[idx - 1] === '+';
  const name = token.slice(0, appends ? idx - 1 : idx);
  if (name === 'NODE_OPTIONS') {
    // Appended text joins a value that is not known here.
    if (appends) return name;
    const value = token.slice(idx + 1).replace(/^(["'])(.*)\1$/s, '$2');
    return isHarmlessNodeOptions(value) ? null : name;
  }
  return DANGEROUS_EXEC_ENV.has(name) ? name : null;
}

// The regex form of isHarmlessNodeOptions. slice(1, -1) drops the ^ and $ of a value regex.
const NODE_OPTIONS_WORD = `(?:${[
  ...NODE_SWITCHES,
  ...[...NODE_VALUE_FLAGS].map(([flag, allowed]) => {
    const value = allowed === ANY_VALUE ? NODE_OPTIONS_VALUE : allowed;
    return `${flag}(?:=| (?!-))${value.source.slice(1, -1)}`;
  }),
].join('|')})`;
const NODE_OPTIONS_WORDS = `${NODE_OPTIONS_WORD}(?: ${NODE_OPTIONS_WORD})*`;
const HARMLESS_NODE_OPTIONS = `(?:${NODE_OPTIONS_WORDS}|"${NODE_OPTIONS_WORDS}"|'${NODE_OPTIONS_WORDS}')$`;

/**
 * Regex source that matches a dangerous env-var assignment at the start of a string.
 * Built from `DANGEROUS_EXEC_ENV` and the node flag lists so it agrees with `matchesDangerousEnv`.
 */
export const DANGEROUS_EXEC_ENV_PATTERN: string =
  `^(?:(?:${[...DANGEROUS_EXEC_ENV].join('|')})\\+?=|NODE_OPTIONS(?:\\+=|=(?!${HARMLESS_NODE_OPTIONS})))`;
