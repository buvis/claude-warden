import { readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// warden-pp-audit- (private-paths-hook.test.ts) and warden-pp-copilot-audit-
// (copilot.test.ts) create a throwaway dir to hold an audit.jsonl file but
// never remove it in their afterEach hooks, so they leak into tmpdir() on
// every run. warden-test-home- is setup.ts's own sandbox HOME, already
// cleaned per-worker via its own `process.on('exit', ...)` handler, but is
// swept here too as a second line of defense for any run that skips that
// handler (e.g. a hard kill). warden-pp-throw- (throwIn() in
// private-paths-hook.test.ts) holds a throw-simulation preload and
// warden-pp-bare-home- (two tests in private-paths-hook.test.ts) is a bare HOME
// fixture; neither is ever removed by its test.
const PREFIXES = [
  'warden-test-home-',
  'warden-pp-audit-',
  'warden-pp-copilot-audit-',
  'warden-pp-throw-',
  'warden-pp-bare-home-',
];

// Throws when the listing fails: "could not list" must never read as "empty".
export type Lister = () => string[];

const defaultLister: Lister = () => readdirSync(tmpdir());

function matching(entries: string[]): string[] {
  return entries.filter(name => PREFIXES.some(p => name.startsWith(p)));
}

// vitest calls the default export with a GlobalSetupContext object, so only a
// function argument counts as an injected lister.
export default function setup(arg?: unknown): () => void {
  const list: Lister = typeof arg === 'function' ? (arg as Lister) : defaultLister;
  let before: Set<string> | null;
  try {
    before = new Set(matching(list()));
  } catch (err) {
    console.warn(`[global-setup] temp-dir sweep disabled: baseline listing failed: ${err instanceof Error ? err.message : String(err)}`);
    before = null; // no baseline: every entry would look new, so sweep nothing
  }
  return function teardown(): void {
    if (before === null) return;
    let entries: string[];
    try {
      entries = matching(list());
    } catch {
      return;
    }
    for (const name of entries) {
      if (before.has(name)) continue; // existed before this run: leave it
      try {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      } catch {
        // best-effort, mirrors setup.ts's own exit-handler cleanup style
      }
    }
  };
}
