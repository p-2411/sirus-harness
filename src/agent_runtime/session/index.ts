import crypto from 'crypto';
import { SessionAgent, type AsideOutput, type RuntimeHost, type TurnOutcome } from '../agent';
import { isMemoryAccessEnabled } from '../memory-access';
import { requestPermission, type Requester } from '../permissions/approvals';
import { requestAnswers } from '../permissions/questions';
import { DEFAULT_PERMISSION_MODE } from '../permissions/policy';
import { sirusPrompt } from '../prompt';
import { isGoneModel, requireRunnableModel, signInRefusal, startingModelOf } from '../providers';
import { listedSpelling, unavailableModelMessage, vendorOf, type Vendor } from '../providers/catalog';
import { discoverModels } from '../providers/discovery';
import { onProviderChange, type Source } from '../providers/sources';
import { nativeCommands, type NativeCommand } from '../runtime/commands';
import type { McpServerState } from '../runtime/runtime';
import { registerToolSession, sirusMcpServerEntry, unregisterToolSession, workerRequester } from '../tools/server';
import {
  notifySubagents,
  registerSubagent,
  unregisterSubagent,
  workerRecord,
  type SubagentRun,
  type WorkerRecord,
} from '../tools/subagents';
import { INTERRUPTED_REASON, workerName, workerReport } from '../tools/subagents/report';
import { cancelSubagent, messageSubagent } from '../tools/subagents/run';
import type { SubagentHost } from '../tools/types';
import {
  DEFAULT_PARTICIPANT,
  textOf,
  withoutCreationModels,
  type PermissionMode,
  type ImageBlock,
  type MessageBlock,
  type Message,
  type NoticeBlock,
  type ThinkingLevel,
  type ToolCallBlock,
  type TurnUsage,
} from '../types';
import { addTurnUsage, type ContextUsage } from '../usage';
import { parseFileMentions, resolveFileMentions } from '../../fileMentions';
import { errorMessage, isAbortError, TurnCancelledError } from '../../abort';
import type { Checkpoint } from '../../checkpoints';
import { ChangeFeed } from './changeFeed';
import { CheckpointLog, type RewindOptions, type RewindPreview, type RewindResult } from './checkpointLog';
import { MessageQueue, isCommandLine, type QueuedMessage, type TaskScope } from './messageQueue';
import type { Feedback } from '../../commands/feedback';
import { generateSessionName } from './naming';
import { loadSessionDefaults } from '../../persistence/settings';
import { keyOf, NAME_PATTERN_SOURCE, ParticipantRoster } from './roster';
import type { Participant } from '../agent';
import { Timeline, type Draft } from './timeline';
import { TurnRunner, withIntroductions, type Invocation } from './turnRunner';

export type SessionStatus = 'idle' | 'working' | 'error';

export type { TaskScope } from './messageQueue';

// What a piece of work the session runs for the user (`runTask`) is handed:
// the signal that Stop, Esc or deleting the session ends it by, and the way
// to wait on the user's answer, during which it is not working but waiting.
export interface TaskControl {
  signal: AbortSignal;
  waitOnUser<T>(answer: Promise<T>): Promise<T>;
}

interface Task {
  agent: SessionAgent;
  scope: TaskScope;
  // What it is, as the user typed it.
  text: string;
  controller: AbortController;
  // How many answers it is waiting on.
  asking: number;
}


// A notice for the user, and the agents it concerns: its tab is theirs, and
// a worker's is its owner's, as its approvals are.
export interface SessionNotice {
  agents: Requester[];
  notice: NoticeBlock;
}

// What the constructor takes and what a snapshot holds: the session's input
// shapes, and the one function that fills in every default.

const DEFAULT_SESSION_NAME = 'Session 1';

// The clocks a restored session brings with it. All absent for a new one.
export interface SessionTiming {
  updatedAt?: number;
  conversationStartedAt?: number;
  lastResponseFinishedAt?: number | null;
}

export interface SessionOptions {
  id?: string;
  name?: string;
  remote?: boolean;
  directory?: string;
  // The default participant's model. Ignored when the participant list
  // already contains the default participant. Absent, it is the model a new
  // session starts on, until the first prompt or a choice (see
  // `SessionAgent.model`).
  model?: string;
  defaultParticipant?: string;
  participants?: readonly Participant[];
  // Entries with a seq are restored as they are; drafts are stamped in order.
  messages?: readonly (Message | Draft)[];
  checkpoints?: readonly Checkpoint[];
  permissionMode?: PermissionMode;
  // The level participants new to the session start at; high when absent.
  thinkingLevel?: ThinkingLevel;
  // The permission mode and the default participant's thinking level are the
  // saved defaults they were read from, and follow them while the session is
  // empty (`followSessionDefaults`), as a draft's do.
  followsDefaults?: boolean;
  // The model spawned subagents run on; null for the owner's own.
  subagentModel?: string | null;
  // Workers of this session as the snapshot kept them. One still working
  // when it was saved is restored as interrupted.
  workers?: readonly WorkerRecord[];
  inputContent?: string;
  selectedParticipant?: string;
  participantDrafts?: Record<string, string>;
  // A newly-created session may still take its name from its first prompt.
  autoNamePending?: boolean;
  // How that name is made from the first prompt as it enters the
  // conversation, commands already taken out: a model's short title when
  // absent. Not kept in the snapshot; a restored session names the default way.
  namePrompt?: SessionNamer;
  // What the session says when it opens, for something the caller had to
  // change: the default participant's model, say, when the one asked for is
  // gone.
  notice?: string;
  timing?: SessionTiming;
}

// The saved defaults for new sessions that an empty session can follow.
const SESSION_DEFAULTS = ['permissionMode', 'thinkingLevel'] as const;
type SessionDefault = typeof SESSION_DEFAULTS[number];

// Names a session from the text of its first prompt, or gives null to keep
// the name it has.
export type SessionNamer = (text: string, signal: AbortSignal) => Promise<string | null>;

export interface SessionSnapshot {
  remote?: boolean;
  id: string;
  name: string;
  directory: string;
  participants: Participant[];
  defaultModel: Participant;
  // The timeline: every transcript's entries, once, in seq order.
  messages: Message[];
  // Absent in snapshots saved before session drafts were supported.
  inputContent?: string;
  selectedParticipant?: string;
  participantDrafts?: Record<string, string>;
  // How tool calls are approved in this session; absent in older snapshots.
  permissionMode?: PermissionMode;
  // The model spawned subagents run on; absent for the owner's own.
  subagentModel?: string;
  // Every worker the session's participants spawned, oldest first; absent
  // when none.
  workers?: WorkerRecord[];
  // Directory snapshots taken before turns, oldest first; absent when none.
  checkpoints?: Checkpoint[];
  // When the history last changed. A file written before the field existed
  // is read as epoch zero, older than anything since.
  updatedAt: number;
  conversationStartedAt?: number;
  lastResponseFinishedAt?: number | null;
  // A newly-created session may still take its name from its first prompt.
  autoNamePending?: boolean;
}

interface ResolvedSessionOptions {
  id: string;
  name: string;
  directory: string;
  model: string | null;
  defaultParticipant: string;
  participants: readonly Participant[];
  messages: readonly (Message | Draft)[];
  checkpoints: readonly Checkpoint[];
  permissionMode: PermissionMode;
  subagentModel: string | null;
  workers: readonly WorkerRecord[];
  inputContent: string;
  autoNamePending: boolean;
  updatedAt: number;
  conversationStartedAt: number;
  lastResponseFinishedAt: number | null;
}

function resolveSessionOptions(options: SessionOptions = {}): ResolvedSessionOptions {
  const messages = options.messages ?? [];
  const timing = options.timing ?? {};
  const updatedAt = timing.updatedAt ?? Date.now();
  return {
    id: options.id ?? crypto.randomUUID(),
    name: options.name ?? DEFAULT_SESSION_NAME,
    directory: options.directory ?? process.cwd(),
    model: options.model ?? null,
    defaultParticipant: options.defaultParticipant ?? DEFAULT_PARTICIPANT,
    participants: options.participants ?? [],
    messages,
    checkpoints: options.checkpoints ?? [],
    permissionMode: options.permissionMode ?? DEFAULT_PERMISSION_MODE,
    subagentModel: options.subagentModel ?? null,
    workers: options.workers ?? [],
    inputContent: options.inputContent ?? '',
    autoNamePending: options.autoNamePending ?? false,
    updatedAt,
    conversationStartedAt: timing.conversationStartedAt ?? updatedAt,
    // A session restored with history has already had a response, even when
    // the snapshot predates the field; an empty one has not. An explicit null
    // is a real value and stands.
    lastResponseFinishedAt: timing.lastResponseFinishedAt !== undefined
      ? timing.lastResponseFinishedAt
      : messages.length > 0 ? updatedAt : null,
  };
}

// What a new session says when the model it starts on (`startingModelOf`)
// is not the user's saved default because nothing lists that any more: it is
// not quietly swapped for another model without a word. The default is read
// as the vendors list it now (`opus[1m]` saved, `opus` listed), and one no
// list names while a vendor signed in has still to list is not gone, only
// awaited (`isGoneModel`). One of a vendor the user has signed out of is not
// remarked on: signing out in Sirus forgets it, and one signed out of
// elsewhere is back with the sign-in.
export function startingNotice(preference: string | null): Pick<SessionOptions, 'notice'> {
  if (!preference || !isGoneModel(preference)) return {};
  const model = startingModelOf(preference);
  const instead = model ? `, so this session starts on ${model}` : '';
  return { notice: `Your default model ${preference} is no longer available${instead}. /model sets a new default.` };
}

// A name the user gives a session, as the session keeps it: on one line, with
// its spaces collapsed. An empty one is refused.
function givenName(name: string): string {
  const trimmed = name.replace(/\s+/g, ' ').trim();
  if (!trimmed) throw new Error('A session name cannot be empty');
  return trimmed;
}

// A saved session renamed without being opened, as `setName` renames an open
// one: the name the user gave replaces any it would have been given.
export function renamedSnapshot(snapshot: SessionSnapshot, name: string): SessionSnapshot {
  return { ...snapshot, name: givenName(name), autoNamePending: false };
}

// One conversation: its identity and settings, and the collaborators that own
// its participants and their transcripts, the timeline over them, its
// checkpoints and its queue. Everything the UI and the commands touch goes
// through here.
export class Session {
  private readonly changes = new ChangeFeed(() => this.timeline.touch());
  private readonly queue = new MessageQueue();
  private blockedQueuedPromptId: string | null = null;
  private deliveringQueue = false;
  // Whether `drain` is running, and whether something let go of an agent
  // while it did, so that it looks again.
  private draining = false;
  private drainAgain = false;
  private readonly timeline: Timeline;
  private readonly roster: ParticipantRoster;
  private readonly checkpoints: CheckpointLog;
  private readonly turns: TurnRunner;

  private readonly id: string;
  private readonly directory: string;
  private name: string;
  private remote: boolean;
  private permissionMode: PermissionMode;
  // The subagent model as it was given, read through `subagentModel` like a
  // participant's, since the vendors may since have renamed it.
  private chosenSubagentModel: string | null;
  // The notice to show, and the agents it is about, by who they are rather
  // than what they are called: a worker may share a participant's name.
  private notice: SessionNotice | null = null;
  // Drafts typed while a turn is active belong to the session, so switching
  // away and back does not discard them.
  private inputContent: string;
  private selectedParticipant: string;
  private readonly participantDrafts = new Map<string, string>();
  private autoNamePending: boolean;
  // Which of the saved defaults for new sessions this one follows while it
  // is empty (`followSessionDefaults`).
  private readonly followed = new Set<SessionDefault>();
  private readonly namePrompt: SessionNamer;
  private namingController: AbortController | null = null;

  // Workers that ended, whose reports wait for their owner, oldest first.
  // Each owner is given its own as soon as it is free, whatever its peers
  // are doing, ahead of what the user queued for it.
  private readonly pendingReports: SubagentRun[] = [];

  private activeSends = 0;
  private sendGeneration = 0;
  private readonly starting = new Map<SessionAgent, Promise<void>>();
  private status: SessionStatus = 'idle';
  private turnFailed = false;
  private rewinding = false;
  // The agents folding their own context now (`compact`).
  private readonly compacting = new Set<SessionAgent>();
  // The work running for the user now (`runTask`).
  private readonly tasks = new Set<Task>();
  // What Sirus last said in each agent's conversation, by key, and how many
  // things it has said, which numbers each one.
  private readonly said = new Map<string, { id: number; feedback: Feedback }>();
  private saidCount = 0;
  private disposed = false;
  private watchers = 0;
  private stopWatchingSignIns: () => void = () => {};

  constructor(options: SessionOptions = {}) {
    const resolved = resolveSessionOptions(options);
    this.id = resolved.id;
    this.name = resolved.name;
    this.remote = options.remote ?? false;
    this.directory = resolved.directory;
    this.permissionMode = resolved.permissionMode;
    this.chosenSubagentModel = resolved.subagentModel;
    this.inputContent = resolved.inputContent;
    this.autoNamePending = resolved.autoNamePending;
    if (options.followsDefaults) for (const setting of SESSION_DEFAULTS) this.followed.add(setting);
    this.namePrompt = options.namePrompt
      ?? ((text, signal) => generateSessionName(text, this.directory, this.getModel(), signal));
    // Before the roster, whose default agent asks whether the conversation has
    // begun (`begun`), which the timeline answers; the timeline reads the
    // roster's transcripts only when asked.
    this.timeline = new Timeline(() => this.roster.transcripts(), this.changes, {
      updatedAt: resolved.updatedAt,
      conversationStartedAt: resolved.conversationStartedAt,
      lastResponseFinishedAt: resolved.lastResponseFinishedAt,
    });
    this.roster = new ParticipantRoster(this.changes, {
      sessionId: this.id,
      model: resolved.model,
      defaultParticipant: resolved.defaultParticipant,
      participants: resolved.participants,
      host: this.runtimeHost(),
      begun: () => !this.isEmpty(),
      ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
    });
    this.selectedParticipant = this.roster.find(options.selectedParticipant ?? '')?.name ?? this.roster.default.name;
    for (const [name, draft] of Object.entries(options.participantDrafts ?? {})) {
      if (this.roster.find(name)) this.participantDrafts.set(keyOf(name), draft);
    }
    this.restore(resolved.messages);
    // Judged once the history is in: an empty session's model is read by
    // whether its conversation has begun.
    const opening = options.notice
      ? { participant: this.roster.default.name, title: options.notice }
      : this.unavailableModel();
    if (opening) this.notice = { agents: [{ participant: opening.participant }], notice: { type: 'notice', severity: 'warning', title: opening.title } };
    // A conversation stays on the model it began on, however it began.
    const holdOnceBegun = () => {
      if (this.roster.default.followsStartingModel && !this.isEmpty()) this.roster.default.holdModel();
    };
    holdOnceBegun();
    this.changes.subscribe(holdOnceBegun);
    this.restoreWorkers(resolved.workers);
    this.checkpoints = new CheckpointLog(this.directory, resolved.checkpoints, this.changes);
    this.checkpoints.observe(this.timeline.entries(), true);
    for (const worker of resolved.workers) this.checkpoints.observe(worker.transcript, true, worker);
    this.changes.subscribe(() => this.checkpoints.observe(this.timeline.entries()));
    this.turns = new TurnRunner({
      timeline: this.timeline,
      roster: this.roster,
      onPause: held => this.showNotice('Agent exchange paused after 8 rounds. Send a message to continue.', held.map(agent => agent.requester)),
    });
  }

  // What the snapshot leaves out, resolveSessionOptions fills in.
  static fromSnapshot(snapshot: SessionSnapshot): Session {
    return new Session({
      id: snapshot.id,
      remote: snapshot.remote,
      name: snapshot.name,
      directory: snapshot.directory,
      model: snapshot.defaultModel.model,
      defaultParticipant: snapshot.defaultModel.name,
      participants: snapshot.participants,
      messages: snapshot.messages,
      workers: snapshot.workers,
      checkpoints: snapshot.checkpoints,
      inputContent: snapshot.inputContent,
      selectedParticipant: snapshot.selectedParticipant,
      participantDrafts: snapshot.participantDrafts,
      autoNamePending: snapshot.autoNamePending,
      permissionMode: snapshot.permissionMode,
      subagentModel: snapshot.subagentModel,
      timing: {
        updatedAt: snapshot.updatedAt,
        conversationStartedAt: snapshot.conversationStartedAt,
        lastResponseFinishedAt: snapshot.lastResponseFinishedAt,
      },
    });
  }

  private get subagentModel(): string | null {
    return this.chosenSubagentModel === null ? null : listedSpelling(this.chosenSubagentModel);
  }

  // A model kept as saved that nothing lists any more is never swapped for
  // another vendor's: the session opens on it and says so, as its first turn
  // would. A model no list names while a vendor has still to list is not
  // judged (`isGoneModel`), since it may be one that vendor has still to name.
  private unavailableModel(): { participant: string; title: string } | undefined {
    // An agent with no model has nothing that went away: it asks for a sign-in.
    const agent = this.roster.all().find(candidate => candidate.model && isGoneModel(candidate.model));
    if (agent) return { participant: agent.name, title: unavailableModelMessage(agent.model) };
    const pinned = this.subagentModel;
    if (pinned && isGoneModel(pinned)) {
      return { participant: this.roster.default.name, title: `Subagents are set to ${pinned}, which is no longer available. Pick another with /model subagent.` };
    }
    return undefined;
  }

  // Everything a participant's runtime needs from the session, and the same
  // for a worker one of them spawns: the worker answers to this session's
  // mode and gate, as itself.
  private runtimeHost(): RuntimeHost {
    const host: RuntimeHost = {
      sessionId: this.id,
      directory: this.directory,
      systemPrompt: agent => sirusPrompt(agent.name),
      mcpServer: agent => this.mcpServerEntry(agent.name),
      permissionMode: () => this.permissionMode,
      requestPermission: (agent, request, signal) =>
        requestPermission({ sessionId: this.id, requester: agent.requester }, request, signal),
      requestAnswers: (agent, request, signal) =>
        requestAnswers({ sessionId: this.id, requester: agent.requester }, request, signal),
      notice: (agent, notice) => {
        this.notice = { agents: [agent.requester], notice };
        this.changes.notify();
      },
      subagentModel: () => this.subagentModel,
      toolsSettled: agent => { void this.deliverQueuedMessages(agent); },
      // After the turn has let go of everything it held: the round that ran
      // it is still settling as this is called.
      turnEnded: () => queueMicrotask(() => this.drain()),
      forWorker: (id, directory) => ({
        ...host,
        directory,
        systemPrompt: () => sirusPrompt(DEFAULT_PARTICIPANT, true),
        mcpServer: () => this.mcpServerEntry(workerRequester(id)),
        forWorker: () => { throw new Error('A subagent cannot spawn a subagent'); },
      }),
      workerFinished: run => this.workerFinished(run),
    };
    return host;
  }

  // Puts the session file's worker records back where they belong: in the
  // run map of the participant that spawned them, and in the process index
  // so the strip lists them. Nothing restarts; a run that was working when
  // Sirus quit ended with the process.
  private restoreWorkers(records: readonly WorkerRecord[]): void {
    for (const record of records) {
      const owner = this.ownerOf(record);
      const transcript = record.transcript.map(entry => ({ ...entry }));
      const interrupted = record.status === 'working';
      const run: SubagentRun = {
        ...record,
        owner: owner.name,
        transcript,
        status: interrupted ? 'interrupted' : record.status,
        finishedAt: interrupted ? Date.now() : record.finishedAt,
        error: interrupted ? INTERRUPTED_REASON : record.error,
        sessionId: this.id,
        worker: null,
        content: [...transcript].reverse().find(entry => entry.role === 'assistant')?.content ?? [],
      };
      owner.adoptSubagent(run);
      registerSubagent(run);
    }
  }

  // Puts restored entries back into the transcripts they were delivered to.
  // An entry from before delivery was recorded goes where a fresh one would:
  // a prompt to the default participant, a response to its author.
  private restore(messages: readonly (Message | Draft)[]): void {
    const stamped: Message[] = [];
    let next = messages.reduce((highest, entry) => 'seq' in entry ? Math.max(highest, entry.seq + 1) : highest, 0);
    for (const message of messages) {
      const entry: Message = 'seq' in message ? message : { ...message, seq: next++ };
      stamped.push(entry);
      for (const transcript of this.transcriptsFor(entry)) transcript.append(entry);
    }
    this.timeline.restoreSeq(stamped);
  }

  // The transcripts an entry belongs in. A name the roster does not know
  // falls back to the default participant, so a restored file whose
  // participant list drifted still lands somewhere.
  private transcriptsFor(entry: Message) {
    const names = new Set<string>((entry.to ?? []).map(keyOf));
    if (entry.role === 'assistant') names.add(keyOf(entry.participant ?? this.roster.default.name));
    const known = this.roster.all().filter(agent => names.has(keyOf(agent.name)));
    return (known.length > 0 ? known : [this.roster.default]).map(agent => agent.transcript);
  }

  // Seeds one entry into the history without running a turn.
  append(message: Draft): void {
    for (const name of [...(message.to ?? []), ...(message.participant ? [message.participant] : [])]) {
      if (!this.roster.find(name)) throw new Error(`Participant ${name} not found`);
    }
    const to = this.transcriptsFor({ ...message, seq: -1 });
    this.timeline.add(message, to, this.activeSends === 0);
  }

  addParticipant(name: string, model: string): void {
    this.roster.add(name, model);
  }

  // Resolve the input's destination at submission time. Explicit mentions
  // retain their routing (including creating agents); plain text uses the tab.
  // A prompt that opens by addressing a participant, past any command
  // leading it, is followed in that participant's conversation; one that
  // names participants later on, in the tab it was written in.
  messageForParticipant(message: Draft, participantName: string): Draft {
    if (message.to?.length) return message;
    const text = this.withoutFileMentions(textOf(message));
    const tab = this.roster.require(participantName).name;
    const [first] = this.roster.readMentions(text);
    if (!first) return { ...message, to: [tab] };
    const opening = /^(?:\s*\/\S+(?=\s))*\s*/.exec(text)![0].length;
    return { ...message, shownIn: first.span.start === opening ? first.name : tab };
  }

  // The participants already in the session that a message goes to, by the
  // rule sendMessage routes by: the names it is addressed to, else the ones
  // it mentions, else the default. Whether it has to wait for them is read
  // from these, whichever tab it was written in.
  recipientsOf(text: string, to?: readonly string[]): string[] {
    const names = to?.length ? to
      : this.roster.readMentions(this.withoutFileMentions(text)).map(mention => mention.name);
    const agents = names.length ? names.flatMap(name => this.roster.find(name) ?? []) : [this.roster.default];
    return agents.map(agent => agent.name);
  }

  async sendMessage(message: Draft, queuedMessage?: QueuedMessage): Promise<Message[]> {
    if (this.disposed) throw new Error('This session was deleted.');
    if (message.role !== 'user') throw new Error('Only user messages can start a session turn');
    if (this.rewinding || this.checkpoints.isRestoringDirectory()) {
      throw new Error('Wait for the rewind to finish before sending a message.');
    }

    this.beginTurn();
    let accepted = false;
    const generation = this.sendGeneration;
    try {
      const messageText = textOf(message);
      // File mentions share the @ sigil with participants. Blank them out,
      // keeping every offset, so routing sees participant mentions only.
      const routingText = this.withoutFileMentions(messageText);
      const mentions = message.to?.length ? [] : this.roster.readMentions(routingText);
      // Resolve every attachment before creating participants or adding history.
      // Keep this synchronous so the input can observe acceptance immediately.
      const resolved = resolveFileMentions(message, this.directory);
      const targets = message.to?.length
        ? [...new Set(message.to.map(name => this.roster.require(name)))]
        : this.roster.resolveMentions(mentions);
      // An agent with no model, or on a model of a vendor the user is not
      // signed in to, has nothing to run the prompt on; the prompt is refused
      // as a mention of such a model is, before it enters the conversation.
      for (const target of targets) {
        const refusal = signInRefusal(target.model);
        if (refusal) throw new Error(refusal);
      }

      // A model following a newly introduced @name is routing, not
      // conversation. The history keeps the prompt as typed and marks where
      // it is; everything a runtime reads goes without it, told instead who
      // the prompt introduced.
      const creationModels = mentions.flatMap(mention => mention.modelSpan ? [mention.modelSpan] : []);
      const stored = creationModels.length > 0 ? { ...resolved, creationModels } : resolved;
      const queued = withoutCreationModels({ ...message, creationModels });
      const introduced = mentions.filter(mention => mention.introduces);
      if (this.timeline.isEmpty() && this.autoNamePending) {
        // Name from the user's text, not the contents of resolved attachments.
        this.startNaming(textOf(queued));
      }
      if (this.activeSends === 1) this.timeline.startConversationIfNeeded(Date.now());
      // The prompt that begins the conversation keeps the model it was
      // checked against, taken before its entry: from that entry on, a model
      // the session held no longer gives way to a sign-out (`SessionAgent.model`).
      if (this.isEmpty()) this.roster.default.holdModel();
      accepted = true;
      if (queuedMessage) {
        this.queue.take([queuedMessage.id]);
        this.changes.notify();
      }
      this.appendRestoredReports();
      const busy = targets.filter(target => !this.canStart(target));
      const images = stored.content.filter((block): block is ImageBlock => block.type === 'image');
      const idle = targets.filter(target => !busy.includes(target));
      // Only a turn under way takes a message in, and only its text: a
      // command line or an image needs a turn of its own, and an agent
      // folding its context is given the message once that is done.
      const steered = images.length > 0 || isCommandLine(messageText) ? []
        : busy.filter(target => (target.busy || this.starting.has(target)) && !this.compacting.has(target));
      const waiting = busy.filter(target => !steered.includes(target));
      if (waiting.length > 0) {
        const to = waiting.map(target => target.name);
        // A queued message that still cannot go keeps its place at the front.
        if (queuedMessage) this.queue.prepend({ ...queuedMessage, text: textOf(queued), images, content: queued.content, to });
        else this.queue.push(textOf(queued), images, queued.content, to);
        if (images.length > 0) this.showNotice('Images cannot be steered into a running turn. Message queued.', waiting.map(target => target.requester));
        else this.changes.notify();
        if (idle.length === 0 && steered.length === 0) return this.timeline.entries();
      }

      const paused = this.turns.userMessage();
      const finishStarting = this.holdStarting(idle);
      // Only confirmed deliveries enter the transcript. A refused steer is
      // queued for that participant alone, without re-sending to its peers.
      const entry = this.timeline.add(
        { ...stored, to: idle.map(target => target.name) },
        idle.map(target => target.transcript),
        false,
      );
      // Noted before the checkpoint is taken: a participant stopped while it
      // is taken does not start.
      const invocations = idle.map(participant => ({ participant, entries: [entry], introduced,
        cancelCount: participant.cancelCount }));
      const steering = steered.map(async target => {
        const { cancelCount } = target;
        try {
          await this.starting.get(target);
          if (generation !== this.sendGeneration || target.cancelCount !== cancelCount) throw new TurnCancelledError();
          const reply = target.activeReply;
          const tail = reply?.content.at(-1);
          const textTail = tail?.type === 'text' || tail?.type === 'thought';
          // A reply takes its seq with its first output; one that has none
          // yet has nothing for the message to sit inside.
          const injectedAt = reply && reply.seq >= 0 ? { seq: reply.seq,
            block: reply.content.length - (textTail ? 1 : 0),
            offset: textTail ? tail.text.length : 0 } : undefined;
          await target.steer(withIntroductions(textOf(withoutCreationModels(stored)), introduced, target.name));
          entry.injectedAt ??= injectedAt;
          this.timeline.deliver(entry, [{ name: target.name, transcript: target.transcript }]);
        } catch (error) {
          if (queuedMessage) {
            this.queue.prepend({ ...queuedMessage, text: textOf(queued), images,
              content: queued.content, to: [target.name] });
          } else if (!isAbortError(error)) this.queue.push(textOf(queued), images, queued.content, [target.name]);
          if (isAbortError(error)) throw error;
          this.showNotice(`@${target.name} could not accept steering. Message queued.`, [target.requester]);
        }
      });
      const responding = async () => {
        if (idle.length === 0 && paused.length === 0) return;
        // Capture before starting any new runtime prompt; steering continues
        // the existing turn and uses that turn's checkpoint.
        try {
          await this.checkpoints.capture(entry.seq, messageText || '[image]');
          if (generation !== this.sendGeneration) throw new TurnCancelledError();
          const turn = this.turns.run([...paused, ...invocations]);
          finishStarting();
          await turn;
        } finally {
          finishStarting();
        }
      };
      const delivered = await Promise.allSettled([...steering, responding()]);
      const failed = delivered.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
      return this.timeline.entries();
    } catch (error) {
      if (!accepted && queuedMessage) this.blockedQueuedPromptId = queuedMessage.id;
      this.recordTurnError(error);
      throw error;
    } finally {
      this.endTurn(accepted);
    }
  }

  // A turn of the session starts: a prompt or a report was accepted. The
  // first one from idle clears the last turn's outcome.
  private beginTurn(): void {
    if (this.activeSends === 0) this.turnFailed = false;
    this.activeSends++;
    this.checkpoints.beginTurn();
    this.refreshStatus();
  }

  // A cancelled turn was the user's doing; any other error shows in the
  // status.
  private recordTurnError(error: unknown): void {
    if (!isAbortError(error)) this.turnFailed = true;
  }

  // A turn ended, however it went, and whatever waits behind it goes next.
  // A prompt refused before it was accepted had no response to time: the
  // reply gap is measured from the end of model work, not streamed chunks.
  private endTurn(responded: boolean): void {
    if (responded) this.timeline.markResponseFinished();
    this.activeSends--;
    this.checkpoints.endTurn();
    this.refreshStatus();
    this.drain();
  }

  // Working while any agent has a turn or is folding its context: what the
  // session's agents do, not a command of the user's.
  private refreshStatus(): void {
    this.setStatus(this.activeSends > 0 || this.compacting.size > 0 ? 'working'
      : this.turnFailed ? 'error' : 'idle');
  }

  // Marks agents as about to start a turn, so that nothing else starts one
  // for them and Esc stops them, until the turn's round begins or it comes
  // to nothing: what this returns lets go of them.
  private holdStarting(agents: readonly SessionAgent[]): () => void {
    let release!: () => void;
    const started = new Promise<void>(resolve => { release = resolve; });
    for (const agent of agents) this.starting.set(agent, started);
    return () => {
      for (const agent of agents) {
        if (this.starting.get(agent) === started) this.starting.delete(agent);
      }
      release();
    };
  }

  // Whether a turn could start for the agent now: it has none, none is about
  // to start, it is not folding its context, no work for the user holds it or
  // the whole session, and no rewind is under way.
  private canStart(agent: SessionAgent): boolean {
    return !agent.busy && !this.starting.has(agent) && !this.compacting.has(agent) && !this.rewinding
      && ![...this.tasks].some(task => task.scope === 'session' || (task.scope === 'agent' && task.agent === agent));
  }

  // Whether new input that waits for `scope` could go for the agent now:
  // what it waits for is free, and nothing queued before it that goes when
  // its turn comes waits for any of that, since that goes first, in order
  // (see `waiting`).
  canRun(scope: TaskScope, participantName: string): boolean {
    if (scope === 'nothing') return true;
    const agents = scope === 'agent' ? [this.roster.require(participantName)] : this.roster.all();
    const queued = new Set(this.waiting().flatMap(item => this.agentsOf(item)));
    return agents.every(agent => this.canStart(agent) && !queued.has(agent));
  }

  // Whether something queued goes before work for the agent queued now with
  // Ctrl+Enter, which sends the whole queue, a parked prompt included (see
  // `deliverNow`): for `session` work, before anything queued at all (see
  // `agentsOf`).
  isQueuedFor(scope: TaskScope, participantName: string): boolean {
    const agents = scope === 'session' ? this.roster.all() : [this.roster.require(participantName)];
    const queued = new Set(this.queue.all().flatMap(item => this.agentsOf(item)));
    return agents.some(agent => queued.has(agent));
  }

  // What is queued and goes when its turn comes (see `drain`): all of it but
  // a prompt refused before it was accepted, which is parked until it is sent
  // again or taken back, and what was queued behind it for any of its agents,
  // which waits with it.
  private waiting(): QueuedMessage[] {
    const parked = new Set<SessionAgent>();
    return this.queue.all().filter(item => {
      const agents = this.agentsOf(item);
      if (item.id !== this.blockedQueuedPromptId && !agents.some(agent => parked.has(agent))) return true;
      for (const agent of agents) parked.add(agent);
      return false;
    });
  }

  // Runs a piece of work for the user in one agent's conversation, other
  // than a turn: a command, or a vendor command that only reports. It is the
  // session's, whoever asked for it and whether or not they stay. It holds
  // what its scope says (the agent it is for, every agent, or nothing) until
  // it ends, so what is sent to them meanwhile waits for it; the agent shows
  // as working while the work is not waiting on the user; and Stop or Esc on
  // that agent ends it as they end a turn. Nothing checks here that what it
  // holds is free: whoever starts it has (`canRun`), or queued it
  // (`queueTask`). How it failed, unless it was stopped, is said in the
  // conversation it answers in (`saidIn`), the one it was typed in, which
  // may be another than the agent it is for.
  runTask(participantName: string, text: string, scope: TaskScope, work: (task: TaskControl) => void | Promise<void>,
    saidIn: string = participantName): void {
    const task: Task = { agent: this.roster.require(participantName), scope, text, controller: new AbortController(), asking: 0 };
    this.tasks.add(task);
    this.changes.notify();
    const end = () => {
      this.tasks.delete(task);
      this.changes.notify();
      this.drain();
    };
    const waitOnUser = async <T>(answer: Promise<T>): Promise<T> => {
      task.asking++;
      this.changes.notify();
      try {
        return await answer;
      } finally {
        task.asking--;
        this.changes.notify();
      }
    };
    const fail = (error: unknown) => {
      if (!isAbortError(error)) this.say(saidIn, { kind: 'error', text: errorMessage(error) });
    };
    let running: void | Promise<void> = undefined;
    try {
      running = work({ signal: task.controller.signal, waitOnUser });
    } catch (error) {
      fail(error);
    }
    if (running) void running.catch(fail).finally(end);
    else end();
  }

  // The work running for an agent that is not waiting on the user, as it was
  // typed; null while there is none.
  getTask(participantName: string): string | null {
    return this.runningTasks(this.roster.require(participantName))[0]?.text ?? null;
  }

  // The work running for an agent that is not waiting on the user.
  private runningTasks(agent: SessionAgent): Task[] {
    return [...this.tasks].filter(task => task.agent === agent && task.asking === 0);
  }

  // What Sirus says in an agent's conversation: what a command came to, or
  // what a vendor command that only reports printed. Every device showing the
  // conversation shows it, whoever typed the command.
  say(participantName: string, feedback: Feedback): void {
    this.said.set(keyOf(this.roster.require(participantName).name), { id: ++this.saidCount, feedback });
    this.changes.notify();
  }

  // The last thing said in an agent's conversation, numbered so that a
  // device can tell what it has shown; null before anything was.
  getSaid(participantName: string): { id: number; feedback: Feedback } | null {
    return this.said.get(keyOf(this.roster.require(participantName).name)) ?? null;
  }

  getActiveSubagentCount(): number {
    return this.roster.activeSubagentCount();
  }

  // One participant's delegation port: what its SpawnAgent, CheckAgent,
  // SendMessage, WaitAgent, CancelAgent and ListAgents calls reach through the tool
  // server.
  subagentHostFor(participantName: string): SubagentHost | null {
    return this.roster.find(participantName)?.subagentHost() ?? null;
  }

  // The Sirus MCP server entry a runtime of this session lists; the
  // requester is a participant's name, or `workerRequester(id)` for a
  // worker. The session joins the tool server here, when a runtime first
  // asks, rather than when it is made: a draft nobody sent to is dropped
  // without being disposed, and the server's map would otherwise hold on to
  // it. Joining again only replaces the binding, and a deleted session stays
  // out.
  mcpServerEntry(requester: string): ReturnType<typeof sirusMcpServerEntry> {
    if (!this.disposed) {
      registerToolSession(this.id, {
        directory: this.directory,
        memoryEnabled: isMemoryAccessEnabled,
        hostFor: name => this.subagentHostFor(name),
        toolsFor: worker => this.getWorkers().find(run => workerRequester(run.id) === worker)?.definition?.tools,
      });
    }
    return sirusMcpServerEntry(this.id, requester);
  }

  // A result decorates its SpawnAgent row. Background completion is a
  // notification to the owner, steered into a live turn whenever possible.
  private workerFinished(run: SubagentRun): void {
    this.checkpoints.observe(run.transcript, false, run);
    const owner = this.ownerOf(run);
    const call = run.callId ? this.toolCallOf(owner, run.callId) : null;
    if (call) call.output = workerReport(run);
    this.changes.notify();
    if (run.runInBackground === false || this.disposed) {
      run.reported = true;
      return;
    }
    if (run.reported || this.pendingReports.some(report => report.id === run.id && report.content === run.content)) return;
    const completed = { ...run };
    // A turn under way takes the report in; an owner folding its context, or
    // one that cannot take it, is given it once free.
    if (owner.busy && !this.compacting.has(owner)) {
      void owner.steer(workerReport(completed)).then(() => {
        this.reportEntry(completed, owner);
      }).catch(() => {
        this.pendingReports.push(completed);
        this.drain();
      });
      return;
    }
    this.pendingReports.push(completed);
    this.drain();
  }

  // The agent that spawned a run, or the default participant for one whose
  // owner has gone.
  private ownerOf(run: Pick<SubagentRun, 'owner'>): SessionAgent {
    return this.roster.find(run.owner) ?? this.roster.default;
  }

  // One turn for the reports waiting on an owner, however many of its
  // workers ended: each enters the owner's transcript and the owner answers,
  // as it would a peer's message. The bookkeeping is `sendMessage`'s, since
  // this is a turn of the session like any other; the failure of one is
  // recorded in the status, because nobody is waiting on this.
  private async deliverReports(owner: SessionAgent): Promise<void> {
    const runs = this.pendingReports.filter(run => this.ownerOf(run) === owner);
    this.pendingReports.splice(0, this.pendingReports.length, ...this.pendingReports.filter(run => !runs.includes(run)));
    const invocation: Invocation = { participant: owner, entries: runs.map(run => this.reportEntry(run, owner)), cancelCount: owner.cancelCount };
    this.beginTurn();
    const finishStarting = this.holdStarting([owner]);
    const generation = this.sendGeneration;
    try {
      await this.checkpoints.capture(invocation.entries[0].seq, `Report from ${runs.map(workerName).join(', ')}`);
      // Esc during the capture stops the turn before the owner is prompted.
      if (generation !== this.sendGeneration) throw new TurnCancelledError();
      const turn = this.turns.run([invocation]);
      finishStarting();
      await turn;
    } catch (error) {
      this.recordTurnError(error);
    } finally {
      finishStarting();
      this.endTurn(true);
    }
  }

  // Keep the notification in the owner's record so a rebuilt runtime reads
  // it too. It has no participant identity and no separate chat row.
  private reportEntry(run: SubagentRun, owner: SessionAgent): Message {
    run.reported = true;
    const report = workerReport(run);
    const current = owner.listSubagents().find(candidate => candidate.id === run.id);
    // A resumed worker may already be on another turn by the time steering
    // acknowledges this report. Keep each notification tied to its own result.
    if (current?.content === run.content) {
      current.reported = true;
      const call = run.callId ? this.toolCallOf(owner, run.callId) : null;
      if (call) call.output = report;
    }
    notifySubagents();
    return this.timeline.add({
      role: 'user',
      content: [{ type: 'text', text: report }],
      to: [owner.name],
      hidden: true,
    }, [owner.transcript], false);
  }

  // The tool call block an agent's record holds under this id, if it does.
  private toolCallOf(agent: SessionAgent, callId: string): ToolCallBlock | null {
    for (const entry of agent.transcript.entries()) {
      for (const block of entry.content) {
        if (block.type === 'tool_call' && block.id === callId) return block;
      }
    }
    return null;
  }

  // A run restored from the session file never received its report: nothing
  // restarts on launch, so it is read into the owner's record at the start
  // of the next prompt instead of starting a turn of its own.
  private appendRestoredReports(): void {
    for (const run of this.roster.workers()) {
      if (run.worker !== null || run.reported || run.status === 'working') continue;
      this.reportEntry(run, this.ownerOf(run));
    }
  }

  // Stops every participant's turns, and the exchange they are in, and
  // every command the session runs for the user, one waiting on the user's
  // answer too. Workers are background tasks and keep working:
  // `cancelWorker`, CancelAgent and `dispose` stop those. What the user's Esc
  // means is `cancelParticipant`.
  cancel(): boolean {
    this.sendGeneration++;
    this.turns.cancel();
    const cancelled = this.roster.cancel();
    const tasks = [...this.tasks];
    for (const task of tasks) task.controller.abort(new TurnCancelledError());
    return cancelled || this.activeSends > 0 || tasks.length > 0;
  }

  // Stops one participant's turn, and whatever is waiting to start one for
  // it: a send still taking its checkpoint, a steer; and a command the
  // session runs for it, one waiting on the user's answer too, whose
  // question is put away. Its peers carry on, their replies still reach
  // whoever they mention, and the session stays working until they are done.
  // A peer that mentions the participant later wakes it as it would any idle
  // one. Its workers keep working, as with `cancel`. What this returns is
  // whether it was working (`isParticipantWorking`): one with nothing
  // running, a command waiting on the user aside, had nothing to stop, as
  // ctrl+c reads it, whatever its peers are doing.
  cancelParticipant(participantName: string): boolean {
    const agent = this.roster.require(participantName);
    const working = this.isParticipantWorking(agent.name);
    if (agent.busy || this.starting.has(agent)) agent.cancel();
    for (const task of [...this.tasks]) if (task.agent === agent) task.controller.abort(new TurnCancelledError());
    return working;
  }

  // Asks a participant's runtime (the selected one's unless named) to fold
  // its own conversation now: `/compact` is a slash command both vendors take
  // as a prompt, and Claude Code reads what follows it as instructions for
  // the summary. What the runtime reports lands in the record like any other
  // turn. It is the agent's own: it waits for that agent's turn, its peers
  // carry on meanwhile, and what is sent to the agent waits for it to end.
  async compact(signal?: AbortSignal, participantName = this.selectedParticipant, instructions: string = ''): Promise<void> {
    const agent = this.roster.require(participantName);
    if (agent.busy || this.starting.has(agent) || this.compacting.has(agent) || this.rewinding) {
      throw new Error(`Wait for @${agent.name} to finish before compacting.`);
    }
    if (agent.transcript.entries().length === 0) throw new Error('There is no history to compact.');
    this.compacting.add(agent);
    this.refreshStatus();
    const round = this.timeline.openRound([{ name: agent.name, model: agent.model, transcript: agent.transcript }]);
    try {
      await agent.respond({ text: ['/compact', instructions.trim()].filter(Boolean).join(' ') }, {
        entry: round.entries[0],
        onUpdate: () => round.update(0),
        ...(signal ? { signal } : {}),
      });
      round.settle(0);
      round.discardIfEmpty(0);
    } catch (error) {
      round.discardIfEmpty(0);
      throw error;
    } finally {
      round.flush();
      this.compacting.delete(agent);
      this.refreshStatus();
      this.changes.notify();
      this.drain();
    }
  }

  // Whether the agent, or any agent when none is named, is folding its
  // context now.
  isCompacting(participantName?: string): boolean {
    return participantName ? this.compacting.has(this.roster.require(participantName)) : this.compacting.size > 0;
  }

  getCheckpoints(): Checkpoint[] {
    return this.checkpoints.list();
  }

  // Whether /rc put the session on the phone. `src/remote` reads it; the
  // snapshot keeps it, so the listener comes back after a restart.
  isRemote(): boolean {
    return this.remote;
  }

  setRemote(remote: boolean): void {
    if (this.remote === remote) return;
    this.remote = remote;
    this.changes.notify();
  }

  // What a session derived from this one starts with, and the only place that
  // says so: its settings, and none of its record. A vendor conversation is
  // part of the record: it holds every turn so far, and a derived session
  // that reopened it would append its own turns to the original's. A fork, a
  // rewind, /new and /clear all take their settings from here.
  private carriedSettings(): Pick<SessionSnapshot, 'directory' | 'participants' | 'defaultModel' | 'permissionMode' | 'subagentModel'> {
    const withoutNativeSession = ({ nativeSession: _, ...participant }: Participant): Participant => participant;
    return {
      directory: this.directory,
      participants: this.roster.all().map(agent => withoutNativeSession(agent.toCarriedParticipant())),
      defaultModel: withoutNativeSession(this.roster.default.toCarriedParticipant()),
      permissionMode: this.permissionMode,
      ...(this.subagentModel ? { subagentModel: this.subagentModel } : {}),
    };
  }

  // A fork carries independent records and starts its own runtimes on demand.
  // Live workers belong to the original session and must not be registered twice.
  // Its settings are the carried ones, laid over the copy of the record.
  fork(): SessionSnapshot {
    const snapshot = structuredClone(this.toSnapshot());
    delete snapshot.workers;
    // Remote control is turned on per session, with /rc, never inherited.
    delete snapshot.remote;
    return {
      ...snapshot, ...this.carriedSettings(), id: crypto.randomUUID(), name: `${this.name} (fork)`,
      updatedAt: Date.now(), autoNamePending: false,
    };
  }

  // The empty session /new and /clear open: this one's settings and nothing
  // of its record, which stays here, still resumable.
  // One opened from a draft is a draft too, following the model a new
  // session starts on as the draft does rather than a copy of it.
  successor(name: string): Session {
    const successor = Session.fromSnapshot({
      ...this.carriedSettings(), id: crypto.randomUUID(), name,
      messages: [], updatedAt: Date.now(), autoNamePending: true,
    });
    if (this.roster.default.followsStartingModel) successor.followStartingModel();
    if (this.isEmpty()) for (const setting of this.followed) successor.followSessionDefaults(setting);
    return successor;
  }

  async previewRewind(checkpointId: string, options: RewindOptions): Promise<RewindPreview> {
    const found = this.checkpoints.find(checkpointId);
    if (!found) throw new Error('That checkpoint no longer exists in this session.');
    return {
      checkpoint: found.checkpoint,
      files: options.files ? await this.checkpoints.previewFiles(checkpointId) : null,
      droppedMessages: options.chat ? this.timeline.entries().filter(message => message.seq >= found.checkpoint.seq).length : 0,
    };
  }

  // Restoring conversation creates a new session. The source transcript and
  // its runtime remain usable, including all turns after the selected point.
  async rewind(checkpointId: string, options: RewindOptions): Promise<RewindResult> {
    if (!options.files && !options.chat) throw new Error('Nothing to restore: choose files, chat, or both.');
    if (this.rewinding) throw new Error('Wait for the current rewind to finish.');
    if (this.activeSends > 0 || this.compacting.size > 0) throw new Error('Wait for the current turn to finish before rewinding.');
    if (options.chat && this.roster.hasWorkingSubagents()) {
      throw new Error('Wait for this session’s subagents to finish before rewinding its chat.');
    }
    if (options.files && this.checkpoints.directoryHasWorkingSubagents()) {
      throw new Error('Subagents are working in this directory. Wait for them to finish before restoring files.');
    }
    if (options.files && this.checkpoints.isDirectoryBusy()) {
      throw new Error('Another session is working in this directory. Wait for it to finish before restoring files.');
    }
    const found = this.checkpoints.find(checkpointId);
    if (!found) throw new Error('That checkpoint no longer exists in this session.');

    this.rewinding = true;
    if (options.files) this.checkpoints.beginRestore();
    try {
      const files = options.files ? await this.checkpoints.restoreFiles(found.checkpoint.id, options.approvedFiles) : null;
      let fork: SessionSnapshot | null = null;
      let droppedMessages = 0;
      if (options.chat) {
        fork = this.fork();
        const prompt = fork.messages.find(message => message.seq === found.checkpoint.seq);
        const retained = fork.messages.filter(message => message.seq < found.checkpoint.seq);
        droppedMessages = fork.messages.length - retained.length;
        fork.messages = retained;
        fork.checkpoints = fork.checkpoints?.slice(0, found.index);
        // The fork opens on the tab the prompt was written in, with the
        // prompt back in that tab's draft. A report is an entry Sirus wrote,
        // not the user: there is nothing to put back, and the tab keeps what
        // was half written in it. The fork keeps every participant, so a
        // model that introduced one would now be read as prose.
        const tab = this.roster.find(prompt?.shownIn ?? prompt?.to?.[0] ?? '') ?? this.roster.default;
        const typed = prompt?.role === 'user' && !prompt.hidden ? textOf(withoutCreationModels(prompt)) : null;
        Object.assign(fork, this.snapshotDrafts(typed === null ? new Map() : new Map([[keyOf(tab.name), typed]])));
        fork.selectedParticipant = tab.name;
      }
      return { checkpoint: found.checkpoint, files, droppedMessages, fork };
    } finally {
      this.rewinding = false;
      if (options.files) this.checkpoints.endRestore();
      this.drain();
    }
  }

  private startNaming(text: string): void {
    this.autoNamePending = false;
    const controller = new AbortController();
    this.namingController = controller;
    void this.namePrompt(text, controller.signal)
      .then(name => {
        if (!name || controller.signal.aborted || this.namingController !== controller) return;
        this.name = name;
        this.changes.notify();
      })
      .catch(() => { /* Naming must never fail the chat turn. */ })
      .finally(() => {
        if (this.namingController === controller) this.namingController = null;
      });
  }

  private stopNaming(): void {
    this.namingController?.abort();
    this.namingController = null;
  }

  setName(name: string): void {
    const trimmed = givenName(name);
    this.stopNaming();
    const wasAutoNamePending = this.autoNamePending;
    this.autoNamePending = false;
    if (trimmed === this.name) {
      if (wasAutoNamePending) this.changes.notify();
      return;
    }
    this.name = trimmed;
    this.changes.notify();
  }

  private showNotice(title: string, agents: Requester[]): void {
    this.notice = { agents, notice: { type: 'notice', severity: 'info', title } };
    this.changes.notify();
  }

  private withoutFileMentions(text: string): string {
    for (const file of parseFileMentions(text, this.directory).reverse()) {
      text = text.slice(0, file.start) + ' '.repeat(file.end - file.start) + text.slice(file.end);
    }
    return text;
  }

  queueMessage(message: string, images?: readonly ImageBlock[], content?: readonly MessageBlock[], to?: readonly string[]): void {
    this.queue.push(message, images, content, to);
    this.changes.notify();
  }

  // Work for the user (see `runTask`) that has to wait: `start` is called
  // when the agent it is for, or for `session` every agent, is free, and it
  // is its turn in that agent's queue. It stays queued, as typed, for the
  // input bar to show and to take back.
  queueTask(text: string, participantName: string, scope: TaskScope, start: () => void): void {
    this.queue.push(text, undefined, undefined, [this.roster.require(participantName).name], { scope, start });
    this.changes.notify();
  }

  // The agents a queued item waits for: the ones a message goes to, by the
  // rule `sendMessage` routes by, or the one agent a task is for, and every
  // agent for one that acts on the whole session.
  private agentsOf(item: QueuedMessage): SessionAgent[] {
    if (item.task?.scope === 'session') return [...this.roster.all()];
    return this.recipientsOf(item.text, item.to).map(name => this.roster.require(name));
  }

  // Whether a queued item could go now, its place in the queue aside: a task
  // that waits for nothing can, anything else once its agents are free.
  private canGo(item: QueuedMessage, agents: readonly SessionAgent[]): boolean {
    if (item.id === this.blockedQueuedPromptId) return false;
    return item.task?.scope === 'nothing' || agents.every(agent => this.canStart(agent));
  }

  // Sends a queued message, or starts a queued task.
  private deliver(item: QueuedMessage): Promise<unknown> {
    if (item.task) {
      this.queue.take([item.id]);
      this.changes.notify();
      item.task.start();
      return Promise.resolve();
    }
    return this.sendMessage({ role: 'user', ...(item.to ? { to: [...item.to] } : {}),
      content: item.content ? [...item.content] : [{ type: 'text', text: item.text }, ...(item.images ?? [])] }, item);
  }

  // Whatever waits for an agent goes as soon as that agent is free, whatever
  // its peers are doing: its workers' reports first, which it needs before
  // it answers anything the user typed meanwhile, then what was queued for
  // it, oldest first, a turn or a command at a time. Called whenever
  // something that held an agent lets go of it. A message waits for every
  // agent it goes to, and what was queued after it for any of them waits
  // behind it. A deleted session sends nothing: deleting it cancels its
  // turns, and this runs as they end. Another session restoring the files
  // here is asked to call back when it is done.
  private drain(): void {
    if (this.disposed || this.rewinding) return;
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    if (this.checkpoints.isRestoringDirectory()) {
      this.checkpoints.afterDirectoryRestore(() => this.drain());
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainAgain = false;
        for (const owner of new Set(this.pendingReports.map(run => this.ownerOf(run)))) {
          if (this.canStart(owner)) void this.deliverReports(owner);
        }
        const held = new Set<SessionAgent>();
        for (const item of [...this.queue.all()]) {
          if (!this.queue.has(item)) continue;
          const agents = this.agentsOf(item);
          const ready = agents.every(agent => !held.has(agent)) && this.canGo(item, agents);
          for (const agent of agents) held.add(agent);
          // A refusal before it was accepted marks it, and it waits to be
          // sent again or taken back.
          if (ready) this.deliver(item).catch(() => {});
        }
      } while (this.drainAgain && !this.disposed);
    } finally {
      this.draining = false;
    }
  }

  // Enter waits for a tool boundary: there the agent is steered with the
  // text queued for it, oldest first, up to anything that needs a turn of
  // its own or waits on another agent. Ctrl+Enter calls this without a
  // boundary to deliver the queue now: text is steered into the turns it is
  // for, and what cannot be steered stops only what it waits for, and goes
  // once that has stopped.
  async deliverQueuedMessages(atSafePoint?: SessionAgent): Promise<void> {
    if (this.deliveringQueue || this.disposed) return;
    this.deliveringQueue = true;
    try {
      if (atSafePoint) await this.steerAtBoundary(atSafePoint);
      else await this.deliverNow();
    } catch {
      // sendMessage retains undelivered steering and records failures.
    } finally {
      this.deliveringQueue = false;
      this.drain();
    }
  }

  // Whether an item has to start a turn, or a command, of its own: it cannot
  // be steered into one under way.
  private needsOwnTurn(item: QueuedMessage): boolean {
    return Boolean(item.task || item.images?.length || isCommandLine(item.text));
  }

  private async steerAtBoundary(agent: SessionAgent): Promise<void> {
    if (agent.activeReply?.content.some(block => block.type === 'tool_call'
      && (block.status === 'pending' || block.status === 'in_progress'))) return;
    for (const item of [...this.queue.all()]) {
      if (!this.queue.has(item)) continue;
      const agents = this.agentsOf(item);
      if (!agents.includes(agent)) continue;
      const busy = agents.filter(recipient => !this.canStart(recipient));
      // A tool boundary for one agent must not interrupt another.
      if (item.id === this.blockedQueuedPromptId || this.needsOwnTurn(item)
        || !busy.includes(agent) || busy.some(recipient => recipient !== agent)) return;
      await this.deliver(item);
      // A refused delivery was put back at the front: it waits for the turn to end.
      if (this.queue.has(item)) return;
    }
  }

  private async deliverNow(): Promise<void> {
    this.blockedQueuedPromptId = null;
    // Agents with something earlier in the queue still waiting for them.
    const held = new Set<SessionAgent>();
    const hold = (agents: readonly SessionAgent[]) => { for (const agent of agents) held.add(agent); };
    for (const item of [...this.queue.all()]) {
      if (!this.queue.has(item)) continue;
      const agents = this.agentsOf(item);
      if (agents.some(agent => held.has(agent))) {
        hold(agents);
        continue;
      }
      const busy = agents.filter(agent => !this.canStart(agent));
      if (this.needsOwnTurn(item) && !this.canGo(item, agents)) {
        // What it waits for stops, and it goes once that has.
        for (const agent of busy) this.cancelParticipant(agent.name);
        hold(agents);
        continue;
      }
      // An idle agent it goes to starts a turn or a command on it, and what
      // was queued for that agent after it waits for that; steering is
      // waited for, to keep the queue's order.
      const delivery = this.deliver(item);
      hold(agents.filter(agent => !busy.includes(agent)));
      if (busy.length === 0 || item.task) {
        delivery.catch(() => {});
        continue;
      }
      await delivery;
      if (this.queue.has(item)) {
        for (const agent of busy) this.cancelParticipant(agent.name);
        hold(agents);
      }
    }
  }

  // ↑ in the input bar takes the messages it shows back into its draft.
  takeQueuedMessages(ids: readonly string[]): QueuedMessage[] {
    const taken = this.queue.take(ids);
    if (taken.length > 0) this.changes.notify();
    return taken;
  }

  getQueuedMessageCount(): number {
    return this.queue.length;
  }

  getQueuedMessages(): readonly QueuedMessage[] {
    return this.queue.all();
  }

  // When a participant's turn in flight began: its own, not the session's
  // first, so a tab's clock is about the agent on it. Null while it has no
  // turn, including the moment before one starts.
  getTurnStartedAt(participantName: string): number | null {
    return this.roster.require(participantName).turnStartedAt;
  }

  getLastActivity(): number {
    return this.timeline.lastActivity;
  }

  // How long every participant still answering has gone without a word from
  // its runtime; zero when any of them is producing or waiting on the user.
  getTurnQuietFor(participantName?: string): number {
    if (participantName) return this.roster.require(participantName).quietFor;
    const busy = this.roster.all().filter(agent => agent.busy);
    return busy.length > 0 ? Math.min(...busy.map(agent => agent.quietFor)) : 0;
  }

  getConversationStartedAt(): number {
    return this.timeline.conversationStartedAt;
  }

  // A participant's window as its runtime last reported it; unnamed, the
  // selected participant's, which the status row shows.
  getContextUsage(participantName = this.selectedParticipant): ContextUsage | null {
    return this.roster.require(participantName).context;
  }

  // What a participant's turns have used so far in this session: the sum of
  // the usage on the entries they wrote, which is what each turn's footer
  // shows; null before its first reported turn.
  getTurnUsage(participantName: string): TurnUsage | null {
    const name = keyOf(this.roster.require(participantName).name);
    return this.timeline.entries().reduce<TurnUsage | null>((total, entry) =>
      entry.role === 'assistant' && entry.usage && keyOf(entry.participant ?? this.roster.default.name) === name
        ? addTurnUsage(total ?? undefined, entry.usage)
        : total, null);
  }

  // The credential a participant's runtime is on, or would start on.
  getCredential(participantName: string): Source | null {
    return this.roster.require(participantName).credential;
  }

  // The MCP servers a participant's runtime last reported; null before it
  // reported any.
  getMcpServers(participantName: string): McpServerState[] | null {
    return this.roster.require(participantName).mcpServers;
  }

  // The levels a participant's model offers; null while no runtime on that
  // model has said.
  getOfferedThinkingLevels(participantName?: string): ThinkingLevel[] | null {
    return this.roster.require(participantName ?? this.roster.default.name).offeredThinkingLevels;
  }

  // The depth a participant's model runs at when none is chosen, once a
  // runtime on that model has shown it.
  getModelThinkingDefault(participantName?: string): string | undefined {
    return this.roster.require(participantName ?? this.roster.default.name).modelThinkingDefault;
  }

  // Runs one of a participant's vendor commands that only reports on a
  // throwaway fork of its runtime: no turn, no checkpoint, nothing in the
  // record; what it printed comes back to be shown.
  runCommandAside(participantName: string, text: string, signal: AbortSignal): Promise<AsideOutput> {
    if (this.disposed) return Promise.reject(new Error('This session has been closed.'));
    return this.roster.require(participantName).runAside(text, signal);
  }

  // What a vendor could not honour about the session's mode, if anything:
  // the default participant's word first, then any other participant's.
  getModeNotice(participantName?: string): string | null {
    if (participantName) return this.roster.require(participantName).modeNotice;
    return this.roster.default.modeNotice
      ?? this.roster.all().find(agent => agent.modeNotice)?.modeNotice
      ?? null;
  }

  getNotice(): SessionNotice | null {
    return this.notice;
  }

  getMessages(participantName?: string): Message[] {
    return participantName ? [...this.roster.require(participantName).transcript.entries()] : this.timeline.entries();
  }

  // What a participant's conversation shows: its own record, and each prompt
  // followed there (Message.shownIn) with its other targets' replies to it,
  // up to the next prompt that reaches them. Display only: the runtimes
  // read their transcripts, which this leaves alone.
  getConversation(participantName: string): Message[] {
    const agent = this.roster.require(participantName);
    const own = agent.transcript.entries();
    const shown = new Set(own);
    for (const prompt of this.timeline.entries()) {
      if (prompt.role !== 'user' || !prompt.shownIn || keyOf(prompt.shownIn) !== keyOf(agent.name)) continue;
      shown.add(prompt);
      for (const name of prompt.to ?? []) {
        const peer = this.roster.find(name);
        const entries = peer && peer !== agent ? peer.transcript.entries() : [];
        const at = entries.indexOf(prompt);
        if (at === -1) continue;
        for (const entry of entries.slice(at + 1)) {
          if (entry.role === 'user') break;
          if (entry.participant === peer!.name) shown.add(entry);
        }
      }
    }
    return shown.size === own.length ? [...own] : [...shown].sort((left, right) => left.seq - right.seq);
  }

  // Whether the agent has a turn, one about to start, or work for the user
  // that is not waiting on the user.
  isParticipantWorking(participantName: string): boolean {
    const agent = this.roster.require(participantName);
    return agent.busy || this.starting.has(agent) || this.runningTasks(agent).length > 0;
  }

  getSelectedParticipant(): string {
    return this.selectedParticipant;
  }

  selectParticipant(name: string): void {
    const participant = this.roster.require(name);
    if (participant.name === this.selectedParticipant) return;
    this.selectedParticipant = participant.name;
    this.changes.notify();
  }

  isMessageLive(message: Message): boolean {
    return message.role === 'assistant'
      && this.roster.find(message.participant ?? DEFAULT_PARTICIPANT)?.activeReply === message;
  }

  // The reply a participant's turn is writing, empty until its first output;
  // null while it has no turn. Until the reply has output, the end of the
  // participant's transcript is whatever the turn answers, a peer's message
  // among them.
  getActiveReply(participantName: string): Message | null {
    return this.roster.require(participantName).activeReply;
  }

  isEmpty(): boolean {
    return this.timeline.isEmpty();
  }

  getId(): string {
    return this.id;
  }

  getName(): string {
    return this.name;
  }

  getDirectory(): string {
    return this.directory;
  }

  // The vendors' own commands the user can call by name, each marked with its
  // vendor. They follow the selected agent, like an unaddressed prompt: its
  // vendor's come first and keep their bare names, then those of any other
  // vendor a participant runs on, which `participantOn` routes.
  getNativeCommands(participantName = this.selectedParticipant): NativeCommand[] {
    const vendors = [...new Set(this.roster.all().flatMap(agent => vendorOf(agent.model) ?? []))];
    const first = vendorOf(this.roster.require(participantName).model);
    return vendors.sort((left, right) => Number(right === first) - Number(left === first))
      .flatMap(vendor => nativeCommands(vendor, this.directory));
  }

  // The participant a vendor's command goes to: the selected one when it is
  // on that vendor, else the first one that is; null when none is.
  participantOn(vendor: Vendor, selected = this.selectedParticipant): string | null {
    const agents = [this.roster.require(selected), ...this.roster.all()];
    return agents.find(agent => vendorOf(agent.model) === vendor)?.name ?? null;
  }

  getParticipants(): Participant[] {
    return this.roster.toParticipants();
  }

  getModel(): string {
    return this.roster.default.model;
  }

  // The agent sets out to open its runtime before discovery looks, so that
  // discovery sees it opening and leaves its vendor to the list it reports,
  // rather than starting a second adapter of the same vendor beside it. A
  // list discovery writes can give an empty session the model it follows.
  async warmup(): Promise<void> {
    if (this.disposed) return;
    const opening = this.isEmpty() ? this.roster.default.warmup() : Promise.resolve();
    await Promise.all([
      opening,
      discoverModels(this.getDirectory()).then(changed => {
        if (changed && !this.disposed) this.changes.notify();
      }),
    ]);
  }

  releaseWarmup(): void {
    this.roster.default.releaseWarmup();
  }

  // Undefined: the participant runs at its model's default.
  getThinkingLevel(participantName?: string): ThinkingLevel | undefined {
    return this.roster.thinkingLevel(participantName);
  }

  setThinkingLevel(level: ThinkingLevel | undefined, participantName?: string): void {
    if (keyOf(participantName ?? this.roster.default.name) === keyOf(this.roster.default.name)) this.followed.delete('thinkingLevel');
    this.roster.setThinkingLevel(level, participantName);
  }

  changeParticipantModel(participantName: string, newModel: string): void {
    this.roster.changeModel(participantName, newModel);
  }

  // An empty session's default participant runs on the model a new session
  // starts on again, read rather than kept (`SessionAgent.model`) until the
  // first entry arrives. Choosing its model on an empty session is choosing
  // that default, which the session goes on following, so that signing out of
  // its vendor moves it on as it moves every new session on.
  followStartingModel(): void {
    if (!this.isEmpty() || this.roster.default.followsStartingModel) return;
    this.roster.default.followStartingModel();
    this.changes.notify();
  }

  // The permission mode and the default participant's thinking level follow
  // the ones new sessions start with, as the model does, while the session is
  // empty: another window that saves new ones moves this session too, once it
  // looks (the window's refresh calls this with no setting). Choosing either
  // on an empty session is choosing that default (`keepAsDefault`), which the
  // session goes on following; one given it for the run, or carried from a
  // conversation, is its own.
  followSessionDefaults(setting?: SessionDefault): void {
    if (!this.isEmpty()) return;
    if (setting) this.followed.add(setting);
    const saved = loadSessionDefaults();
    if (this.followed.has('permissionMode')) this.applyPermissionMode(saved.permissionMode ?? DEFAULT_PERMISSION_MODE);
    if (this.followed.has('thinkingLevel')) this.roster.setThinkingLevel(saved.thinkingLevel ?? undefined);
  }

  getSubagentModel(): string | null {
    return this.subagentModel;
  }

  // The session's workers, oldest first, restored records included.
  getWorkers(): SubagentRun[] {
    return this.roster.workers();
  }

  // Whether a worker is still running, for the whole session or one owner.
  hasWorkingWorkers(owner?: string): boolean {
    return this.roster.workers().some(run => run.status === 'working' && (owner === undefined || run.owner === owner));
  }

  // Whether anything runs in the session: a worker, or what the agents do
  // themselves (`isAgentsActive`). The sidebar's spinner, the phone's list,
  // keeping the Mac awake and leaving a session whose file was removed all
  // go by this.
  isActive(): boolean {
    return this.isAgentsActive() || this.hasWorkingWorkers();
  }

  // Whether the agents themselves are doing anything, workers aside: a turn,
  // or its context folding, or work for the user not waiting on them (see
  // `isParticipantWorking`). A `--print` run ends once they are not, and
  // stops the workers left with the session.
  isAgentsActive(): boolean {
    return this.status === 'working' || this.roster.all().some(agent => this.isParticipantWorking(agent.name));
  }

  // Stops one working worker and waits for it to wind down.
  async cancelWorker(id: string): Promise<void> {
    await cancelSubagent(this.requireWorker(id));
  }

  // Steers a running worker or resumes its conversation after it has ended.
  async messageWorker(id: string, text: string): Promise<void> {
    const run = this.requireWorker(id);
    await messageSubagent(run, this.ownerOf(run), text);
  }

  // Clears a finished worker's line from the strip; its record stays.
  dismissWorker(id: string): void {
    const run = this.requireWorker(id);
    if (run.dismissed) return;
    run.dismissed = true;
    notifySubagents();
    this.changes.notify();
  }

  // By id alone: a name means one worker only to whoever is asking (see
  // `resolveSubagent`), and the session does not know who that is, so whoever
  // types a name resolves it before calling.
  private requireWorker(id: string): SubagentRun {
    const run = this.roster.workers().find(candidate => candidate.id === id);
    if (!run) throw new Error(`This session has no worker "${id}".`);
    return run;
  }

  setSubagentModel(model: string | null): void {
    const served = model === null ? null : requireRunnableModel(model);
    if (this.subagentModel === served) return;
    this.chosenSubagentModel = served;
    this.changes.notify();
  }

  getStatus(): SessionStatus {
    return this.status;
  }

  // How many of an agent's turns have ended, and how the last one did: what
  // says the agent is done, whatever its peers are doing.
  getTurnsEnded(participantName: string): { count: number; outcome: TurnOutcome } {
    return this.roster.require(participantName).turnsEnded;
  }

  getAssistantVersion(): number {
    return this.changes.assistantVersion;
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  // Switches every live runtime of the session, workers included, and is
  // what any runtime started later begins in.
  setPermissionMode(mode: PermissionMode): void {
    this.followed.delete('permissionMode');
    this.applyPermissionMode(mode);
  }

  private applyPermissionMode(mode: PermissionMode): void {
    if (this.permissionMode === mode) return;
    this.permissionMode = mode;
    this.roster.setPermissionMode(mode);
    this.changes.notify();
  }

  getInputContent(participantName = this.selectedParticipant): string {
    return keyOf(participantName) === keyOf(this.roster.default.name)
      ? this.inputContent : this.participantDrafts.get(keyOf(participantName)) ?? '';
  }

  setInputContent(inputContent: string, participantName = this.selectedParticipant): void {
    if (this.getInputContent(participantName) === inputContent) return;
    if (keyOf(participantName) === keyOf(this.roster.default.name)) this.inputContent = inputContent;
    else this.participantDrafts.set(keyOf(participantName), inputContent);
    this.changes.notify();
  }

  // While anyone watches the session, a sign-in or sign-out is a change to
  // it when its model is read by the vendors the user is signed in to: while
  // it is empty, or runs on the model a new session starts on.
  subscribe(listener: () => void): () => void {
    const stop = this.changes.subscribe(listener);
    if (this.watchers++ === 0 && !this.disposed) {
      this.stopWatchingSignIns = onProviderChange(() => {
        if (this.isEmpty() || this.roster.default.followsStartingModel) this.changes.notify();
      });
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      stop();
      if (--this.watchers === 0) this.stopWatchingSignIns();
    };
  }

  // monotonic mutation counter — a cheap referentially-stable snapshot for
  // useSyncExternalStore, since entries are mutated in place
  getVersion(): number {
    return this.changes.version;
  }

  // The drafts as a snapshot keeps them, with any replacements, by tab key,
  // laid over: the default participant's in `inputContent`, where snapshots
  // from before tabs had it, and every other tab's by name.
  private snapshotDrafts(replacing: ReadonlyMap<string, string> = new Map()): Pick<SessionSnapshot, 'inputContent' | 'participantDrafts'> {
    const defaultKey = keyOf(this.roster.default.name);
    const drafts = new Map([[defaultKey, this.inputContent], ...this.participantDrafts, ...replacing]);
    const inputContent = drafts.get(defaultKey) ?? '';
    drafts.delete(defaultKey);
    return { inputContent, ...(drafts.size > 0 ? { participantDrafts: Object.fromEntries(drafts) } : {}) };
  }

  toSnapshot(): SessionSnapshot {
    const checkpoints = this.checkpoints.list();
    const workers = this.getWorkers().map(workerRecord);
    return {
      id: this.id,
      name: this.name,
      ...(this.remote ? { remote: true } : {}),
      directory: this.directory,
      participants: this.getParticipants(),
      defaultModel: this.roster.default.toParticipant(),
      messages: [...this.timeline.entries()],
      ...this.snapshotDrafts(),
      ...(this.selectedParticipant !== this.roster.default.name ? { selectedParticipant: this.selectedParticipant } : {}),
      permissionMode: this.permissionMode,
      ...(this.subagentModel ? { subagentModel: this.subagentModel } : {}),
      ...(workers.length > 0 ? { workers } : {}),
      ...(checkpoints.length > 0 ? { checkpoints } : {}),
      updatedAt: this.timeline.lastActivity,
      conversationStartedAt: this.timeline.conversationStartedAt,
      lastResponseFinishedAt: this.timeline.lastResponseFinishedAt,
      autoNamePending: this.autoNamePending,
    };
  }

  // A deleted session takes its runtimes, its workers and its tool server
  // binding with it. The workers are the slow part — each one is stopped and
  // waited for before its runtime is closed — so this resolves when
  // the last of them is gone; callers that only need the session out of the
  // way need not wait. A spawn still setting up its worker is waited for
  // first, so the run it started is among them.
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopWatchingSignIns();
    this.cancel();
    this.stopNaming();
    this.roster.resetRuntimes();
    unregisterToolSession(this.id);
    await this.roster.spawnsSettled();
    await Promise.all(this.getWorkers().map(run => this.disposeWorker(run)));
  }

  // Stop the runtime and drop the live index entry. Changed worktrees stay
  // available at the path named in the report, including uncommitted work.
  private async disposeWorker(run: SubagentRun): Promise<void> {
    try {
      await cancelSubagent(run);
    } catch {
      // A worker that refuses to stop must not keep the worktree, or the
      // session, alive.
    }
    run.worker?.resetRuntime();
    unregisterSubagent(run.id);
    notifySubagents();
  }

  private setStatus(status: SessionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.changes.notify();
  }
}
