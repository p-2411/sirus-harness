import { readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from '../dataDirectory';
import { createJson, readJson, removeAbandonedTemporaries, writeJson } from './atomicJson';
import { describeProcesses, describeProcessesInBackground, processExists, type ProcessInfo } from './processStart';

// Which Sirus window a session belongs to. Windows are processes that share
// one data directory, and a session is changed by one of them at a time, the
// one that owns it: it alone runs, saves and deletes the session. Every other
// window may read it. A window keeps what it has claimed until it exits, and a
// window that dies leaves claims that every other window sees as nobody's.
//
// A claim is a file in `owners/`, named `<session id>.<generation>`, the id
// written as `encodeURIComponent` writes it, or `@phone-server.<generation>`
// for the phone's server (`PHONE_SERVER`, below). To claim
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
// A window that stops between looking and creating, for long enough that
// other windows claim the session and remove the claims below theirs, can
// still create the generation it wanted: that file is gone by then. So a claim
// is held only once the window has looked again and found nothing newer, and
// one that is not the newest is removed and the window starts over. So that
// this stays rare, nothing that can take long sits between a look and what is
// done on it: a window reads what it is (`thisWindow`, which can spawn `ps`)
// before it looks, and where it has had to ask whether an owner is still
// running, which can spawn `ps` too, it looks again before it creates.
//
// What this cannot rule out is a window that another judged dead when it was
// not, so a window checks before each save that its claim is still the newest
// (`claimSession` again), and `saveSessionSnapshot` refuses when the newest
// claim is another running window's whatever this one believes.

// The claim of the one window that serves the phone the sessions with /rc on
// that no window holds (see `src/remote`), made and taken over as a session's
// is: of any number of running windows exactly one has it, and once that one
// has gone the next to claim it does. A window has it only while there are
// such sessions to serve (`claimPhoneServer`). It is no session's whatever
// their ids are: a symbol, which no id is, and its file is named with an `@`,
// which a session's file never is, since `encodeURIComponent` writes it as
// `%40`.
export const PHONE_SERVER: unique symbol = Symbol('phone server');
const PHONE_SERVER_FILE = '@phone-server';

// What a claim is of: a session, by its id, or the phone's server.
export type Claimant = string | typeof PHONE_SERVER;

// The name of a claimant's files, and the claimant a name is of.
function claimName(id: Claimant): string {
  return id === PHONE_SERVER ? PHONE_SERVER_FILE : encodeURIComponent(id);
}

function claimantOf(name: string): Claimant {
  return name === PHONE_SERVER_FILE ? PHONE_SERVER : decodeURIComponent(name);
}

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

// An owner whose process can be checked on: its pid is known.
type WindowProcess = SessionOwner & { pid: number };

// Where the start cannot be read it is empty, and a claim is checked by its
// pid alone. Only a start that was read is remembered: a look that failed says
// nothing about the next one, and the window would go on making claims that
// are checked by pid alone for as long as it runs.
let self: WindowProcess | null = null;
function thisWindow(): WindowProcess {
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
// its pid next is another one. One found running is, for the refresh, known by
// its pid from then on, which a signal checks at no cost, while `ps` is a
// process to spawn, and the refresh asks every 1.5 s (in the background, see
// `foreignOwnersInBackground`). A pid that answers a signal may by now be a zombie or another
// process, though, so taking a session or refusing a save describes the owner
// again, and what that finds is what the refresh goes by from then on. A look
// that could not describe the owner is not remembered, and neither is an owner
// whose start is not known: its pid alone would stand for every process that
// ever has the number.
const described = new Map<string, 'running' | 'gone'>();

function checkable(owner: SessionOwner): owner is WindowProcess {
  return owner.pid !== null;
}

function verdictOn(owner: WindowProcess): 'running' | 'gone' | undefined {
  return owner.startedAt === '' ? undefined : described.get(`${owner.pid}\0${owner.startedAt}`);
}

function remember(owner: WindowProcess, verdict: 'running' | 'gone'): void {
  if (owner.startedAt !== '') described.set(`${owner.pid}\0${owner.startedAt}`, verdict);
}

// Those of the owners whose process is still the one that made the claim: the
// pid is in use, it is not a zombie, and it started when the claim says. A pid
// in use that nothing can be told of counts as running, and so does a claim
// that cannot be read: being unable to look is not evidence of a crash, and
// taking a live window's session would let two windows write it. `recall` is
// what may be taken from earlier looks: that an owner is gone always, that it
// is running only for the refresh.
function stillRunning(owners: readonly SessionOwner[], recall: 'gone' | 'running and gone'): SessionOwner[] {
  const look = lookAtOwners(owners, recall);
  return look.judge(describeProcesses(look.pids));
}

// What can be told of the owners without describing their processes, and
// what is made of them once the rest are: `stillRunning` in two steps, so
// that the refresh can describe them without holding up the window.
function lookAtOwners(owners: readonly SessionOwner[], recall: 'gone' | 'running and gone') {
  const running = new Set<SessionOwner>();
  const unknown: WindowProcess[] = [];
  for (const owner of owners) {
    if (!checkable(owner)) running.add(owner);
    else if (verdictOn(owner) === 'gone') continue;
    else if (!processExists(owner.pid)) remember(owner, 'gone');
    else if (recall === 'running and gone' && verdictOn(owner) === 'running') running.add(owner);
    else unknown.push(owner);
  }
  return {
    pids: [...new Set(unknown.map(owner => owner.pid))],
    judge(info: ReadonlyMap<number, ProcessInfo>): SessionOwner[] {
      for (const owner of unknown) {
        const seen = info.get(owner.pid);
        const alive = !seen || (!seen.zombie && (owner.startedAt === '' || owner.startedAt === seen.started));
        if (seen) remember(owner, alive ? 'running' : 'gone');
        if (alive) running.add(owner);
      }
      return owners.filter(owner => running.has(owner));
    },
  };
}

function ownerIn(value: unknown): WindowProcess | null {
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

function claimPath(id: Claimant, generation: number, directory: string): string {
  return path.join(ownersDirectory(directory), `${claimName(id)}.${generation}`);
}

interface ClaimFile {
  path: string;
  id: Claimant;
  generation: number;
}

type Claim = ClaimFile & { owner: SessionOwner | null };

// Every claim file there is, or null when the directory could not be listed.
// No directory is no claims; one that is there and could not be read says
// nothing of who has what, as a claim file that cannot be read does not.
function claimFiles(directory: string): ClaimFile[] | null {
  let names: string[];
  try {
    names = readdirSync(ownersDirectory(directory));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
  return names.flatMap(name => {
    const match = CLAIM_FILE.exec(name);
    try {
      return match ? [{
        path: path.join(ownersDirectory(directory), name),
        id: claimantOf(match[1]),
        generation: Number(match[2]),
      }] : [];
    } catch {
      return [];
    }
  });
}

// The newest claim of each session that has one, or of one session; its owner
// is null once released. Null when the claims could not be read.
function newestClaims(directory: string, only?: Claimant): Map<Claimant, Claim> | null {
  const files = claimFiles(directory);
  if (!files) return null;
  const newest = new Map<Claimant, ClaimFile>();
  for (const file of files) {
    if (only !== undefined && file.id !== only) continue;
    if (file.generation > (newest.get(file.id)?.generation ?? 0)) newest.set(file.id, file);
  }
  if (only === undefined) forgetReleasesGone(directory, newest);
  return new Map([...newest].map(([id, file]) => [id, { ...file, owner: ownerOf(file.path) }]));
}

// The claim files found to be releases, by path. A release is never written
// over, only removed (see the top of this file), so what one says it says for
// as long as it is there, and the refresh does not read every session's
// release again at every look; a claim that names a window is read each time,
// since it may be let go of. A session's claims are all removed only when it
// is deleted, after which a claim made again of the same name could be taken
// for the release remembered here: the session is gone by then.
const releases = new Set<string>();

// Once a look at every claim has found a release is no longer the newest of
// its session, it is about to be removed and is never read again.
function forgetReleasesGone(directory: string, newest: ReadonlyMap<Claimant, ClaimFile>): void {
  const current = new Set([...newest.values()].map(file => file.path));
  const here = ownersDirectory(directory) + path.sep;
  for (const file of releases) if (file.startsWith(here) && !current.has(file)) releases.delete(file);
}

function ownerOf(file: string): SessionOwner | null {
  if (releases.has(file)) return null;
  const owner = claimIn(readJson(file));
  if (!owner) releases.add(file);
  return owner;
}

function removeClaim(file: string): void {
  releases.delete(file);
  try {
    unlinkSync(file);
  } catch {
    // Another window got there first, or the disk refused: a claim that is
    // older than the newest one is never looked at.
  }
}

function removeClaims(directory: string, id: Claimant, below = Infinity): void {
  for (const file of claimFiles(directory) ?? []) if (file.id === id && file.generation < below) removeClaim(file.path);
}

// The claims this window has made and not let go of, by data directory, with
// the generation of each: what it lets go of when it exits
// (`releaseAllSessions`), and how it knows a claim of its own that it cannot
// read back. Which sessions the window works on is its screen's to keep; this
// is only the record of claims.
const held = new Map<string, Map<Claimant, number>>();

function heldIn(directory: string): Map<Claimant, number> {
  let claims = held.get(directory);
  if (!claims) held.set(directory, claims = new Map());
  return claims;
}

function hold(id: Claimant, directory: string, generation: number): void {
  heldIn(directory).set(id, generation);
}

function unhold(id: Claimant, directory: string): void {
  held.get(directory)?.delete(id);
}

export function holdsSession(id: Claimant, directory: string = dataDirectory()): boolean {
  return held.get(directory)?.has(id) ?? false;
}

export function heldClaims(directory: string = dataDirectory()): Claimant[] {
  return [...held.get(directory)?.keys() ?? []];
}

// Whether the newest claim is this window's, `me`: its own by what it says,
// or, where it cannot be read, the very claim this window made.
function isMine(claim: Claim, directory: string, me: WindowProcess): boolean {
  if (!claim.owner) return false;
  return claim.owner.pid === null
    ? held.get(directory)?.get(claim.id) === claim.generation
    : sameWindow(claim.owner, me);
}

// The same claim file as it was: the generation, and the owner it names.
function sameClaim(claim: Claim, other: Claim | undefined): boolean {
  return other !== undefined && claim.generation === other.generation
    && claim.owner?.pid === other.owner?.pid && claim.owner?.startedAt === other.owner?.startedAt;
}

// The data directories whose `owners/` would not take the last claim made
// there, and who is to be told. A window there holds what it claims in memory
// only, and nothing stops two windows changing one session; a save still
// refuses to replace a file that changed since the window read it (see
// `persist` in `app.tsx`). The next claim the disk takes ends it: a claim
// that failed once, on a full disk say, says nothing of the next one.
const unenforced = new Set<string>();
const claimWatchers = new Map<(kept: boolean) => void, string>();

function claimsKept(directory: string, kept: boolean): void {
  if (unenforced.has(directory) !== kept) return;
  if (kept) unenforced.delete(directory);
  else unenforced.add(directory);
  for (const [listener, watched] of claimWatchers) if (watched === directory) listener(kept);
}

// Calls `listener` with false when claims cannot be kept in the directory, at
// once if that is known already, and with true when one is kept there again.
// Returns what stops it listening.
export function watchClaimsKept(listener: (kept: boolean) => void, directory: string = dataDirectory()): () => void {
  if (unenforced.has(directory)) listener(false);
  claimWatchers.set(listener, directory);
  return () => { claimWatchers.delete(listener); };
}

// What is said of a session another running window has, and of one whose
// owner could not be read, wherever something was not done to it: in a
// window's notices and by `--print`.
export function openElsewhere(name: string): string {
  return `${name} is open in another Sirus window`;
}

export function ownerUnknown(name: string): string {
  return `Sirus could not read which window has ${name} open`;
}

// What a window says while claims cannot be kept in the directory.
export function claimsNotKeptNotice(directory: string = dataDirectory()): string {
  return `Sirus cannot keep track of which window has each session in ${directory}, so it cannot stop two windows changing one session at once. A window still never saves over a session changed outside it.`;
}

// What a window can say of a session's owner when the claims could not be
// read: nothing. It neither takes the session nor treats it as free.
export type UnknownOwner = 'unreadable';

// Takes the session for this window unless another window that is still
// running has it. Null once it is this window's, otherwise the owner, or
// 'unreadable' when the claims could not be read, which leaves the session as
// it was. A session this window already holds is a claim made again, which is
// also how a window finds out that it no longer does: the answer is then the
// window that has it, and this one has let go in its own record too. A claim
// the disk will not take is held in memory only, so a full or read-only disk
// leaves the window working as it did before claims existed, and whoever
// listens (`watchClaimsKept`) is told.
export function claimSession(id: Claimant, directory: string = dataDirectory()): SessionOwner | UnknownOwner | null {
  // Read before the look, since it can spawn `ps` (see the top of this file).
  const me = thisWindow();
  let lost = -1;
  // The newest claim as it was when its owner was found gone.
  let free: Claim | undefined;
  for (;;) {
    const claims = newestClaims(directory, id);
    if (!claims) return 'unreadable';
    const newest = claims.get(id);
    if (newest?.owner && !sameClaim(newest, free)) {
      if (isMine(newest, directory, me)) {
        hold(id, directory, newest.generation);
        return null;
      }
      if (stillRunning([newest.owner], 'gone').length > 0) {
        unhold(id, directory);
        return newest.owner;
      }
      // Finding that out may have taken a while: the claim is taken only if
      // it is still the newest when the window looks again.
      free = newest;
      continue;
    }
    const generation = (newest?.generation ?? 0) + 1;
    removeAbandonedTemporaries(ownersDirectory(directory));
    const file = claimPath(id, generation, directory);
    const created = createJson(file, me);
    if (created === 'exists') {
      if (generation !== lost) {
        lost = generation;
        continue;
      }
      // Losing again to a generation this window cannot see means the
      // directory cannot be read as it is, and looking again would not change
      // that: what it shows says nothing of who has the session. That is not
      // the disk refusing claims (`failed`, below), which leaves nothing there
      // for any window to see, so the session is held in memory.
      return 'unreadable';
    }
    if (created === 'created') {
      // Made too late, after newer claims took the place of the one this
      // window saw, or made where the window can no longer tell.
      const after = newestClaims(directory, id);
      if (!after) {
        removeClaim(file);
        return 'unreadable';
      }
      if ((after.get(id)?.generation ?? 0) > generation) {
        removeClaim(file);
        continue;
      }
      removeClaims(directory, id, generation);
    }
    claimsKept(directory, created === 'created');
    hold(id, directory, generation);
    return null;
  }
}

// Takes the phone's server for this window unless another window that is
// still running has it, and says whether this window has it now. Only a claim
// the disk took counts: one it would not take is held in memory only (see
// `claimSession`), as every window would hold it, and each would open its own
// copy of a session for the phone. That one is let go of again.
export function claimPhoneServer(directory: string = dataDirectory()): boolean {
  if (claimSession(PHONE_SERVER, directory) !== null) return false;
  const newest = newestClaims(directory, PHONE_SERVER)?.get(PHONE_SERVER);
  if (newest && isMine(newest, directory, thisWindow())) return true;
  unhold(PHONE_SERVER, directory);
  return false;
}

// Lets go of the session, if it is still this window's: its claim is replaced
// by a release of the same generation (see the top of this file). Where
// another window has taken the session already, this one had lost it and
// there is nothing to let go of.
export function releaseSession(id: Claimant, directory: string = dataDirectory()): void {
  const me = thisWindow();
  // Where the claims cannot be read nothing says which file is this window's
  // claim, and it is left as it is, as it is when the release cannot be written.
  const newest = newestClaims(directory, id)?.get(id);
  const mine = newest !== undefined && isMine(newest, directory, me);
  unhold(id, directory);
  // If the write fails the claim stays as it was, and other windows see this
  // one as its owner until it exits.
  if (newest && mine) writeJson(newest.path, { released: true });
}

export function releaseAllSessions(directory: string = dataDirectory()): void {
  for (const id of heldClaims(directory)) releaseSession(id, directory);
}

// The window that owns the session when it is another one that is still
// running, 'unreadable' when the claims could not be read, else null: the
// session is this window's or free to be claimed. It is the disk that says so,
// whatever this window believes it holds.
export function foreignOwner(id: Claimant, directory: string = dataDirectory()): SessionOwner | UnknownOwner | null {
  const me = thisWindow();
  const claims = newestClaims(directory, id);
  if (!claims) return 'unreadable';
  const newest = claims.get(id);
  return newest?.owner && !isMine(newest, directory, me) && stillRunning([newest.owner], 'gone').length > 0 ? newest.owner : null;
}

// What the windows other than this one that are still running have claimed:
// the id of every session they own, and whether one of them serves the phone
// (`PHONE_SERVER`).
export interface ForeignClaims {
  sessions: Set<string>;
  phoneServer: boolean;
}

// What other running windows have claimed, in one look at the directory and
// at most one at the processes, for the sidebar and the refresh to read, or
// null when the claims could not be read. An owner found running before is
// taken to be running while its pid is in use (see `described`).
export function foreignOwners(directory: string = dataDirectory()): ForeignClaims | null {
  const look = lookAtOthersClaims(directory);
  return look && look.judge(describeProcesses(look.pids));
}

// The same, for the refresh: `ps` runs without holding up the window. The
// claims are read before it runs, so what comes back may be out of date by the
// time it does: it can say what to show and which sessions to ask about again,
// but whatever changes what a window holds is decided on a claim made then.
export async function foreignOwnersInBackground(directory: string = dataDirectory()): Promise<ForeignClaims | null> {
  const look = lookAtOthersClaims(directory);
  return look && look.judge(await describeProcessesInBackground(look.pids));
}

function lookAtOthersClaims(directory: string) {
  // This window goes by its pid alone where its start is not known yet,
  // rather than asking `ps`: a claim that names its pid and another start was
  // made by a process that has ended, which is no window running elsewhere.
  const me = self ?? { pid: process.pid, startedAt: '' };
  const claims = newestClaims(directory);
  if (!claims) return null;
  const claimed = [...claims].flatMap(([id, claim]) =>
    claim.owner && !isMine(claim, directory, me) ? [[id, claim.owner] as const] : []);
  const look = lookAtOwners(claimed.map(([, owner]) => owner), 'running and gone');
  return {
    pids: look.pids,
    judge(info: ReadonlyMap<number, ProcessInfo>): ForeignClaims {
      const running = new Set(look.judge(info));
      const ids = claimed.filter(([, owner]) => running.has(owner)).map(([id]) => id);
      return {
        sessions: new Set(ids.filter((id): id is string => id !== PHONE_SERVER)),
        phoneServer: ids.includes(PHONE_SERVER),
      };
    },
  };
}

// A deleted session has nothing left to own.
export function forgetSession(id: Claimant, directory: string = dataDirectory()): void {
  unhold(id, directory);
  removeClaims(directory, id);
}
