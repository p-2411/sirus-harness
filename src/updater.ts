import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import manifest from '../package.json';
import { abortReason, throwIfAborted } from './abort';
import { readJson } from './persistence/atomicJson';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
const OUTPUT_LIMIT = 64 * 1024;

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type UpdateCommandRunner = (
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<CommandResult>;

// Where this Sirus stands on updates, the one state the sidebar's notice and
// `/update` both read. `running` is the version this process started as;
// `installed` is the one its package holds on disk now, which an npm install
// replaces under a running process, so it is what the next start runs.
export type UpdateState =
  // Running from a git checkout, which git updates: nothing is offered.
  | { kind: 'source'; running: string }
  // Nothing newer anywhere.
  | { kind: 'current'; running: string; installed: string; latest: string }
  // npm has a release newer than the one installed: `/update` installs it.
  | { kind: 'available'; running: string; installed: string; latest: string }
  // The newest release is installed, and a restart runs it.
  | { kind: 'restart'; running: string; installed: string; latest: string };

// The state of an installed Sirus, which `/update` can act on.
export type InstallState = Exclude<UpdateState, { kind: 'source' }>;

// What `/update` did, and where that leaves Sirus.
export interface UpdateOutcome {
  updated: boolean;
  state: InstallState;
}

export interface UpdateOptions {
  currentVersion?: string;
  packageRoot?: string;
  run?: UpdateCommandRunner;
}

function appendLimited(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length > OUTPUT_LIMIT ? combined.slice(-OUTPUT_LIMIT) : combined;
}

async function runNpm(
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs: number = UPDATE_TIMEOUT_MS,
): Promise<CommandResult> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const npmExecutable = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const child = spawn(npmExecutable, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill();
      reject(error);
    };
    const onAbort = () => fail(abortReason(signal!));
    const timer = setTimeout(() => fail(new Error('Sirus update timed out')), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout = appendLimited(stdout, chunk); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr = appendLimited(stderr, chunk); });
    child.on('error', error => fail(new Error(`Could not run npm: ${error.message}`)));
    child.on('exit', code => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: code ?? 1, stdout, stderr });
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parsePublishedVersion(output: string): string {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    value = output.trim();
  }
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) {
    throw new Error(`npm returned an invalid Sirus version: ${output.trim() || '(empty output)'}`);
  }
  return value;
}

export function isSourceCheckout(packageRoot: string = PACKAGE_ROOT): boolean {
  return existsSync(path.join(packageRoot, '.git'));
}

function parseVersion(version: string): { core: number[]; prerelease: string[] } {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) throw new Error(`Invalid Sirus version: ${version}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split('.') ?? [],
  };
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseVersion(candidate);
  const installed = parseVersion(current);
  for (let index = 0; index < next.core.length; index++) {
    if (next.core[index] !== installed.core[index]) return next.core[index] > installed.core[index];
  }
  if (next.prerelease.length === 0) return installed.prerelease.length > 0;
  if (installed.prerelease.length === 0) return false;
  const identifiers = Math.max(next.prerelease.length, installed.prerelease.length);
  for (let index = 0; index < identifiers; index++) {
    const candidateIdentifier = next.prerelease[index];
    const currentIdentifier = installed.prerelease[index];
    if (candidateIdentifier === undefined) return false;
    if (currentIdentifier === undefined) return true;
    if (candidateIdentifier === currentIdentifier) continue;
    const candidateNumeric = /^\d+$/.test(candidateIdentifier);
    const currentNumeric = /^\d+$/.test(currentIdentifier);
    if (candidateNumeric && currentNumeric) return Number(candidateIdentifier) > Number(currentIdentifier);
    if (candidateNumeric !== currentNumeric) return !candidateNumeric;
    return candidateIdentifier > currentIdentifier;
  }
  return false;
}

// The version the package on disk holds; the running one when it cannot be
// read, as when the package is not where this process was started from.
function installedVersion(packageRoot: string, running: string): string {
  const version = (readJson(path.join(packageRoot, 'package.json')) as { version?: unknown } | null)?.version;
  return typeof version === 'string' && VERSION_PATTERN.test(version) ? version : running;
}

function stateOf(running: string, installed: string, latest: string): InstallState {
  if (isNewerVersion(latest, installed)) return { kind: 'available', running, installed, latest };
  if (isNewerVersion(installed, running)) return { kind: 'restart', running, installed, latest };
  return { kind: 'current', running, installed, latest };
}

// Everything that shows the update state hears each new one: a check, and an
// install `/update` just made, which the sidebar shows at once rather than at
// its next hourly check.
const listeners = new Set<(state: UpdateState) => void>();

export function onUpdateState(listener: (state: UpdateState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function published<T extends UpdateState>(state: T): T {
  for (const listener of listeners) listener(state);
  return state;
}

// What npm has, against what is installed and running. Never for a source
// checkout, which npm does not update.
async function installState(
  running: string,
  packageRoot: string,
  run: UpdateCommandRunner,
  signal?: AbortSignal,
): Promise<InstallState> {
  const lookup = await run(['view', manifest.name, 'version', '--json'], signal);
  if (lookup.code !== 0) {
    throw new Error(`Could not check for updates: ${lookup.stderr.trim() || lookup.stdout.trim() || `npm exited ${lookup.code}`}`);
  }
  return published(stateOf(running, installedVersion(packageRoot, running), parsePublishedVersion(lookup.stdout)));
}

export async function checkSirusUpdate(
  signal?: AbortSignal,
  options: UpdateOptions = {},
): Promise<UpdateState> {
  const running = options.currentVersion ?? manifest.version;
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  if (isSourceCheckout(packageRoot)) return published({ kind: 'source', running });
  return installState(running, packageRoot, options.run ?? ((args, runnerSignal) => runNpm(args, runnerSignal, 10_000)), signal);
}

export async function updateSirus(
  notify: (text: string) => void = () => void 0,
  signal?: AbortSignal,
  options: UpdateOptions = {},
): Promise<UpdateOutcome> {
  const running = options.currentVersion ?? manifest.version;
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const run = options.run ?? runNpm;

  if (isSourceCheckout(packageRoot)) {
    throw new Error('This Sirus instance is running from a source checkout. Update it with git pull, then npm install.');
  }

  notify('Checking npm for a newer Sirus release…');
  const state = await installState(running, packageRoot, run, signal);
  if (state.kind !== 'available') return { updated: false, state };

  notify(`Updating Sirus ${state.installed} → ${state.latest}…`);
  const install = await run([
    'install', '--global', `${manifest.name}@${state.latest}`, '--no-fund', '--no-audit',
  ], signal);
  if (install.code !== 0) {
    throw new Error(`Sirus update failed: ${install.stderr.trim() || install.stdout.trim() || `npm exited ${install.code}`}`);
  }
  return { updated: true, state: published(stateOf(running, installedVersion(packageRoot, running), state.latest)) };
}
