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

// Each session file holds one conversation graph, validated on the way in and
// normalised to one shape. Storage knows the snapshot record, never the
// `Session` class — the type imports above are erased at build time.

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

// Future block kinds can be left out without losing the rest of a record.
// Known kinds still go through their schemas so malformed data is rejected.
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

// Files written before the runtimes ran the tools: a call Sirus made and the
// result it recorded, as two blocks.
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
  // Absent in files written before per-participant transcripts: the entry's
  // position stands in for its seq.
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
  // A compaction summary written by Sirus itself, before the runtimes
  // compacted their own conversations. It becomes a boundary with the
  // summary text; the token figures it carried are gone with the gauge.
  compaction: z.object({}).passthrough().optional(),
  // What the turn used. The old transports wrote another shape under the
  // same name, per message and without a total; that one is not kept.
  usage: z.unknown().optional(),
});

// A Codex turn of several model calls has a total and no breakdown.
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

// One delegated run of the session, kept so its record survives a restart:
// where it worked, what it produced, and whether its owner ever heard about
// it. `content` is not stored — it is the content array of the transcript's
// assistant entry, and restoring points at that.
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
  // Absent in files written before the strip ordered runs by freshness.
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
  // `messageIndex` is the name files carried before entries had seqs; the
  // two numbers meant the same thing then.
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
  // `model` is the original single-participant shape. The other two fields
  // are the multi-participant shape; accepting both keeps existing installs
  // readable without a destructive migration.
  model: z.string().min(1).optional(),
  participants: z.array(participantSchema).min(1).optional(),
  defaultModel: participantSchema.optional(),
  messages: z.array(messageSchema),
  inputContent: z.string().optional(),
  selectedParticipant: z.string().optional(),
  participantDrafts: z.record(z.string(), z.string()).optional(),
  // Unknown values fail the parse of that session; an absent one means the
  // default (auto approve).
  permissionMode: z.enum(PERMISSION_MODES).optional(),
  subagentModel: z.string().min(1).optional(),
  // Every worker the session's participants spawned; absent for a session
  // that never delegated and in files written before workers were kept.
  workers: z.array(workerSchema).optional(),
  // Directory snapshots taken before each turn; absent before checkpoints
  // existed and for sessions that never had one.
  checkpoints: z.array(checkpointSchema).optional(),
  // When the history last changed; absent in older files.
  updatedAt: z.number().optional(),
  conversationStartedAt: z.number().optional(),
  lastResponseFinishedAt: z.number().nullable().optional(),
  autoNamePending: z.boolean().optional(),
  remote: z.boolean().optional(),
}).refine(
  session => Boolean(session.model || (session.participants && session.defaultModel)),
  { message: 'Session must contain a model or participant list' },
);

// The single file every session was kept in before each had its own, read
// only to migrate it. Each session in it is validated on its own, so one this
// build cannot read, say one a newer build wrote with a status this one does
// not know, costs that session alone.
const sessionFileSchema = z.object({
  version: z.literal(1),
  selectedSessionId: z.string().nullable(),
  sessions: z.array(z.unknown()),
});

type StoredSession = z.infer<typeof sessionSchema>;
type StoredMessage = z.infer<typeof messageSchema>;

// The name the single participant of a pre-multi-agent session has always
// had: the default participant's.
const LEGACY_PARTICIPANT_NAME = DEFAULT_PARTICIPANT;

// A snapshot with the revision its file had when it was read.
export interface LoadedSnapshot {
  snapshot: SessionSnapshot;
  revision: string;
}

export interface PersistedSessionSnapshots {
  snapshots: SessionSnapshot[];
  // The session files this build could not make a session of.
  damaged: DamagedSessionFile[];
  // The revision each snapshot's file had when it was read, by session id.
  revisions: ReadonlyMap<string, string>;
  selectedSessionId: string | null;
  notices?: string[];
}

// Why a session cannot be opened: its file, in full, and what went wrong with
// it, in plain words.
export interface SessionFileProblem {
  file: string;
  reason: string;
}

// A saved session as a list of sessions shows it: what its file says of it,
// and the revision it was read at. A window builds a whole `Session` only for
// the sessions it owns and for the one it shows read-only, so every other
// session in the sidebar and the resume picker is only this. The reads are
// named as `Session` names them, so a list holds either. One whose file this
// build could not make a session of is listed under what could be told of it,
// with why it cannot be opened (`getProblem`).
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

  // Listed by its name where the file still says it, else by the file's, and
  // in its project where the file says which: one it does not say is in none,
  // rather than taken to be the one Sirus was started in.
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
  // /rc was on when the session was saved.
  isRemote(): boolean { return this.remote; }
  // Why it cannot be opened, or null for a session that can.
  getProblem(): SessionFileProblem | null { return this.problem; }
}

export interface SavedSessions {
  sessions: SavedSession[];
  selectedSessionId: string | null;
  notices?: string[];
}

// Catalog ids that were renamed; a session saved under the old id must still
// restore to a model the runtimes serve.
const RENAMED_MODELS: Record<string, string> = { 'claude-haiku-4.5': 'claude-haiku-4-5' };

function currentModel<T extends { model: string }>(participant: T): T {
  const renamed = RENAMED_MODELS[participant.model];
  return renamed ? { ...participant, model: renamed } : participant;
}

// A call Sirus ran itself, paired with the result it recorded, becomes one
// finished tool call block: the name as the title, the arguments as the
// input, the result as the output.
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
    // Builds of 2026-09-28 marked a cut-short turn with an "Interrupted" row,
    // which is no longer shown.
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
    // Sirus's own summary stood in for the messages before it; now it is the
    // boundary the default participant's record starts from.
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

// A worker's own record reads back like a small transcript of its own: its
// entries are stamped as they were written, and the assistant one among them
// is the response the session hands the UI.
function toWorkerRecord(stored: z.infer<typeof workerSchema>): WorkerRecord {
  return {
    ...stored,
    updatedAt: stored.updatedAt ?? stored.finishedAt ?? stored.startedAt,
    transcript: stored.transcript.map((message, index) => toMessage(message, index, stored.id)),
  };
}

// Both stored shapes become one modern snapshot here, so `Session` has a
// single way back in. A file written before multi-agent support carries one
// `model` and no clocks: it becomes a lone `sirus` participant whose history
// is dated to the epoch, which sorts it below anything with a real timestamp.
// Nothing is running behind a file that is read as saved, so a call it holds
// mid-turn ended with the process that ran it. A window that is still running
// it is the exception, and `live` leaves those calls open.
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

// The id a session file's name stands for, or null for a name that is no session's.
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

// A deletion survives other windows' stale snapshots and legacy migration.
// Publish it before unlinking the record; saves check it on both sides of
// their atomic rename, so either ordering leaves the session deleted.
// Its name is the session file's own with `.deleted` after it, so a listing
// of the directory tells a deleted session by its file's name alone.
function tombstoneOf(file: string): string {
  return `${file}.deleted`;
}

function deletedPath(id: string, directory: string): string {
  return tombstoneOf(sessionPath(id, directory));
}

function isDeleted(id: string, directory: string): boolean {
  return existsSync(deletedPath(id, directory));
}

// Who reads a session's file, which decides what becomes of the tool calls it
// holds open: a view is of a session another window is running, so what it
// holds mid-turn is still going and its open tool calls are left open (see
// `toSnapshot`). Whoever reads it, a file this build cannot make a session of
// is left where it is and never written over (see `saveSessionSnapshot`); it
// is listed as a session that cannot be opened, with why
// (`DamagedSessionFile`), until it can be read or is deleted.
export type SessionReader = 'owner' | 'view' | 'list';

// What reading a session's file came to: the session; or what went wrong with
// a file that is there, in plain words, whether it was the reading itself that
// failed, and the value it held where it was JSON; or null where there is no
// file, or the session was deleted.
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

// The first thing the schema found wrong, and where.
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
  // A session this build does not know the shape of is most likely one a
  // newer build wrote: the schema's words say only what did not fit.
  if (!parsed.success) {
    return { problem: `${notASession(firstIssue(parsed.error))} It may have been written by a newer Sirus.`, unreadable: false, stored: read.value };
  }
  if (sessionPath(parsed.data.id, directory) !== file) {
    return { problem: notASession(`it holds session "${parsed.data.id}", not the one its name says`), unreadable: false, stored: read.value };
  }
  if (isDeleted(parsed.data.id, directory)) return null;
  return { snapshot: toSnapshot(parsed.data, fallback, reader === 'view') };
}

// Migration publishes complete files without replacing any session another
// window has already saved. A record this build cannot read is published as
// it was, as its session's file, which is then listed as one that cannot be
// opened, as any session file this build cannot read is.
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

// An older build's file that could not be migrated, by path, with its revision
// when that was said: it is left where it is, and said again only once it
// changes, rather than at every read of a session.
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
    // Keep an earlier backup too if a legacy file was restored manually.
    const backup = existsSync(`${legacy}.migrated`) ? `${legacy}.${crypto.randomUUID()}.migrated` : `${legacy}.migrated`;
    renameSync(legacy, backup);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      notices.push(`Sessions were migrated, but ${legacy} could not be renamed and was left untouched.`);
    }
  }
}

// A session file that is there and that this build could not make a session
// of, as much as can be told of it: the session its name stands for, where it
// is, what went wrong in plain words, the revision it was read at (null where
// it could not be looked at), and what could be recovered of the session's
// name, directory and last activity for a list to show it under. It is never
// moved, and never written over; deleting the session removes it, and once it
// can be read it is listed and opened like any other.
export interface DamagedSessionFile extends SessionFileProblem {
  id: string;
  revision: string | null;
  name: string | null;
  directory: string | null;
  updatedAt: number;
}

// What reading one session's file came to; null where there is no file, the
// session was deleted, or it holds no messages.
export type SessionFileRead = { loaded: LoadedSnapshot } | { damaged: DamagedSessionFile } | null;

function damagedFile(id: string, file: string, reason: string, revision: string | null, stored: unknown): DamagedSessionFile {
  const record = typeof stored === 'object' && stored !== null ? stored as Record<string, unknown> : {};
  const text = (value: unknown) => typeof value === 'string' && value ? value : null;
  let updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : 0;
  if (!updatedAt) {
    try {
      updatedAt = statSync(file).mtimeMs;
    } catch {
      // Nothing is known of when it was last active.
    }
  }
  return { id, file, reason, revision, name: text(record.name), directory: text(record.directory), updatedAt };
}

// Every read of a session's file pairs what it found with the file's revision
// here. The revision is taken first: a file replaced in between then shows as
// changed at the next look, where the other order would hide that change.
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

// One session's file, read as `reader` reads it.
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

// What claiming a session to work on came to: the session read after it was
// claimed; the window that has it instead, or 'unreadable' where the claims
// could not be read; or, where the file is gone or this build could not make
// a session of it, a failure, and the claim is not kept. Its claims go with a
// session that is gone, and a file that cannot be read is not gone: what can
// be told of it and why it cannot be opened come with the failure.
export type TakenSession =
  | { loaded: LoadedSnapshot }
  | { owner: SessionOwner | UnknownOwner }
  | { failed: 'gone' }
  | { failed: 'unreadable'; damaged: DamagedSessionFile };

// Claims the session and then reads its file, so that what the caller goes on
// from is what the file holds once no other window can write it: nothing read
// before the claim is ever worked on. Every window and `--print` take a
// session this way.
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
  // No file, a deleted session, or one with nothing in it, which is not kept
  // and so is not listed either.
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
  // A window killed while saving leaves the staged copy of its write behind.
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

// Every saved session as the sidebar lists it, those that cannot be opened
// among them. Each file is read whole, as it has to be to be checked, and only
// what the list shows is kept of it.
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

// One saved session as the sidebar lists it, read again when its file changed.
export function loadSavedSession(
  id: string,
  directory: string = dataDirectory(),
  fallbackSessionDirectory: string = process.cwd(),
  notices: string[] = [],
): SavedSession | null {
  return savedSessionOf(readSessionFile(id, directory, fallbackSessionDirectory, notices));
}

// The listing of what a read of one session's file found.
export function savedSessionOf(read: SessionFileRead): SavedSession | null {
  if (!read) return null;
  return 'loaded' in read
    ? new SavedSession(read.loaded.snapshot, read.loaded.revision)
    : SavedSession.damaged(read.damaged);
}

// The revision of every session file in the directory, by session id, from
// the directory alone: no file is opened. This is what the refresh looks at
// every 1.5 s, so that only the files that changed are read and parsed. Null
// when the directory is there and could not be listed, which says nothing of
// which sessions it holds; a file in it that could not be looked at is there
// at a revision nobody knows (`UNREADABLE`), which says nothing of the others.
// No directory is no sessions, and a file gone since the listing is no session.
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

// Which version of a session's file is on disk, null when there is none or it
// was deleted, or `UNREADABLE` when the file could not be looked at, which
// says neither. What a window last saved or read is compared with this, never
// with snapshots: reading a file normalises it, so a snapshot and its own saved
// copy do not serialise alike.
export function loadSessionRevision(id: string, directory: string = dataDirectory()): string | null | Unreadable {
  if (isDeleted(id, directory)) return null;
  const revision = fileRevision(sessionPath(id, directory));
  return isDeleted(id, directory) ? null : revision;
}

// Why a save wrote nothing. `owned elsewhere` and `deleted` last: the session
// is another window's, or gone. So do `file damaged`, a file there that this
// build cannot make a session of (left where it is, and never written over),
// and `invalid`, a snapshot that would not read back. The others may
// pass: the claims or the file could not be read just now, or the disk
// refused the write.
export type SaveRefusal =
  | 'owned elsewhere' | 'owners unreadable' | 'deleted' | 'file unreadable' | 'file damaged' | 'invalid' | 'empty'
  | 'write failed';

export type SaveResult = { revision: string } | { refused: SaveRefusal };

// What follows "Could not save <name>: " for each refusal.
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

// What is said of a session whose file turns out to be gone, wherever that
// is found: on screen, opening or renaming it in a window, and by `--print`.
export function deletedElsewhere(name: string): string {
  return `${name} was deleted outside this window.`;
}

// The revision of the file written, or why nothing was. Only the window that
// owns a session writes it (see `sessionOwners.ts`); the windows that mean to
// write claim it first, so this is the backstop that keeps a stale copy from
// replacing the owner's file, not the way ownership is decided.
export function saveSessionSnapshot(snapshot: SessionSnapshot, directory: string = dataDirectory()): SaveResult {
  const file = sessionPath(snapshot.id, directory);
  const owner = foreignOwner(snapshot.id, directory);
  if (owner) return { refused: owner === 'unreadable' ? 'owners unreadable' : 'owned elsewhere' };
  if (isDeleted(snapshot.id, directory)) return { refused: 'deleted' };
  if (!sessionSchema.safeParse(snapshot).success) return { refused: 'invalid' };
  // A file that is there is read first, every time: one this build cannot
  // make a session of is never written over, and one mended since is.
  if (existsSync(file)) {
    const onDisk = readSnapshot(file, directory, snapshot.directory, 'owner');
    if (!onDisk) return { refused: isDeleted(snapshot.id, directory) ? 'deleted' : 'file unreadable' };
    if ('problem' in onDisk) return { refused: onDisk.unreadable ? 'file unreadable' : 'file damaged' };
  }
  if (snapshot.messages.length === 0) return { refused: 'empty' };
  const revision = writeJsonRevision(file, snapshot);
  if (revision === null) return { refused: 'write failed' };
  if (!isDeleted(snapshot.id, directory)) return { revision };
  try { unlinkSync(file); } catch { /* The tombstone still hides this file. */ }
  return { refused: 'deleted' };
}

// False when nothing was deleted, which includes a session another window owns.
// Nothing is read from the file: one this build cannot read is deleted as
// any other.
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
  // The order other windows saved goes into this write, so a file that could
  // not be read just now is not written over.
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

// Bulk import remains useful to callers seeding a workspace. It never removes
// sessions absent from its input; normal app subscriptions save one snapshot.
export function saveSessionSnapshots(
  snapshots: readonly SessionSnapshot[],
  selectedSessionId: string | null,
  directory: string = dataDirectory(),
): boolean {
  let saved = true;
  for (const snapshot of snapshots) {
    // A session with no messages is not kept, and that is not a failure.
    if (snapshot.messages.length > 0) saved = 'revision' in saveSessionSnapshot(snapshot, directory) && saved;
  }
  return saveSessionMetadata(snapshots.map(snapshot => snapshot.id), selectedSessionId, directory) && saved;
}
