import { existsSync } from 'fs';
import { spawnSync } from 'child_process';
import { constants } from 'os';
import { basename } from 'path';
import type { CommandEvalDetail } from './types';

const MAX_TARGETS = 12;
const POSITIVE_PID = /^[1-9]\d{0,8}$/;

export function isExistenceCheck(args: string[]): boolean {
  return args[0] === '-0' && args.length > 1 && args.slice(1).every(pid => POSITIVE_PID.test(pid));
}

export function isSignalCommand(command: string): boolean {
  return command === 'kill' || command === 'pkill' || command === 'killall';
}

interface ProcessInfo {
  name: string;
  parent: string;
  age: string;
}

// macOS /bin/ps is setuid. Use the same unprivileged process-info API as
// Herdr on hosts with the Apple developer tools. proc_bsdinfo (sys/proc_info.h)
// contains fixed-length names, parent PID and start time, never argv or env.
const MAC_PROCESS_INFO = `
import ctypes, struct, sys, time
proc_pidinfo = ctypes.CDLL(None).proc_pidinfo
PROC_PIDTBSDINFO = 3
info = ctypes.create_string_buffer(136)
for text in sys.argv[1:]:
    pid = int(text)
    if proc_pidinfo(pid, PROC_PIDTBSDINFO, ctypes.c_uint64(0), info, len(info)) != len(info):
        continue
    actual, parent = struct.unpack_from("II", info, 12)
    if actual != pid:
        continue
    comm, name = struct.unpack_from("16s32s", info, 48)
    name = name.split(b"\\0")[0] or comm.split(b"\\0")[0]
    seconds = max(0, int(time.time()) - struct.unpack_from("Q", info, 120)[0])
    minutes, s = divmod(seconds, 60)
    hours, m = divmod(minutes, 60)
    print(pid, parent, f"{hours:02}:{m:02}:{s:02}", "".join(chr(c) if 32 <= c < 127 else "?" for c in name))
`;

// One bounded batch for targets, one for parents. A PID may be reused before
// execution, so this snapshot can inform the prompt but never authorize a kill.
function readProcesses(pids: string[]): string {
  const mac = process.platform === 'darwin';
  // Avoid the /usr/bin/python3 installer stub on Macs without developer tools.
  const file = mac ? [
    '/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
  ].find(path => existsSync(path)) : '/bin/ps';
  if (!file) return '';
  const args = mac ? ['-I', '-S', '-c', MAC_PROCESS_INFO, ...pids]
    : ['-p', pids.join(','), '-o', 'pid=', '-o', 'ppid=', '-o', 'etime=', '-o', 'comm='];
  const result = spawnSync(file, args, {
    encoding: 'utf8', timeout: 500, killSignal: 'SIGKILL', maxBuffer: 16384, env: { LC_ALL: 'C' },
  });
  return result.status === 0 ? result.stdout : '';
}

function lookup(pids: string[], read: typeof readProcesses): Map<string, ProcessInfo> {
  const rows = new Map<string, ProcessInfo>();
  if (!pids.length) return rows;
  for (const line of read(pids).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d:-]+)\s+(.+)$/.exec(line);
    if (!match || !pids.includes(match[1])) continue;
    const [, pid, parent, age, comm] = match;
    const name = basename(comm.trim()).replace(/[^a-zA-Z0-9._+ -]/g, '?').slice(0, 40);
    rows.set(pid, { name: name || '?', parent, age });
  }
  return rows;
}

function parseSignal(args: string[]) {
  const first = args[0] ?? '';
  const count = first === '-s' ? 2 : first.startsWith('-') && first !== '--' ? 1 : 0;
  const raw = count === 0 ? 'TERM' : count === 2 ? args[1] : first.slice(1);
  const name = 'SIG' + raw?.toUpperCase().replace(/^SIG/, '');
  const signal = raw === '0' ? 'signal 0 (check only)'
    : Object.entries(constants.signals).find(([key, n]) => key === name || String(n) === raw)?.[0];
  const targets = args.slice(args[count] === '--' ? count + 1 : count);
  return { signal, targets };
}

function describeTarget(pid: string, rows: Map<string, ProcessInfo>, parents: Map<string, ProcessInfo>): string {
  if (pid === '-1') return 'all permitted processes';
  if (pid === '0') return 'current process group';
  if (/^-[1-9]\d{0,8}$/.test(pid)) return 'process group ' + pid.slice(1);
  if (!POSITIVE_PID.test(pid)) return 'unknown target';
  const info = rows.get(pid);
  if (!info) return `PID ${pid} (details unavailable)`;
  const parent = parents.get(info.parent);
  return `PID ${pid} ${info.name} (age ${info.age}, parent ${parent ? parent.name + ' ' : ''}${info.parent})`;
}

export function hasSignalTarget(detail: CommandEvalDetail): boolean {
  return detail.signalIndex !== undefined || isSignalCommand(detail.command);
}

function parseTargets(detail: CommandEvalDetail) {
  const index = detail.signalIndex;
  if (index === 'input') return { prefix: 'signal targets depend on xargs input', targets: [] };
  const command = index === undefined ? detail.command : basename(detail.args[index]);
  const args = index === undefined ? detail.args : detail.args.slice(index + 1);
  if (command === 'kill') {
    const { signal, targets } = parseSignal(args);
    const prefix = signal === 'SIGKILL' ? 'SIGKILL (forced)' : signal;
    return signal && targets.length
      ? { prefix: prefix + ' to ', targets }
      : { prefix: 'unknown signal or targets', targets: [] };
  }
  if (command === 'pkill' && args.at(-2) === '-P' && (args.length === 2 || (args.length === 3 && args[0].startsWith('-')))) {
    const { signal } = parseSignal(args.slice(0, -2));
    if (signal && POSITIVE_PID.test(args.at(-1)!)) {
      return { prefix: `${signal} to potentially multiple children of `, targets: args.slice(-1) };
    }
  }
  return { prefix: 'may signal multiple processes by name or pattern', targets: [] };
}

export function describeSignals(details: CommandEvalDetail[], read = readProcesses): Map<CommandEvalDetail, string> {
  const requests = details.filter(d => d.decision === 'ask' && hasSignalTarget(d))
    .map(detail => ({ detail, ...parseTargets(detail) }));
  const pids = new Set<string>();
  for (const { targets } of requests) {
    for (const pid of targets.slice(0, MAX_TARGETS)) {
      if (pids.size < MAX_TARGETS && POSITIVE_PID.test(pid)) pids.add(pid);
    }
  }
  const rows = lookup([...pids], read);
  const parents = lookup([...new Set([...rows.values()].map(r => r.parent).filter(p => POSITIVE_PID.test(p)))], read);
  return new Map(requests.map(({ detail, prefix, targets }) => {
    // Never let ordinary PIDs crowd out a broadcast or group warning.
    const groups = new Set(targets.filter(pid => /^-[1-9]\d{0,8}$/.test(pid)));
    const broad = ['-1', '0'].filter(pid => targets.includes(pid));
    groups.delete('-1');
    const shown = [...broad, ...groups, ...targets.filter(pid => !groups.has(pid) && pid !== '-1' && pid !== '0')];
    const names = shown.slice(0, MAX_TARGETS).map(pid => describeTarget(pid, rows, parents));
    if (names.length < targets.length) names.push(`+${targets.length - names.length} more`);
    return [detail, prefix + names.join(', ')];
  }));
}
