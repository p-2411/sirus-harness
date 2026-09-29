import { readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from '../dataDirectory';
import { createJson, readJson, removeAbandonedTemporaries, writeJson } from './atomicJson';
import { describeProcesses, processExists } from './processStart';

// Which Sirus window a session belongs to. Windows are processes that share
// one data directory, and a session is changed by one of them at a time, the
// one that owns it: it alone runs, saves and deletes the session. Every other
// window may read it. A window keeps what it has claimed until it exits, and a
// window that dies leaves claims that every other window sees as nobody's.
//
// A claim is a file in `owners/`, named `<session id>.<generation>`. To claim
// a session a window creates the file for the generation after the newest one
// it sees, with an exclusive create, and of any number of windows doing so at
// once exactly one gets the file; the others look again and find its claim.
// A claim never has to be removed for the next one to be made, which is what
// lets a dead window's claim be taken over without two windows both seeing it
// stale and both replacing it. Letting go writes over the window's own claim,
// in one step, with a file that names nobody: the generation stays taken, so
// a window that looked before the claim was made and wants that generation
// finds it taken and looks again, and a session nobody has leaves one file
// behind. The claims below the newest are never looked at, and each new claim
// removes them.
//
// What this cannot rule out is a window that stopped between looking and
// creating for so long that two claims came and were tidied away in the
// meantime, and then links a generation that is gone. It would hold
// a claim that is not the newest, so a window checks before each save that its
// claim still is (`claimSession` again), and `saveSessionSnapshot` refuses
// when the newest claim is another running window's whatever this one
// believes.

// One window, as another window can recognise it: the pid, and when that
// process started (see `processStart.ts`), since a pid names a process only
// while it runs. Once it is gone the system hands the number to another, and a
// claim left by a window that crashed would look held by whatever has the pid
// now. The pid is null for a claim that cannot be read: a window nobody can
// check on, which counts as running for the reason one `ps` cannot describe
// does (see `stillRunning`).
export interface SessionOwner {
  pid: number | null;
  startedAt: string;
}

type Window = SessionOwner & { pid: number };

// Where the start cannot be read it is empty, and a claim is checked by its
// pid alone. Only a start that was read is remembered: a look that failed says
// nothing about the next one, and the window would go on making claims that
// are checked by pid alone for as long as it runs.
let self: Window | null = null;
function thisWindow(): Window {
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
  return left.pid !== null && left.pid === right.pid
    && (left.startedAt === '' || right.startedAt === '' || left.startedAt === right.startedAt);
}

// What was found of each owner that was described, by pid and start. One found
// gone stays gone: a process that has ended never runs again, and whatever has
// its pid next is another one. One found running is known by its pid from then
// on, which a signal checks at no cost, while `ps` is a process spawned on the
// thread that reads input, and the refresh asks every 1.5 s. A look that could
// not describe the owner is not remembered, and the next one asks again.
const described = new Map<string, 'running' | 'gone'>();

function ownerKey(owner: SessionOwner): string {
  return `${owner.pid}\0${owner.startedAt}`;
}

// Those of the owners whose process is still the one that made the claim: the
// pid is in use, it is not a zombie, and it started when the claim says. A pid
// in use that nothing can be told of counts as running, and so does a claim
// that cannot be read: being unable to look is not evidence of a crash, and
// taking a live window's session would let two windows write it.
function stillRunning(owners: readonly SessionOwner[]): SessionOwner[] {
  const existing = owners.filter(owner => {
    if (owner.pid === null) return true;
    if (described.get(ownerKey(owner)) === 'gone') return false;
    if (processExists(owner.pid)) return true;
    described.set(ownerKey(owner), 'gone');
    return false;
  });
  const unknown = existing.filter((owner): owner is Window => owner.pid !== null && !described.has(ownerKey(owner)));
  const info = describeProcesses([...new Set(unknown.map(owner => owner.pid))]);
  for (const owner of unknown) {
    const seen = info.get(owner.pid);
    if (!seen) continue;
    const running = !seen.zombie && (owner.startedAt === '' || owner.startedAt === seen.started);
    described.set(ownerKey(owner), running ? 'running' : 'gone');
  }
  return existing.filter(owner => described.get(ownerKey(owner)) !== 'gone');
}

function ownerIn(value: unknown): Window | null {
  if (typeof value !== 'object' || value === null) return null;
  const { pid, startedAt } = value as { pid?: unknown; startedAt?: unknown };
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && typeof startedAt === 'string'
    ? { pid, startedAt } : null;
}

// What a claim file says: the window that made it, or nobody where it is a
// release. One that cannot be read, or says neither, names a window nobody can
// check on and is held all the same: a read that failed says nothing of
// whether the session is free, and taking it on that could take it from a
// window that is running it.
function claimIn(value: unknown): SessionOwner | null {
  if (typeof value === 'object' && value !== null && (value as { released?: unknown }).released === true) return null;
  return ownerIn(value) ?? { pid: null, startedAt: '' };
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

type Claim = ClaimFile & { owner: SessionOwner | null };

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
// is null once released.
function newestClaims(directory: string, only?: string): Map<string, Claim> {
  const newest = new Map<string, ClaimFile>();
  for (const file of claimFiles(directory)) {
    if (only !== undefined && file.id !== only) continue;
    if (file.generation > (newest.get(file.id)?.generation ?? 0)) newest.set(file.id, file);
  }
  return new Map([...newest].map(([id, file]) => [id, { ...file, owner: claimIn(readJson(file.path)) }]));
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

// The claims this window has made and not let go of, by data directory, with
// the generation of each: what it lets go of when it exits
// (`releaseAllSessions`), and how it knows a claim of its own that it cannot
// read back. Which sessions the window works on is its screen's to keep; this
// is only the record of claims.
const held = new Map<string, number>();

function heldKey(id: string, directory: string): string {
  return `${directory}\0${id}`;
}

function hold(id: string, directory: string, generation: number): void {
  held.set(heldKey(id, directory), generation);
}

function unhold(id: string, directory: string): void {
  held.delete(heldKey(id, directory));
}

export function holdsSession(id: string, directory: string = dataDirectory()): boolean {
  return held.has(heldKey(id, directory));
}

export function heldSessions(directory: string = dataDirectory()): string[] {
  const prefix = `${directory}\0`;
  return [...held.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
}

// Whether the newest claim is this window's: its own by what it says, or,
// where it cannot be read, the very claim this window made.
function isMine(claim: Claim, directory: string): boolean {
  if (!claim.owner) return false;
  return claim.owner.pid === null
    ? held.get(heldKey(claim.id, directory)) === claim.generation
    : sameWindow(claim.owner, thisWindow());
}

// The data directories whose `owners/` would not take a claim, and who is to
// be told. A window there holds what it claims in memory only, and nothing
// stops two windows changing one session; a save still refuses to replace a
// file that changed since the window read it (see `persist` in `app.tsx`).
const unenforced = new Set<string>();
const unenforcedListeners = new Map<(directory: string) => void, string>();

function claimsNotKept(directory: string): void {
  if (unenforced.has(directory)) return;
  unenforced.add(directory);
  for (const [listener, watched] of unenforcedListeners) if (watched === directory) listener(directory);
}

// Calls `listener` once claims cannot be kept in the directory: at once if
// that is known already, otherwise the first time a claim is not taken.
// Returns what stops it listening.
export function onUnenforcedClaims(listener: (directory: string) => void, directory: string = dataDirectory()): () => void {
  if (unenforced.has(directory)) {
    listener(directory);
    return () => {};
  }
  unenforcedListeners.set(listener, directory);
  return () => { unenforcedListeners.delete(listener); };
}

// Takes the session for this window unless another window that is still
// running has it. Null once it is this window's, otherwise the owner. A
// session this window already holds is a claim made again, which is also how a
// window finds out that it no longer does: the answer is then the window that
// has it, and this one has let go in its own record too. A claim the disk will
// not take is held in memory only, so a full or read-only disk leaves the
// window working as it did before claims existed, and whoever listens
// (`onUnenforcedClaims`) is told.
export function claimSession(id: string, directory: string = dataDirectory()): SessionOwner | null {
  let lost = -1;
  for (;;) {
    const newest = newestClaims(directory, id).get(id);
    if (newest?.owner) {
      if (isMine(newest, directory)) {
        hold(id, directory, newest.generation);
        return null;
      }
      if (stillRunning([newest.owner]).length > 0) {
        unhold(id, directory);
        return newest.owner;
      }
    }
    const generation = (newest?.generation ?? 0) + 1;
    removeAbandonedTemporaries(ownersDirectory(directory));
    const created = createJson(claimPath(id, generation, directory), thisWindow());
    // Losing again to a generation this window cannot see means the
    // directory cannot be read, and looking again would not change that.
    if (created === 'exists' && generation !== lost) {
      lost = generation;
      continue;
    }
    hold(id, directory, generation);
    if (created === 'created') removeClaims(directory, id, generation);
    else claimsNotKept(directory);
    return null;
  }
}

// Lets go of the session, if it is still this window's: its claim is replaced
// by a release of the same generation (see the top of this file). Where
// another window has taken the session already, this one had lost it and
// there is nothing to let go of.
export function releaseSession(id: string, directory: string = dataDirectory()): void {
  const newest = newestClaims(directory, id).get(id);
  const mine = newest !== undefined && isMine(newest, directory);
  unhold(id, directory);
  // If the write fails the claim stays as it was, and other windows see this
  // one as its owner until it exits.
  if (newest && mine) writeJson(newest.path, { released: true });
}

export function releaseAllSessions(directory: string = dataDirectory()): void {
  for (const id of heldSessions(directory)) releaseSession(id, directory);
}

// The window that owns the session when it is another one that is still
// running, else null: the session is this window's or free to be claimed. It
// is the disk that says so, whatever this window believes it holds.
export function foreignOwner(id: string, directory: string = dataDirectory()): SessionOwner | null {
  const newest = newestClaims(directory, id).get(id);
  return newest?.owner && !isMine(newest, directory) && stillRunning([newest.owner]).length > 0 ? newest.owner : null;
}

// Every session another window that is still running owns, in one look at the
// directory and at most one at the processes, for the sidebar and the refresh
// to read.
export function foreignOwners(directory: string = dataDirectory()): Map<string, SessionOwner> {
  const claimed = [...newestClaims(directory)].flatMap(([id, claim]) =>
    claim.owner && !isMine(claim, directory) ? [[id, claim.owner] as const] : []);
  const running = new Set(stillRunning(claimed.map(([, owner]) => owner)));
  return new Map(claimed.filter(([, owner]) => running.has(owner)));
}

// A deleted session has nothing left to own.
export function forgetSession(id: string, directory: string = dataDirectory()): void {
  unhold(id, directory);
  removeClaims(directory, id);
}
