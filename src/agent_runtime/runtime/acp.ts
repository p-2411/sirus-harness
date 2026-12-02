import { spawn } from 'child_process';
import { Readable, Writable } from 'stream';
import {
  client,
  methods,
  ndJsonStream,
  RequestError,
  type ClientCapabilities,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionMode,
  type SessionUpdate,
  type Usage,
} from '@agentclientprotocol/sdk';
import { abortable, abortReason, throwIfAborted } from '../../abort';
import { imageData } from '../../images';
import { SIRUS_VERSION } from '../../version';

import { VENDOR_INFO, type ListedModel, type Vendor } from '../providers/catalog';
import { fitThinkingLevel, offeredThinkingLevels, PERMISSION_MODES, PLAN_ENTRY_STATUSES, type PermissionMode, type ThinkingLevel, type ToolCallBlock, type ToolCallOutcome, type TurnUsage } from '../types';
import type { ContextUsage } from '../usage';
import { nativeCommandFrom } from './commands';
import { AdapterLostError, detailOf, vendorError } from './errors';
import { launchFor, type Launch, type SessionParams } from './launch';
import {
  backgroundTaskFrom,
  COMPACTION_STATUSES,
  PERMISSION_CANCELLED,
  QUESTION_CANCELLED,
  QUESTION_DECLINED,
  toolCallBlockFrom,
  type BackgroundTask,
type CompactionStatus,
  type ForkOptions,
  type PromptInput,
  type PromptResult,
  type Runtime,
  type RuntimeOptions,
  type RuntimeUpdate,
  type VendorMode,
} from './runtime';

function turnUsage(usage: Usage, cost: number | null): TurnUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(typeof usage.cachedReadTokens === 'number' ? { cachedReadTokens: usage.cachedReadTokens } : {}),
    ...(typeof usage.cachedWriteTokens === 'number' ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
    ...(typeof usage.thoughtTokens === 'number' ? { thoughtTokens: usage.thoughtTokens } : {}),
    ...(cost !== null && cost >= 0 ? { costUsd: cost } : {}),
  };
}

const STDERR_TAIL_LINES = 20;
const KILL_GRACE_MS = 2_000;
const CANCEL_GRACE_MS = 30_000;

// jetbrains.air opts into claude-agent-acp asyncTask updates.
const CLIENT_CAPABILITIES: ClientCapabilities = {
  session: { compaction: {}, notices: {} },
  elicitation: { form: {} },
  _meta: { jetbrains: { air: { version: 1, capabilities: ['asyncTasks'] } } },
};

const EFFORT_OPTION_IDS: Record<Vendor, string> = { claude: 'effort', gpt: 'reasoning_effort' };

const STEERING_METHOD = '_session/steering';
const STEERING_IDLE_BEHAVIOR = { steering: { idleBehavior: 'promptRequired' } };

interface SteeringResponse {
  outcome?: string;
  reason?: string;
}

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>;

function selectOption(options: readonly SessionConfigOption[], id: string): SelectOption | null {
  const option = options.find(candidate => candidate.id === id);
  return option?.type === 'select' ? option : null;
}

function listedModelsIn(options: readonly SessionConfigOption[]): ListedModel[] {
  const option = selectOption(options, 'model');
  if (!option) return [];
  return option.options
    .flatMap(item => ('options' in item ? item.options : [item]))
    .filter(choice => choice.value !== 'default')
    .map(choice => ({ id: choice.value, description: vendorWords(choice) }));
}

function vendorWords(choice: { value: string; name: string; description?: string | null }): string {
  const description = choice.description ?? '';
  if (!namesMoreThanId(choice.name, choice.value) || description.startsWith(choice.name)) return description;
  return description ? `${choice.name} · ${description}` : choice.name;
}

function namesMoreThanId(name: string, id: string): boolean {
  const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const idWords = new Set(words(id));
  return words(name).some(word => !idWords.has(word));
}

function selectValues(option: SelectOption): string[] {
  return option.options.flatMap(item => ('options' in item ? item.options : [item]).map(choice => choice.value));
}

const SDK_MESSAGE_METHOD = '_claude/sdkMessage';

function mcpServersIn(message: unknown): { name: string; status: string }[] | null {
  const frame = message as { type?: unknown; subtype?: unknown; mcp_servers?: unknown } | null;
  if (frame?.type !== 'system' || frame.subtype !== 'init' || !Array.isArray(frame.mcp_servers)) return null;
  return frame.mcp_servers.flatMap(server => {
    const { name, status } = (server ?? {}) as { name?: unknown; status?: unknown };
    return typeof name === 'string' && typeof status === 'string' ? [{ name, status }] : [];
  });
}

function parentToolUseIdOf(value: unknown): string | null {
  const meta = (value as { _meta?: { claudeCode?: { parentToolUseId?: unknown } } } | null | undefined)?._meta;
  const id = meta?.claudeCode?.parentToolUseId;
  return typeof id === 'string' ? id : null;
}

function announcedSubagent(update: SessionUpdate): string | null {
  const announcement = update as { sessionUpdate: string; subagentSessionId?: unknown };
  return announcement.sessionUpdate === 'subagent_spawned' && typeof announcement.subagentSessionId === 'string'
    ? announcement.subagentSessionId
    : null;
}

function textOf(blocks: readonly ContentBlock[]): string {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('');
}

const TURN_CONTENT = new Set<SessionUpdate['sessionUpdate']>([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'compaction_summary_chunk',
  'compaction_update',
]);

function compactionStatus(status: string): CompactionStatus | null {
  return (COMPACTION_STATUSES as readonly string[]).includes(status) ? status as CompactionStatus : null;
}

// codex-acp uses -32602; claude-agent-acp returns an internal error naming the option.
function refusedValue(error: unknown, id: string): boolean {
  return error instanceof RequestError
    && (error.code === -32602 || detailOf(error).includes(`config option ${id}`));
}

type SessionHooks = Pick<RuntimeOptions, 'onPermission' | 'onElicitation' | 'onUpdate'>;

interface SessionState {
  id: string;
  directory: string;
  hooks: SessionHooks;
  model: string;
  modes: SessionMode[];
  currentModeId: string;
  modeUpdates: number;
  configOptions: SessionConfigOption[];
  modelEffort?: { model: string; value: string };
  effortSet?: boolean;
  context: ContextUsage | null;
  cost: number | null;
  turnTokens: number;
  turnCalls: number;
  lastCallTokens: number | null;
  toolCalls: Map<string, ToolCallBlock>;
  stopped: Map<string, ToolCallOutcome>;
  tasks: Map<string, BackgroundTask>;
  stoppingTasks: Set<string>;
  stopBackgroundOnCancel: boolean;
  summaries: Map<string, string>;
  compacted: Set<string>;
  turn: { signal: AbortSignal; error: Error | null } | null;
  inFlight: Promise<unknown>;
  closed: boolean;
  stuck: boolean;
  reopening: boolean;
}

export async function startAcpRuntime(options: RuntimeOptions, testLaunch?: Launch): Promise<Runtime> {
  throwIfAborted(options.signal);
  if (options.resume) options = { ...options, directory: options.resume.directory };
  const launch = testLaunch ?? await launchFor(options);
  throwIfAborted(options.signal);
  const vendorName = VENDOR_INFO[options.vendor].displayName;
  const child = spawn(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'pipe'], env: launch.env });

  let stderrTail: string[] = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrTail.push(...chunk.split('\n').filter(Boolean));
    stderrTail = stderrTail.slice(-STDERR_TAIL_LINES);
  });

  let dead: Error | null = null;
  const lost = (what: string): Error => new AdapterLostError(
    `${vendorName} adapter ${what}${stderrTail.length ? `: ${stderrTail.join(' | ')}` : ''}`,
  );
  child.on('error', error => { dead ??= lost(`failed to start (${error.message})`); });
  child.on('exit', (code, signal) => { dead ??= lost(`exited (${signal ?? code})`); });

  function settled(error: unknown): Error {
    if (dead) return dead;
    if (connection.signal.aborted) return (dead = lost('closed the connection'));
    if (error instanceof RequestError) return vendorError(error);
    return error instanceof Error ? error : new Error(String(error));
  }

  const sessions = new Map<string, SessionState>();
  const openingUpdates = new Map<string, SessionUpdate[]>();
  let openingSessions = 0;
  let canFork = false;
  let canSteer = false;

  function register(id: string, directory: string, hooks: SessionHooks, model: string): SessionState {
    const state: SessionState = {
      id,
      directory,
      hooks,
      model,
      modes: [],
      currentModeId: '',
      modeUpdates: 0,
      configOptions: [],
      context: null,
      cost: null,
      turnTokens: 0,
      turnCalls: 0,
      lastCallTokens: null,
      toolCalls: new Map(),
      stopped: new Map(),
      tasks: new Map(),
      stoppingTasks: new Set(),
      stopBackgroundOnCancel: false,
      summaries: new Map(),
      compacted: new Set(),
      turn: null,
      inFlight: Promise.resolve(),
      closed: false,
      stuck: false,
      reopening: false,
    };
    sessions.set(id, state);
    for (const update of openingUpdates.get(id) ?? []) receive(id, update);
    openingUpdates.delete(id);
    return state;
  }

  async function openSession<T extends { sessionId: string }>(
    request: () => Promise<T>, directory: string, hooks: SessionHooks, model: string,
  ): Promise<{ opened: T; state: SessionState }> {
    openingSessions++;
    try {
      const opened = await request();
      return { opened, state: register(opened.sessionId, directory, hooks, model) };
    } finally {
      openingSessions--;
      if (openingSessions === 0) openingUpdates.clear();
    }
  }

  async function finishReopening(state: SessionState): Promise<void> {
    // ACP SDK resolves responses before queued notification handlers run.
    await new Promise<void>(resolve => setImmediate(resolve));
    state.reopening = false;
  }

  function live(state: SessionState): void {
    if (dead) throw dead;
    if (state.closed) throw new Error(`${vendorName} runtime was disposed`);
    if (state.stuck) throw new AdapterLostError(`${vendorName} runtime did not answer a cancel`);
  }

  function compaction(state: SessionState, id: string, status: CompactionStatus): RuntimeUpdate | null {
    // claude-agent-acp emits a duplicate terminal update for the same compaction.
    if (state.compacted.has(id)) return null;
    const summary = state.summaries.get(id);
    if (status !== 'in_progress') {
      state.compacted.add(id);
      state.summaries.delete(id);
    }
    return { type: 'compaction', status, ...(summary ? { summary } : {}) };
  }

  function reduce(state: SessionState, update: SessionUpdate): RuntimeUpdate | null {
    const taskId = (update as { asyncTaskId?: string }).asyncTaskId;
    const task = backgroundTaskFrom(update, taskId ? state.tasks.get(taskId) : undefined);
    if (task) {
      state.tasks.set(task.id, task);
      return { type: 'async_task', task };
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return update.content.type === 'text' ? {
          type: 'text', text: update.content.text, ...(update.messageId ? { messageId: update.messageId } : {}),
        } : null;
      case 'agent_thought_chunk':
        return update.content.type === 'text' ? { type: 'thought', text: update.content.text } : null;
      case 'notice':
        return {
          type: 'notice',
          severity: update.severity,
          title: update.title,
          ...(update.description != null ? { description: update.description } : {}),
        };
      case 'tool_call':
      case 'tool_call_update': {
        if (update._meta?.contextCompaction) {
          const status = compactionStatus(update.status ?? 'in_progress');
          return status ? compaction(state, update.toolCallId, status) : null;
        }
        const reduced = toolCallBlockFrom(update, state.toolCalls.get(update.toolCallId));
        const outcome = state.stopped.get(reduced.id);
        const call = outcome && !reduced.outcome ? { ...reduced, outcome } : reduced;
        state.toolCalls.set(call.id, call);
        return { type: 'tool_call', call };
      }
      case 'usage_update':
        state.context = { tokens: update.used, window: update.size };
        if (typeof update.cost?.amount === 'number' && Number.isFinite(update.cost.amount)) state.cost = update.cost.amount;
        if (state.turn && update.used !== state.lastCallTokens) {
          state.turnTokens += update.used;
          state.turnCalls++;
          state.lastCallTokens = update.used;
        }
        return { type: 'context', usage: state.context };
      case 'compaction_summary_chunk':
        if (update.content.type === 'text') {
          state.summaries.set(
            update.compactionId,
            (state.summaries.get(update.compactionId) ?? '') + update.content.text,
          );
        }
        return null;
      case 'compaction_update': {
        const status = compactionStatus(update.status);
        if (!status) return null;
        if (update.summary) state.summaries.set(update.compactionId, textOf(update.summary));
        return compaction(state, update.compactionId, status);
      }
      case 'current_mode_update':
        state.currentModeId = update.currentModeId;
        state.modeUpdates++;
        return { type: 'mode', ...currentMode(state) };
      case 'config_option_update':
        state.configOptions = update.configOptions;
        return effortsUpdate(state);
      case 'available_commands_update':
        return { type: 'commands', commands: update.availableCommands.flatMap(command => nativeCommandFrom(command) ?? []) };
      case 'plan':
        return {
          type: 'plan',
          entries: update.entries.map(entry => ({
            content: entry.content,
            status: PLAN_ENTRY_STATUSES.includes(entry.status) ? entry.status : 'pending',
          })),
        };
      default:
        return null;
    }
  }

  const subagentOwners = new Map<string, SessionState>();

  function answeringSession(sessionId: string, request: unknown): SessionState | undefined {
    const own = sessions.get(sessionId) ?? subagentOwners.get(sessionId);
    if (own) return own;
    const parentCall = parentToolUseIdOf(request);
    return parentCall ? [...sessions.values()].find(state => state.toolCalls.has(parentCall)) : undefined;
  }

  function receive(sessionId: string, update: SessionUpdate): void {
    const announced = announcedSubagent(update);
    if (announced) {
      const owner = sessions.get(sessionId) ?? subagentOwners.get(sessionId);
      if (owner) subagentOwners.set(announced, owner);
      return;
    }
    const state = sessions.get(sessionId);
    if (!state) {
      if (openingSessions > 0 && (update.sessionUpdate === 'notice' || String(update.sessionUpdate).startsWith('async_task_'))) {
        const updates = openingUpdates.get(sessionId) ?? [];
        updates.push(update);
        openingUpdates.set(sessionId, updates);
      }
      return;
    }
    if (state.reopening && !String(update.sessionUpdate).startsWith('async_task_') && ![
      'notice', 'usage_update', 'current_mode_update', 'config_option_update', 'available_commands_update',
    ].includes(update.sessionUpdate)) return;
    if (!state.turn && TURN_CONTENT.has(update.sessionUpdate)) return;
    const reduced = reduce(state, update);
    if (!reduced) return;
    try {
      const rateLimit = update.sessionUpdate === 'usage_update' ? update._meta?.['_claude/rateLimit'] : undefined;
      if (rateLimit && typeof rateLimit === 'object') {
        const resetsAt = (rateLimit as { resetsAt?: unknown }).resetsAt;
        state.hooks.onUpdate({ type: 'rate_limit',
          ...(typeof resetsAt === 'number' && Number.isFinite(resetsAt) ? { resetsAt } : {}),
        });
      }
      state.hooks.onUpdate(reduced);
      if (reduced.type === 'async_task' && reduced.task.canStop && state.stopBackgroundOnCancel) {
        stopCancelledTask(state, reduced.task.id);
      }
    } catch (error) {
      if (state.turn) state.turn.error = error instanceof Error ? error : new Error(String(error));
    }
  }

  async function permission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const state = answeringSession(request.sessionId, request.toolCall);
    const signal = state?.turn?.signal;
    if (!state || !signal || signal.aborted) return PERMISSION_CANCELLED;
    const toolCall = toolCallBlockFrom(request.toolCall, state.toolCalls.get(request.toolCall.toolCallId));
    let response: RequestPermissionResponse;
    try {
      response = await state.hooks.onPermission({ toolCall, options: request.options }, signal);
    } catch (error) {
      if (signal.aborted) return PERMISSION_CANCELLED;
      throw error;
    }
    const { outcome } = response;
    const chosen = outcome.outcome === 'selected'
      ? request.options.find(option => option.optionId === outcome.optionId)
      : undefined;
    if (!chosen || chosen.kind.startsWith('reject')) {
      stopCall(state, request.toolCall.toolCallId, chosen || !signal.aborted ? 'declined' : 'cancelled');
    }
    return response;
  }

  function stopCall(state: SessionState, id: string, outcome: ToolCallOutcome): void {
    state.stopped.set(id, outcome);
    const call = state.toolCalls.get(id);
    if (!call || call.outcome) return;
    const stopped = { ...call, outcome };
    state.toolCalls.set(id, stopped);
    try {
      state.hooks.onUpdate({ type: 'tool_call', call: stopped });
    } catch (error) {
      if (state.turn) state.turn.error = error instanceof Error ? error : new Error(String(error));
    }
  }

  async function elicitation(request: CreateElicitationRequest, requestSignal: AbortSignal): Promise<CreateElicitationResponse> {
    const sessionId = 'sessionId' in request && typeof request.sessionId === 'string' ? request.sessionId : null;
    const state = sessionId ? answeringSession(sessionId, request) : undefined;
    const turnSignal = state?.turn?.signal;
    if (!state || !turnSignal) return QUESTION_CANCELLED;
    const signal = AbortSignal.any([turnSignal, requestSignal]);
    if (signal.aborted) return QUESTION_CANCELLED;
    if (!state.hooks.onElicitation) return QUESTION_DECLINED;
    try {
      return await state.hooks.onElicitation(request, signal);
    } catch (error) {
      if (signal.aborted) return QUESTION_CANCELLED;
      throw error;
    }
  }

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
  );
  // ACP SDK schema rejects AIR async_task and _claude/sdkMessage extensions.
  const readable = stream.readable.pipeThrough(new TransformStream({
    transform(message, controller) {
      if ('method' in message && message.method === methods.client.session.update && !('id' in message)) {
        const params = message.params as { sessionId?: unknown; update?: unknown } | undefined;
        if (typeof params?.sessionId === 'string' && backgroundTaskFrom(params.update)) {
          receive(params.sessionId, params.update as SessionUpdate);
          return;
        }
      }
      if ('method' in message && message.method === SDK_MESSAGE_METHOD && !('id' in message)) {
        const params = message.params as { sessionId?: unknown; message?: unknown } | undefined;
        const state = typeof params?.sessionId === 'string' ? sessions.get(params.sessionId) : undefined;
        const servers = mcpServersIn(params?.message);
        if (state && servers && !state.reopening) {
          try { state.hooks.onUpdate({ type: 'mcp_servers', servers }); } catch {}
        }
        return;
      }
      controller.enqueue(message);
    },
  }));
  const connection = client({ name: 'sirus' })
    .onRequest(methods.client.session.requestPermission, ({ params }) => permission(params))
    .onRequest(methods.client.elicitation.create, ({ params, signal }) => elicitation(params, signal))
    .onNotification(methods.client.session.update, ({ params }) => { receive(params.sessionId, params.update); })
    .connect({ ...stream, readable });
  void connection.closed.then(() => { dead ??= lost('closed the connection'); });

  let disposed = false;
  function disposeProcess(): void {
    if (disposed) return;
    disposed = true;
    dead ??= new Error(`${vendorName} runtime was disposed`);
    connection.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      force.unref();
      child.once('exit', () => clearTimeout(force));
    }
  }

  function closeSession(state: SessionState): void {
    if (state.closed) return;
    state.closed = true;
    sessions.delete(state.id);
    if (dead) return;
    void connection.agent.request(methods.agent.session.close, { sessionId: state.id }).catch(() => undefined);
  }

  // Claude Code only detects slash commands in the last text block.
  function promptBlocks(input: PromptInput): ContentBlock[] {
    return [
      ...(input.context ? [{ type: 'text' as const, text: input.context }] : []),
      ...input.images.map(image => ({ type: 'image' as const, data: imageData(image), mimeType: image.mediaType })),
      { type: 'text', text: input.text },
    ];
  }

  async function prompt(state: SessionState, input: PromptInput, signal: AbortSignal): Promise<PromptResult> {
    if (state.turn) throw new Error(`The ${vendorName} runtime is already running a prompt`);
    await state.inFlight.catch(() => undefined);
    live(state);
    throwIfAborted(signal);
    const current = { signal, error: null as Error | null };
    state.turn = current;
    state.stopBackgroundOnCancel = false;
    state.turnTokens = 0;
    state.turnCalls = 0;
    state.lastCallTokens = null;
    let answered = false;
    let giveUp: () => void = () => undefined;
    const unanswered = new Promise<void>(resolve => { giveUp = resolve; });
    const cancel = () => {
      state.stopBackgroundOnCancel = true;
      for (const task of state.tasks.values()) if (task.canStop) stopCancelledTask(state, task.id);
      void connection.agent.notify(methods.agent.session.cancel, { sessionId: state.id }).catch(() => undefined);
      const timer = setTimeout(() => {
        if (answered) return;
        state.stuck = true;
        giveUp();
      }, CANCEL_GRACE_MS);
      timer.unref?.();
    };
    signal.addEventListener('abort', cancel, { once: true });
    const request = connection.agent.request(methods.agent.session.prompt, {
      sessionId: state.id,
      prompt: promptBlocks(input),
    });
    state.inFlight = Promise.race([
      request.then(() => undefined, () => undefined).finally(() => { answered = true; }),
      unanswered,
    ]);
    try {
      const costBefore = state.cost ?? 0;
      const response = await abortable(request, signal);
      if (response.stopReason === 'cancelled' && signal.aborted) throw abortReason(signal);
      // ACP SDK resolves responses before queued usage/cost notifications run.
      await new Promise<void>(resolve => setImmediate(resolve));
      const usage = usageOfTurn(state, response.usage, state.cost === null ? null : state.cost - costBefore);
      if (usage) state.hooks.onUpdate({ type: 'usage', usage });
      if (current.error) throw current.error;
      return { stopReason: response.stopReason };
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      throw settled(error);
    } finally {
      signal.removeEventListener('abort', cancel);
      state.turn = null;
      state.toolCalls.clear();
    }
  }

  function usageOfTurn(state: SessionState, reported: Usage | null | undefined, cost: number | null): TurnUsage | null {
    const usage = launch.turnTokens === 'usage_updates' && (state.turnCalls > 1 || !reported)
      ? { totalTokens: state.turnTokens, ...(cost !== null && cost > 0 ? { costUsd: cost } : {}) }
      : reported ? turnUsage(reported, cost) : null;
    return usage && (usage.totalTokens > 0 || (usage.costUsd ?? 0) > 0) ? usage : null;
  }

  async function stopTask(state: SessionState, id: string): Promise<void> {
    live(state);
    if (!state.tasks.get(id)?.canStop || state.stoppingTasks.has(id)) return;
    state.stoppingTasks.add(id);
    try {
      await connection.agent.request('_session/async_task/stop', { sessionId: state.id, asyncTaskId: id });
    } catch (error) {
      throw settled(error);
    } finally {
      state.stoppingTasks.delete(id);
    }
  }

  function stopCancelledTask(state: SessionState, id: string): void {
    void stopTask(state, id).catch(() => {
      state.hooks.onUpdate({ type: 'notice', severity: 'warning', title: 'Background task could not be stopped',
        description: `${id} may still be running.` });
    });
  }

  function currentMode(state: SessionState): VendorMode {
    const listed = state.modes.find(candidate => candidate.id === state.currentModeId);
    const permissionMode = PERMISSION_MODES.find(candidate => launch.modes[candidate] === state.currentModeId);
    return { modeId: state.currentModeId, name: listed?.name ?? state.currentModeId, permissionMode: permissionMode ?? null };
  }

  async function setPermissionMode(state: SessionState, mode: PermissionMode): Promise<VendorMode> {
    live(state);
    const modeId = launch.modes[mode];
    if (state.modes.some(candidate => candidate.id === modeId)) {
      const seen = state.modeUpdates;
      try {
        await connection.agent.request(methods.agent.session.setMode, { sessionId: state.id, modeId });
      } catch (error) {
        throw settled(error);
      }
      if (state.modeUpdates === seen) state.currentModeId = modeId;
    }
    return currentMode(state);
  }

  async function setOption(state: SessionState, id: string, value: string): Promise<boolean> {
    const option = selectOption(state.configOptions, id);
    if (!option) return false;
    if (option.currentValue === value) return true;
    try {
      const response = await connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId: state.id,
        configId: id,
        value,
      });
      state.configOptions = response.configOptions;
      return true;
    } catch (error) {
      if (refusedValue(error, id)) return false;
      throw settled(error);
    }
  }

  async function setModel(state: SessionState, next: string): Promise<boolean> {
    live(state);
    if (!(await setOption(state, 'model', next))) return false;
    state.model = next;
    reportEfforts(state);
    return true;
  }

  function reportEfforts(state: SessionState): void {
    const update = effortsUpdate(state);
    if (update) state.hooks.onUpdate(update);
  }

  function effortsUpdate(state: SessionState): RuntimeUpdate | null {
    noteModelEffort(state);
    if (!selectOption(state.configOptions, 'model')) return null;
    const option = selectOption(state.configOptions, EFFORT_OPTION_IDS[options.vendor]);
    const efforts = option ? selectValues(option) : [];
    const modelDefault = modelEffortOf(state);
    const known = offeredThinkingLevels(efforts)?.find(level => level === modelDefault);
    return { type: 'efforts', efforts, ...(known ? { default: known } : {}) };
  }

  function noteModelEffort(state: SessionState): void {
    const option = selectOption(state.configOptions, EFFORT_OPTION_IDS[options.vendor]);
    if (option && !state.effortSet) state.modelEffort = { model: state.model, value: option.currentValue };
  }

  function modelEffortOf(state: SessionState): string | undefined {
    return state.modelEffort?.model === state.model ? state.modelEffort.value : undefined;
  }

  async function setThinkingLevel(state: SessionState, level: ThinkingLevel | undefined): Promise<void> {
    live(state);
    const option = selectOption(state.configOptions, EFFORT_OPTION_IDS[options.vendor]);
    if (!option) return;
    if (!level) {
      const modelDefault = modelEffortOf(state);
      if (state.effortSet && modelDefault && await setOption(state, option.id, modelDefault)) state.effortSet = false;
      return;
    }
    const value = fitThinkingLevel(level, offeredThinkingLevels(selectValues(option)) ?? []);
    if (value && await setOption(state, option.id, value)) state.effortSet = true;
  }

  async function configure(state: SessionState, mode: PermissionMode, model: string, level: ThinkingLevel | undefined): Promise<void> {
    await setPermissionMode(state, mode);
    const modelOption = selectOption(state.configOptions, 'model');
    if (modelOption && !(await setModel(state, model))) {
      throw new Error(
        `${vendorName} does not offer the model ${model}; it offers ${selectValues(modelOption).join(', ')}`,
      );
    }
    noteModelEffort(state);
    await setThinkingLevel(state, level);
  }

  async function steer(state: SessionState, text: string): Promise<void> {
    live(state);
    if (!canSteer) throw new Error(`The ${vendorName} adapter cannot take a message mid-turn`);
    if (!state.turn) throw new Error(`The ${vendorName} runtime is not running a prompt`);
    let response: SteeringResponse;
    try {
      response = await connection.agent.request<SteeringResponse>(STEERING_METHOD, {
        sessionId: state.id,
        prompt: [{ type: 'text', text }],
        _meta: STEERING_IDLE_BEHAVIOR,
      });
    } catch (error) {
      throw settled(error);
    }
    if (response.outcome !== 'injected') {
      const reason = response.reason ? `: ${response.reason}` : '';
      throw new Error(
        `The ${vendorName} runtime did not take the message (${response.outcome ?? 'no outcome'}${reason})`,
      );
    }
  }

  async function fork(parent: SessionState, forked: ForkOptions): Promise<Runtime> {
    live(parent);
    throwIfAborted(forked.setupSignal);
    if (!canFork) throw new Error(`The ${vendorName} adapter cannot fork a session`);
    const opening = openFork();
    void opening.then(runtime => {
      if (forked.setupSignal?.aborted) runtime.dispose();
    }).catch(() => undefined);
    return abortable(opening, forked.setupSignal);

    async function openFork(): Promise<Runtime> {
      const params: SessionParams = launch.session({
        directory: forked.directory,
        systemPrompt: forked.systemPrompt,
        mcpServer: forked.mcpServer,
        tools: forked.tools,
      });
      const extras = {
        mcpServers: params.mcpServers,
        ...(params.meta ? { _meta: params.meta } : {}),
        ...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
      };
      let created;
      let state: SessionState;
      try {
        ({ opened: created, state } = await openSession(() => connection.agent.request(methods.agent.session.fork, {
          sessionId: parent.id,
          // claude-agent-acp locates the parent transcript under parent.directory.
          cwd: options.vendor === 'claude' ? parent.directory : forked.directory,
          ...extras,
        }), forked.directory, forked, parent.model));
      } catch (error) {
        throw settled(error);
      }
      try {
        throwIfAborted(forked.setupSignal);
        state.reopening = launch.forkNeedsResume;
        const opened = launch.forkNeedsResume
          ? await connection.agent.request(methods.agent.session.resume, {
            sessionId: created.sessionId,
            cwd: forked.directory,
            ...extras,
          })
          : created;
        if (state.reopening) await finishReopening(state);
        state.modes = opened.modes?.availableModes ?? [];
        state.currentModeId = opened.modes?.currentModeId ?? '';
        state.configOptions = opened.configOptions ?? [];
        await configure(state, forked.readOnly ? 'ask' : forked.permissionMode, forked.model, forked.thinkingLevel);
        throwIfAborted(forked.setupSignal);
      } catch (error) {
        const failure = settled(error);
        closeSession(state);
        throw failure;
      }
      return runtimeFor(state, () => closeSession(state));
    }
  }

  function runtimeFor(state: SessionState, dispose: () => void): Runtime {
    return {
      vendor: options.vendor,
      sessionId: state.id,
      get model() { return state.model; },
      get mode() { return currentMode(state); },
      get context() { return state.context; },
      get lost() { return dead !== null || state.closed || state.stuck; },
      prompt: (input, signal) => prompt(state, input, signal),
      setPermissionMode: mode => setPermissionMode(state, mode),
      setModel: next => setModel(state, next),
      setThinkingLevel: level => setThinkingLevel(state, level),
      fork: forked => fork(state, forked),
      steer: text => steer(state, text),
      dispose,
    };
  }

  const cancelStartup = () => disposeProcess();
  options.signal?.addEventListener('abort', cancelStartup, { once: true });
  try {
    if (options.signal?.aborted) cancelStartup();
    throwIfAborted(options.signal);
    const initialized = await connection.agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientInfo: { name: 'sirus', version: SIRUS_VERSION },
      clientCapabilities: CLIENT_CAPABILITIES,
    });
    canFork = initialized.agentCapabilities?.sessionCapabilities?.fork != null;
    const meta = initialized._meta as { steering?: { supported?: boolean } } | null | undefined;
    canSteer = meta?.steering?.supported === true;
    if (launch.authenticate) {
      await connection.agent.request(methods.agent.authenticate, { methodId: launch.authenticate.methodId });
    }

    const params = launch.session({
      directory: options.directory,
      systemPrompt: options.systemPrompt,
      mcpServer: options.mcpServer,
      tools: options.tools,
    });
    const openingParams = {
      cwd: options.directory,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
      ...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
    };
    let session;
    let state: SessionState;
    if (options.resume) {
      const capabilities = initialized.agentCapabilities;
      const method = capabilities?.sessionCapabilities?.resume != null
        ? methods.agent.session.resume
        : capabilities?.loadSession ? methods.agent.session.load : null;
      if (!method) throw new Error(`The ${vendorName} adapter cannot reopen a session`);
      state = register(options.resume.sessionId, options.directory, options, options.model);
      state.reopening = true;
      session = await connection.agent.request(method, { sessionId: state.id, ...openingParams });
      await finishReopening(state);
    } else {
      ({ opened: session, state } = await openSession(
        () => connection.agent.request(methods.agent.session.new, openingParams),
        options.directory, options, options.model,
      ));
    }
    state.modes = session.modes?.availableModes ?? [];
    state.currentModeId = session.modes?.currentModeId ?? '';
    state.configOptions = session.configOptions ?? [];
    const models = listedModelsIn(state.configOptions);
    if (selectOption(state.configOptions, 'model')) options.onUpdate({ type: 'models', models });
    if (!options.discoverModelsOnly) await configure(state, launch.mode, options.model, options.thinkingLevel);
    return runtimeFor(state, disposeProcess);
  } catch (error) {
    const failure = options.signal?.aborted ? abortReason(options.signal) : settled(error);
    disposeProcess();
    throw failure;
  } finally {
    options.signal?.removeEventListener('abort', cancelStartup);
  }
}
