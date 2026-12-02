import { rmSync } from 'fs';
import path from 'path';
import { errorMessage, throwIfAborted } from '../../../abort';
import { projectGit } from '../../../checkpoints';
import { dataDirectory } from '../../../dataDirectory';

const GIT_TIMEOUT_MS = 60_000;

export interface Worktree {
  directory: string;
  branch: string;
  startHead: string;
}

function git(directory: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  return projectGit(directory, args, GIT_TIMEOUT_MS, signal);
}

function worktreePath(sessionId: string, runId: string): string {
  return path.join(dataDirectory(), 'worktrees', sessionId, runId);
}

export async function createWorktree(
  project: string,
  sessionId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<Worktree | null> {
  const directory = worktreePath(sessionId, runId);
  const branch = `sirus/${runId}`;
  throwIfAborted(signal);
  let inside: string;
  try {
    inside = (await git(project, ['rev-parse', '--is-inside-work-tree'], signal)).trim();
  } catch (error) {
    throwIfAborted(signal);
    if (/not a git repository(?:\s|\()/i.test(errorMessage(error))) return null;
    throw new Error(`Could not inspect the repository for the worker: ${errorMessage(error)}`);
  }
  if (inside !== 'true') throw new Error('Could not create a worktree for the worker: the directory is not a Git working tree.');
  let startHead: string;
  try {
    startHead = (await git(project, ['rev-parse', '--verify', 'HEAD'], signal)).trim();
  } catch (error) {
    throwIfAborted(signal);
    throw new Error(`Could not create a worktree for the worker: ${errorMessage(error)}`);
  }
  try {
    await git(project, ['worktree', 'add', '--quiet', '-b', branch, directory, 'HEAD'], signal);
    throwIfAborted(signal);
  } catch (error) {
    await discardWorktree(project, directory);
    await git(project, ['update-ref', '-d', `refs/heads/${branch}`, startHead]).catch(() => {});
    throwIfAborted(signal);
    throw new Error(`Could not create a worktree for the worker: ${errorMessage(error)}`);
  }
  return { directory, branch, startHead };
}

async function discardWorktree(project: string, directory: string): Promise<void> {
  await git(project, ['worktree', 'remove', '--force', directory]).catch(() => {});
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
  }
  await git(project, ['worktree', 'prune']).catch(() => {});
}

export async function removeUnchangedWorktree(project: string, worktree: Worktree): Promise<boolean> {
  try {
    const head = (await git(worktree.directory, ['rev-parse', 'HEAD'])).trim();
    const status = await git(worktree.directory, ['status', '--porcelain', '--untracked-files=all']);
    if (head !== worktree.startHead || status.trim()) return false;
    await git(project, ['worktree', 'remove', worktree.directory]);
  } catch {
    return false;
  }
  await git(project, ['update-ref', '-d', `refs/heads/${worktree.branch}`, worktree.startHead]).catch(() => undefined);
  return true;
}

export async function worktreeChanges(worktree: Worktree): Promise<string[]> {
  try {
    const changed = await git(worktree.directory, ['diff', '--name-only', '-z', worktree.startHead]);
    const untracked = await git(worktree.directory, ['ls-files', '--others', '--exclude-standard', '-z']);
    return [...new Set([...changed.split('\0'), ...untracked.split('\0')].filter(Boolean))];
  } catch {
    return [];
  }
}
