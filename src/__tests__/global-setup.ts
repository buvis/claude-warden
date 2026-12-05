import { readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// warden-pp-audit- (private-paths-hook.test.ts) and warden-pp-copilot-audit-
// (copilot.test.ts) create a throwaway dir to hold an audit.jsonl file but
// never remove it in their afterEach hooks, so they leak into tmpdir() on
// every run. warden-test-home- is setup.ts's own sandbox HOME, already
// cleaned per-worker via its own `process.on('exit', ...)` handler, but is
// swept here too as a second line of defense for any run that skips that
// handler (e.g. a hard kill).
const PREFIXES = ['warden-test-home-', 'warden-pp-audit-', 'warden-pp-copilot-audit-'];

function matchingEntries(): string[] {
  let entries: string[];
  try {
    entries = readdirSync(tmpdir());
  } catch {
    return [];
  }
  return entries.filter(name => PREFIXES.some(p => name.startsWith(p)));
}

export default function setup(): () => void {
  const before = new Set(matchingEntries());
  return function teardown(): void {
    for (const name of matchingEntries()) {
      if (before.has(name)) continue; // existed before this run: leave it
      try {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      } catch {
        // best-effort, mirrors setup.ts's own exit-handler cleanup style
      }
    }
  };
}
