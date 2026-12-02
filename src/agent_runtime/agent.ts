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

const STOP_NOTICES: Record<Exclude<StopReason, 'end_turn' | 'refusal'>, string> = {
  max_tokens: 'The reply reached the model’s output limit and was cut off.',
  max_turn_requests: 'The turn reached its limit of model requests and stopped.',
  cancelled: 'The vendor stopped the turn before it finished.',
};

export interface Participant {
  name: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  nativeSession?: NativeSession;
}

export interface RuntimeHost {
  readonly sessionId: string;
  readonly directory: string;
  systemPrompt(agent: SessionAgent): string;
  mcpServer(agent: SessionAgent): Promise<RuntimeOptions['mcpServer']>;
  permissionMode(): PermissionMode;
  requestPermission(agent: SessionAgent, request: PermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
  requestAnswers(agent: SessionAgent, request: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse>;
  notice(agent: SessionAgent, notice: NoticeBlock): void;
  toolsSettled?(agent: SessionAgent): void;
  turnEnded?(agent: SessionAgent): void;
  subagentModel(): string | null;
  forWorker(id: string, directory: string): RuntimeHost;
  workerFinished(run: SubagentRun): void;
}

export interface AgentOptions extends Omit<Participant, 'model'> {
  model: string | null;
  begun?: () => boolean;
  runtimeId: string;
  host: RuntimeHost;
  subagentId?: string;
  definition?: AgentDefinition;
}

export type TurnOutcome = 'answered' | 'failed' | 'cancelled';

export interface TurnInput {
  text: string;
  images?: readonly ImageBlock[];
}

export interface AsideOutput {
  text: string;
  mcpServers: McpServerState[] | null;
}

export interface RespondOptions {
  entry: Message;
  carried?: readonly Message[];
  onUpdate?: () => void;
  signal?: AbortSignal;
}

export class SessionAgent {
  readonly name: string;
  private chosenModel: string | null;
  private readonly begun: () => boolean;
  readonly runtimeId: string;
  readonly subagentId: string | null;
  readonly transcript = new Transcript();
  context: ContextUsage | null = null;
  mcpServers: McpServerState[] | null = null;
  modeNotice: string | null = null;
  private readonly host: RuntimeHost;
  private readonly definition?: AgentDefinition;
  private readonly pendingNames = new Set<string>();
  private level?: ThinkingLevel;
  private runtime: Runtime | null = null;
  private opening: { controller: AbortController; promise: Promise<Runtime>; model: string; source: string } | null = null;
  private seededRuntime = false;
  private savedSession?: NativeSession;
  private source: Source | null = null;
  private turn: AbortController | null = null;
  private cancels = 0;
  private ended: { count: number; outcome: TurnOutcome } = { count: 0, outcome: 'answered' };
  private heardAt = 0;
  private asking = 0;
  private limitResetsAt: number | undefined;
  private record: ((update: RuntimeUpdate) => void) | null = null;
  private entry: Message | null = null;
  private readonly subagents = new Map<string, SubagentRun>();
  private readonly backgroundTasks = new Map<string, BackgroundTask>();
  private readonly settingUp = new Set<Promise<SubagentRun>>();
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

  get model(): string {
    const held = this.chosenModel;
    const kept = held !== null && (this.begun() || !signInRefusal(held)) ? held : startingModelOf();
    return listedSpelling(kept);
  }

  get followsStartingModel(): boolean {
    return this.chosenModel === null;
  }

  holdModel(): void {
    const model = this.model;
    if (model) this.chosenModel = model;
  }

  followStartingModel(): void {
    this.chosenModel = null;
  }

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

  get thinkingLevel(): ThinkingLevel | undefined {
    return this.level;
  }

  set thinkingLevel(level: ThinkingLevel | undefined) {
    this.level = level;
    this.fitThinkingLevel();
    const runtime = this.runtime;
    void runtime?.setThinkingLevel(this.level).catch(() => {
      if (this.runtime === runtime) this.releaseRuntime();
    });
  }

  get modelThinkingDefault(): string | undefined {
    return modelFacts(this.model).defaultEffort;
  }

  get offeredThinkingLevels(): ThinkingLevel[] | null {
    return offeredThinkingLevels(modelFacts(this.model).efforts);
  }

  private fitThinkingLevel(): void {
    const offered = this.offeredThinkingLevels;
    if (!this.level || !offered || offered.length === 0) return;
    const fitted = fitThinkingLevel(this.level, offered);
    if (fitted && fitted !== this.level) this.level = fitted;
  }

  get credential(): Source | null {
    return this.source ?? this.candidateSources()[0] ?? null;
  }

  get busy(): boolean {
    return this.turn !== null;
  }

  get turnsEnded(): { count: number; outcome: TurnOutcome } {
    return this.ended;
  }

  get activeReply(): Message | null {
    return this.entry;
  }

  get turnStartedAt(): number | null {
    return this.entry?.startedAt ?? null;
  }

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

  toCarriedParticipant(): Participant {
    const participant = this.toParticipant();
    return this.chosenModel === null ? participant : { ...participant, model: listedSpelling(this.chosenModel) };
  }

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
            failure.message = maskKeys(failure.message, [source, ...this.candidateSources()]);
            this.releaseRuntime();
            failOpenToolCalls(options.entry.content);
            if (failure.kind === 'crash' && !retried) {
              retried = true;
              retry = true;
              this.record?.({ type: 'notice', severity: 'info', title: `${VENDOR_INFO[this.vendor].displayName} adapter stopped; retrying once.` });
            }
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

  async steer(text: string): Promise<void> {
    while (this.turn && !this.runtime) await new Promise(resolve => setTimeout(resolve, 10));
    if (!this.runtime || !this.turn) throw new Error(`@${this.name} is not running a turn`);
    await this.runtime.steer(text);
  }

  async forkFrom(owner: SessionAgent, signal?: AbortSignal): Promise<boolean> {
    throwIfAborted(signal);
    const source = owner.runtime;
    if (!source || this.runtime || this.vendor !== owner.vendor) return false;
    // Codex config is per-process, so a different tool policy cannot fork.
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

  async runAside(text: string, signal: AbortSignal): Promise<AsideOutput> {
    const command = /^\/(\S+)$/.exec(text.trim());
    if (!command || !isReportingCommand(this.vendor, command[1]!, '')) {
      throw new Error('Only reporting commands without arguments can run outside a turn.');
    }
    text = text.trim();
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

  private fitContext(usage: ContextUsage | null): ContextUsage | null {
    return usage && { tokens: usage.tokens, window: Math.max(usage.window, modelFacts(this.model).window ?? 0) };
  }

  get cancelCount(): number {
    return this.cancels;
  }

  cancel(reason: Error = new TurnCancelledError()): boolean {
    this.cancels++;
    if (!this.turn) return false;
    this.turn.abort(reason);
    return true;
  }

  resetRuntime(): void {
    this.savedSession = undefined;
    this.releaseRuntime();
  }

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

  setModel(model: string): void {
    model = listedSpelling(model);
    if (this.model === model) {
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
      else if (applied && this.runtime === runtime && this.level) void runtime.setThinkingLevel(this.level).catch(() => undefined);
    }).catch(() => {
      if (this.runtime === runtime && this.model === model) { this.resetRuntime(); warn(); }
    });
  }

  setPermissionMode(mode: PermissionMode): void {
    const runtime = this.runtime;
    if (!runtime) return;
    if (this.vendor === 'gpt' && readOnlyTools(this.definition?.tools)) mode = 'ask';
    void runtime.setPermissionMode(mode)
      .then(settled => this.noteMode(mode, settled, false))
      .catch(() => { if (!runtime.lost) this.noteMode(mode, runtime.mode, false); });
  }

  private get vendor(): Vendor {
    return vendorOf(this.model) ?? 'gpt';
  }

  private get provider() {
    return vendorOf(this.model) ? providerFor(this.vendor) : null;
  }

  private candidateSources(): (Source | null)[] {
    const provider = this.provider;
    if (!provider) return this.model ? [null] : [];
    const sources = provider.sources.list();
    const currentId = this.source?.id ?? this.savedSession?.sourceId;
    if (!currentId) return sources;
    return [...sources.filter(source => source.id === currentId), ...sources.filter(source => source.id !== currentId)];
  }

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
    if (update.type === 'commands') {
      const vendor = vendorOf(this.model);
      if (vendor && !this.subagentId) rememberNativeCommands(vendor, this.host.directory, update.commands);
      return;
    }
    if (update.type === 'models') {
      const vendor = vendorOf(this.model);
      if (vendor) rememberListedModels(vendor, update.models);
      return;
    }
    if (update.type === 'efforts') {
      rememberModelFacts(this.model, { efforts: update.efforts, ...(update.default ? { defaultEffort: update.default } : {}) });
      this.fitThinkingLevel();
      return;
    }
    if (update.type === 'mcp_servers') {
      this.mcpServers = update.servers;
      return;
    }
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

  private async waitOnUser<T>(ask: () => Promise<T>): Promise<T> {
    this.asking++;
    try {
      return await ask();
    } finally {
      this.asking--;
      this.heardAt = Date.now();
    }
  }

  private seeded(text: string, carried: readonly Message[]): { text: string; context?: string } {
    const earlier = this.transcript.entries().filter(entry => !carried.includes(entry));
    const history = transcriptText(earlier);
    if (!history) return { text };
    const seed = ['Earlier conversation, for context:', history].join('\n');
    return text.startsWith('/') ? { text, context: seed } : { text: [seed, '', text].join('\n') };
  }

  private recorder(entry: Message, onUpdate?: () => void): (update: RuntimeUpdate) => void {
    let heardAt = Date.now();
    let messageId: string | undefined;
    const append = (block: MessageBlock) => {
      endThought(entry.content);
      entry.content.push(block);
    };
    return update => {
      switch (update.type) {
        case 'text': {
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
          entry.usage = addTurnUsage(entry.usage, update.usage);
          break;
        case 'context':
          break;
        case 'mode':
          this.noteMode(this.host.permissionMode(), update, true);
          break;
      }
      heardAt = Date.now();
      onUpdate?.();
    };
  }

  private noteMode(requested: PermissionMode, settled: VendorMode, byVendor: boolean): void {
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

  get spawningSubagents(): number {
    return this.settingUp.size;
  }

  async spawnsSettled(): Promise<void> {
    while (this.settingUp.size > 0) await Promise.allSettled([...this.settingUp]);
  }

  private systemPrompt(): string {
    return [this.host.systemPrompt(this), this.definition?.prompt].filter(Boolean).join('\n\n');
  }

  adoptSubagent(run: SubagentRun): void {
    this.subagents.set(run.id, run);
  }

  listSubagents(): SubagentRun[] {
    return [...this.subagents.values()];
  }

  describeSubagents(): Record<string, unknown>[] {
    return describeSubagents(this.listSubagents());
  }

  // Codex omits vendorCallId on SpawnAgent requests, so claim the oldest open row before awaiting.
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

  subagentHost(): SubagentHost {
    return {
      spawn: async (prompt, options, call, signal) => {
        const deadline = Date.now() + TOOL_WAIT_LIMIT_MS;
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

  workerFinished(run: SubagentRun): void {
    this.host.workerFinished(run);
  }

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
    const run = resolveSubagent(this.listSubagents(), id, this.name);
    if (run) return run;
    const known = this.listSubagents().map(workerName);
    throw new Error(known.length > 0
      ? `Unknown subagent "${id}". Known subagents: ${known.join(', ')}`
      : `Unknown subagent "${id}". No subagent has been spawned yet.`);
  }
}

function endThought(content: MessageBlock[]): void {
  const last = content[content.length - 1];
  if (last?.type === 'thought' && last.endedAt === undefined) last.endedAt = Date.now();
}

function isDirectory(directory: string): boolean {
  try { return statSync(directory).isDirectory(); } catch { return false; }
}
