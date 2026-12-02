import crypto from 'crypto';
import { execFile } from 'child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { dataDirectory } from './dataDirectory';
import type { ImageBlock, ImageMediaType } from './agent_runtime/types';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const EXTENSIONS: Record<ImageMediaType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const CLIPBOARD_TIMEOUT_MS = 15_000;
class ClipboardImageUnavailableError extends Error {}

export function imagesDirectory(): string {
  return path.join(dataDirectory(), 'images');
}

export function detectImageType(bytes: Buffer): ImageMediaType | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('latin1') === 'GIF87a' || bytes.subarray(0, 6).toString('latin1') === 'GIF89a')) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function describeImage(image: ImageBlock): string {
  return `image · ${formatBytes(image.bytes)} · ${EXTENSIONS[image.mediaType]}`;
}

function storeImage(bytes: Buffer, source: string): ImageBlock {
  const mediaType = detectImageType(bytes);
  if (!mediaType) throw new Error(`${source} is not a PNG, JPEG, GIF, or WebP image.`);
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`${source} is ${formatBytes(bytes.length)}; images are limited to ${formatBytes(MAX_IMAGE_BYTES)}.`);
  }
  const directory = imagesDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, `${crypto.randomUUID()}.${EXTENSIONS[mediaType]}`);
  writeFileSync(target, bytes, { mode: 0o600 });
  return { type: 'image', path: target, mediaType, bytes: bytes.length };
}

function typedPath(text: string, directory: string): string {
  const trimmed = text.trim();
  const quoted = /^(['"])(.+)\1$/.exec(trimmed);
  const file = quoted ? quoted[2] : trimmed;
  const resolve = (candidate: string) => path.resolve(directory, candidate === '~' || candidate.startsWith('~/')
    ? path.join(os.homedir(), candidate.slice(1))
    : candidate);
  const literal = resolve(file);
  if (quoted || !file.includes('\\') || existsSync(literal)) return literal;
  return resolve(file.replace(/\\(.)/g, '$1'));
}

function readImageFile(file: string, noFollow: boolean, validate: (size: number) => void): Buffer {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error('Not a regular file.');
    validate(stat.size);
    const buffer = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    validate(bytes);
    return buffer.subarray(0, bytes);
  } finally {
    closeSync(descriptor);
  }
}

export function attachImageFile(file: string, directory: string = process.cwd()): ImageBlock {
  const resolved = typedPath(file, directory);
  let bytes: Buffer;
  try {
    bytes = readImageFile(resolved, false, size => {
      if (size > MAX_IMAGE_BYTES) {
        throw new RangeError(`${resolved} is ${formatBytes(size)}; images are limited to ${formatBytes(MAX_IMAGE_BYTES)}.`);
      }
    });
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new Error(`Could not read ${resolved}.`);
  }
  return storeImage(bytes, resolved);
}

function readStoredImage(image: ImageBlock): { resolved: string; bytes: Buffer } {
  const root = path.resolve(imagesDirectory());
  const resolved = path.resolve(image.path);
  if (path.dirname(resolved) !== root) {
    throw new Error('Attached image path is outside the Sirus image store.');
  }
  const stat = lstatSync(resolved);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Attached image is not a regular stored file.');
  const bytes = readImageFile(resolved, true, size => {
    if (size > MAX_IMAGE_BYTES || size !== image.bytes) {
      throw new Error('Attached image no longer matches its stored metadata.');
    }
  });
  if (bytes.length > MAX_IMAGE_BYTES || bytes.length !== image.bytes || detectImageType(bytes) !== image.mediaType) {
    throw new Error('Attached image no longer matches its stored metadata.');
  }
  return { resolved, bytes };
}

export function validatedImagePath(image: ImageBlock): string {
  return readStoredImage(image).resolved;
}

export function imageData(image: ImageBlock): string {
  return readStoredImage(image).bytes.toString('base64');
}

export function removeStoredImage(image: ImageBlock): void {
  try {
    unlinkSync(validatedImagePath(image));
  } catch {
  }
}

export function imageDataUrl(image: ImageBlock): string {
  return `data:${image.mediaType};base64,${imageData(image)}`;
}

function run(command: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: CLIPBOARD_TIMEOUT_MS, maxBuffer: MAX_IMAGE_BYTES * 2, encoding: 'buffer' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function clipboardImageFile(directory: string): Promise<string> {
  const target = path.join(directory, 'clipboard.png');
  if (process.platform === 'darwin') {
    try {
      await run('osascript', [
        '-e', 'set png to (the clipboard as «class PNGf»)',
        '-e', `set f to open for access POSIX file ${JSON.stringify(target)} with write permission`,
        '-e', 'set eof f to 0',
        '-e', 'write png to f',
        '-e', 'close access f',
      ]);
    } catch {
      try { unlinkSync(target); } catch {}
      throw new ClipboardImageUnavailableError('The clipboard does not contain an image.');
    }
    return target;
  }
  if (process.platform === 'linux') {
    const attempts: Array<[string, string[]]> = process.env.WAYLAND_DISPLAY
      ? [['wl-paste', ['--type', 'image/png']], ['xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']]]
      : [['xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']], ['wl-paste', ['--type', 'image/png']]];
    let missing = 0;
    for (const [command, args] of attempts) {
      try {
        const bytes = await run(command, args);
        if (bytes.length === 0) continue;
        writeFileSync(target, bytes, { mode: 0o600 });
        return target;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing++;
      }
    }
    throw new ClipboardImageUnavailableError(missing === attempts.length
      ? 'Reading clipboard images needs wl-paste (Wayland) or xclip (X11) installed.'
      : 'The clipboard does not contain an image.');
  }
  throw new ClipboardImageUnavailableError(`Clipboard images are not supported on ${process.platform}.`);
}

async function attachClipboardImage(): Promise<ImageBlock> {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'sirus-clipboard-'));
  try {
    const file = await clipboardImageFile(directory);
    return storeImage(readFileSync(file), 'The clipboard image');
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
    }
  }
}

export async function readClipboard(): Promise<ImageBlock | string> {
  try {
    return await attachClipboardImage();
  } catch (imageError) {
    if (!(imageError instanceof ClipboardImageUnavailableError)) throw imageError;
    try {
      if (process.platform === 'darwin') return (await run('pbpaste', [])).toString('utf8');
      if (process.platform === 'linux') {
        const [command, args] = process.env.WAYLAND_DISPLAY
          ? ['wl-paste', ['--no-newline']] as const
          : ['xclip', ['-selection', 'clipboard', '-o']] as const;
        return (await run(command, [...args])).toString('utf8');
      }
    } catch {}
    throw imageError;
  }
}
