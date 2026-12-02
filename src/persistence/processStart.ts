import { execFile, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface ProcessInfo {
  started: string;
  zombie: boolean;
}

const PS_TIMEOUT_MS = 1000;

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function parseProcStat(stat: string, bootId: string): ProcessInfo | null {
  // /proc/<pid>/stat comm is in (...) and may contain spaces or parens.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const [state, start] = [fields[0], fields[19]];
  return state && start ? { started: `${bootId}:${start}`, zombie: state === 'Z' } : null;
}

function describeFromProc(pids: readonly number[]): Map<number, ProcessInfo> {
  const found = new Map<number, ProcessInfo>();
  let bootId = '';
  try {
    bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
  }
  for (const pid of pids) {
    try {
      const info = parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'), bootId);
      if (info) found.set(pid, info);
    } catch {
    }
  }
  return found;
}

function psArguments(pids: readonly number[]): string[] {
  return ['-o', 'pid=,stat=,lstart=', '-p', pids.join(',')];
}

// Force UTC and C locale so ps lstart is timezone- and locale-independent.
function psOptions() {
  return { encoding: 'utf8' as const, timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL' as const, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } };
}

function parsePs(stdout: string): Map<number, ProcessInfo> {
  const found = new Map<number, ProcessInfo>();
  for (const line of stdout.split('\n')) {
    const fields = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (fields) found.set(Number(fields[1]), { started: fields[3], zombie: fields[2].startsWith('Z') });
  }
  return found;
}

export function describeProcesses(pids: readonly number[]): Map<number, ProcessInfo> {
  if (pids.length === 0) return new Map();
  if (process.platform === 'linux') return describeFromProc(pids);
  const result = spawnSync('ps', psArguments(pids), psOptions());
  return result.error ? new Map() : parsePs(result.stdout);
}

export function describeProcessesInBackground(pids: readonly number[]): Promise<Map<number, ProcessInfo>> {
  if (pids.length === 0) return Promise.resolve(new Map());
  if (process.platform === 'linux') return Promise.resolve(describeFromProc(pids));
  return new Promise(resolve => {
    execFile('ps', psArguments(pids), psOptions(), (error, stdout) => resolve(error ? new Map() : parsePs(stdout)));
  });
}
