import path from 'path';
import { realpathSync } from 'fs';
import type { SessionAgent } from '../../agent';
import type { Message, MessageBlock, NativeSession, SubagentStatus, ThinkingLevel, WorkerContext, WorkerIsolation } from '../../types';
import type { AgentDefinition } from './definitions';

// Under both vendors' 5-minute MCP call idle timeout.
export const TOOL_WAIT_LIMIT_MS = 270_000;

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
  callId: string | null;
  owner: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  context: WorkerContext;
  prompt: string;
  directory: string;
  branch: string | null;
  status: SubagentStatus;
  startedAt: number;
  finishedAt: number | null;
  updatedAt: number;
  transcript: Message[];
  finalMessage: string | null;
  changes: string[];
  error: string | null;
  tokens?: number;
  reported: boolean;
  dismissed: boolean;
}

export interface SubagentRun extends WorkerRecord {
  sessionId: string;
  worker: SessionAgent | null;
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

export function touchSubagent(run: SubagentRun): void {
  run.updatedAt = Date.now();
  notifySubagents();
}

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
