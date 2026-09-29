import { spawnSync } from 'node:child_process';
import { readdirSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from '../dataDirectory';
import { createJson, readJson } from './atomicJson';

// Which Sirus window a session belongs to. Windows are processes that share
// one data directory, and a session is changed by one of them at a time, the
// one that owns it: it alone runs, saves and deletes the session. Every other
// window may read it.
//
// A claim is a file in `owners/`, named `<session id>.<generation>`. To claim
// a session a window creates the file for the generation after the newest one
// it sees, with an exclusive create, and of any number of windows doing so at
// once exactly one gets the file; the others look again and find its claim.
// A claim never has to be removed for the next one to be made, which is what
// lets a dead window's claim be taken over without two windows both seeing it
// stale and both replacing it. Letting go renames the file to
// `<name>.released` and keeps its generation, so numbers never go back and a
// window that looked before the release cannot claim a generation a newer
// window already holds.

// One window, as another window can recognise it. A pid names a process only
// while it runs: once it is gone the system hands the number to another, so a
// claim left by a window that crashed would look held by whatever has the pid
// now. The time the process started tells the two apart. Both the claim and
// the check take it from `ps`, so they agree in its words.
export interface SessionOwner {
  pid: number;
  startedAt: string;
}

interface ProcessInfo {
  started: string;
  zombie: boolean;
}

function processInfo(pids: readonly number[]): Map<number, ProcessInfo> {
  const found = new Map<number, ProcessInfo>();
  if (pids.length === 0) return found;
  const { stdout } = spawnSync('ps', ['-o', 'pid=,stat=,lstart=', '-p', pids.join(',')], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  for (const line of (stdout ?? '').split('\n')) {
    const fields = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (fields) found.set(Number(fields[1]), { started: fields[3], zombie: fields[2].startsWith('Z') });
  }
  return found;
}

// Where `ps` cannot be run, the start is empty on both sides and a claim is
// checked by its pid alone.
let self: SessionOwner | null = null;
function thisWindow(): SessionOwner {
  self ??= { pid: process.pid, startedAt: processInfo([process.pid]).get(process.pid)?.started ?? '' };
  return self;
}

function sameWindow(left: SessionOwner, right: SessionOwner): boolean {
  return left.pid === right.pid && left.startedAt === right.startedAt;
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Not ours to signal, but there.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Those of the owners whose process is still the one that made the claim: the
// pid is in use, it is not a zombie, and it started when the claim says. A pid
// in use that `ps` says nothing of counts as running: being unable to look is
// not evidence of a crash, and taking a live window's session would let two
// windows write it.
function stillRunning(owners: readonly SessionOwner[]): SessionOwner[] {
  const existing = owners.filter(owner => pidExists(owner.pid));
  const info = processInfo([...new Set(existing.map(owner => owner.pid))]);
  return existing.filter(owner => {
    const seen = info.get(owner.pid);
    return !seen || (!seen.zombie && (owner.startedAt === '' || owner.startedAt === seen.started));
  });
}

function ownerIn(value: unknown): SessionOwner | null {
  if (typeof value !== 'object' || value === null) return null;
  const { pid, startedAt } = value as { pid?: unknown; startedAt?: unknown };
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && typeof startedAt === 'string'
    ? { pid, startedAt } : null;
}

const CLAIM_FILE = /^(.+)\.(\d+)(\.released)?$/;

function ownersDirectory(directory: string): string {
  return path.join(directory, 'owners');
}

function claimPath(id: string, generation: number, directory: string): string {
  return path.join(ownersDirectory(directory), `${encodeURIComponent(id)}.${generation}`);
}

interface ClaimFile {
  path: string;
  id: string;
  generation: number;
  released: boolean;
}

function claimFiles(directory: string): ClaimFile[] {
  let names: string[];
  try {
    names = readdirSync(ownersDirectory(directory));
  } catch {
    return [];
  }
  return names.flatMap(name => {
    const match = CLAIM_FILE.exec(name);
    try {
      return match ? [{
        path: path.join(ownersDirectory(directory), name),
        id: decodeURIComponent(match[1]),
        generation: Number(match[2]),
        released: match[3] !== undefined,
      }] : [];
    } catch {
      return [];
    }
  });
}

// The newest claim of each session that has one, or of one session; its owner
// is null once released, or when the file cannot be read.
function newestClaims(directory: string, only?: string): Map<string, ClaimFile & { owner: SessionOwner | null }> {
  const newest = new Map<string, ClaimFile>();
  for (const file of claimFiles(directory)) {
    if (only !== undefined && file.id !== only) continue;
    if (file.generation > (newest.get(file.id)?.generation ?? 0)) newest.set(file.id, file);
  }
  return new Map([...newest].map(([id, file]) => [id, { ...file, owner: file.released ? null : ownerIn(readJson(file.path)) }]));
}

function removeClaims(directory: string, id: string, below = Infinity): void {
  for (const file of claimFiles(directory)) {
    if (file.id !== id || file.generation >= below) continue;
    try {
      unlinkSync(file.path);
    } catch {
      // Another window got there first, or the disk refused: a claim that is
      // older than the newest one is never looked at.
    }
  }
}

// What this window holds, by data directory, so a save need not read the disk
// to know the session is its own.
const held = new Set<string>();

function heldKey(id: string, directory: string): string {
  return `${directory}\0${id}`;
}

export function holdsSession(id: string, directory: string = dataDirectory()): boolean {
  return held.has(heldKey(id, directory));
}

export function heldSessions(directory: string = dataDirectory()): string[] {
  const prefix = `${directory}\0`;
  return [...held].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
}

// Takes the session for this window unless another window that is still
// running has it. Null once it is this window's, otherwise the owner. A
// session this window already holds is a claim made again, not a conflict. A
// claim the disk will not take is held in memory only, so a full or read-only
// disk leaves the window working as it did before claims existed.
export function claimSession(id: string, directory: string = dataDirectory()): SessionOwner | null {
  const me = thisWindow();
  let lost = -1;
  for (;;) {
    const newest = newestClaims(directory, id).get(id);
    if (newest?.owner) {
      if (sameWindow(newest.owner, me)) {
        held.add(heldKey(id, directory));
        return null;
      }
      if (stillRunning([newest.owner]).length > 0) return newest.owner;
    }
    const generation = (newest?.generation ?? 0) + 1;
    const created = createJson(claimPath(id, generation, directory), me);
    // Losing again to a generation this window cannot see means the
    // directory cannot be read, and looking again would not change that.
    if (created === 'exists' && generation !== lost) {
      lost = generation;
      continue;
    }
    held.add(heldKey(id, directory));
    if (created === 'created') removeClaims(directory, id, generation);
    return null;
  }
}

export function releaseSession(id: string, directory: string = dataDirectory()): void {
  held.delete(heldKey(id, directory));
  const newest = newestClaims(directory, id).get(id);
  if (!newest?.owner || !sameWindow(newest.owner, thisWindow())) return;
  try {
    renameSync(newest.path, `${newest.path}.released`);
  } catch {
    // The claim stays as it was, until this window exits and tries again.
  }
}

export function releaseAllSessions(directory: string = dataDirectory()): void {
  for (const id of heldSessions(directory)) releaseSession(id, directory);
}

// The window that owns the session when it is another one that is still
// running, else null: the session is this window's or free to be claimed.
export function foreignOwner(id: string, directory: string = dataDirectory()): SessionOwner | null {
  if (holdsSession(id, directory)) return null;
  const owner = newestClaims(directory, id).get(id)?.owner;
  return owner && !sameWindow(owner, thisWindow()) && stillRunning([owner]).length > 0 ? owner : null;
}

// Every session another window that is still running owns, in one look at the
// directory and one at `ps`, for the sidebar and the refresh to read.
export function foreignOwners(directory: string = dataDirectory()): Map<string, SessionOwner> {
  const me = thisWindow();
  const claimed = [...newestClaims(directory)].flatMap(([id, claim]) =>
    claim.owner && !sameWindow(claim.owner, me) ? [[id, claim.owner] as const] : []);
  const running = new Set(stillRunning(claimed.map(([, owner]) => owner)));
  return new Map(claimed.filter(([, owner]) => running.has(owner)));
}

// A deleted session has nothing left to own.
export function forgetSession(id: string, directory: string = dataDirectory()): void {
  held.delete(heldKey(id, directory));
  removeClaims(directory, id);
}
