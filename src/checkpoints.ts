import crypto from 'crypto';
import { execFile } from 'child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import { errorMessage } from './abort';
import { dataDirectory } from './dataDirectory';

export interface Checkpoint {
  id: string;
  seq: number;
  summary: string;
  createdAt: number;
  changes?: AgentFileChange[];
}

export interface AgentFileChange {
  path: string;
  before: string | null;
  after: string | null;
  conflict?: string;
}

export interface RestoredFiles {
  restored: string[];
  removed: string[];
  conflicts: string[];
}

const GIT_TIMEOUT_MS = 120_000;
const SUMMARY_LENGTH = 60;

let enabled = false;
const failures = new Map<string, string>();
const locks = new Map<string, Promise<unknown>>();

export function enableCheckpoints(on: boolean = true): void {
  enabled = on;
}

export function checkpointsEnabled(): boolean {
  return enabled;
}

export function checkpointFailure(directory: string): string | null {
  return failures.get(path.resolve(directory)) ?? null;
}

export function checkpointSummary(text: string): string {
  const line = text.split('\n').map(part => part.trim()).find(Boolean) ?? '';
  return line.length > SUMMARY_LENGTH ? `${line.slice(0, SUMMARY_LENGTH - 1)}…` : line;
}

export function checkpointRepository(directory: string): string {
  const key = crypto.createHash('sha256').update(path.resolve(directory)).digest('hex').slice(0, 16);
  return path.join(dataDirectory(), 'checkpoints', key);
}

// Strip inherited Git hook env vars so shadow git never touches the project repo.
function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
  ]) delete (env as NodeJS.ProcessEnv)[key];
  return env;
}

function git(directory: string, args: readonly string[]): Promise<string> {
  const gitDirectory = checkpointRepository(directory);
  return new Promise((resolve, reject) => {
    execFile('git', ['--git-dir', gitDirectory, '--work-tree', directory, '--literal-pathspecs', ...args], {
      cwd: directory,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: gitEnvironment(),
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.trim() || error.message;
        reject(new Error(`git ${args[0]} failed: ${detail}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

function withRepository<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const key = checkpointRepository(directory);
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  locks.set(key, next.catch(() => void 0));
  return next;
}

const REPOSITORY_CONFIG: ReadonlyArray<[string, string]> = [
  ['gc.auto', '0'],
  ['core.hooksPath', '/dev/null'],
  ['commit.gpgsign', 'false'],
  ['user.name', 'Sirus'],
  ['user.email', 'sirus@localhost'],
];

// Use !working-tree-encoding (unspecified) instead of unset, which older git rejects.
const EXACT_BYTES_ATTRIBUTES = '* -text -filter -ident !working-tree-encoding\n';

async function ensureRepository(directory: string): Promise<void> {
  const gitDirectory = checkpointRepository(directory);
  if (!existsSync(path.join(gitDirectory, 'HEAD'))) {
    mkdirSync(gitDirectory, { recursive: true, mode: 0o700 });
    await git(directory, ['init', '-q']);
    for (const [key, value] of REPOSITORY_CONFIG) await git(directory, ['config', key, value]);
    writeFileSync(path.join(gitDirectory, 'directory'), `${path.resolve(directory)}\n`, 'utf8');
  }
  const root = path.join(gitDirectory, 'root');
  if (!existsSync(root)) writeFileSync(root, realpathSync(directory), { mode: 0o600 });
  const attributes = path.join(gitDirectory, 'info', 'attributes');
  if (!existsSync(attributes)) {
    mkdirSync(path.dirname(attributes), { recursive: true });
    writeFileSync(attributes, EXACT_BYTES_ATTRIBUTES, 'utf8');
  }
}

export function projectGit(
  directory: string,
  args: readonly string[],
  timeoutMs: number = GIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', directory, ...args], {
      cwd: directory,
      timeout: timeoutMs,
      signal,
      maxBuffer: 64 * 1024 * 1024,
      env: gitEnvironment(),
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
  });
}

async function checkpointFiles(directory: string): Promise<string> {
  try {
    await projectGit(directory, ['rev-parse', '--is-inside-work-tree']);
    return await projectGit(directory, ['ls-files', '-co', '--exclude-standard', '-z', '--', '.']);
  } catch {
    return git(directory, ['ls-files', '-co', '--exclude-standard', '-z', '--', '.']);
  }
}

async function commitDirectory(directory: string, message: string): Promise<string> {
  await ensureRepository(directory);
  const gitDirectory = checkpointRepository(directory);
  const pathspecFile = path.join(gitDirectory, `pathspec-${process.pid}-${crypto.randomUUID()}`);
  try {
    const files = (await checkpointFiles(directory)).split('\0').filter(file => {
      if (!file) return false;
      try {
        const stat = lstatSync(path.join(directory, file));
        return stat.isFile() || stat.isSymbolicLink();
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
        throw error;
      }
    });
    const writePathspecs = (paths: string[]) =>
      writeFileSync(pathspecFile, paths.join('\0'), { encoding: 'utf8', mode: 0o600 });
    const listed = new Set(files);
    const stale = (await git(directory, ['ls-files', '-z'])).split('\0')
      .filter(file => file && !listed.has(file));
    if (stale.length > 0) {
      writePathspecs(stale);
      await git(directory, [
        'rm', '-q', '-f', '--cached', '--ignore-unmatch', `--pathspec-from-file=${pathspecFile}`, '--pathspec-file-nul',
      ]);
    }
    if (files.length > 0) {
      writePathspecs(files);
      await git(directory, ['add', '-f', `--pathspec-from-file=${pathspecFile}`, '--pathspec-file-nul']);
    }
    await git(directory, ['commit', '-q', '--allow-empty', '--no-verify', '-m', message]);
    return (await git(directory, ['rev-parse', 'HEAD'])).trim();
  } finally {
    try {
      unlinkSync(pathspecFile);
    } catch {
    }
  }
}

export async function captureCheckpoint(
  directory: string,
  summary: string,
): Promise<{ id: string; createdAt: number } | null> {
  if (!enabled) return null;
  const key = path.resolve(directory);
  try {
    const id = await withRepository(directory, () => commitDirectory(directory, summary || 'checkpoint'));
    failures.delete(key);
    return { id, createdAt: Date.now() };
  } catch (error) {
    failures.set(key, errorMessage(error));
    return null;
  }
}

export function isCheckpointId(id: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(id);
}

export function contentFingerprint(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function checkpointPath(directory: string, file: string): string | null {
  const relative = path.relative(path.resolve(directory), path.resolve(directory, file));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  if (relative.split(path.sep).includes('.git')) return null;
  return relative;
}

export function fileFingerprint(directory: string, file: string): string | null {
  const root = path.join(checkpointRepository(directory), 'root');
  if (lstatSync(directory).isSymbolicLink() || !existsSync(root) || readFileSync(root, 'utf8') !== realpathSync(directory)) {
    throw new Error('Project directory moved or became a symlink.');
  }
  const relative = checkpointPath(directory, file);
  if (!relative) throw new Error('Path is outside the project.');
  let current = path.resolve(directory);
  const parts = relative.split(path.sep);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error('Path is a symlink or directory.');
    }
  }
  return contentFingerprint(readFileSync(current));
}

interface RestoreTarget {
  file: string;
  expected: string | null;
  content: Buffer | null;
  mode: number;
}

function readBlob(directory: string, id: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['--git-dir', checkpointRepository(directory), 'cat-file', 'blob', id], {
      cwd: directory, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
      env: gitEnvironment(), encoding: 'buffer',
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

async function restorationPlan(directory: string, id: string, changes: readonly AgentFileChange[]): Promise<{
  result: RestoredFiles; targets: RestoreTarget[];
}> {
  const root = path.join(checkpointRepository(directory), 'root');
  if (changes.length && (!existsSync(root) || readFileSync(root, 'utf8') !== realpathSync(directory) || lstatSync(directory).isSymbolicLink())) {
    throw new Error('The project directory moved or became a symlink; no files were restored.');
  }
  await git(directory, ['rev-parse', '--verify', `${id}^{commit}`]);
  const tree = new Map<string, { id: string; mode: string }>();
  for (const entry of (await git(directory, ['ls-tree', '-r', '-z', id])).split('\0')) {
    const match = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (match) tree.set(match[3], { id: match[2], mode: match[1] });
  }
  const byFile = new Map<string, AgentFileChange[]>();
  for (const change of changes) {
    const file = checkpointPath(directory, change.path);
    if (!file) continue;
    const history = byFile.get(file) ?? [];
    history.push(change);
    byFile.set(file, history);
  }
  const result: RestoredFiles = { restored: [], removed: [], conflicts: [] };
  const targets: RestoreTarget[] = [];
  for (const [file, history] of byFile) {
    const original = tree.get(file);
    const content = original ? await readBlob(directory, original.id) : null;
    const before = content === null ? null : contentFingerprint(content);
    let expected = before;
    let conflict = !!original && !['100644', '100755'].includes(original.mode);
    for (const change of history) {
      if (change.conflict || change.before !== expected) conflict = true;
      expected = change.after;
    }
    try {
      const current = fileFingerprint(directory, file);
      if (current === before) continue;
      if (current !== expected) conflict = true;
    } catch { conflict = true; }
    if (conflict) { result.conflicts.push(file); continue; }
    (content === null ? result.removed : result.restored).push(file);
    targets.push({ file, expected, content, mode: original?.mode === '100755' ? 0o755 : 0o644 });
  }
  return { result, targets };
}

export function previewCheckpoint(directory: string, id: string, changes: readonly AgentFileChange[] = []): Promise<RestoredFiles> {
  if (!isCheckpointId(id)) return Promise.reject(new Error('Invalid checkpoint identifier.'));
  return withRepository(directory, async () => (await restorationPlan(directory, id, changes)).result);
}

export function restoreCheckpoint(directory: string, id: string, changes: readonly AgentFileChange[] = []): Promise<RestoredFiles> {
  if (!isCheckpointId(id)) return Promise.reject(new Error('Invalid checkpoint identifier.'));
  return withRepository(directory, async () => {
    const { result, targets } = await restorationPlan(directory, id, changes);
    for (const target of targets) {
      try {
        if (fileFingerprint(directory, target.file) !== target.expected) throw new Error('File changed.');
        const filename = path.join(directory, target.file);
        if (target.content === null) unlinkSync(filename);
        else {
          mkdirSync(path.dirname(filename), { recursive: true });
          const temporary = path.join(path.dirname(filename), `.sirus-rewind-${crypto.randomUUID()}`);
          try {
            writeFileSync(temporary, target.content, { flag: 'wx', mode: target.mode });
            if (fileFingerprint(directory, target.file) !== target.expected) throw new Error('File changed.');
            renameSync(temporary, filename);
          } finally {
            try { unlinkSync(temporary); } catch {}
          }
        }
      } catch {
        result.restored = result.restored.filter(file => file !== target.file);
        result.removed = result.removed.filter(file => file !== target.file);
        result.conflicts.push(target.file);
      }
    }
    return result;
  });
}
