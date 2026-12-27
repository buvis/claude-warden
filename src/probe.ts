import { spawn } from 'child_process';
import { constants } from 'os';

// A shell expansion may supply the subcommand. Only a known literal
// non-probe command can use blanket permission for the CLI.
export function mayRunProbe(args: string[]): boolean {
  return args.length > 0 && (args[0] === 'probe' || !/^[a-zA-Z0-9_-]+$/.test(args[0]));
}

export function isProbe(args: string[]): boolean {
  return args[0] === 'probe' && /^[1-9]\d{0,4}$/.test(args[1]) && Number(args[1]) <= 86400 && !!args[2];
}

// Hold the direct child for this invocation only. No PID file, shell, process
// group or cross-session stop request. Clear both timers as soon as it exits.
export function runProbe(args: string[]): void {
  if (!isProbe(args)) {
    process.stderr.write('Usage: warden probe <seconds (1-86400)> <command> [args...]\n');
    process.exitCode = 2;
    return;
  }
  const child = spawn(args[2], args.slice(3), { stdio: 'inherit' });
  let stopCode: number | undefined;
  let force: NodeJS.Timeout | undefined;
  function stop(code: number): void {
    if (stopCode !== undefined || child.exitCode !== null || child.signalCode !== null) return;
    stopCode = code;
    if (child.kill('SIGTERM')) {
      force = setTimeout(() => child.kill('SIGKILL'), 2000);
    }
  }
  const deadline = setTimeout(() => stop(124), Number(args[1]) * 1000);
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  const hangup = () => stop(129);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  process.on('SIGHUP', hangup);
  child.on('error', (err: NodeJS.ErrnoException) => {
    process.stderr.write(`warden probe: ${err.message}\n`);
    process.exitCode = err.code === 'ENOENT' ? 127 : 126;
  });
  child.once('close', (code, signal) => {
    clearTimeout(deadline);
    clearTimeout(force);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.off('SIGHUP', hangup);
    process.exitCode ??= stopCode ?? code ?? (signal ? 128 + constants.signals[signal] : 1);
  });
}
