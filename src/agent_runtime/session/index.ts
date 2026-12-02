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

export interface TaskControl {
  signal: AbortSignal;
  waitOnUser<T>(answer: Promise<T>): Promise<T>;
}

interface Task {
  agent: SessionAgent;
  scope: TaskScope;
  text: string;
  controller: AbortController;
  asking: number;
}

export interface SessionNotice {
  agents: Requester[];
  notice: NoticeBlock;
}

const DEFAULT_SESSION_NAME = 'Session 1';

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
  model?: string;
  defaultParticipant?: string;
  participants?: readonly Participant[];
  messages?: readonly (Message | Draft)[];
  checkpoints?: readonly Checkpoint[];
  permissionMode?: PermissionMode;
  thinkingLevel?: ThinkingLevel;
  followsDefaults?: boolean;
  subagentModel?: string | null;
  workers?: readonly WorkerRecord[];
  inputContent?: string;
  selectedParticipant?: string;
  participantDrafts?: Record<string, string>;
  autoNamePending?: boolean;
  namePrompt?: SessionNamer;
  notice?: string;
  timing?: SessionTiming;
}

const SESSION_DEFAULTS = ['permissionMode', 'thinkingLevel'] as const;
type SessionDefault = typeof SESSION_DEFAULTS[number];

export type SessionNamer = (text: string, signal: AbortSignal) => Promise<string | null>;

export interface SessionSnapshot {
  remote?: boolean;
  id: string;
  name: string;
  directory: string;
  participants: Participant[];
  defaultModel: Participant;
  messages: Message[];
  inputContent?: string;
  selectedParticipant?: string;
  participantDrafts?: Record<string, string>;
  permissionMode?: PermissionMode;
  subagentModel?: string;
  workers?: WorkerRecord[];
  checkpoints?: Checkpoint[];
  updatedAt: number;
  conversationStartedAt?: number;
  lastResponseFinishedAt?: number | null;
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
    lastResponseFinishedAt: timing.lastResponseFinishedAt !== undefined
      ? timing.lastResponseFinishedAt
      : messages.length > 0 ? updatedAt : null,
  };
}

export function startingNotice(preference: string | null): Pick<SessionOptions, 'notice'> {
  if (!preference || !isGoneModel(preference)) return {};
  const model = startingModelOf(preference);
  const instead = model ? `, so this session starts on ${model}` : '';
  return { notice: `Your default model ${preference} is no longer available${instead}. /model sets a new default.` };
}

function givenName(name: string): string {
  const trimmed = name.replace(/\s+/g, ' ').trim();
  if (!trimmed) throw new Error('A session name cannot be empty');
  return trimmed;
}

export function renamedSnapshot(snapshot: SessionSnapshot, name: string): SessionSnapshot {
  return { ...snapshot, name: givenName(name), autoNamePending: false };
}

export class Session {
  private readonly changes = new ChangeFeed(() => this.timeline.touch());
  private readonly queue = new MessageQueue();
  private blockedQueuedPromptId: string | null = null;
  private deliveringQueue = false;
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
  private chosenSubagentModel: string | null;
  private notice: SessionNotice | null = null;
  private inputContent: string;
  private selectedParticipant: string;
  private readonly participantDrafts = new Map<string, string>();
  private autoNamePending: boolean;
  private readonly followed = new Set<SessionDefault>();
  private readonly namePrompt: SessionNamer;
  private namingController: AbortController | null = null;

  private readonly pendingReports: SubagentRun[] = [];

  private activeSends = 0;
  private sendGeneration = 0;
  private readonly starting = new Map<SessionAgent, Promise<void>>();
  private status: SessionStatus = 'idle';
  private turnFailed = false;
  private rewinding = false;
  private readonly compacting = new Set<SessionAgent>();
  private readonly tasks = new Set<Task>();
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
    const opening = options.notice
      ? { participant: this.roster.default.name, title: options.notice }
      : this.unavailableModel();
    if (opening) this.notice = { agents: [{ participant: opening.participant }], notice: { type: 'notice', severity: 'warning', title: opening.title } };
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

  private unavailableModel(): { participant: string; title: string } | undefined {
    const agent = this.roster.all().find(candidate => candidate.model && isGoneModel(candidate.model));
    if (agent) return { participant: agent.name, title: unavailableModelMessage(agent.model) };
    const pinned = this.subagentModel;
    if (pinned && isGoneModel(pinned)) {
      return { participant: this.roster.default.name, title: `Subagents are set to ${pinned}, which is no longer available. Pick another with /model subagent.` };
    }
    return undefined;
  }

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

  private transcriptsFor(entry: Message) {
    const names = new Set<string>((entry.to ?? []).map(keyOf));
    if (entry.role === 'assistant') names.add(keyOf(entry.participant ?? this.roster.default.name));
    const known = this.roster.all().filter(agent => names.has(keyOf(agent.name)));
    return (known.length > 0 ? known : [this.roster.default]).map(agent => agent.transcript);
  }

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

  messageForParticipant(message: Draft, participantName: string): Draft {
    if (message.to?.length) return message;
    const text = this.withoutFileMentions(textOf(message));
    const tab = this.roster.require(participantName).name;
    const [first] = this.roster.readMentions(text);
    if (!first) return { ...message, to: [tab] };
    const opening = /^(?:\s*\/\S+(?=\s))*\s*/.exec(text)![0].length;
    return { ...message, shownIn: first.span.start === opening ? first.name : tab };
  }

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
      const routingText = this.withoutFileMentions(messageText);
      const mentions = message.to?.length ? [] : this.roster.readMentions(routingText);
      const resolved = resolveFileMentions(message, this.directory);
      const targets = message.to?.length
        ? [...new Set(message.to.map(name => this.roster.require(name)))]
        : this.roster.resolveMentions(mentions);
      for (const target of targets) {
        const refusal = signInRefusal(target.model);
        if (refusal) throw new Error(refusal);
      }

      const creationModels = mentions.flatMap(mention => mention.modelSpan ? [mention.modelSpan] : []);
      const stored = creationModels.length > 0 ? { ...resolved, creationModels } : resolved;
      const queued = withoutCreationModels({ ...message, creationModels });
      const introduced = mentions.filter(mention => mention.introduces);
      if (this.timeline.isEmpty() && this.autoNamePending) {
        this.startNaming(textOf(queued));
      }
      if (this.activeSends === 1) this.timeline.startConversationIfNeeded(Date.now());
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
      const steered = images.length > 0 || isCommandLine(messageText) ? []
        : busy.filter(target => (target.busy || this.starting.has(target)) && !this.compacting.has(target));
      const waiting = busy.filter(target => !steered.includes(target));
      if (waiting.length > 0) {
        const to = waiting.map(target => target.name);
        if (queuedMessage) this.queue.prepend({ ...queuedMessage, text: textOf(queued), images, content: queued.content, to });
        else this.queue.push(textOf(queued), images, queued.content, to);
        if (images.length > 0) this.showNotice('Images cannot be steered into a running turn. Message queued.', waiting.map(target => target.requester));
        else this.changes.notify();
        if (idle.length === 0 && steered.length === 0) return this.timeline.entries();
      }

      const paused = this.turns.userMessage();
      const finishStarting = this.holdStarting(idle);
      const entry = this.timeline.add(
        { ...stored, to: idle.map(target => target.name) },
        idle.map(target => target.transcript),
        false,
      );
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

  private beginTurn(): void {
    if (this.activeSends === 0) this.turnFailed = false;
    this.activeSends++;
    this.checkpoints.beginTurn();
    this.refreshStatus();
  }

  private recordTurnError(error: unknown): void {
    if (!isAbortError(error)) this.turnFailed = true;
  }

  private endTurn(responded: boolean): void {
    if (responded) this.timeline.markResponseFinished();
    this.activeSends--;
    this.checkpoints.endTurn();
    this.refreshStatus();
    this.drain();
  }

  private refreshStatus(): void {
    this.setStatus(this.activeSends > 0 || this.compacting.size > 0 ? 'working'
      : this.turnFailed ? 'error' : 'idle');
  }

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

  private canStart(agent: SessionAgent): boolean {
    return !agent.busy && !this.starting.has(agent) && !this.compacting.has(agent) && !this.rewinding
      && ![...this.tasks].some(task => task.scope === 'session' || (task.scope === 'agent' && task.agent === agent));
  }

  canRun(scope: TaskScope, participantName: string): boolean {
    if (scope === 'nothing') return true;
    const agents = scope === 'agent' ? [this.roster.require(participantName)] : this.roster.all();
    const queued = new Set(this.waiting().flatMap(item => this.agentsOf(item)));
    return agents.every(agent => this.canStart(agent) && !queued.has(agent));
  }

  isQueuedFor(scope: TaskScope, participantName: string): boolean {
    const agents = scope === 'session' ? this.roster.all() : [this.roster.require(participantName)];
    const queued = new Set(this.queue.all().flatMap(item => this.agentsOf(item)));
    return agents.some(agent => queued.has(agent));
  }

  private waiting(): QueuedMessage[] {
    const parked = new Set<SessionAgent>();
    return this.queue.all().filter(item => {
      const agents = this.agentsOf(item);
      if (item.id !== this.blockedQueuedPromptId && !agents.some(agent => parked.has(agent))) return true;
      for (const agent of agents) parked.add(agent);
      return false;
    });
  }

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

  getTask(participantName: string): string | null {
    return this.runningTasks(this.roster.require(participantName))[0]?.text ?? null;
  }

  private runningTasks(agent: SessionAgent): Task[] {
    return [...this.tasks].filter(task => task.agent === agent && task.asking === 0);
  }

  say(participantName: string, feedback: Feedback): void {
    this.said.set(keyOf(this.roster.require(participantName).name), { id: ++this.saidCount, feedback });
    this.changes.notify();
  }

  getSaid(participantName: string): { id: number; feedback: Feedback } | null {
    return this.said.get(keyOf(this.roster.require(participantName).name)) ?? null;
  }

  getActiveSubagentCount(): number {
    return this.roster.activeSubagentCount();
  }

  subagentHostFor(participantName: string): SubagentHost | null {
    return this.roster.find(participantName)?.subagentHost() ?? null;
  }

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

  private ownerOf(run: Pick<SubagentRun, 'owner'>): SessionAgent {
    return this.roster.find(run.owner) ?? this.roster.default;
  }

  private async deliverReports(owner: SessionAgent): Promise<void> {
    const runs = this.pendingReports.filter(run => this.ownerOf(run) === owner);
    this.pendingReports.splice(0, this.pendingReports.length, ...this.pendingReports.filter(run => !runs.includes(run)));
    const invocation: Invocation = { participant: owner, entries: runs.map(run => this.reportEntry(run, owner)), cancelCount: owner.cancelCount };
    this.beginTurn();
    const finishStarting = this.holdStarting([owner]);
    const generation = this.sendGeneration;
    try {
      await this.checkpoints.capture(invocation.entries[0].seq, `Report from ${runs.map(workerName).join(', ')}`);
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

  private reportEntry(run: SubagentRun, owner: SessionAgent): Message {
    run.reported = true;
    const report = workerReport(run);
    const current = owner.listSubagents().find(candidate => candidate.id === run.id);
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

  private toolCallOf(agent: SessionAgent, callId: string): ToolCallBlock | null {
    for (const entry of agent.transcript.entries()) {
      for (const block of entry.content) {
        if (block.type === 'tool_call' && block.id === callId) return block;
      }
    }
    return null;
  }

  private appendRestoredReports(): void {
    for (const run of this.roster.workers()) {
      if (run.worker !== null || run.reported || run.status === 'working') continue;
      this.reportEntry(run, this.ownerOf(run));
    }
  }

  cancel(): boolean {
    this.sendGeneration++;
    this.turns.cancel();
    const cancelled = this.roster.cancel();
    const tasks = [...this.tasks];
    for (const task of tasks) task.controller.abort(new TurnCancelledError());
    return cancelled || this.activeSends > 0 || tasks.length > 0;
  }

  cancelParticipant(participantName: string): boolean {
    const agent = this.roster.require(participantName);
    const working = this.isParticipantWorking(agent.name);
    if (agent.busy || this.starting.has(agent)) agent.cancel();
    for (const task of [...this.tasks]) if (task.agent === agent) task.controller.abort(new TurnCancelledError());
    return working;
  }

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

  isCompacting(participantName?: string): boolean {
    return participantName ? this.compacting.has(this.roster.require(participantName)) : this.compacting.size > 0;
  }

  getCheckpoints(): Checkpoint[] {
    return this.checkpoints.list();
  }

  isRemote(): boolean {
    return this.remote;
  }

  setRemote(remote: boolean): void {
    if (this.remote === remote) return;
    this.remote = remote;
    this.changes.notify();
  }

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

  fork(): SessionSnapshot {
    const snapshot = structuredClone(this.toSnapshot());
    delete snapshot.workers;
    delete snapshot.remote;
    return {
      ...snapshot, ...this.carriedSettings(), id: crypto.randomUUID(), name: `${this.name} (fork)`,
      updatedAt: Date.now(), autoNamePending: false,
    };
  }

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
      .catch(() => {})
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

  queueTask(text: string, participantName: string, scope: TaskScope, start: () => void): void {
    this.queue.push(text, undefined, undefined, [this.roster.require(participantName).name], { scope, start });
    this.changes.notify();
  }

  private agentsOf(item: QueuedMessage): SessionAgent[] {
    if (item.task?.scope === 'session') return [...this.roster.all()];
    return this.recipientsOf(item.text, item.to).map(name => this.roster.require(name));
  }

  private canGo(item: QueuedMessage, agents: readonly SessionAgent[]): boolean {
    return item.task?.scope === 'nothing' || agents.every(agent => this.canStart(agent));
  }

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
        for (const item of this.waiting()) {
          if (!this.queue.has(item)) continue;
          const agents = this.agentsOf(item);
          const ready = agents.every(agent => !held.has(agent)) && this.canGo(item, agents);
          for (const agent of agents) held.add(agent);
          if (ready) this.deliver(item).catch(() => {});
        }
      } while (this.drainAgain && !this.disposed);
    } finally {
      this.draining = false;
    }
  }

  async deliverQueuedMessages(atSafePoint?: SessionAgent): Promise<void> {
    if (this.deliveringQueue || this.disposed) return;
    this.deliveringQueue = true;
    try {
      if (atSafePoint) await this.steerAtBoundary(atSafePoint);
      else await this.deliverNow();
    } catch {
    } finally {
      this.deliveringQueue = false;
      this.drain();
    }
  }

  private needsOwnTurn(item: QueuedMessage): boolean {
    return Boolean(item.task || item.images?.length || isCommandLine(item.text));
  }

  private async steerAtBoundary(agent: SessionAgent): Promise<void> {
    if (agent.activeReply?.content.some(block => block.type === 'tool_call'
      && (block.status === 'pending' || block.status === 'in_progress'))) return;
    for (const item of this.waiting()) {
      if (!this.queue.has(item)) continue;
      const agents = this.agentsOf(item);
      if (!agents.includes(agent)) continue;
      const busy = agents.filter(recipient => !this.canStart(recipient));
      if (this.needsOwnTurn(item)
        || !busy.includes(agent) || busy.some(recipient => recipient !== agent)) return;
      await this.deliver(item);
      if (this.queue.has(item)) return;
    }
  }

  private async deliverNow(): Promise<void> {
    this.blockedQueuedPromptId = null;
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
        for (const agent of busy) this.cancelParticipant(agent.name);
        hold(agents);
        continue;
      }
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

  getTurnStartedAt(participantName: string): number | null {
    return this.roster.require(participantName).turnStartedAt;
  }

  getLastActivity(): number {
    return this.timeline.lastActivity;
  }

  getTurnQuietFor(participantName?: string): number {
    if (participantName) return this.roster.require(participantName).quietFor;
    const busy = this.roster.all().filter(agent => agent.busy);
    return busy.length > 0 ? Math.min(...busy.map(agent => agent.quietFor)) : 0;
  }

  getConversationStartedAt(): number {
    return this.timeline.conversationStartedAt;
  }

  getContextUsage(participantName = this.selectedParticipant): ContextUsage | null {
    return this.roster.require(participantName).context;
  }

  getTurnUsage(participantName: string): TurnUsage | null {
    const name = keyOf(this.roster.require(participantName).name);
    return this.timeline.entries().reduce<TurnUsage | null>((total, entry) =>
      entry.role === 'assistant' && entry.usage && keyOf(entry.participant ?? this.roster.default.name) === name
        ? addTurnUsage(total ?? undefined, entry.usage)
        : total, null);
  }

  getCredential(participantName: string): Source | null {
    return this.roster.require(participantName).credential;
  }

  getMcpServers(participantName: string): McpServerState[] | null {
    return this.roster.require(participantName).mcpServers;
  }

  getOfferedThinkingLevels(participantName?: string): ThinkingLevel[] | null {
    return this.roster.require(participantName ?? this.roster.default.name).offeredThinkingLevels;
  }

  getModelThinkingDefault(participantName?: string): string | undefined {
    return this.roster.require(participantName ?? this.roster.default.name).modelThinkingDefault;
  }

  runCommandAside(participantName: string, text: string, signal: AbortSignal): Promise<AsideOutput> {
    if (this.disposed) return Promise.reject(new Error('This session has been closed.'));
    return this.roster.require(participantName).runAside(text, signal);
  }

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

  getNativeCommands(participantName = this.selectedParticipant): NativeCommand[] {
    const vendors = [...new Set(this.roster.all().flatMap(agent => vendorOf(agent.model) ?? []))];
    const first = vendorOf(this.roster.require(participantName).model);
    return vendors.sort((left, right) => Number(right === first) - Number(left === first))
      .flatMap(vendor => nativeCommands(vendor, this.directory));
  }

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

  followStartingModel(): void {
    if (!this.isEmpty() || this.roster.default.followsStartingModel) return;
    this.roster.default.followStartingModel();
    this.changes.notify();
  }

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

  getWorkers(): SubagentRun[] {
    return this.roster.workers();
  }

  hasWorkingWorkers(owner?: string): boolean {
    return this.roster.workers().some(run => run.status === 'working' && (owner === undefined || run.owner === owner));
  }

  isActive(): boolean {
    return this.isAgentsActive() || this.hasWorkingWorkers();
  }

  isAgentsActive(): boolean {
    return this.status === 'working' || this.roster.all().some(agent => this.isParticipantWorking(agent.name));
  }

  async cancelWorker(id: string): Promise<void> {
    await cancelSubagent(this.requireWorker(id));
  }

  async messageWorker(id: string, text: string): Promise<void> {
    const run = this.requireWorker(id);
    await messageSubagent(run, this.ownerOf(run), text);
  }

  dismissWorker(id: string): void {
    const run = this.requireWorker(id);
    if (run.dismissed) return;
    run.dismissed = true;
    notifySubagents();
    this.changes.notify();
  }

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

  getTurnsEnded(participantName: string): { count: number; outcome: TurnOutcome } {
    return this.roster.require(participantName).turnsEnded;
  }

  getAssistantVersion(): number {
    return this.changes.assistantVersion;
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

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

  getVersion(): number {
    return this.changes.version;
  }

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

  private async disposeWorker(run: SubagentRun): Promise<void> {
    try {
      await cancelSubagent(run);
    } catch {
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
