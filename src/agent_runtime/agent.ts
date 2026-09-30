import { createHash } from 'crypto';
import { statSync } from 'fs';
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionResponse,
  StopReason,
} from '@agentclientprotocol/sdk';
import { abortable, abortReason, errorMessage, isAbortError, throwIfAborted, TurnCancelledError } from '../abort';
import type { Requester } from './permissions/approvals';
import { PERMISSION_MODE_NAMES } from './permissions/policy';
import { noModelMessage, notSignedInMessage, providerFor, signInRefusal, startingModelOf } from './providers';
import { listedSpelling, modelFacts, rememberListedModels, rememberModelFacts, VENDOR_INFO, vendorOf, type Vendor } from './providers/catalog';
import { sourceEnvironment, sourceProfileHome } from './providers/profiles';
import { maskKeys, type Source } from './providers/sources';
import { RefusalError, turnFailure, type TurnFailure } from './runtime/errors';
import { startingMode } from './runtime/launch';
import {
  createRuntime,
  openingOn,
  trackRuntime,
  type BackgroundTask,
  type McpServerState,
  type PermissionRequest,
  type Runtime,
  type RuntimeOptions,
  type RuntimeUpdate,
  type VendorMode,
} from './runtime/runtime';
import { isReportingCommand, rememberNativeCommands } from './runtime/commands';
import { Transcript, transcriptText } from './session/transcript';
import { sirusToolCall } from './tools/calls';
import { notifySubagents, resolveSubagent, TOOL_WAIT_LIMIT_MS, type SubagentRun } from './tools/subagents';
import { agentDefinitions, definitionModel, readOnlyTools, type AgentDefinition } from './tools/subagents/definitions';
import { describeSubagents, workerName, workerReport } from './tools/subagents/report';
import { awaitForeground, cancelSubagent, checkSubagent, messageSubagent, releaseForegroundResult, startSubagent, waitSubagents } from './tools/subagents/run';
import type { SpawnOptions, SubagentHost } from './tools/types';
import {
  DEFAULT_PARTICIPANT,
  failOpenToolCalls,
  fitThinkingLevel,
  isPlanCall,
  offeredThinkingLevels,
  planCall,
  type ImageBlock,
  type Message,
  type MessageBlock,
  type NativeSession,
  type NoticeBlock,
  type PermissionMode,
  type ThinkingLevel,
  type ToolCallBlock,
} from './types';
import { addTurnUsage, type ContextUsage } from './usage';

// What a turn that ended before the model finished says under its reply,
// for every stop reason ACP has besides a finished turn and a refusal, which
// fails the turn. The reply stands; the notice says it is not all of it.
const STOP_NOTICES: Record<Exclude<StopReason, 'end_turn' | 'refusal'>, string> = {
  max_tokens: 'The reply reached the model’s output limit and was cut off.',
  max_turn_requests: 'The turn reached its limit of model requests and stopped.',
  cancelled: 'The vendor stopped the turn before it finished.',
};

// The persisted shape of an agent: what a session snapshot stores and what
// the UI lists.
export interface Participant {
  name: string;
  model: string;
  // Absent when nobody chose one: the agent runs at its model's default.
  thinkingLevel?: ThinkingLevel;
  nativeSession?: NativeSession;
}

// What a participant needs from the session it belongs to, or a worker from
// the session of the agent that spawned it: everything that is the session's
// rather than the participant's.
export interface RuntimeHost {
  readonly sessionId: string;
  readonly directory: string;
  systemPrompt(agent: SessionAgent): string;
  // The Sirus MCP server entry for this agent's runtime, or null for none.
  mcpServer(agent: SessionAgent): Promise<RuntimeOptions['mcpServer']>;
  permissionMode(): PermissionMode;
  requestPermission(agent: SessionAgent, request: PermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
  requestAnswers(agent: SessionAgent, request: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse>;
  // A notice received between turns has no transcript entry to sit in.
  notice(agent: SessionAgent, notice: NoticeBlock): void;
  toolsSettled?(agent: SessionAgent): void;
  // A turn of this agent ended, however it went: what waits for the agent
  // can go.
  turnEnded?(agent: SessionAgent): void;
  // The user’s subagent model pin; null leaves the choice to the caller.
  subagentModel(): string | null;
  // The host a worker of this session runs under: its own worktree, the
  // session's mode, the subagent contract, and permission requests
  // attributed to it.
  forWorker(id: string, directory: string): RuntimeHost;
  // A worker reached a terminal status. Foreground results return through
  // the call; background results notify the owner, in its current turn or a
  // new one.
  workerFinished(run: SubagentRun): void;
}

export interface AgentOptions extends Omit<Participant, 'model'> {
  // Null for an agent nobody has chosen a model for yet, the default agent of
  // a new session: it runs on the model a new session starts on.
  model: string | null;
  // Whether the conversation the agent's model is held for has begun: always,
  // but for its session's default agent, whose session may still be empty.
  begun?: () => boolean;
  // Key for the credential bookkeeping this agent's runtime is filed under,
  // so agents sharing a Sirus session never share a row in the sidebar.
  runtimeId: string;
  host: RuntimeHost;
  // A run spawned by another agent: it gets the subagent contract in its
  // prompt and no tools for spawning further agents.
  subagentId?: string;
  definition?: AgentDefinition;
}

// How a turn ended: it answered, it failed, or the user stopped it.
export type TurnOutcome = 'answered' | 'failed' | 'cancelled';

export interface TurnInput {
  text: string;
  images?: readonly ImageBlock[];
}

// What a reporting command printed when run aside (`runAside`), and the MCP
// servers its fork reported on the way.
export interface AsideOutput {
  text: string;
  mcpServers: McpServerState[] | null;
}

export interface RespondOptions {
  // The assistant entry this turn fills in. Its content is replaced on
  // every update, so whoever holds it sees the response as it arrives.
  entry: Message;
  // Entries the prompt text already carries (the user prompt, the peer
  // messages delivered for this turn), left out of the seed a new runtime
  // gets: it would read them twice.
  carried?: readonly Message[];
  // Called after every change to the entry.
  onUpdate?: () => void;
  // An outer signal the turn follows: when it aborts, the turn aborts.
  signal?: AbortSignal;
}

// One agent in a session: its identity in the chat, the model it runs on,
// its own transcript, and the vendor runtime that answers for it. Runtimes
// come and go; this stays for as long as the agent is in the session.
export class SessionAgent {
  readonly name: string;
  // The model as it was given, saved or chosen. A vendor may since have
  // renamed its alias (`opus[1m]` became `opus`), so it is read through
  // `model`, never on its own. Null while nobody has chosen one (see `model`).
  private chosenModel: string | null;
  private readonly begun: () => boolean;
  readonly runtimeId: string;
  readonly subagentId: string | null;
  readonly transcript = new Transcript();
  // The latest usage update of the live runtime, or null before the first.
  context: ContextUsage | null = null;
  // The MCP servers the runtime last said it has, or null before it said.
  mcpServers: McpServerState[] | null = null;
  // Set when the vendor could not put the session in the mode Sirus asked
  // for, so the status row can say so instead of auto silently meaning ask.
  modeNotice: string | null = null;
  private readonly host: RuntimeHost;
  private readonly definition?: AgentDefinition;
  private readonly pendingNames = new Set<string>();
  private level?: ThinkingLevel;
  private runtime: Runtime | null = null;
  private opening: { controller: AbortController; promise: Promise<Runtime>; model: string; source: string } | null = null;
  private seededRuntime = false;
  private savedSession?: NativeSession;
  // The credential the runtime is on; a source that worked stays first.
  private source: Source | null = null;
  private turn: AbortController | null = null;
  private cancels = 0;
  // How many turns have ended, and how the last one did.
  private ended: { count: number; outcome: TurnOutcome } = { count: 0, outcome: 'answered' };
  // When the runtime last reported anything, and how many of its approvals
  // and questions are waiting on the user: the turn is quiet, not stuck,
  // while one is.
  private heardAt = 0;
  private asking = 0;
  private limitResetsAt: number | undefined;
  // Where the runtime's updates go: the recorder of the turn in flight, and
  // the entry it fills. The runtime outlives turns, so it is handed one
  // stable callback and this is what that callback reads.
  private record: ((update: RuntimeUpdate) => void) | null = null;
  private entry: Message | null = null;
  private readonly subagents = new Map<string, SubagentRun>();
  private readonly backgroundTasks = new Map<string, BackgroundTask>();
  // Spawns whose run does not exist yet: the worktree and the fork come
  // first. The session counts them as working, since the worker starts from
  // the record as it stands then, and a session deleted meanwhile waits for
  // them so it can stop what they started.
  private readonly settingUp = new Set<Promise<SubagentRun>>();
  // Rows claimed by a SpawnAgent request whose worker is still being set up,
  // so two parallel requests never choose the same row.
  private readonly claimedSpawnCallIds = new Set<string>();

  constructor(options: AgentOptions) {
    this.name = options.name;
    this.chosenModel = options.model;
    this.begun = options.begun ?? (() => true);
    this.runtimeId = options.runtimeId;
    this.host = options.host;
    this.definition = options.definition;
    this.subagentId = options.subagentId ?? null;
    if (options.thinkingLevel) this.level = options.thinkingLevel;
    if (options.nativeSession) this.restoreNativeSession(options.nativeSession);
  }

  // The model this agent runs on, in the spelling the vendors list it under
  // now, so everything that asks (the runtime, the menus, the session file)
  // hears the current one even when the list changed since the agent was made.
  // A model nothing lists is as it was given. Until a model is chosen for it,
  // it is the one a new session starts on now (`startingModelOf`), which is
  // read rather than copied: it follows the saved default, sign-ins and the
  // vendors' lists, and is none while there is nothing to run. So is one held
  // for a conversation that has not begun (an empty session's, carried over
  // by /new or given by --model) while its vendor is signed out, as a fresh
  // start in that state would be; it is back with the sign-in.
  get model(): string {
    const held = this.chosenModel;
    const kept = held !== null && (this.begun() || !signInRefusal(held)) ? held : startingModelOf();
    return listedSpelling(kept);
  }

  // Whether the agent runs on the model a new session starts on, nobody
  // having chosen one for it.
  get followsStartingModel(): boolean {
    return this.chosenModel === null;
  }

  // Keeps the model the agent runs on now as its own, from its session's first
  // prompt on: a conversation stays on the model it began on, whether the
  // agent followed that model, held it or was moved to it. No model is none
  // to keep, and the agent goes on as it was.
  holdModel(): void {
    const model = this.model;
    if (model) this.chosenModel = model;
  }

  // Lets go of the agent's model, for the one a new session starts on.
  followStartingModel(): void {
    this.chosenModel = null;
  }

  // Whether a runtime started on `model` is on this agent's model, whatever
  // the vendor called it then.
  private runsOn(model: string): boolean {
    return listedSpelling(model) === this.model;
  }

  get nativeSession(): NativeSession | undefined {
    return this.savedSession ? { ...this.savedSession } : undefined;
  }

  restoreNativeSession(session: NativeSession): void {
    this.savedSession = { ...session };
  }

  get subagent(): boolean {
    return this.subagentId !== null;
  }

  get sessionId(): string {
    return this.host.sessionId;
  }

  get directory(): string {
    return this.host.directory;
  }

  get requester(): Requester {
    return this.subagentId ? { subagent: this.subagentId } : { participant: this.name };
  }

  // The level chosen for this agent; undefined leaves it at its model's
  // default, which only the vendor knows until a runtime on it has shown it.
  get thinkingLevel(): ThinkingLevel | undefined {
    return this.level;
  }

  set thinkingLevel(level: ThinkingLevel | undefined) {
    this.level = level;
    this.fitThinkingLevel();
    // A refusal that arrives late releases the runtime that refused, never a
    // newer one that has replaced it meanwhile.
    const runtime = this.runtime;
    void runtime?.setThinkingLevel(this.level).catch(() => {
      if (this.runtime === runtime) this.releaseRuntime();
    });
  }

  // The depth the vendor gives this agent's model when nobody sets one, once
  // a runtime on it has shown it.
  get modelThinkingDefault(): string | undefined {
    return modelFacts(this.model).defaultEffort;
  }

  // The levels this agent's model offers, once a runtime on it has said:
  // empty for a model with no effort to set, null while nobody knows.
  get offeredThinkingLevels(): ThinkingLevel[] | null {
    return offeredThinkingLevels(modelFacts(this.model).efforts);
  }

  // Keeps the recorded level one the model runs at. The runtime lowers a
  // level the model lacks to the nearest one it offers; recording the same
  // lowering lets the status row show what runs instead of what was asked.
  private fitThinkingLevel(): void {
    const offered = this.offeredThinkingLevels;
    if (!this.level || !offered || offered.length === 0) return;
    const fitted = fitThinkingLevel(this.level, offered);
    if (fitted && fitted !== this.level) this.level = fitted;
  }

  // The credential the runtime is on, or the one its next turn would try
  // first; null when the vendor has none.
  get credential(): Source | null {
    return this.source ?? this.candidateSources()[0] ?? null;
  }

  get busy(): boolean {
    return this.turn !== null;
  }

  // The turns this agent has finished, and how the last of them ended.
  get turnsEnded(): { count: number; outcome: TurnOutcome } {
    return this.ended;
  }

  get activeReply(): Message | null {
    return this.entry;
  }

  // When the turn in flight began, as its reply records it, so the running
  // clock and the finished reply's time agree; null while no turn is running.
  get turnStartedAt(): number | null {
    return this.entry?.startedAt ?? null;
  }

  // How long the turn in flight has gone without a word from its runtime:
  // no text, no tool call update, nothing. Zero when no turn is running, the
  // turn is waiting on the user's approval, or one of its tool calls is still
  // running: a long build or test run is quiet, not stuck, and the vendor's
  // own tool timeouts bound it.
  get quietFor(): number {
    if (!this.turn || this.asking > 0) return 0;
    if (this.entry?.content.some(block => block.type === 'tool_call'
      && (block.status === 'pending' || block.status === 'in_progress'))) return 0;
    return Date.now() - this.heardAt;
  }

  toParticipant(): Participant {
    return {
      name: this.name,
      model: this.model,
      ...(this.level ? { thinkingLevel: this.level } : {}),
      ...(this.nativeSession ? { nativeSession: this.nativeSession } : {}),
    };
  }

  // The agent as a session derived from this one starts it: on the model it
  // holds rather than the one it gives way to while that model's vendor is
  // signed out (see `model`), so the model comes back with the sign-in there
  // as it does here.
  toCarriedParticipant(): Participant {
    const participant = this.toParticipant();
    return this.chosenModel === null ? participant : { ...participant, model: listedSpelling(this.chosenModel) };
  }

  // Runs one turn: the vendor runtime is prompted and everything it reports
  // lands in the entry as it arrives. Credentials are tried in order; a
  // runtime lost mid-turn is retried once on the same credential, reopening
  // its durable session before falling back to the next credential.
  async respond(input: TurnInput, options: RespondOptions): Promise<void> {
    if (this.turn) throw new Error(`@${this.name} is already responding`);
    const controller = new AbortController();
    const outer = options.signal;
    const follow = () => controller.abort(outer?.reason);
    if (outer?.aborted) follow();
    else outer?.addEventListener('abort', follow, { once: true });
    this.turn = controller;
    this.heardAt = Date.now();
    const { signal } = controller;
    this.entry = options.entry;
    options.entry.startedAt = Date.now();
    this.record = this.recorder(options.entry, options.onUpdate);
    let answered = false;
    let stopped = false;
    try {
      throwIfAborted(signal);
      let failure: TurnFailure | undefined;
      let retried = false;
      let text = input.text;
      for (const source of this.candidateSources()) {
        let retry: boolean;
        do {
          retry = false;
          throwIfAborted(signal);
          try {
            const { runtime, fresh } = await this.ensureRuntime(source, signal);
            const prompt = fresh ? this.seeded(text, options.carried ?? []) : { text };
            this.seededRuntime = true;
            const result = await runtime.prompt({ ...prompt, images: input.images ?? [] }, signal);
            if (result.stopReason === 'refusal') throw new RefusalError('Vendor refused the request');
            if (result.stopReason !== 'end_turn') {
              this.record?.({ type: 'notice', severity: 'warning', title: STOP_NOTICES[result.stopReason] });
            }
            this.source = source;
            answered = true;
            return;
          } catch (error) {
            throwIfAborted(signal);
            if (isAbortError(error)) throw error;
            failure = turnFailure(error, this.vendor, this.name, this.limitResetsAt);
            // A failure message must not carry a key it was handed.
            failure.message = maskKeys(failure.message, [source, ...this.candidateSources()]);
            this.releaseRuntime();
            failOpenToolCalls(options.entry.content);
            if (failure.kind === 'crash' && !retried) {
              retried = true;
              retry = true;
              this.record?.({ type: 'notice', severity: 'info', title: `${VENDOR_INFO[this.vendor].displayName} adapter stopped; retrying once.` });
            }
            // The next attempt reads the record, partial response included.
            text = `${input.text}\n\nThe previous attempt was interrupted. Continue from the completed work above without repeating it.`;
          }
        } while (retry);
      }
      if (!failure) throw new Error(this.model ? notSignedInMessage(this.vendor) : noModelMessage());
      throw new Error(failure.message);
    } catch (error) {
      stopped = signal.aborted || isAbortError(error);
      if (!stopped) this.record?.({ type: 'notice', severity: 'error', title: errorMessage(error) });
      throw error;
    } finally {
      outer?.removeEventListener('abort', follow);
      // A turn that was cancelled or failed reports nothing more: updates
      // arriving after this are dropped, so a call it left open would read
      // as running for good.
      if (!answered && this.opening) this.releaseRuntime();
      if (!answered && failOpenToolCalls(options.entry.content, signal.aborted ? 'cancelled' : undefined)) options.onUpdate?.();
      endThought(options.entry.content);
      options.entry.finishedAt = Date.now();
      this.turn = null;
      this.record = null;
      this.entry = null;
      this.ended = { count: this.ended.count + 1, outcome: answered ? 'answered' : stopped ? 'cancelled' : 'failed' };
      if (!this.subagentId) this.host.turnEnded?.(this);
    }
  }

  // Sends text into the turn this agent's runtime is running now. Rejects
  // when no turn is running or the vendor cannot take it.
  async steer(text: string): Promise<void> {
    // Spawn returns before the adapter finishes opening. A message sent
    // immediately afterwards still belongs to that first turn.
    while (this.turn && !this.runtime) await new Promise(resolve => setTimeout(resolve, 10));
    if (!this.runtime || !this.turn) throw new Error(`@${this.name} is not running a turn`);
    await this.runtime.steer(text);
  }

  // Starts this agent's first runtime as a fork of another's live one: the
  // same adapter process and the conversation it holds, in this agent's
  // directory, on its model, with its own tools and callbacks. False when
  // there is nothing to fork or the vendor refused, and the caller then lets
  // the ordinary credential loop start a fresh runtime. A lost fork (the
  // owner's runtime was disposed) reopens its own durable session on the
  // next turn, like any other lost runtime.
  async forkFrom(owner: SessionAgent, signal?: AbortSignal): Promise<boolean> {
    throwIfAborted(signal);
    const source = owner.runtime;
    if (!source || this.runtime || this.vendor !== owner.vendor) return false;
    // Codex config is per process, so a definition with a different tool
    // policy needs a fresh runtime seeded with the owner's record.
    if (this.vendor === 'gpt' && this.definition?.tools !== undefined) return false;
    try {
      const mcpServer = await abortable(this.host.mcpServer(this), signal);
      throwIfAborted(signal);
      const readOnly = readOnlyTools(this.definition?.tools);
      const permissionMode = this.host.permissionMode();
      const forked = await source.fork({
        directory: this.host.directory,
        model: this.model,
        thinkingLevel: this.thinkingLevel,
        systemPrompt: this.systemPrompt(),
        tools: this.definition?.tools,
        readOnly,
        permissionMode,
        mcpServer,
        setupSignal: signal,
        onPermission: (request, promptSignal) => this.askPermission(request, promptSignal),
        onElicitation: (request, promptSignal) => this.askUser(request, promptSignal),
        onUpdate: update => this.hear(update),
      });
      if (signal?.aborted) {
        forked.dispose();
        throw abortReason(signal);
      }
      this.noteMode(startingMode({ readOnly, permissionMode }), forked.mode, false);
      this.runtime = trackRuntime(forked);
      // The fork runs on the credential the owner's process was started on,
      // so the next turn does not mistake it for a runtime on another one.
      this.source = owner.source;
      this.context = this.fitContext(forked.context);
      this.seededRuntime = true;
      this.saveNativeSession(forked, owner.source, owner.savedSession?.profileHome);
      return true;
    } catch {
      throwIfAborted(signal);
      return false;
    }
  }

  // Runs a vendor command that only reports, such as `/context` or `/mcp`,
  // on a throwaway fork of this agent's runtime, so the conversation, its
  // record and its checkpoints stay as they were, and hands back what the
  // command printed instead of recording a turn. A busy runtime is forked
  // mid-turn, and a cold one with a vendor session to reopen is started first,
  // the way its next turn would start it. Until the vendor holds a
  // conversation there is nothing to fork (Codex keeps no thread file before
  // the first turn), so the command runs in a fresh session of its own, which
  // is what the agent's would be.
  async runAside(text: string, signal: AbortSignal): Promise<AsideOutput> {
    const command = /^\/(\S+)$/.exec(text.trim());
    if (!command || !isReportingCommand(this.vendor, command[1]!, '')) {
      throw new Error('Only reporting commands without arguments can run outside a turn.');
    }
    text = text.trim();
    // A live conversation reports from its own process and credential. A cold
    // report can try the same credential fallbacks as an ordinary turn.
    const live = this.runtime && this.seededRuntime && !this.runtime.lost ? this.runtime : null;
    const sources = live ? [this.source] : this.candidateSources();
    if (sources.length === 0) throw new Error(notSignedInMessage(this.vendor));
    const conversation = live !== null || (this.savedSession !== undefined && this.transcript.entries().length > 0);
    let failure: unknown;
    for (const source of sources) {
      throwIfAborted(signal);
      const output: AsideOutput = { text: '', mcpServers: null };
      const aside = {
        directory: this.host.directory,
        model: this.model,
        thinkingLevel: this.thinkingLevel,
        systemPrompt: this.systemPrompt(),
        // Reporting commands get no native tools or Sirus MCP credentials.
        tools: [],
        readOnly: true,
        permissionMode: 'ask' as const,
        mcpServer: null,
        onPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
        onElicitation: async () => ({ action: 'decline' as const }),
        onUpdate: (update: RuntimeUpdate) => {
          if (update.type === 'text') output.text += update.text;
          else if (update.type === 'notice') output.text += `\n${[update.title, update.description].filter(Boolean).join(': ')}\n`;
          else if (update.type === 'mcp_servers') output.mcpServers = update.servers;
        },
      };
      let opening: Promise<Runtime> | undefined;
      let runtime: Runtime | undefined;
      try {
        if (conversation) {
          const owner = live ?? (await this.ensureRuntime(source, signal)).runtime;
          opening = owner.fork({ ...aside, setupSignal: signal });
        } else {
          const vendor = this.vendor;
          opening = createRuntime({
            ...aside, vendor, signal,
            env: source && vendorOf(this.model) ? sourceEnvironment(vendor, source) : { ...process.env },
          });
        }
        runtime = await abortable(opening, signal);
        await runtime.prompt({ text, images: [] }, signal);
        const note = text === '/mcp' ? '\n\nSirus tools are disabled in this reporting session.' : '';
        return { ...output, text: output.text.trim() + note };
      } catch (error) {
        if (!runtime) void opening?.then(late => late.dispose(), () => undefined);
        throwIfAborted(signal);
        if (isAbortError(error)) throw error;
        failure = error;
      } finally {
        runtime?.dispose();
      }
    }
    throw new Error(maskKeys(errorMessage(failure), sources));
  }

  // The runtime's window, or a larger one already seen for the model: the
  // adapter's placeholder until its first reply is never the true size.
  private fitContext(usage: ContextUsage | null): ContextUsage | null {
    return usage && { tokens: usage.tokens, window: Math.max(usage.window, modelFacts(this.model).window ?? 0) };
  }

  // How many times this agent has been stopped, whether or not a turn was
  // running. Work accepted for it notes the count then: another one when the
  // work comes to start means the agent was stopped in between, and the work
  // is dropped rather than started.
  get cancelCount(): number {
    return this.cancels;
  }

  // Stops the turn still running. True if there was one.
  cancel(reason: Error = new TurnCancelledError()): boolean {
    this.cancels++;
    if (!this.turn) return false;
    this.turn.abort(reason);
    return true;
  }

  // Drops the vendor runtime so the next turn starts a new one, reseeded
  // from this agent's record: after a change the running session cannot take.
  resetRuntime(): void {
    this.savedSession = undefined;
    this.releaseRuntime();
  }

  // Process loss leaves its durable vendor session available for recovery.
  private releaseRuntime(): void {
    this.opening?.controller.abort(new TurnCancelledError());
    this.opening = null;
    const runtime = this.runtime;
    this.runtime = null;
    this.seededRuntime = false;
    this.context = null;
    this.mcpServers = null;
    this.limitResetsAt = undefined;
    for (const task of this.backgroundTasks.values()) {
      if (task.state === 'running' || task.state === 'paused') {
        this.hear({ type: 'async_task', task: { ...task, state: 'stopped', canStop: false } });
      }
    }
    if (runtime) {
      runtime.dispose();
      this.provider?.clearActive(this.runtimeId);
    }
  }

  // Applies the model to the live runtime when its config option can take
  // it; otherwise the next turn starts a runtime on the new model.
  setModel(model: string): void {
    model = listedSpelling(model);
    if (this.model === model) {
      // Chosen, it is the agent's own even where it is what it followed.
      this.chosenModel = model;
      return;
    }
    const previousVendor = this.vendor;
    const warn = () => {
      if (this.transcript.entries().length) this.host.notice(this, {
        type: 'notice', severity: 'warning',
        title: `Switching @${this.name} to ${model} restarts its session; it keeps the conversation as text.`,
      });
    };
    if (this.opening || vendorOf(model) !== previousVendor) {
      if (this.runtime) warn();
      this.resetRuntime();
    }
    this.chosenModel = model;
    this.fitThinkingLevel();
    const runtime = this.runtime;
    if (!runtime) {
      this.savedSession = undefined;
      return;
    }
    if (runtime.vendor !== this.vendor) {
      this.resetRuntime();
      return;
    }
    void runtime.setModel(model).then(applied => {
      if (!applied && this.runtime === runtime && this.model === model) { this.resetRuntime(); warn(); }
      // The effort option is the new model's, fitted to it on the way in.
      else if (applied && this.runtime === runtime && this.level) void runtime.setThinkingLevel(this.level).catch(() => undefined);
    }).catch(() => {
      if (this.runtime === runtime && this.model === model) { this.resetRuntime(); warn(); }
    });
  }

  // Switches the live runtime's session; the next runtime starts in the
  // session's mode anyway.
  setPermissionMode(mode: PermissionMode): void {
    const runtime = this.runtime;
    if (!runtime) return;
    if (this.vendor === 'gpt' && readOnlyTools(this.definition?.tools)) mode = 'ask';
    void runtime.setPermissionMode(mode)
      .then(settled => this.noteMode(mode, settled, false))
      // A vendor that refuses the switch keeps its mode, and the row says so; a
      // lost runtime is replaced in the session's mode, which is noted then.
      .catch(() => { if (!runtime.lost) this.noteMode(mode, runtime.mode, false); });
  }

  private get vendor(): Vendor {
    // A model the catalog does not know is a scripted runtime bound by the
    // test suite, or no model at all; either needs a vendor only as a label,
    // and Codex's is the one the scripted runtimes were written against.
    return vendorOf(this.model) ?? 'gpt';
  }

  private get provider() {
    return vendorOf(this.model) ? providerFor(this.vendor) : null;
  }

  // The vendor's credentials in preference order, the one this agent is on
  // first. A model with no vendor (a scripted runtime) runs on the process
  // environment; no model runs on nothing.
  private candidateSources(): (Source | null)[] {
    const provider = this.provider;
    if (!provider) return this.model ? [null] : [];
    const sources = provider.sources.list();
    const currentId = this.source?.id ?? this.savedSession?.sourceId;
    if (!currentId) return sources;
    return [...sources.filter(source => source.id === currentId), ...sources.filter(source => source.id !== currentId)];
  }

  // Opening is shared with the first prompt. A replaced draft cannot adopt
  // a late runtime from its old model or credential.
  async warmup(): Promise<void> {
    if (this.busy) return;
    const source = (this.provider?.sources.list() ?? this.candidateSources())[0];
    if (source === undefined) { this.resetRuntime(); return; }
    await this.ensureRuntime(source, new AbortController().signal);
  }

  releaseWarmup(): void {
    if (!this.busy && !this.seededRuntime && (this.runtime || this.opening)) this.resetRuntime();
  }

  private async ensureRuntime(
    source: Source | null,
    signal: AbortSignal,
  ): Promise<{ runtime: Runtime; fresh: boolean }> {
    const identity = JSON.stringify(source);
    const systemPrompt = this.systemPrompt();
    const promptHash = createHash('sha256').update(systemPrompt).digest('hex');
    if ((this.savedSession?.systemPromptHash && this.savedSession.systemPromptHash !== promptHash)
      || (this.runtime && !this.runsOn(this.runtime.model))) {
      this.resetRuntime();
    } else if (this.runtime?.lost || (this.runtime && JSON.stringify(this.source) !== identity)
      || (this.opening && (!this.runsOn(this.opening.model) || this.opening.source !== identity))) {
      this.releaseRuntime();
    }
    if (this.runtime) return { runtime: this.runtime, fresh: !this.seededRuntime };
    if (!this.opening) {
      const controller = new AbortController();
      const model = this.model;
      const vendor = this.vendor;
      const opening = {
        controller, model, source: identity,
        promise: null as unknown as Promise<Runtime>,
      };
      this.opening = opening;
      // Counted as opening from here, so discovery leaves its vendor to it.
      opening.promise = openingOn(vendor, (async () => {
        const profileHome = sourceProfileHome(vendor, source);
        let resume = this.savedSession;
        if (resume) {
          const reason = resume.vendor !== vendor ? 'the model uses another vendor'
            : resume.sourceId !== null && !this.candidateSources().some(candidate => candidate?.id === resume!.sourceId)
              ? 'the saved credential is no longer available'
            : resume.profileHome !== profileHome ? 'the credential uses a different profile home'
            : !isDirectory(resume.profileHome) ? 'the saved profile home is missing'
            : !isDirectory(resume.directory) ? 'the saved session directory is missing'
            : undefined;
          if (reason) {
            this.resumeFallback(reason);
            resume = undefined;
          }
        }
        const mcpServer = await this.host.mcpServer(this);
        throwIfAborted(controller.signal);
        const thinkingLevel = this.thinkingLevel;
        const permissionMode = this.host.permissionMode();
        const options: RuntimeOptions = {
          vendor, model,
          signal: controller.signal,
          thinkingLevel,
          directory: this.host.directory,
          systemPrompt,
          tools: this.definition?.tools,
          readOnly: readOnlyTools(this.definition?.tools),
          env: source && vendorOf(model) ? sourceEnvironment(vendor, source) : { ...process.env },
          mcpServer,
          permissionMode,
          onPermission: (request, promptSignal) => this.askPermission(request, promptSignal),
          onElicitation: (request, promptSignal) => this.askUser(request, promptSignal),
          onUpdate: update => { if (!controller.signal.aborted) this.hear(update); },
        };
        let runtime: Runtime;
        if (resume) {
          try {
            runtime = await createRuntime({ ...options, resume });
          } catch (error) {
            throwIfAborted(controller.signal);
            this.resumeFallback(maskKeys(errorMessage(error), this.candidateSources()));
            resume = undefined;
            runtime = await createRuntime(options);
          }
        } else {
          runtime = await createRuntime(options);
        }
        try {
          // The runtime was started in the mode the session had then, and the
          // vendor may not have taken it; if the session's mode has moved
          // since, it is asked for the new one.
          let mode = startingMode(options);
          let settled = runtime.mode;
          if (permissionMode !== this.host.permissionMode()) {
            mode = vendor === 'gpt' && readOnlyTools(this.definition?.tools) ? 'ask' : this.host.permissionMode();
            settled = await runtime.setPermissionMode(mode);
          }
          this.noteMode(mode, settled, false);
          if (thinkingLevel !== this.thinkingLevel) await runtime.setThinkingLevel(this.thinkingLevel);
        } catch (error) {
          runtime.dispose();
          throw error;
        }
        if (controller.signal.aborted) {
          runtime.dispose();
          throw abortReason(controller.signal);
        }
        this.runtime = runtime;
        this.source = source;
        this.context = this.fitContext(runtime.context);
        this.seededRuntime = !!resume;
        this.saveNativeSession(runtime, source, profileHome, resume?.directory);
        if (source) this.provider?.markActive(this.runtimeId, source);
        return runtime;
      })()).finally(() => { if (this.opening === opening) this.opening = null; });
    }
    const runtime = await abortable(this.opening.promise, signal);
    return { runtime, fresh: !this.seededRuntime };
  }

  private saveNativeSession(runtime: Runtime, source: Source | null, profileHome?: string, directory?: string): void {
    this.savedSession = runtime.sessionId ? {
      vendor: runtime.vendor,
      sessionId: runtime.sessionId,
      directory: directory ?? this.host.directory,
      sourceId: source?.id ?? null,
      profileHome: profileHome ?? sourceProfileHome(runtime.vendor, source),
      systemPromptHash: createHash('sha256').update(this.systemPrompt()).digest('hex'),
    } : undefined;
  }

  private resumeFallback(reason: string): void {
    this.savedSession = undefined;
    this.hear({
      type: 'notice', severity: 'warning', title: 'Starting fresh with a conversation recap',
      description: `Could not reopen the vendor session: ${reason.replace(/\s+/g, ' ').slice(0, 240)}`,
    });
  }

  private hear(update: RuntimeUpdate): void {
    this.heardAt = Date.now();
    if (update.type === 'rate_limit') {
      this.limitResetsAt = update.resetsAt;
      return;
    }
    if (update.type === 'async_task') {
      const task = update.task;
      const previous = this.backgroundTasks.get(task.id);
      this.backgroundTasks.set(task.id, task);
      if (!previous || previous.state !== task.state) {
        const notice: NoticeBlock = {
          type: 'notice', severity: task.state === 'failed' ? 'error' : 'info',
          title: `Background task ${task.id} ${task.state}: ${task.name}`,
          ...(task.summary ?? task.outputFilePath
            ? { description: task.summary ?? `Output: ${task.outputFilePath}` } : {}),
        };
        if (!this.record) {
          const reply = [...this.transcript.entries()].reverse().find(entry => entry.role === 'assistant' && entry.participant === this.name);
          reply?.content.push(notice);
        }
        this.hear(notice);
      }
      return;
    }
    // The vendor's commands are the menu's, whether or not a turn is running.
    // A worker's are its worktree's, which the menu never asks about.
    if (update.type === 'commands') {
      const vendor = vendorOf(this.model);
      if (vendor && !this.subagentId) rememberNativeCommands(vendor, this.host.directory, update.commands);
      return;
    }
    // So are its models, which `/model` lists.
    if (update.type === 'models') {
      const vendor = vendorOf(this.model);
      if (vendor) rememberListedModels(vendor, update.models);
      return;
    }
    // And what its model offers, which `/thinking` lists; the recorded
    // level follows what the runtime set.
    if (update.type === 'efforts') {
      rememberModelFacts(this.model, { efforts: update.efforts, ...(update.default ? { defaultEffort: update.default } : {}) });
      this.fitThinkingLevel();
      return;
    }
    if (update.type === 'mcp_servers') {
      this.mcpServers = update.servers;
      return;
    }
    // The gauge follows the runtime between turns too. A window smaller than
    // one already seen for the model is the adapter's placeholder.
    if (update.type === 'context') {
      rememberModelFacts(this.model, { window: update.usage.window });
      this.context = this.fitContext(update.usage);
    }
    if (update.type === 'notice' && !this.record) {
      this.host.notice(this, update);
      return;
    }
    this.record?.(update);
    if (!this.subagentId && update.type === 'tool_call'
      && (update.call.status === 'completed' || update.call.status === 'failed')
      && !this.entry?.content.some(block => block.type === 'tool_call'
        && (block.status === 'pending' || block.status === 'in_progress'))) {
      this.host.toolsSettled?.(this);
    }
  }

  private askPermission(request: PermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    return this.waitOnUser(() => this.host.requestPermission(this, request, signal));
  }

  private askUser(request: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse> {
    return this.waitOnUser(() => this.host.requestAnswers(this, request, signal));
  }

  // Time the turn spends waiting on the user is not silence.
  private async waitOnUser<T>(ask: () => Promise<T>): Promise<T> {
    this.asking++;
    try {
      return await ask();
    } finally {
      this.asking--;
      this.heardAt = Date.now();
    }
  }

  // A new runtime's first prompt carries the record it has never seen, the
  // way the vendor's own conversation would have held it. A slash command
  // must stay the prompt's own text for the vendor to read it as one, so the
  // record goes ahead of it as context instead.
  private seeded(text: string, carried: readonly Message[]): { text: string; context?: string } {
    const earlier = this.transcript.entries().filter(entry => !carried.includes(entry));
    const history = transcriptText(earlier);
    if (!history) return { text };
    const seed = ['Earlier conversation, for context:', history].join('\n');
    return text.startsWith('/') ? { text, context: seed } : { text: [seed, '', text].join('\n') };
  }

  // Everything the runtime reports lands in the entry: text and thoughts as
  // blocks, tool calls merged by id, compaction as a boundary, what the turn
  // used; the context window and mode changes on the agent itself.
  private recorder(entry: Message, onUpdate?: () => void): (update: RuntimeUpdate) => void {
    // When the runtime last said anything, which is when a thought that
    // starts now began, and the message the last text chunk belonged to.
    let heardAt = Date.now();
    let messageId: string | undefined;
    const append = (block: MessageBlock) => {
      endThought(entry.content);
      entry.content.push(block);
    };
    return update => {
      switch (update.type) {
        case 'text': {
          // A new message starts a new block, so two messages in a row do not
          // run together as one paragraph.
          const last = entry.content[entry.content.length - 1];
          const sameMessage = update.messageId === undefined || update.messageId === messageId;
          if (last?.type === 'text' && !last.filePath && sameMessage) last.text += update.text;
          else append({ type: 'text', text: update.text });
          messageId = update.messageId;
          break;
        }
        case 'thought': {
          const last = entry.content[entry.content.length - 1];
          if (last?.type === 'thought') last.text += update.text;
          else entry.content.push({ type: 'thought', text: update.text, startedAt: heardAt });
          break;
        }
        case 'notice':
          append(update);
          break;
        case 'tool_call': {
          const run = this.listSubagents().find(run => run.callId === update.call.id && run.status !== 'working');
          if (run) update.call.output = workerReport(run);
          const index = entry.content.findIndex(
            (block): block is ToolCallBlock => block.type === 'tool_call' && block.id === update.call.id,
          );
          if (index === -1) append(update.call);
          else entry.content[index] = update.call;
          break;
        }
        case 'plan': {
          // Each change shows where the turn is now, as the vendors' own
          // terminals show it, unless nothing came since the last one.
          const last = entry.content.length - 1;
          const previous = entry.content[last];
          if (previous?.type === 'tool_call' && isPlanCall(previous)) entry.content[last] = planCall(update.entries, previous.id);
          else append(planCall(update.entries));
          break;
        }
        case 'compaction': {
          if (update.status !== 'completed') return;
          append({ type: 'compaction', ...(update.summary ? { summary: update.summary } : {}) });
          break;
        }
        case 'usage':
          // A turn retried after a lost runtime used both attempts.
          entry.usage = addTurnUsage(entry.usage, update.usage);
          break;
        case 'context':
          // Kept on the agent as it arrives (`hear`); the entry only repaints.
          break;
        case 'mode':
          this.noteMode(this.host.permissionMode(), update, true);
          break;
      }
      heardAt = Date.now();
      onUpdate?.();
    };
  }

  // Says when the agent's mode is not the session's: either the vendor could
  // not take the one asked for (the model lacks it, or the user's settings
  // switch it off), or the agent moved on its own, as Claude does to the
  // mode picked when a plan is approved.
  private noteMode(requested: PermissionMode, settled: VendorMode, byVendor: boolean): void {
    // A mode of the vendor's own that Sirus has none for (Claude's plan) is not
    // the one asked for, whatever else is known about it.
    if (settled.permissionMode === requested) this.modeNotice = null;
    else if (byVendor) this.modeNotice = `@${this.name} switched to ${settled.name}; the session is on ${PERMISSION_MODE_NAMES[requested]}`;
    else this.modeNotice = `${PERMISSION_MODE_NAMES[requested]} is unavailable to @${this.name}, which is on ${settled.name}`;
  }

  async spawnSubagent(prompt: string, options: SpawnOptions = {}, callId?: string, signal?: AbortSignal): Promise<SubagentRun> {
    throwIfAborted(signal);
    const name = options.name;
    if (name && (this.pendingNames.has(name) || this.listSubagents().some(run => run.name === name || run.id === name))) {
      if (callId) this.claimedSpawnCallIds.delete(callId);
      throw new Error(`Subagent name "${name}" is already in use.`);
    }
    if (name) this.pendingNames.add(name);
    let setUp: Promise<SubagentRun> | undefined;
    try {
      const definitions = agentDefinitions(this.directory);
      const definition = options.agentType ? definitions.find(entry => entry.name === options.agentType) : undefined;
      if (options.agentType && !definition) throw new Error(`Unknown agent type "${options.agentType}". Available: ${definitions.map(entry => entry.name).join(', ') || '(none)'}`);
      setUp = startSubagent(this, prompt, {
        ...options, definition, signal,
        model: this.host.subagentModel() ?? options.model ?? definitionModel(definition?.model, this.model),
        thinkingLevel: options.thinkingLevel ?? definition?.thinkingLevel ?? this.thinkingLevel,
        ...(callId ? { callId } : {}),
      });
      this.settingUp.add(setUp);
      const run = await setUp;
      this.subagents.set(run.id, run);
      notifySubagents();
      return run;
    } finally {
      if (setUp) this.settingUp.delete(setUp);
      if (name) this.pendingNames.delete(name);
      if (callId) this.claimedSpawnCallIds.delete(callId);
    }
  }

  // How many of this agent's spawns are still setting up their worker.
  get spawningSubagents(): number {
    return this.settingUp.size;
  }

  // Resolves once none of this agent's spawns is still being set up, however
  // they ended. A run that was set up is in `listSubagents` by then.
  async spawnsSettled(): Promise<void> {
    while (this.settingUp.size > 0) await Promise.allSettled([...this.settingUp]);
  }

  private systemPrompt(): string {
    return [this.host.systemPrompt(this), this.definition?.prompt].filter(Boolean).join('\n\n');
  }

  // A run this agent owned in an earlier process, restored from the session
  // file as a record and nothing more.
  adoptSubagent(run: SubagentRun): void {
    this.subagents.set(run.id, run);
  }

  listSubagents(): SubagentRun[] {
    return [...this.subagents.values()];
  }

  describeSubagents(): Record<string, unknown>[] {
    return describeSubagents(this.listSubagents());
  }

  // The SpawnAgent row a request belongs to, which the chat decorates with
  // the run. Claude names it in the request. Codex does not, so its request
  // takes the oldest open SpawnAgent row not yet claimed, on the grounds that
  // parallel requests arrive in the order of their rows; claiming before the
  // first await keeps each request on its own row.
  private spawnCallId(vendorCallId: string | undefined): string | undefined {
    if (vendorCallId) {
      this.claimedSpawnCallIds.add(vendorCallId);
      return vendorCallId;
    }
    return this.openSpawnCallId();
  }

  private openSpawnCallId(): string | undefined {
    const taken = new Set([...this.subagents.values()].map(run => run.callId));
    for (const callId of this.claimedSpawnCallIds) taken.add(callId);
    const blocks = this.entry?.content ?? [];
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index];
      if (block.type !== 'tool_call' || taken.has(block.id)) continue;
      if (block.status === 'completed' || block.status === 'failed') continue;
      if (sirusToolCall(block)?.tool === 'SpawnAgent') {
        this.claimedSpawnCallIds.add(block.id);
        return block.id;
      }
    }
    return undefined;
  }

  // The agent's own delegation, as the narrow port the agent tools speak to
  // over the MCP server. A worker outlives the tool call that started it:
  // the call's signal ends with its request, and stopping a worker is
  // CancelAgent, the /agents panel, or deleting the session.
  subagentHost(): SubagentHost {
    return {
      spawn: async (prompt, options, call, signal) => {
        const deadline = Date.now() + TOOL_WAIT_LIMIT_MS;
        // Esc stops the owner's turn whether or not the vendor then closes
        // the call, so the wait follows the turn as well as the call.
        const turn = this.turn?.signal;
        const callId = this.spawnCallId(call.vendorCallId);
        const setupSignal = turn && signal ? AbortSignal.any([turn, signal]) : turn ?? signal;
        const run = await this.spawnSubagent(prompt, options, callId ?? call.callId, setupSignal);
        try {
          if (options.runInBackground === false) await awaitForeground(run, this, deadline - Date.now(), setupSignal);
          throwIfAborted(setupSignal);
          const note = run.status !== 'working' ? null
            : options.runInBackground === false
              ? 'Still working when this call had to return, so it carries on in the background and reports to you when it ends. WaitAgent waits for it; SendMessage sends it instructions.'
              : 'Working in the background. WaitAgent waits; SendMessage sends instructions or resumes it later.';
          return { ...checkSubagent(run), context: run.context, branch: run.branch, ...(note ? { note } : {}) };
        } catch (error) {
          if (options.runInBackground === false) releaseForegroundResult(run, this);
          throw error;
        }
      },
      check: id => checkSubagent(this.requireSubagent(id)),
      cancel: (id, signal) => cancelSubagent(this.requireSubagent(id), signal),
      message: (id, text, interrupt) => messageSubagent(this.requireSubagent(id), this, text, interrupt),
      wait: (ids, timeoutMs, signal) => waitSubagents([...new Set(ids.map(id => this.requireSubagent(id)))], timeoutMs, signal),
      list: () => this.describeSubagents(),
    };
  }

  // A worker of this agent ended: the session delivers its report here.
  workerFinished(run: SubagentRun): void {
    this.host.workerFinished(run);
  }

  // The agent that does one worker's work: its own runtime and record under
  // this agent's session, in its own directory, with the subagent contract.
  createSubagent(id: string, model: string, thinkingLevel: ThinkingLevel | undefined, directory: string, definition?: AgentDefinition): SessionAgent {
    return new SessionAgent({
      name: DEFAULT_PARTICIPANT,
      model,
      thinkingLevel,
      runtimeId: `${this.runtimeId}/subagents/${id}`,
      host: this.host.forWorker(id, directory),
      subagentId: id,
      definition,
    });
  }

  private requireSubagent(id: string): SubagentRun {
    // Only this agent's own workers are reachable, which is why a name here
    // can never mean another agent's worker of that name.
    const run = resolveSubagent(this.listSubagents(), id, this.name);
    if (run) return run;
    const known = this.listSubagents().map(workerName);
    throw new Error(known.length > 0
      ? `Unknown subagent "${id}". Known subagents: ${known.join(', ')}`
      : `Unknown subagent "${id}". No subagent has been spawned yet.`);
  }
}
// A thought is over once anything follows it, or once its turn is.
function endThought(content: MessageBlock[]): void {
  const last = content[content.length - 1];
  if (last?.type === 'thought' && last.endedAt === undefined) last.endedAt = Date.now();
}

function isDirectory(directory: string): boolean {
  try { return statSync(directory).isDirectory(); } catch { return false; }
}
