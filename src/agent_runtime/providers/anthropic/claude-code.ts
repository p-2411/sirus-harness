import { execFile } from 'child_process';
import { readFileSync, realpathSync, statSync } from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';

// Which Claude Code Sirus runs. The Agent SDK ships one, so Sirus works on a
// machine with none of its own, but the models Claude Code offers and much
// else come with its release, and an installed one updates itself past the
// SDK's. So Sirus runs the user's installed Claude Code when it is the same
// release as the SDK's or a newer one, and the SDK's otherwise. This is the
// one place that decides: the adapter, `/login`, `/usage` and the doctor all
// take the answer from here, so the Claude Code that signs in is the one that
// runs.

// An installed copy and what it said its release is; null when it did not say.
export interface InstalledCopy {
  path: string;
  version: string | null;
}

export interface ClaudeCode {
  path: string;
  // `environment`: the user named it in CLAUDE_CODE_EXECUTABLE, which wins
  // over everything.
  source: 'environment' | 'installed' | 'bundled';
  // The release the SDK's own copy is, null when this install has none.
  bundledVersion: string | null;
  // The installed copies looked at first and not used.
  passedOver: InstalledCopy[];
}

// A native copy answers `--version` in well under a second and one that runs
// on node in about one; a copy that has not answered by then is hung.
const VERSION_TIMEOUT_MS = 10_000;

// What `claude --version` prints starts with the release: `2.1.284 (Claude Code)`.
const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?/;

const require = createRequire(import.meta.url);
const executable = process.platform === 'win32' ? 'claude.exe' : 'claude';

function atLeast(version: string, floor: string): boolean {
  try {
    return Bun.semver.order(version, floor) >= 0;
  } catch {
    // Not a release number Bun can order, so not one to run in place of the SDK's.
    return false;
  }
}

// The per-platform packages that can hold this machine's copy, in the order
// the adapter looks: on Linux both libc variants can sit side by side and the
// wrong one fails only when it runs, so the one matching the system's goes first.
function platformPackages(): string[] {
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  if (process.platform !== 'linux') return [base];
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const musl = !report?.header?.glibcVersionRuntime;
  return musl ? [`${base}-musl`, base] : [base, `${base}-musl`];
}

// The SDK's binary, looked up from the SDK as the adapter does so that an
// install which did not hoist the package is found too.
function sdkBinary(fromSdk: NodeRequire): string | null {
  for (const name of platformPackages()) {
    try {
      return fromSdk.resolve(`${name}/${executable}`);
    } catch {
      // not installed for this variant; try the next
    }
  }
  return null;
}

// The SDK's copy and the release the SDK records it as, read from its manifest
// so that the binary is never run to find out.
let bundledCopy: { path: string; version: string } | null | undefined;

function bundledClaudeCode(): { path: string; version: string } | null {
  if (bundledCopy !== undefined) return bundledCopy;
  bundledCopy = null;
  try {
    const entry = require.resolve('@anthropic-ai/claude-agent-sdk');
    const manifest = JSON.parse(readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')) as { claudeCodeVersion?: string };
    const binary = sdkBinary(createRequire(entry));
    if (binary && manifest.claudeCodeVersion && VERSION.test(manifest.claudeCodeVersion)) {
      bundledCopy = { path: binary, version: manifest.claudeCodeVersion };
    }
  } catch {
    // no SDK, or one without a manifest to read
  }
  return bundledCopy;
}

function readVersion(binary: string): Promise<string | null> {
  return new Promise(resolve => {
    execFile(binary, ['--version'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : VERSION.exec(stdout.trim())?.[0] ?? null);
    });
  });
}

// What each installed copy said its release is, kept for as long as its file
// is the same one: the real path with its modification time and size, so an
// update in place, or a link moved to a newer copy, asks again. Held as the
// pending answer, so launches that start together share one `--version`. What
// the file cannot show is a launcher script's program being updated in place
// (Claude Code's local install is one): such a copy keeps the answer it gave
// until Sirus restarts.
const reported = new Map<string, Promise<string | null>>();

// Where an installed Claude Code can be, in the order to prefer: on the PATH,
// where the native installer puts it, and where the local npm install does.
// The PATH is read from this process's environment: Bun keeps the one it
// started with unless it is told.
function installedPaths(): string[] {
  const home = os.homedir();
  return [
    Bun.which('claude', { PATH: process.env.PATH ?? '' }),
    path.join(home, '.local', 'bin', executable),
    path.join(home, '.claude', 'local', executable),
  ].filter((candidate): candidate is string => candidate !== null);
}

function installedCopies(bundledPath: string | undefined): Promise<InstalledCopy[]> {
  // The SDK's own copy is never an installed one, however it is reached.
  const seen = new Set<string>();
  try {
    if (bundledPath) seen.add(realpathSync(bundledPath));
  } catch {
    // unreadable, so nothing else can be it
  }
  const found: Promise<InstalledCopy>[] = [];
  for (const candidate of installedPaths()) {
    try {
      const real = realpathSync(candidate);
      if (seen.has(real)) continue;
      seen.add(real);
      const { mtimeMs, size } = statSync(real);
      const key = `${real}\0${mtimeMs}\0${size}`;
      if (!reported.has(key)) reported.set(key, readVersion(candidate));
      found.push(reported.get(key)!.then(version => ({ path: candidate, version })));
    } catch {
      // nothing there
    }
  }
  return Promise.all(found);
}

export async function resolveClaudeCode(): Promise<ClaudeCode> {
  const bundled = bundledClaudeCode();
  const bundledVersion = bundled?.version ?? null;
  if (process.env.CLAUDE_CODE_EXECUTABLE) {
    return { path: process.env.CLAUDE_CODE_EXECUTABLE, source: 'environment', bundledVersion, passedOver: [] };
  }
  const passedOver: InstalledCopy[] = [];
  for (const copy of await installedCopies(bundled?.path)) {
    if (copy.version && (!bundled || atLeast(copy.version, bundled.version))) {
      return { path: copy.path, source: 'installed', bundledVersion, passedOver };
    }
    passedOver.push(copy);
  }
  if (!bundled) throw new Error('No Claude Code found: install it, or reinstall Sirus so the copy it ships comes with it');
  return { path: bundled.path, source: 'bundled', bundledVersion, passedOver };
}
