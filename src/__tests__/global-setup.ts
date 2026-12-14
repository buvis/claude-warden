import { mkdtempSync, rmSync } from 'fs';
import { tmpdir as osTmpdir } from 'os';
import { join } from 'path';

// A prior version swept tmpdir() by diffing a "before" snapshot against the
// post-run listing, to catch audit-temp dirs that private-paths-hook.test.ts
// and copilot.test.ts never remove in their own afterEach hooks. That worked
// only when exactly one test run touched the shared tmpdir() at a time. Two
// concurrent runs (e.g. two reviewer lanes each invoking `pnpm run test`)
// share the real tmpdir(): one run's teardown then sees the other run's
// still-active audit dirs as "new" relative to its own baseline and deletes
// them mid-run, producing the intermittent "expected [] to have length 1"
// audit-file failures (observed 2026-12, failing test varies between runs).
// Giving each run a private TMPDIR removes the shared namespace, so no run
// can observe or delete another run's temp dirs.
export type TmpdirSource = () => string;

const defaultBaseTmpdir: TmpdirSource = osTmpdir;

export default function setup(_ctx?: unknown, baseTmpdir: TmpdirSource = defaultBaseTmpdir): () => void {
  let privateRoot: string;
  try {
    privateRoot = mkdtempSync(join(baseTmpdir(), 'warden-test-run-'));
  } catch (err) {
    console.warn(
      `[global-setup] private TMPDIR creation failed, leaving tmpdir() shared: ${err instanceof Error ? err.message : String(err)}`,
    );
    return function teardown(): void {
      // no-op: nothing was created, nothing to isolate or remove
    };
  }

  process.env.TMPDIR = privateRoot;
  process.env.TMP = privateRoot;
  process.env.TEMP = privateRoot;

  return function teardown(): void {
    try {
      rmSync(privateRoot, { recursive: true, force: true });
    } catch {
      // best-effort, mirrors setup.ts's own exit-handler cleanup style
    }
  };
}
