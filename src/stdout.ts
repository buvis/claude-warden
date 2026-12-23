import { writeSync } from 'fs';

const MAX_WAIT_MS = 5000; // the host timeout is 5 s

// writeSync: process.stdout on a macOS pipe is async and process.exit() would
// drop whatever the pipe buffer (64 KB) did not take.
export function writeStdout(text: string): void {
  const buffer = Buffer.from(text);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + MAX_WAIT_MS;
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(1, buffer, offset, buffer.length - offset);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
      // Pipe is full: wait for the reader, then retry.
      if (Date.now() >= deadline) return;
      Atomics.wait(sleeper, 0, 0, 1);
    }
  }
}
