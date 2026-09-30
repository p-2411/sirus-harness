import path from 'path';
import { realpathSync } from 'fs';
import type { SessionAgent } from '../../agent';
import type { Message, MessageBlock, NativeSession, SubagentStatus, ThinkingLevel, WorkerContext, WorkerIsolation } from '../../types';
import type { AgentDefinition } from './definitions';

// Subagents: one detached runtime per delegated task, a worker like a
// participant with a record of its own. This file is the process-wide index
// of runs and the change notification the UI subscribes to; the lifecycle is
// in `run.ts` and what a run says about itself is in `report.ts`, both
// imported directly (`run.ts` reads this index, so a re-export of it here
// would close the loop).
//
// Ownership lives on the SessionAgent that spawned a run; this index exists so
// the chat, the notifications and the rewind interlock can see runs they do
// not own.

// The longest one tool call waits on workers, whatever it asked for. Both
// vendors give up on an MCP call that has been silent for five minutes, Codex
// at its tool_timeout_sec and Claude Code at its idle timeout for an HTTP
// server, and the answer of a call they gave up on reaches nobody.
// It lives here rather than beside the waiting in `run.ts` because the
// WaitAgent tool's description reads it as the registry loads, and `run.ts`
// imports the registry by way of the system prompt.
export const TOOL_WAIT_LIMIT_MS = 270_000;

// What the session file keeps of a worker: enough to show its record, tell
// where its branch is, and give its owner the report it never received.
export interface WorkerRecord {
  nativeSession?: NativeSession;
  id: string;
  name?: string;
  description?: string;
  runInBackground?: boolean;
  isolation?: WorkerIsolation;
  baseDirectory?: string;
  startHead?: string;
  definition?: AgentDefinition;
  // The SpawnAgent tool call that started the run, so the UI can decorate it.
  callId: string | null;
  // The participant that spawned the run.
  owner: string;
  model: string;
  // Absent when neither the caller, the definition nor the owner chose one:
  // the worker runs at its model's default.
  thinkingLevel?: ThinkingLevel;
  context: WorkerContext;
  prompt: string;
  // Where the worker runs: the owner's directory, an explicit cwd, or an
  // isolated worktree when requested.
  directory: string;
  // The branch its worktree is on, or null when it works in place.
  branch: string | null;
  status: SubagentStatus;
  startedAt: number;
  finishedAt: number | null;
  // When the run last changed: something streamed in, a message was sent to
  // it, or its status moved. The worker strip shows the freshest run first.
  updatedAt: number;
  // The worker's own record: its tasks, steering messages and responses,
  // including any turns started by SendMessage. Live while it works.
  transcript: Message[];
  finalMessage: string | null;
  changes: string[];
  error: string | null;
  // The context its runtime last reported when its turn ended, in tokens:
  // the figure Claude Code's Agent row gives as the run's tokens. Absent
  // while it works, and for a runtime that reported none.
  tokens?: number;
  // Its report has been delivered to the owner's transcript.
  reported: boolean;
  // The user cleared its line from the worker strip.
  dismissed: boolean;
}

export interface SubagentRun extends WorkerRecord {
  // The session the owning agent belongs to, so the UI can tell two sessions
  // sharing a call id apart.
  sessionId: string;
  // The agent that does the work; null for a run restored from a snapshot,
  // which is a record and nothing more.
  worker: SessionAgent | null;
  // The worker's response as it stands: the content of its assistant entry,
  // mutated in place while it works.
  content: MessageBlock[];
}

const runs = new Map<string, SubagentRun>();
const listeners = new Set<() => void>();
let version = 0;

export function notifySubagents(): void {
  if (progressNotify) {
    clearTimeout(progressNotify);
    progressNotify = null;
  }
  version++;
  for (const listener of listeners) listener();
}

// A change to one run: stamps it and tells the listeners at once.
export function touchSubagent(run: SubagentRun): void {
  run.updatedAt = Date.now();
  notifySubagents();
}

// A working run publishes every chunk its vendor streams, and the worker
// strip re-renders on each one. Progress reaches listeners at most this
// often, like the session's own streaming throttle; a status change goes
// through `notifySubagents` and is never held back.
const PROGRESS_NOTIFY_MS = 100;
let progressNotify: ReturnType<typeof setTimeout> | null = null;

export function notifySubagentProgress(): void {
  if (progressNotify) return;
  progressNotify = setTimeout(() => {
    progressNotify = null;
    notifySubagents();
  }, PROGRESS_NOTIFY_MS);
  progressNotify.unref?.();
}

export function subscribeSubagents(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Monotonic counter for useSyncExternalStore; runs are mutated in place.
export function getSubagentsVersion(): number {
  return version;
}

export function registerSubagent(run: SubagentRun): void {
  runs.set(run.id, run);
}

export function unregisterSubagent(id: string): void {
  runs.delete(id);
}

export function findSubagent(id: string): SubagentRun | undefined {
  return runs.get(id);
}

// Which of the runs `reachable` a typed id or name means, whoever types it:
// the one rule for the /agents commands and for an agent's own tools, which
// differ only in what they can reach (every worker of the session for the
// user, an agent's own for its tools) and in who is acting. An id names one
// run and always works. A name is unique only among one owner's workers, so
// it means the actor's own worker of that name first, and only when the actor
// has none, the one other worker of that name; more than one is refused
// rather than guessed, for the id to settle. Undefined when nothing matches.
export function resolveSubagent(reachable: readonly SubagentRun[], key: string, actor?: string): SubagentRun | undefined {
  const byId = reachable.find(run => run.id === key);
  if (byId) return byId;
  const named = reachable.filter(run => run.name === key);
  const own = named.filter(run => run.owner === actor);
  const matches = own.length > 0 ? own : named;
  if (matches.length > 1) {
    throw new Error(`"${key}" is the name of more than one worker: ${matches.map(run => `${run.id} (@${run.owner})`).join(', ')}. Use an id.`);
  }
  return matches[0];
}

export function findSubagentByCall(callId: string, sessionId?: string): SubagentRun | undefined {
  for (const run of runs.values()) {
    if (run.callId === callId && (sessionId === undefined || run.sessionId === sessionId)) return run;
  }
  return undefined;
}

// Every run of the process, whoever owns it, for the UI.
export function listAllSubagents(): SubagentRun[] {
  return [...runs.values()];
}

export function activeSubagentCount(directory?: string): number {
  const target = directory ? directoryKey(directory) : null;
  let count = 0;
  for (const run of runs.values()) {
    if (run.status === 'working' && (!target || directoryKey(run.directory) === target)) count++;
  }
  return count;
}

function directoryKey(directory: string): string {
  try { return realpathSync(directory); }
  catch { return path.resolve(directory); }
}

// What the session file keeps of one run. The live parts stay behind: the
// agent doing the work, the session it belongs to, and the content array,
// which is the assistant entry of the transcript and would otherwise be
// written twice.
export function workerRecord(run: SubagentRun): WorkerRecord {
  return {
    id: run.id,
    name: run.name,
    description: run.description,
    runInBackground: run.runInBackground,
    isolation: run.isolation,
    baseDirectory: run.baseDirectory,
    startHead: run.startHead,
    definition: run.definition,
    nativeSession: run.worker ? run.worker.nativeSession : run.nativeSession,
    callId: run.callId,
    owner: run.owner,
    model: run.model,
    thinkingLevel: run.thinkingLevel,
    context: run.context,
    prompt: run.prompt,
    directory: run.directory,
    branch: run.branch,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    updatedAt: run.updatedAt,
    transcript: [...run.transcript],
    finalMessage: run.finalMessage,
    changes: [...run.changes],
    error: run.error,
    ...(run.tokens !== undefined ? { tokens: run.tokens } : {}),
    reported: run.reported,
    dismissed: run.dismissed,
  };
}
