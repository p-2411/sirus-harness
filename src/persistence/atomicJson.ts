import crypto from 'crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import { dataDirectory } from '../dataDirectory';
import { processExists } from './processStart';

// Every file Sirus owns is read and written through here: a missing or
// unreadable file is `null` rather than a throw (`readJsonFile` says which of
// the two it was, and whether the file was malformed), and a write lands whole
// or not at all. Failure is a `false`, never an exception, so a full disk or a
// read-only home never takes the app down.

export function readJson(filePath: string): unknown | null {
  const read = readJsonFile(filePath);
  return read.ok ? read.value : null;
}

// What a file holds, or why nothing was taken from it, and what the system or
// the parser said, for a person to read. Only `malformed` says anything of the
// file itself: one that is not there, or that could not be read just now, may
// be fine at the next look, and must not be treated as damaged.
export type JsonRead = { ok: true; value: unknown } | { ok: false; why: 'missing' | 'unreadable' | 'malformed'; error: string };

export function readJsonFile(filePath: string): JsonRead {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const why = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
    return { ok: false, why, error: describeFileError(error) };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, why: 'malformed', error: (error as Error).message };
  }
}

// What the system said of a file it would not read, without the path it
// repeats: "permission denied (EACCES)".
export function describeFileError(error: unknown): string {
  const message = (error as Error).message ?? String(error);
  const parts = /^(\w+): ([^,]+)/.exec(message);
  return parts ? `${parts[2]} (${parts[1]})` : message;
}

// Where a write is staged before it is published: `<file>.<pid>.<random>.tmp`.
// The pid says whose it is, so that the temporary file of a process that died
// mid-write can be told from one still being written (`removeAbandonedTemporaries`).
function temporaryPathFor(filePath: string): string {
  return `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
}

const TEMPORARY_FILE = /\.(\d+)\.[^./]+\.tmp$/;

// A process killed between staging a file and publishing it leaves the staged
// copy behind. Those of processes that are gone are removed; a process that is
// running may be in the middle of its write.
export function removeAbandonedTemporaries(directory: string): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = TEMPORARY_FILE.exec(name)?.[1];
    if (pid === undefined || processExists(Number(pid))) continue;
    try {
      unlinkSync(path.join(directory, name));
    } catch {
      // Another window swept it first, or the disk refused: it is only litter.
    }
  }
}

// Names one version of a file. A write replaces the file whole, so each write
// is a new inode; the time and size tell apart an inode the filesystem hands
// out again. Two reads that give the same revision saw the same file.
function revisionOf(stat: { ino: bigint; mtimeNs: bigint; size: bigint }): string {
  return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

// What a look at a file that failed says of it: nothing, neither that it is
// there nor that it is gone, as with `readJsonFile`'s `unreadable`.
export const UNREADABLE: unique symbol = Symbol('unreadable');
export type Unreadable = typeof UNREADABLE;

// The revision of the file as it is now, null when there is none, or
// `UNREADABLE` when it could not be looked at.
export function fileRevision(filePath: string): string | null | Unreadable {
  try {
    return revisionOf(statSync(filePath, { bigint: true }));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : UNREADABLE;
  }
}

// Writes the value and returns the revision of the file it published, or null
// when the write failed. The revision is taken from the temporary file before
// the rename, which keeps its inode, time and size, so it names this write
// even if another process replaces the file an instant later.
export function writeJsonRevision(filePath: string, value: unknown): string | null {
  const directory = path.dirname(filePath);
  const temporaryPath = temporaryPathFor(filePath);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    const revision = revisionOf(statSync(temporaryPath, { bigint: true }));
    renameSync(temporaryPath, filePath);
    return revision;
  } catch {
    return null;
  } finally {
    if (existsSync(temporaryPath)) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // A failed cleanup should not turn persistence into an app failure.
      }
    }
  }
}

export function writeJson(filePath: string, value: unknown): boolean {
  return writeJsonRevision(filePath, value) !== null;
}

// Creates the file only if there is none, and says which happened. Of any
// number of processes creating the same path at once exactly one gets
// 'created', the rest 'exists': the value is written whole to a temporary file
// and hard-linked into place, and a link fails where the name is taken, so
// there is no moment at which the path exists without its content.
export function createJson(filePath: string, value: unknown): 'created' | 'exists' | 'failed' {
  const temporaryPath = temporaryPathFor(filePath);
  try {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    linkSync(temporaryPath, filePath);
    return 'created';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'failed';
  } finally {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // Nothing to clean up after a failed write.
    }
  }
}

// A file under the data directory kept in memory for the caches the UI
// consults on every render. Another window writes the same file, so each read
// looks at the file's revision, one stat, and parses it again only when it
// changed, or when the data directory did, as it does between tests. A write
// is a change to the file as it stands now rather than to this window's copy
// of it, so a caller changes only its own part (one vendor's list, one
// model's facts) and what another window wrote to the rest stays. Two windows
// writing in the same instant can still lose one change; these are caches
// that the next report fills again, so nothing locks them.
export interface CachedJsonFile<T> {
  read(): T;
  // Applies `change` to what the file holds now and writes the result. A
  // change that hands back the value it was given writes nothing.
  update(change: (current: T) => T): void;
}

export function cachedJsonFile<T>(
  name: string,
  parse: (stored: unknown) => T,
  serialize: (value: T) => unknown = value => value,
): CachedJsonFile<T> {
  let cached: { file: string; revision: string | null | Unreadable; value: T } | null = null;
  const current = () => {
    const file = path.join(dataDirectory(), name);
    const revision = fileRevision(file);
    // A file that could not be looked at just now says nothing of what it
    // holds, so what was last read stands.
    if (cached?.file === file && (revision === UNREADABLE || cached.revision === revision)) return cached;
    cached = { file, revision, value: parse(readJson(file)) };
    return cached;
  };
  return {
    read: () => current().value,
    update(change) {
      const { file, revision, value } = current();
      const next = change(value);
      if (next === value) return;
      // A failed write leaves the file as it was: this window keeps its
      // change in memory until another window writes the file.
      cached = { file, revision: writeJsonRevision(file, serialize(next)) ?? revision, value: next };
    },
  };
}

// A file that is there but that this build cannot read, a hand edit that broke
// the JSON or a version it does not know, is renamed beside itself before
// anything is written over it, so what it held can still be recovered. True
// once nothing is left at the path; a caller that gets `false` must not write.
export function setAside(filePath: string): boolean {
  try {
    renameSync(filePath, `${filePath}.unreadable-${Date.now()}`);
    return true;
  } catch {
    return !existsSync(filePath);
  }
}
