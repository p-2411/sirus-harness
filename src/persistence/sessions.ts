import crypto from 'crypto';
import { existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'fs';
import path from 'path';
import { z } from 'zod';
import { isCheckpointId } from '../checkpoints';
import { dataDirectory } from '../dataDirectory';
import {
  DEFAULT_PARTICIPANT,
  failOpenToolCalls,
  IMAGE_MEDIA_TYPES,
  PERMISSION_MODES,
  SUBAGENT_STATUSES,
  THINKING_LEVELS,
  TOOL_CALL_OUTCOMES,
  TOOL_CALL_STATUSES,
  TOOL_KINDS,
  WORKER_CONTEXTS,
  WORKER_ISOLATIONS,
  type Message,
  type MessageBlock,
  type ToolCallBlock,
} from '../agent_runtime/types';
import type { SessionSnapshot } from '../agent_runtime/session';
import type { WorkerRecord } from '../agent_runtime/tools/subagents';
import {
  createJson, fileRevision, readJson, readJsonFile, removeAbandonedTemporaries, UNREADABLE, writeJson, writeJsonRevision, type Unreadable,
} from './atomicJson';
import { claimSession, foreignOwner, forgetSession, ownerUnknown, releaseSession, type SessionOwner, type UnknownOwner } from './sessionOwners';

const textBlockSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
  filePath: z.string().optional(),
});

const imageBlockSchema = z.object({
  type: z.literal('image'),
  path: z.string().min(1),
  mediaType: z.enum(IMAGE_MEDIA_TYPES),
  bytes: z.number().int().nonnegative(),
});

const thoughtBlockSchema = z.object({
  type: z.literal('thought'),
  text: z.string(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});

const compactionBlockSchema = z.object({
  type: z.literal('compaction'),
  summary: z.string().optional(),
});

const noticeBlockSchema = z.object({
  type: z.literal('notice'),
  severity: z.string(),
  title: z.string(),
  description: z.string().optional(),
});

function knownBlocks(value: unknown, types: ReadonlySet<string>): unknown {
  if (!Array.isArray(value)) return value;
  return value.filter(block => !block || typeof block !== 'object'
    || typeof block.type !== 'string' || types.has(block.type));
}

const toolCallContentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('diff'), path: z.string(), oldText: z.string().nullable(), newText: z.string(),
    line: z.number().int().positive().optional(),
  }),
  z.object({ type: z.literal('text'), text: z.string() }),
]);
const toolCallContentTypes = new Set(toolCallContentSchema.options.map(schema => schema.shape.type.value));

const toolCallBlockSchema = z.object({
  type: z.literal('tool_call'),
  id: z.string(),
  title: z.string(),
  kind: z.enum(TOOL_KINDS),
  status: z.enum(TOOL_CALL_STATUSES),
  locations: z.array(z.object({ path: z.string(), line: z.number().int().optional() })),
  content: z.preprocess(value => knownBlocks(value, toolCallContentTypes), z.array(toolCallContentSchema)),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  outcome: z.enum(TOOL_CALL_OUTCOMES).optional(),
});

const legacyToolCallBlockSchema = z.object({
  type: z.literal('tool_call'),
  id: z.string(),
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
});

const legacyToolResultBlockSchema = z.object({
  type: z.literal('tool_result'),
  callId: z.string(),
  result: z.string(),
  isError: z.boolean(),
});

const blockSchema = z.union([
  textBlockSchema,
  imageBlockSchema,
  thoughtBlockSchema,
  compactionBlockSchema,
  noticeBlockSchema,
  toolCallBlockSchema,
  legacyToolCallBlockSchema,
  legacyToolResultBlockSchema,
]);
const blockTypes = new Set(blockSchema.options.map(schema => schema.shape.type.value));

type StoredBlock = z.infer<typeof blockSchema>;

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.preprocess(value => knownBlocks(value, blockTypes), z.array(blockSchema)),
  seq: z.number().int().nonnegative().optional(),
  participant: z.string().min(1).optional(),
  to: z.array(z.string().min(1)).optional(),
  model: z.string().min(1).optional(),
  hidden: z.literal(true).optional(),
  injectedAt: z.object({
    seq: z.number().int().nonnegative(),
    block: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
  }).optional(),
  creationModels: z.array(z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })).optional(),
  shownIn: z.string().min(1).optional(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  compaction: z.object({}).passthrough().optional(),
  usage: z.unknown().optional(),
});

const turnUsageSchema = z.object({
  totalTokens: z.number().nonnegative(),
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  cachedReadTokens: z.number().nonnegative().optional(),
  cachedWriteTokens: z.number().nonnegative().optional(),
  thoughtTokens: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});

const nativeSessionSchema = z.object({
  vendor: z.enum(['claude', 'gpt']),
  sessionId: z.string().min(1),
  directory: z.string().min(1),
  sourceId: z.string().min(1).nullable(),
  profileHome: z.string().min(1),
  systemPromptHash: z.string().optional(),
});

const participantSchema = z.object({
  nativeSession: nativeSessionSchema.optional(),
  name: z.string().min(1),
  model: z.string().min(1),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
});

const workerSchema = z.object({
  nativeSession: nativeSessionSchema.optional(),
  id: z.string().min(1),
  name: z.string().optional(),
  description: z.string().optional(),
  runInBackground: z.boolean().optional(),
  isolation: z.enum(WORKER_ISOLATIONS).optional(),
  baseDirectory: z.string().optional(),
  startHead: z.string().optional(),
  definition: z.object({
    name: z.string(), description: z.string(), prompt: z.string(), model: z.string().optional(),
    thinkingLevel: z.enum(THINKING_LEVELS).optional(), tools: z.array(z.string()).optional(),
  }).optional(),
  callId: z.string().min(1).nullable(),
  owner: z.string().min(1),
  model: z.string().min(1),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  context: z.enum(WORKER_CONTEXTS),
  prompt: z.string(),
  directory: z.string().min(1),
  branch: z.string().min(1).nullable(),
  status: z.enum(SUBAGENT_STATUSES),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  updatedAt: z.number().optional(),
  transcript: z.array(messageSchema),
  finalMessage: z.string().nullable(),
  changes: z.array(z.string()),
  error: z.string().nullable(),
  tokens: z.number().optional(),
  reported: z.boolean(),
  dismissed: z.boolean(),
});

const checkpointSchema = z.object({
  id: z.string().refine(isCheckpointId),
  seq: z.number().int().nonnegative().optional(),
  messageIndex: z.number().int().nonnegative().optional(),
  summary: z.string(),
  createdAt: z.number(),
  changes: z.array(z.object({
    path: z.string(),
    before: z.string().nullable(),
    after: z.string().nullable(),
    conflict: z.string().optional(),
  })).optional(),
}).refine(checkpoint => checkpoint.seq !== undefined || checkpoint.messageIndex !== undefined, {
  message: 'Checkpoint must carry a seq',
});

const sessionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  directory: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  participants: z.array(participantSchema).min(1).optional(),
  defaultModel: participantSchema.optional(),
  messages: z.array(messageSchema),
  inputContent: z.string().optional(),
  selectedParticipant: z.string().optional(),
  participantDrafts: z.record(z.string(), z.string()).optional(),
  permissionMode: z.enum(PERMISSION_MODES).optional(),
  subagentModel: z.string().min(1).optional(),
  workers: z.array(workerSchema).optional(),
  checkpoints: z.array(checkpointSchema).optional(),
  updatedAt: z.number().optional(),
  conversationStartedAt: z.number().optional(),
  lastResponseFinishedAt: z.number().nullable().optional(),
  autoNamePending: z.boolean().optional(),
  remote: z.boolean().optional(),
}).refine(
  session => Boolean(session.model || (session.participants && session.defaultModel)),
  { message: 'Session must contain a model or participant list' },
);

const sessionFileSchema = z.object({
  version: z.literal(1),
  selectedSessionId: z.string().nullable(),
  sessions: z.array(z.unknown()),
});

type StoredSession = z.infer<typeof sessionSchema>;
type StoredMessage = z.infer<typeof messageSchema>;

const LEGACY_PARTICIPANT_NAME = DEFAULT_PARTICIPANT;

export interface LoadedSnapshot {
  snapshot: SessionSnapshot;
  revision: string;
}

export interface PersistedSessionSnapshots {
  snapshots: SessionSnapshot[];
  damaged: DamagedSessionFile[];
  revisions: ReadonlyMap<string, string>;
  selectedSessionId: string | null;
  notices?: string[];
}

export interface SessionFileProblem {
  file: string;
  reason: string;
}

export class SavedSession {
  private readonly id: string;
  private readonly name: string;
  private readonly directory: string;
  private readonly updatedAt: number;
  private readonly remote: boolean;

  constructor(
    snapshot: Pick<SessionSnapshot, 'id' | 'name' | 'directory' | 'updatedAt' | 'remote'>,
    readonly revision: string | null,
    private readonly problem: SessionFileProblem | null = null,
  ) {
    this.id = snapshot.id;
    this.name = snapshot.name;
    this.directory = snapshot.directory;
    this.updatedAt = snapshot.updatedAt;
    this.remote = snapshot.remote ?? false;
  }

  static damaged(file: DamagedSessionFile): SavedSession {
    return new SavedSession({
      id: file.id,
      name: file.name ?? path.basename(file.file),
      directory: file.directory ?? '',
      updatedAt: file.updatedAt,
    }, file.revision, { file: file.file, reason: file.reason });
  }

  getId(): string { return this.id; }
  getName(): string { return this.name; }
  getDirectory(): string { return this.directory; }
  getLastActivity(): number { return this.updatedAt; }
  isRemote(): boolean { return this.remote; }
  getProblem(): SessionFileProblem | null { return this.problem; }
}

export interface SavedSessions {
  sessions: SavedSession[];
  selectedSessionId: string | null;
  notices?: string[];
}

const RENAMED_MODELS: Record<string, string> = { 'claude-haiku-4.5': 'claude-haiku-4-5' };

function currentModel<T extends { model: string }>(participant: T): T {
  const renamed = RENAMED_MODELS[participant.model];
  return renamed ? { ...participant, model: renamed } : participant;
}

function legacyToolCall(
  call: z.infer<typeof legacyToolCallBlockSchema>,
  results: ReadonlyMap<string, z.infer<typeof legacyToolResultBlockSchema>>,
): ToolCallBlock {
  const result = results.get(call.id);
  return {
    type: 'tool_call',
    id: call.id,
    title: call.name,
    kind: 'other',
    status: result ? (result.isError ? 'failed' : 'completed') : 'completed',
    locations: [],
    content: [],
    input: call.arguments,
    ...(result ? { output: result.result } : {}),
  };
}

function toBlocks(content: readonly StoredBlock[]): MessageBlock[] {
  const results = new Map(content.flatMap(block => block.type === 'tool_result' ? [[block.callId, block] as const] : []));
  const blocks: MessageBlock[] = [];
  for (const block of content) {
    if (block.type === 'tool_result') continue;
    if (block.type === 'notice' && block.severity === 'interrupted') continue;
    if (block.type === 'tool_call' && 'name' in block) {
      blocks.push(legacyToolCall(block, results));
      continue;
    }
    blocks.push(block as MessageBlock);
  }
  return blocks;
}

function toMessage(stored: StoredMessage, index: number, defaultParticipant: string): Message {
  const content = stored.compaction
    ? [{ type: 'compaction' as const, summary: stored.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') }]
    : toBlocks(stored.content);
  const role = stored.compaction ? 'assistant' : stored.role;
  const usage = turnUsageSchema.safeParse(stored.usage);
  return {
    seq: stored.seq ?? index,
    role,
    content,
    ...(role === 'assistant' ? { participant: stored.participant ?? defaultParticipant } : {}),
    ...(stored.to ? { to: stored.to } : {}),
    ...(stored.model ? { model: stored.model } : {}),
    ...(stored.hidden ? { hidden: true as const } : {}),
    ...(stored.injectedAt ? { injectedAt: stored.injectedAt } : {}),
    ...(stored.creationModels?.length ? { creationModels: stored.creationModels } : {}),
    ...(stored.shownIn ? { shownIn: stored.shownIn } : {}),
    ...(stored.startedAt !== undefined ? { startedAt: stored.startedAt } : {}),
    ...(stored.finishedAt !== undefined ? { finishedAt: stored.finishedAt } : {}),
    ...(usage.success ? { usage: usage.data } : {}),
  };
}

function toWorkerRecord(stored: z.infer<typeof workerSchema>): WorkerRecord {
  return {
    ...stored,
    updatedAt: stored.updatedAt ?? stored.finishedAt ?? stored.startedAt,
    transcript: stored.transcript.map((message, index) => toMessage(message, index, stored.id)),
  };
}

function toSnapshot(stored: StoredSession, fallbackSessionDirectory: string, live = false): SessionSnapshot {
  const snapshot = restoredSnapshot(stored, fallbackSessionDirectory);
  if (!live) {
    for (const message of [...snapshot.messages, ...(snapshot.workers ?? []).flatMap(worker => worker.transcript)]) {
      failOpenToolCalls(message.content, 'cancelled');
    }
  }
  return snapshot;
}

function restoredSnapshot(stored: StoredSession, fallbackSessionDirectory: string): SessionSnapshot {
  const participants = (stored.participants
    ?? [{ name: LEGACY_PARTICIPANT_NAME, model: stored.model as string }]).map(currentModel);
  const defaultModel = currentModel(stored.defaultModel
    ?? { name: LEGACY_PARTICIPANT_NAME, model: stored.model as string });
  return {
    id: stored.id,
    name: stored.name,
    directory: stored.directory ?? fallbackSessionDirectory,
    participants,
    defaultModel,
    messages: stored.messages.map((message, index) => toMessage(message, index, defaultModel.name)),
    inputContent: stored.inputContent ?? '',
    selectedParticipant: stored.selectedParticipant,
    participantDrafts: stored.participantDrafts,
    checkpoints: (stored.checkpoints ?? []).map(({ messageIndex, seq, ...checkpoint }) => ({
      ...checkpoint,
      seq: seq ?? messageIndex ?? 0,
    })),
    autoNamePending: stored.autoNamePending ?? false,
    ...(stored.remote !== undefined ? { remote: stored.remote } : {}),
    updatedAt: stored.updatedAt ?? 0,
    ...(stored.workers ? { workers: stored.workers.map(toWorkerRecord) } : {}),
    ...(stored.permissionMode ? { permissionMode: stored.permissionMode } : {}),
    ...(stored.subagentModel ? { subagentModel: stored.subagentModel } : {}),
    ...(stored.conversationStartedAt !== undefined ? { conversationStartedAt: stored.conversationStartedAt } : {}),
    ...(stored.lastResponseFinishedAt !== undefined ? { lastResponseFinishedAt: stored.lastResponseFinishedAt } : {}),
  };
}

const metadataSchema = z.object({
  version: z.literal(1),
  sessionIds: z.array(z.string()),
  selectedSessionId: z.string().nullable(),
});

function sessionIdIn(filename: string): string | null {
  const match = /^session-(.+)\.json$/.exec(filename);
  try {
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function sessionPath(id: string, directory: string): string {
  return path.join(directory, 'sessions', `session-${encodeURIComponent(id)}.json`);
}

function tombstoneOf(file: string): string {
  return `${file}.deleted`;
}

function deletedPath(id: string, directory: string): string {
  return tombstoneOf(sessionPath(id, directory));
}

function isDeleted(id: string, directory: string): boolean {
  return existsSync(deletedPath(id, directory));
}

export type SessionReader = 'owner' | 'view' | 'list';

type SnapshotRead =
  | { snapshot: SessionSnapshot }
  | { problem: string; unreadable: boolean; stored: unknown }
  | null;

function couldNotRead(error: string): string {
  return `It could not be read: ${error}.`;
}

function notASession(error: string): string {
  return `Its contents are not a session this Sirus can read: ${error}.`;
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return error.message;
  return issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message;
}

function readSnapshot(file: string, directory: string, fallback: string, reader: SessionReader): SnapshotRead {
  if (existsSync(tombstoneOf(file))) return null;
  const read = readJsonFile(file);
  if (!read.ok && read.why === 'missing') return null;
  if (!read.ok) {
    const unreadable = read.why === 'unreadable';
    return { problem: unreadable ? couldNotRead(read.error) : notASession(read.error), unreadable, stored: null };
  }
  const parsed = sessionSchema.safeParse(read.value);
  if (!parsed.success) {
    return { problem: `${notASession(firstIssue(parsed.error))} It may have been written by a newer Sirus.`, unreadable: false, stored: read.value };
  }
  if (sessionPath(parsed.data.id, directory) !== file) {
    return { problem: notASession(`it holds session "${parsed.data.id}", not the one its name says`), unreadable: false, stored: read.value };
  }
  if (isDeleted(parsed.data.id, directory)) return null;
  return { snapshot: toSnapshot(parsed.data, fallback, reader === 'view') };
}

function writeMigratedRecord(id: string, record: unknown, directory: string): boolean {
  if (isDeleted(id, directory)) return true;
  const file = sessionPath(id, directory);
  if (createJson(file, record) === 'failed') return false;
  if (isDeleted(id, directory)) {
    try { unlinkSync(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

const unmigrated = new Map<string, string | null>();

function migrateSessions(directory: string, fallback: string, notices: string[]): void {
  const legacy = path.join(directory, 'sessions.json');
  if (!existsSync(legacy)) return;
  const revision = fileRevision(legacy);
  const seen = revision === UNREADABLE ? null : revision;
  if (unmigrated.has(legacy) && unmigrated.get(legacy) === seen) return;
  const read = readJsonFile(legacy);
  if (!read.ok && read.why === 'missing') return;
  const parsed = read.ok ? sessionFileSchema.safeParse(read.value) : null;
  if (!parsed?.success) {
    unmigrated.set(legacy, seen);
    const why = read.ok ? firstIssue(parsed!.error) : read.why === 'unreadable' ? `it could not be read: ${read.error}` : read.error;
    notices.push(`Could not migrate the sessions an older Sirus saved in ${legacy}: ${why}. It was left where it is.`);
    return;
  }
  unmigrated.delete(legacy);
  const ids: string[] = [];
  let complete = true;
  for (const [index, value] of parsed.data.sessions.entries()) {
    const session = sessionSchema.safeParse(value);
    if (!session.success) {
      const id = value && typeof value === 'object' && 'id' in value ? String(value.id) : String(index);
      if (!writeMigratedRecord(id, value, directory)) complete = false;
      continue;
    }
    const snapshot = toSnapshot(session.data, fallback);
    if (!writeMigratedRecord(snapshot.id, snapshot, directory)) complete = false;
    if (snapshot.messages.length > 0) ids.push(snapshot.id);
  }
  if (!existsSync(path.join(directory, 'sessions', 'index.json'))) {
    complete = saveSessionMetadata(ids, parsed.data.selectedSessionId, directory) && complete;
  }
  if (!complete) {
    notices.push(`Session migration is incomplete; ${legacy} was left untouched for recovery.`);
    return;
  }
  try {
    const backup = existsSync(`${legacy}.migrated`) ? `${legacy}.${crypto.randomUUID()}.migrated` : `${legacy}.migrated`;
    renameSync(legacy, backup);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      notices.push(`Sessions were migrated, but ${legacy} could not be renamed and was left untouched.`);
    }
  }
}

export interface DamagedSessionFile extends SessionFileProblem {
  id: string;
  revision: string | null;
  name: string | null;
  directory: string | null;
  updatedAt: number;
}

export type SessionFileRead = { loaded: LoadedSnapshot } | { damaged: DamagedSessionFile } | null;

function damagedFile(id: string, file: string, reason: string, revision: string | null, stored: unknown): DamagedSessionFile {
  const record = typeof stored === 'object' && stored !== null ? stored as Record<string, unknown> : {};
  const text = (value: unknown) => typeof value === 'string' && value ? value : null;
  let updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : 0;
  if (!updatedAt) {
    try {
      updatedAt = statSync(file).mtimeMs;
    } catch {
    }
  }
  return { id, file, reason, revision, name: text(record.name), directory: text(record.directory), updatedAt };
}

function readSnapshotAt(id: string, file: string, directory: string, fallback: string, reader: SessionReader): SessionFileRead {
  const revision = fileRevision(file);
  if (revision === null) return null;
  const read = readSnapshot(file, directory, fallback, reader);
  if (read === null) return null;
  const known = revision === UNREADABLE ? null : revision;
  if ('problem' in read) return { damaged: damagedFile(id, file, read.problem, known, read.stored) };
  if (known === null) return { damaged: damagedFile(id, file, couldNotRead('it could not be looked at'), null, read.snapshot) };
  return read.snapshot.messages.length > 0 ? { loaded: { snapshot: read.snapshot, revision: known } } : null;
}

export function readSessionFile(
  id: string,
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
  notices: string[] = [],
  reader: SessionReader = 'list',
): SessionFileRead {
  migrateSessions(directory, fallbackSessionDirectory, notices);
  return readSnapshotAt(id, sessionPath(id, directory), directory, fallbackSessionDirectory, reader);
}

export function loadSessionSnapshotWithRevision(
  id: string,
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
  notices: string[] = [],
  reader: SessionReader = 'list',
): LoadedSnapshot | null {
  const read = readSessionFile(id, directory, fallbackSessionDirectory, notices, reader);
  return read && 'loaded' in read ? read.loaded : null;
}

export type TakenSession =
  | { loaded: LoadedSnapshot }
  | { owner: SessionOwner | UnknownOwner }
  | { failed: 'gone' }
  | { failed: 'unreadable'; damaged: DamagedSessionFile };

export function takeSession(
  id: string,
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
  notices: string[] = [],
): TakenSession {
  const owner = claimSession(id, directory);
  if (owner) return { owner };
  const read = readSessionFile(id, directory, fallbackSessionDirectory, notices, 'owner');
  if (read && 'loaded' in read) return { loaded: read.loaded };
  if (!read) {
    forgetSession(id, directory);
    return { failed: 'gone' };
  }
  releaseSession(id, directory);
  return { failed: 'unreadable', damaged: read.damaged };
}

export function loadSessionSnapshot(
  id: string,
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
  notices: string[] = [],
): SessionSnapshot | null {
  return loadSessionSnapshotWithRevision(id, directory, fallbackSessionDirectory, notices)?.snapshot ?? null;
}

export function loadSessionSnapshots(
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
): PersistedSessionSnapshots {
  const notices: string[] = [];
  migrateSessions(directory, fallbackSessionDirectory, notices);
  removeAbandonedTemporaries(path.join(directory, 'sessions'));
  const metadata = metadataSchema.safeParse(readJson(path.join(directory, 'sessions', 'index.json')));
  const snapshots: SessionSnapshot[] = [];
  const damaged: DamagedSessionFile[] = [];
  const revisions = new Map<string, string>();
  try {
    for (const filename of readdirSync(path.join(directory, 'sessions'))) {
      const id = sessionIdIn(filename);
      if (id === null) continue;
      const read = readSnapshotAt(id, path.join(directory, 'sessions', filename), directory, fallbackSessionDirectory, 'list');
      if (!read) continue;
      if ('damaged' in read) {
        damaged.push(read.damaged);
        continue;
      }
      snapshots.push(read.loaded.snapshot);
      revisions.set(read.loaded.snapshot.id, read.loaded.revision);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') notices.push(`Could not read sessions in ${directory}. Existing files were left untouched.`);
  }
  const order = new Map((metadata.success ? metadata.data.sessionIds : []).map((id, index) => [id, index]));
  snapshots.sort((left, right) => (order.get(left.id) ?? Infinity) - (order.get(right.id) ?? Infinity));
  const selected = metadata.success ? metadata.data.selectedSessionId : null;
  return {
    snapshots,
    damaged,
    revisions,
    selectedSessionId: snapshots.some(snapshot => snapshot.id === selected) ? selected : null,
    ...(notices.length ? { notices } : {}),
  };
}

export function loadSavedSessions(
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
): SavedSessions {
  const { snapshots, damaged, revisions, selectedSessionId, notices } = loadSessionSnapshots(directory, fallbackSessionDirectory);
  return {
    sessions: [
      ...snapshots.map(snapshot => new SavedSession(snapshot, revisions.get(snapshot.id)!)),
      ...damaged.map(file => SavedSession.damaged(file)),
    ],
    selectedSessionId,
    ...(notices ? { notices } : {}),
  };
}

export function loadSavedSession(
  id: string,
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
  notices: string[] = [],
): SavedSession | null {
  return savedSessionOf(readSessionFile(id, directory, fallbackSessionDirectory, notices));
}

export function savedSessionOf(read: SessionFileRead): SavedSession | null {
  if (!read) return null;
  return 'loaded' in read
    ? new SavedSession(read.loaded.snapshot, read.loaded.revision)
    : SavedSession.damaged(read.damaged);
}

export function loadSessionRevisions(directory: string = dataDirectory()): Map<string, string | Unreadable> | null {
  const revisions = new Map<string, string | Unreadable>();
  let names: string[];
  try {
    names = readdirSync(path.join(directory, 'sessions'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? revisions : null;
  }
  const listed = new Set(names);
  for (const name of names) {
    const id = sessionIdIn(name);
    if (id === null || listed.has(tombstoneOf(name))) continue;
    const revision = fileRevision(path.join(directory, 'sessions', name));
    if (revision !== null) revisions.set(id, revision);
  }
  return revisions;
}

export function loadSessionRevision(id: string, directory: string = dataDirectory()): string | null | Unreadable {
  if (isDeleted(id, directory)) return null;
  const revision = fileRevision(sessionPath(id, directory));
  return isDeleted(id, directory) ? null : revision;
}

export type SaveRefusal =
  | 'owned elsewhere' | 'owners unreadable' | 'deleted' | 'file unreadable' | 'file damaged' | 'invalid' | 'empty'
  | 'write failed';

export type SaveResult = { revision: string } | { refused: SaveRefusal };

const REFUSALS: Record<SaveRefusal, string> = {
  'owned elsewhere': 'another Sirus window has it open',
  'owners unreadable': ownerUnknown('it'),
  deleted: 'it was deleted',
  'file unreadable': 'its file could not be read just now',
  'file damaged': 'its file is not a session this Sirus can read, and is not written over',
  invalid: 'it would not read back as saved',
  empty: 'it has no messages',
  'write failed': 'the disk refused the write',
};

export function describeRefusal(refusal: SaveRefusal): string {
  return REFUSALS[refusal];
}

export function deletedElsewhere(name: string): string {
  return `${name} was deleted outside this window.`;
}

export function saveSessionSnapshot(snapshot: SessionSnapshot, directory: string = dataDirectory()): SaveResult {
  const file = sessionPath(snapshot.id, directory);
  const owner = foreignOwner(snapshot.id, directory);
  if (owner) return { refused: owner === 'unreadable' ? 'owners unreadable' : 'owned elsewhere' };
  if (isDeleted(snapshot.id, directory)) return { refused: 'deleted' };
  if (!sessionSchema.safeParse(snapshot).success) return { refused: 'invalid' };
  if (existsSync(file)) {
    const onDisk = readSnapshot(file, directory, snapshot.directory, 'owner');
    if (!onDisk) return { refused: isDeleted(snapshot.id, directory) ? 'deleted' : 'file unreadable' };
    if ('problem' in onDisk) return { refused: onDisk.unreadable ? 'file unreadable' : 'file damaged' };
  }
  if (snapshot.messages.length === 0) return { refused: 'empty' };
  const revision = writeJsonRevision(file, snapshot);
  if (revision === null) return { refused: 'write failed' };
  if (!isDeleted(snapshot.id, directory)) return { revision };
  try { unlinkSync(file); } catch {}
  return { refused: 'deleted' };
}

export function deleteSessionSnapshot(id: string, directory: string = dataDirectory()): boolean {
  const file = sessionPath(id, directory);
  if (foreignOwner(id, directory)) return false;
  if (!isDeleted(id, directory) && !writeJson(deletedPath(id, directory), { deletedAt: Date.now() })) return false;
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  forgetSession(id, directory);
  return true;
}

export function saveSessionMetadata(
  sessionIds: readonly string[],
  selectedSessionId: string | null,
  directory: string = dataDirectory(),
): boolean {
  const file = path.join(directory, 'sessions', 'index.json');
  const read = readJsonFile(file);
  if (!read.ok && read.why === 'unreadable') return false;
  const previous = metadataSchema.safeParse(read.ok ? read.value : null);
  const ids = [...new Set([...sessionIds, ...(previous.success ? previous.data.sessionIds : [])])]
    .filter(id => !isDeleted(id, directory));
  return writeJson(file, {
    version: 1,
    sessionIds: ids,
    selectedSessionId: selectedSessionId && !isDeleted(selectedSessionId, directory)
      && existsSync(sessionPath(selectedSessionId, directory)) ? selectedSessionId : null,
  });
}

export function saveSessionSnapshots(
  snapshots: readonly SessionSnapshot[],
  selectedSessionId: string | null,
  directory: string = dataDirectory(),
): boolean {
  let saved = true;
  for (const snapshot of snapshots) {
    if (snapshot.messages.length > 0) saved = 'revision' in saveSessionSnapshot(snapshot, directory) && saved;
  }
  return saveSessionMetadata(snapshots.map(snapshot => snapshot.id), selectedSessionId, directory) && saved;
}
