import { readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from '../dataDirectory';
import { createJson, readJson, removeAbandonedTemporaries, writeJson } from './atomicJson';
import { describeProcesses, describeProcessesInBackground, processExists, type ProcessInfo } from './processStart';

export const PHONE_SERVER: unique symbol = Symbol('phone server');
const PHONE_SERVER_FILE = '@phone-server';

export type Claimant = string | typeof PHONE_SERVER;

function claimName(id: Claimant): string {
  return id === PHONE_SERVER ? PHONE_SERVER_FILE : encodeURIComponent(id);
}

function claimantOf(name: string): Claimant {
  return name === PHONE_SERVER_FILE ? PHONE_SERVER : decodeURIComponent(name);
}

export interface SessionOwner {
  pid: number | null;
  startedAt: string;
}

type WindowProcess = SessionOwner & { pid: number };

let self: WindowProcess | null = null;
function thisWindow(): WindowProcess {
  if (self) return self;
  const startedAt = describeProcesses([process.pid]).get(process.pid)?.started;
  if (startedAt === undefined) return { pid: process.pid, startedAt: '' };
  self = { pid: process.pid, startedAt };
  return self;
}

function sameWindow(left: SessionOwner, right: SessionOwner): boolean {
  return left.pid !== null && left.pid === right.pid
    && (left.startedAt === '' || right.startedAt === '' || left.startedAt === right.startedAt);
}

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

function stillRunning(owners: readonly SessionOwner[], recall: 'gone' | 'running and gone'): SessionOwner[] {
  const look = lookAtOwners(owners, recall);
  return look.judge(describeProcesses(look.pids));
}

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

const releases = new Set<string>();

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
  }
}

function removeClaims(directory: string, id: Claimant, below = Infinity): void {
  for (const file of claimFiles(directory) ?? []) if (file.id === id && file.generation < below) removeClaim(file.path);
}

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

function isMine(claim: Claim, directory: string, me: WindowProcess): boolean {
  if (!claim.owner) return false;
  return claim.owner.pid === null
    ? held.get(directory)?.get(claim.id) === claim.generation
    : sameWindow(claim.owner, me);
}

function sameClaim(claim: Claim, other: Claim | undefined): boolean {
  return other !== undefined && claim.generation === other.generation
    && claim.owner?.pid === other.owner?.pid && claim.owner?.startedAt === other.owner?.startedAt;
}

const unenforced = new Set<string>();
const claimWatchers = new Map<(kept: boolean) => void, string>();

function claimsKept(directory: string, kept: boolean): void {
  if (unenforced.has(directory) !== kept) return;
  if (kept) unenforced.delete(directory);
  else unenforced.add(directory);
  for (const [listener, watched] of claimWatchers) if (watched === directory) listener(kept);
}

export function watchClaimsKept(listener: (kept: boolean) => void, directory: string = dataDirectory()): () => void {
  if (unenforced.has(directory)) listener(false);
  claimWatchers.set(listener, directory);
  return () => { claimWatchers.delete(listener); };
}

export function openElsewhere(name: string): string {
  return `${name} is open in another Sirus window`;
}

export function ownerUnknown(name: string): string {
  return `Sirus could not read which window has ${name} open`;
}

export function claimsNotKeptNotice(directory: string = dataDirectory()): string {
  return `Sirus cannot keep track of which window has each session in ${directory}, so it cannot stop two windows changing one session at once. A window still never saves over a session changed outside it.`;
}

export type UnknownOwner = 'unreadable';

export function claimSession(id: Claimant, directory: string = dataDirectory()): SessionOwner | UnknownOwner | null {
  const me = thisWindow();
  let lost = -1;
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
      return 'unreadable';
    }
    if (created === 'created') {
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

export function claimPhoneServer(directory: string = dataDirectory()): boolean {
  if (claimSession(PHONE_SERVER, directory) !== null) return false;
  const newest = newestClaims(directory, PHONE_SERVER)?.get(PHONE_SERVER);
  if (newest && isMine(newest, directory, thisWindow())) return true;
  unhold(PHONE_SERVER, directory);
  return false;
}

export function releaseSession(id: Claimant, directory: string = dataDirectory()): void {
  const me = thisWindow();
  const newest = newestClaims(directory, id)?.get(id);
  const mine = newest !== undefined && isMine(newest, directory, me);
  unhold(id, directory);
  if (newest && mine) writeJson(newest.path, { released: true });
}

export function releaseAllSessions(directory: string = dataDirectory()): void {
  for (const id of heldClaims(directory)) releaseSession(id, directory);
}

export function foreignOwner(id: Claimant, directory: string = dataDirectory()): SessionOwner | UnknownOwner | null {
  const me = thisWindow();
  const claims = newestClaims(directory, id);
  if (!claims) return 'unreadable';
  const newest = claims.get(id);
  return newest?.owner && !isMine(newest, directory, me) && stillRunning([newest.owner], 'gone').length > 0 ? newest.owner : null;
}

export interface ForeignClaims {
  sessions: Set<string>;
  phoneServer: boolean;
}

export function foreignOwners(directory: string = dataDirectory()): ForeignClaims | null {
  const look = lookAtOthersClaims(directory);
  return look && look.judge(describeProcesses(look.pids));
}

export async function foreignOwnersInBackground(directory: string = dataDirectory()): Promise<ForeignClaims | null> {
  const look = lookAtOthersClaims(directory);
  return look && look.judge(await describeProcessesInBackground(look.pids));
}

function lookAtOthersClaims(directory: string) {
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

export function forgetSession(id: Claimant, directory: string = dataDirectory()): void {
  unhold(id, directory);
  removeClaims(directory, id);
}
