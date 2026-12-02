import crypto from 'crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import { dataDirectory } from '../dataDirectory';
import { processExists } from './processStart';

export function readJson(filePath: string): unknown | null {
  const read = readJsonFile(filePath);
  return read.ok ? read.value : null;
}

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

export function describeFileError(error: unknown): string {
  const message = (error as Error).message ?? String(error);
  const parts = /^(\w+): ([^,]+)/.exec(message);
  return parts ? `${parts[2]} (${parts[1]})` : message;
}

function temporaryPathFor(filePath: string): string {
  return `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
}

const TEMPORARY_FILE = /\.(\d+)\.[^./]+\.tmp$/;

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
    }
  }
}

function revisionOf(stat: { ino: bigint; mtimeNs: bigint; size: bigint }): string {
  return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

export const UNREADABLE: unique symbol = Symbol('unreadable');
export type Unreadable = typeof UNREADABLE;

export function fileRevision(filePath: string): string | null | Unreadable {
  try {
    return revisionOf(statSync(filePath, { bigint: true }));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : UNREADABLE;
  }
}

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
      }
    }
  }
}

export function writeJson(filePath: string, value: unknown): boolean {
  return writeJsonRevision(filePath, value) !== null;
}

export function createJson(filePath: string, value: unknown): 'created' | 'exists' | 'failed' {
  const temporaryPath = temporaryPathFor(filePath);
  try {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // Hard-link from temp file for atomic create-if-not-exists with full content.
    linkSync(temporaryPath, filePath);
    return 'created';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'failed';
  } finally {
    try {
      unlinkSync(temporaryPath);
    } catch {
    }
  }
}

export interface CachedJsonFile<T> {
  read(): T;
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
      cached = { file, revision: writeJsonRevision(file, serialize(next)) ?? revision, value: next };
    },
  };
}

export function setAside(filePath: string): boolean {
  try {
    renameSync(filePath, `${filePath}.unreadable-${Date.now()}`);
    return true;
  } catch {
    return !existsSync(filePath);
  }
}
