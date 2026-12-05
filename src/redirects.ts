import type { Redirect } from 'unbash';

// Redirect-target extraction, split out of parser.ts to keep that file under
// the 800-line limit. Two shapes are covered: a `Redirect[]` unbash attached
// to a command, and a raw source slice for a statement unbash reduced to no
// command at all (a bare `> f`).

const WRITE_REDIRECT_OPERATORS = new Set<string>(['>', '>>', '>|', '&>', '&>>', '<>', '>&']);

// Extract redirect targets from a source slice unbash reduced to no command
// (a bare `> f`). Only reached for a statement that yielded zero commands, so
// the slice is the redirect list itself; an fd-duplication target (`>&1`, `>&-`)
// is not a file and is skipped.
const BARE_REDIRECT_RE = /(?:\d+|&)?(?:>>|>\||&>>|&>|<>|>&|>)\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g;
export function bareRedirectTargets(slice: string): string[] {
  const targets: string[] = [];
  for (const m of slice.matchAll(BARE_REDIRECT_RE)) {
    const raw = m[1].replace(/^["']|["']$/g, '');
    if (raw && !/^(\d+|-)$/.test(raw)) targets.push(raw);
  }
  return targets;
}

// Extract redirect targets from a source slice unbash reduced to no command
// (a bare `< f`). Mirrors BARE_REDIRECT_RE/bareRedirectTargets above, for the
// read-side operators; a herestring (`<<<`) is a string value, not a path,
// and is excluded by requiring no adjacent `<`.
const BARE_READ_REDIRECT_RE = /(?:\d+)?(?<!<)(?:<>|<&|<)(?!<)\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g;
export function bareReadRedirectTargets(slice: string): string[] {
  const targets: string[] = [];
  for (const m of slice.matchAll(BARE_READ_REDIRECT_RE)) {
    const raw = m[1].replace(/^["']|["']$/g, '');
    if (raw && !/^(\d+|-)$/.test(raw)) targets.push(raw);
  }
  return targets;
}

/** Files a redirect list writes to; fd duplications (`2>&1`, `>&-`) are not files. */
export function writeRedirectTargets(redirects: Redirect[]): string[] {
  const targets: string[] = [];
  for (const r of redirects) {
    if (!WRITE_REDIRECT_OPERATORS.has(r.operator) || !r.target) continue;
    const value = r.target.value;
    if (r.operator === '>&' && /^(\d+|-)$/.test(value)) continue;
    targets.push(value);
  }
  return targets;
}

const READ_REDIRECT_OPERATORS = new Set<string>(['<', '<>']);

/** Files a redirect list reads from; heredocs, herestrings and fd duplications (`<&3`) are not files. */
export function readRedirectTargets(redirects: Redirect[]): string[] {
  const targets: string[] = [];
  for (const r of redirects) {
    if (!READ_REDIRECT_OPERATORS.has(r.operator) || !r.target) continue;
    targets.push(r.target.value);
  }
  return targets;
}
