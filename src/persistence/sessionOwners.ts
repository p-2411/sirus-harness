import { readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from '../dataDirectory';
import { createJson, readJson, removeAbandonedTemporaries } from './atomicJson';
import { describeProcesses, processExists } from './processStart';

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
// stale and both replacing it. Letting go is a claim of its own that names
// nobody, made the same way, so a generation is never used twice and the
// newest one is always a single file: a window that looked before the release
// finds the generation it wanted taken, and looks again.
//
// What this cannot rule out is a window that stopped between looking and
// creating for so long that two claims came and were tidied away in the
// meantime, and then links a generation that is gone. It would hold a claim
// that is not the newest, so a window checks before each save that its claim
// still is (`claimSession` again), and `saveSessionSnapshot` refuses when the
// newest claim is another running window's whatever this one believes.

// One window, as another window can recognise it: the pid, and when that
// process started (see `processStart.ts`), since a pid names a process only
// while it runs. Once it is gone the system hands the number to another, and a
// claim left by a window that crashed would look held by whatever has the pid
// now.
export interface SessionOwner {
  pid: number;
  startedAt: string;
}

// Where the start cannot be read it is empty, and a claim is checked by its
// pid alone. Only a start that was read is remembered: a look that failed says
// nothing about the next one, and the window would go on making claims that
// are checked by pid alone for as long as it runs.
let self: SessionOwner | null = null;
function thisWindow(): SessionOwner {
  if (self) return self;
  const startedAt = describeProcesses([process.pid]).get(process.pid)?.started;
  if (startedAt === undefined) return { pid: process.pid, startedAt: '' };
  self = { pid: process.pid, startedAt };
  return self;
}

// The same process, by the start where both sides know it and by the pid where
// either does not: a window whose start could not be read when it made a claim
// has to know that claim again once it can.
function sameWindow(left: SessionOwner, right: SessionOwner): boolean {
  return left.pid === right.pid && (left.startedAt === '' || right.startedAt === '' || left.startedAt === right.startedAt);
}

// Those of the owners whose process is still the one that made the claim: the
// pid is in use, it is not a zombie, and it started when the claim says. A pid
// in use that nothing can be told of counts as running: being unable to look
// is not evidence of a crash, and taking a live window's session would let two
// windows write it.
function stillRunning(owners: readonly SessionOwner[]): SessionOwner[] {
  const existing = owners.filter(owner => processExists(owner.pid));
  const info = describeProcesses([...new Set(existing.map(owner => owner.pid))]);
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

const CLAIM_FILE = /^(.+)\.(\d+)$/;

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
  return new Map([...newest].map(([id, file]) => [id, { ...file, owner: ownerIn(readJson(file.path)) }]));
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
// to know the session is its own. It is the one record of it: the screen reads
// it through `subscribeOwnership`, which says when it changes.
const held = new Set<string>();
const watchers = new Set<() => void>();
let changes = 0;

function heldKey(id: string, directory: string): string {
  return `${directory}\0${id}`;
}

function hold(id: string, directory: string): void {
  if (held.has(heldKey(id, directory))) return;
  held.add(heldKey(id, directory));
  announce();
}

function unhold(id: string, directory: string): void {
  if (!held.delete(heldKey(id, directory))) return;
  announce();
}

function announce(): void {
  changes++;
  for (const watcher of [...watchers]) watcher();
}

// For `useSyncExternalStore`: `ownershipChanges` is a count that moves each
// time a session is taken or let go of, by this window or by losing a claim.
export function subscribeOwnership(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}

export function ownershipChanges(): number {
  return changes;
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
// session this window already holds is a claim made again, which is also how a
// window finds out that it no longer does: the answer is then the window that
// has it, and this one has let go in its own record too. A claim the disk will
// not take is held in memory only, so a full or read-only disk leaves the
// window working as it did before claims existed.
export function claimSession(id: string, directory: string = dataDirectory()): SessionOwner | null {
  const me = thisWindow();
  let lost = -1;
  for (;;) {
    const newest = newestClaims(directory, id).get(id);
    if (newest?.owner) {
      if (sameWindow(newest.owner, me)) {
        hold(id, directory);
        return null;
      }
      if (stillRunning([newest.owner]).length > 0) {
        unhold(id, directory);
        return newest.owner;
      }
    }
    const generation = (newest?.generation ?? 0) + 1;
    removeAbandonedTemporaries(ownersDirectory(directory));
    const created = createJson(claimPath(id, generation, directory), me);
    // Losing again to a generation this window cannot see means the
    // directory cannot be read, and looking again would not change that.
    if (created === 'exists' && generation !== lost) {
      lost = generation;
      continue;
    }
    hold(id, directory);
    if (created === 'created') removeClaims(directory, id, generation);
    return null;
  }
}

// Lets go of the session, if it is still this window's: the release takes the
// next generation, and where another window has taken it already, this one
// had lost the session and there is nothing to let go of.
export function releaseSession(id: string, directory: string = dataDirectory()): void {
  unhold(id, directory);
  const newest = newestClaims(directory, id).get(id);
  if (!newest?.owner || !sameWindow(newest.owner, thisWindow())) return;
  // If this fails the claim stays as it was, and other windows see this one as
  // its owner until it exits.
  createJson(claimPath(id, newest.generation + 1, directory), { released: true });
}

export function releaseAllSessions(directory: string = dataDirectory()): void {
  for (const id of heldSessions(directory)) releaseSession(id, directory);
}

// The window that owns the session when it is another one that is still
// running, else null: the session is this window's or free to be claimed. It
// is the disk that says so, whatever this window believes it holds.
export function foreignOwner(id: string, directory: string = dataDirectory()): SessionOwner | null {
  const owner = newestClaims(directory, id).get(id)?.owner;
  return owner && !sameWindow(owner, thisWindow()) && stillRunning([owner]).length > 0 ? owner : null;
}

// Every session another window that is still running owns, in one look at the
// directory and one at the processes, for the sidebar and the refresh to read.
export function foreignOwners(directory: string = dataDirectory()): Map<string, SessionOwner> {
  const me = thisWindow();
  const claimed = [...newestClaims(directory)].flatMap(([id, claim]) =>
    claim.owner && !sameWindow(claim.owner, me) ? [[id, claim.owner] as const] : []);
  const running = new Set(stillRunning(claimed.map(([, owner]) => owner)));
  return new Map(claimed.filter(([, owner]) => running.has(owner)));
}

// A deleted session has nothing left to own.
export function forgetSession(id: string, directory: string = dataDirectory()): void {
  unhold(id, directory);
  removeClaims(directory, id);
}
