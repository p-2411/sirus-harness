import { execFile } from 'child_process';
import { readFileSync, realpathSync, statSync } from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';

export interface InstalledCopy {
  path: string;
  version: string | null;
}

export interface ClaudeCode {
  path: string;
  source: 'environment' | 'installed' | 'bundled';
  bundledVersion: string | null;
  passedOver: InstalledCopy[];
}

const VERSION_TIMEOUT_MS = 10_000;

const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?/;

const require = createRequire(import.meta.url);
const executable = process.platform === 'win32' ? 'claude.exe' : 'claude';

function atLeast(version: string, floor: string): boolean {
  try {
    return Bun.semver.order(version, floor) >= 0;
  } catch {
    return false;
  }
}

function platformPackages(): string[] {
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  if (process.platform !== 'linux') return [base];
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const musl = !report?.header?.glibcVersionRuntime;
  return musl ? [`${base}-musl`, base] : [base, `${base}-musl`];
}

function sdkBinary(fromSdk: NodeRequire): string | null {
  for (const name of platformPackages()) {
    try {
      return fromSdk.resolve(`${name}/${executable}`);
    } catch {
    }
  }
  return null;
}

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

const reported = new Map<string, Promise<string | null>>();

// Pass PATH explicitly because Bun.which otherwise caches the startup PATH.
function installedPaths(): string[] {
  const home = os.homedir();
  return [
    Bun.which('claude', { PATH: process.env.PATH ?? '' }),
    path.join(home, '.local', 'bin', executable),
    path.join(home, '.claude', 'local', executable),
  ].filter((candidate): candidate is string => candidate !== null);
}

function installedCopies(bundledPath: string | undefined): Promise<InstalledCopy[]> {
  const seen = new Set<string>();
  try {
    if (bundledPath) seen.add(realpathSync(bundledPath));
  } catch {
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
