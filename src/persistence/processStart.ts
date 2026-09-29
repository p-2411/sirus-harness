import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// What can be told of a running process from outside it. `started` is the
// moment it began, as text that two readers get alike wherever they are and
// whatever their clocks have done since; a pid names a process only while it
// runs, and the start is what tells it from the one that has the number next.
export interface ProcessInfo {
  started: string;
  // Exited but not yet collected by its parent: gone as far as anyone using it
  // is concerned, though its pid still answers a signal.
  zombie: boolean;
}

// `ps` answers within milliseconds. One that has not by now is not going to,
// and a caller waits on it with the UI frozen.
const PS_TIMEOUT_MS = 1000;

// Whether some process has this pid. Not being allowed to signal it means it is
// there.
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Linux keeps the start as a count of clock ticks since boot in
// `/proc/<pid>/stat`, where `ps` turns it into a date with the wall clock and
// so gives a running process another date once the clock has been stepped. The
// boot id goes with the count, which starts from zero again at each boot.
export function parseProcStat(stat: string, bootId: string): ProcessInfo | null {
  // The command name is the second field, in parentheses, and may hold spaces
  // and parentheses itself: the fields that matter come after the last one.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // The state is field 3 and the start field 22.
  const [state, start] = [fields[0], fields[19]];
  return state && start ? { started: `${bootId}:${start}`, zombie: state === 'Z' } : null;
}

function describeFromProc(pids: readonly number[]): Map<number, ProcessInfo> {
  const found = new Map<number, ProcessInfo>();
  let bootId = '';
  try {
    bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    // The start count alone tells processes apart within a boot.
  }
  for (const pid of pids) {
    try {
      const info = parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'), bootId);
      if (info) found.set(pid, info);
    } catch {
      // Gone since it was looked for, or not readable.
    }
  }
  return found;
}

// `ps` prints the start in the time zone it runs in, so it is asked in UTC: a
// window in another zone, or one whose zone has changed since, is the same
// process.
function describeFromPs(pids: readonly number[], timeoutMs: number): Map<number, ProcessInfo> {
  const found = new Map<number, ProcessInfo>();
  const result = spawnSync('ps', ['-o', 'pid=,stat=,lstart=', '-p', pids.join(',')], {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  // Not run, or not answered in time: nothing is known of any of them.
  if (result.error) return found;
  for (const line of result.stdout.split('\n')) {
    const fields = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (fields) found.set(Number(fields[1]), { started: fields[3], zombie: fields[2].startsWith('Z') });
  }
  return found;
}

// The processes among `pids` that can be described. A pid missing from the
// result was not looked at successfully, which is not the same as not running:
// the caller decides what it means (see `stillRunning` in `sessionOwners.ts`).
export function describeProcesses(pids: readonly number[], timeoutMs: number = PS_TIMEOUT_MS): Map<number, ProcessInfo> {
  if (pids.length === 0) return new Map();
  return process.platform === 'linux' ? describeFromProc(pids) : describeFromPs(pids, timeoutMs);
}
