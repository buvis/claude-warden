import { writeSync } from 'fs';
import { Socket } from 'net';

const MAX_WAIT_MS = 5000; // the host timeout is 5 s

interface SocketWithHandle extends Socket {
  _handle?: { setBlocking(blocking: boolean): void };
}

// A pipe fd inherited by a child process is blocking by default (measured:
// writeSync(1, ...) on a full, unread pipe blocks indefinitely with no
// EAGAIN, so the deadline loop below never gets a chance to run). Force fd 1
// non-blocking once so a full pipe actually throws EAGAIN instead of
// blocking the write forever. Uses an unofficial but stable Node internal
// (net.Socket's handle); best-effort - if it ever stops working, the loop
// below silently degrades to the pre-existing (blocking) behavior.
let nonBlockingAttempted = false;
function ensureStdoutNonBlocking(): void {
  if (nonBlockingAttempted) return;
  nonBlockingAttempted = true;
  try {
    (new Socket({ fd: 1 }) as SocketWithHandle)._handle?.setBlocking(false);
  } catch {
    // Best-effort; fall through to the existing blocking-write behavior.
  }
}

// writeSync: process.stdout on a macOS pipe is async and process.exit() would
// drop whatever the pipe buffer (64 KB) did not take.
export function writeStdout(text: string): void {
  ensureStdoutNonBlocking();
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
