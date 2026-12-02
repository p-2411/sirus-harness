import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  PermissionOption,
  RequestPermissionResponse,
  StopReason,
  ToolCall,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import { abortable, abortReason, throwIfAborted, TurnCancelledError } from '../../abort';
import { unavailableModelMessage, vendorOf, type ListedModel, type Vendor } from '../providers/catalog';
import {
  TOOL_KINDS,
  type TurnUsage,
  type ImageBlock,
  type NoticeBlock,
  type PermissionMode,
  type PlanEntry,
  type ThinkingLevel,
  type ToolCallBlock,
  type ToolCallContent,
  type ToolCallLocation,
  type ToolKind,
} from '../types';
import type { ContextUsage } from '../usage';
import { startAcpRuntime } from './acp';
import type { NativeCommand } from './commands';
import { UnavailableModelError } from './errors';

export const COMPACTION_STATUSES = ['in_progress', 'completed', 'failed', 'cancelled'] as const;

export type CompactionStatus = typeof COMPACTION_STATUSES[number];

export interface RuntimeOptions {
  signal?: AbortSignal;
  vendor: Vendor;
  model: string;
  thinkingLevel?: ThinkingLevel;
  directory: string;
  resume?: { sessionId: string; directory: string };
  systemPrompt: string;
  env: NodeJS.ProcessEnv;
  mcpServer: { name: string; url: string; headers: { name: string; value: string }[] } | null;
  bare?: boolean;
  discoverModelsOnly?: boolean;
  tools?: readonly string[];
  readOnly?: boolean;
  permissionMode: PermissionMode;
  onPermission: (request: PermissionRequest, signal: AbortSignal) => Promise<RequestPermissionResponse>;
  onElicitation?: (request: CreateElicitationRequest, signal: AbortSignal) => Promise<CreateElicitationResponse>;
  onUpdate: (update: RuntimeUpdate) => void;
}

export interface PermissionRequest {
  toolCall: ToolCallBlock;
  options: PermissionOption[];
}

export const PERMISSION_CANCELLED: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
export const QUESTION_CANCELLED: CreateElicitationResponse = { action: 'cancel' };
export const QUESTION_DECLINED: CreateElicitationResponse = { action: 'decline' };

export interface BackgroundTask {
  id: string;
  name: string;
  description?: string;
  state: 'running' | 'paused' | 'completed' | 'failed' | 'stopped';
  canStop: boolean;
  toolCallId?: string;
  summary?: string;
  outputFilePath?: string;
}

export function backgroundTaskFrom(update: unknown, previous?: BackgroundTask): BackgroundTask | null {
  if (!update || typeof update !== 'object') return null;
  const value = update as Record<string, unknown>;
  if (!['async_task_spawned', 'async_task_progress', 'async_task_state_update'].includes(String(value.sessionUpdate))
    || typeof value.asyncTaskId !== 'string') return null;
  const task: BackgroundTask = previous ? { ...previous } : {
    id: value.asyncTaskId, name: 'Background task', state: 'running', canStop: false,
  };
  for (const field of ['name', 'description', 'toolCallId', 'summary', 'outputFilePath'] as const) {
    if (typeof value[field] === 'string') task[field] = value[field];
  }
  if (typeof value.canStop === 'boolean') task.canStop = value.canStop;
  if (['running', 'paused', 'completed', 'failed', 'stopped'].includes(String(value.state))) {
    task.state = value.state as BackgroundTask['state'];
  }
  if (task.state !== 'running' && task.state !== 'paused') task.canStop = false;
  return task;
}

export type RuntimeUpdate =
  | { type: 'async_task'; task: BackgroundTask }
  | { type: 'rate_limit'; resetsAt?: number }
  | { type: 'text'; text: string; messageId?: string }
  | { type: 'thought'; text: string }
  | NoticeBlock
  | { type: 'tool_call'; call: ToolCallBlock }
  | { type: 'context'; usage: ContextUsage }
  | { type: 'usage'; usage: TurnUsage }
  | { type: 'compaction'; status: 'in_progress' | 'completed' | 'failed' | 'cancelled'; summary?: string }
  | ({ type: 'mode' } & VendorMode)
  | { type: 'commands'; commands: NativeCommand[] }
  | { type: 'models'; models: ListedModel[] }
  | { type: 'efforts'; efforts: string[]; default?: ThinkingLevel }
  | { type: 'mcp_servers'; servers: McpServerState[] }
  | { type: 'plan'; entries: PlanEntry[] };

export interface VendorMode {
  modeId: string;
  name: string;
  permissionMode: PermissionMode | null;
}

export interface McpServerState {
  name: string;
  status: string;
}

export interface PromptInput {
  text: string;
  images: readonly ImageBlock[];
  context?: string;
}

export interface PromptResult {
  stopReason: StopReason;
}

export type ForkOptions = Pick<RuntimeOptions,
  'directory' | 'model' | 'thinkingLevel' | 'systemPrompt' | 'permissionMode' | 'mcpServer' | 'onPermission'
  | 'onElicitation' | 'onUpdate' | 'tools' | 'readOnly'> & {
  setupSignal?: AbortSignal;
};

export interface Runtime {
  readonly vendor: Vendor;
  readonly sessionId: string;
  readonly model: string;
  readonly mode: VendorMode;
  readonly context: ContextUsage | null;
  readonly lost: boolean;
  prompt(input: PromptInput, signal: AbortSignal): Promise<PromptResult>;
  setPermissionMode(mode: PermissionMode): Promise<VendorMode>;
  setModel(model: string): Promise<boolean>;
  setThinkingLevel(level: ThinkingLevel | undefined): Promise<void>;
  fork(options: ForkOptions): Promise<Runtime>;
  steer(text: string): Promise<void>;
  dispose(): void;
}

export const boundRuntimes: Record<string, (options: RuntimeOptions) => Runtime | Promise<Runtime>> = {};

const live = new Set<Runtime>();
const starting = new Set<AbortController>();
const opening: Vendor[] = [];

process.once('exit', () => disposeAllRuntimes());

export function trackRuntime(runtime: Runtime): Runtime {
  live.add(runtime);
  const dispose = runtime.dispose.bind(runtime);
  runtime.dispose = () => {
    live.delete(runtime);
    dispose();
  };
  return runtime;
}

export function disposeAllRuntimes(): void {
  for (const controller of starting) controller.abort(new TurnCancelledError('Runtimes stopped'));
  for (const runtime of [...live]) runtime.dispose();
  live.clear();
}

export function openingOn<T>(vendor: Vendor, work: Promise<T>): Promise<T> {
  opening.push(vendor);
  return work.finally(() => { opening.splice(opening.indexOf(vendor), 1); });
}

export function runsVendor(vendor: Vendor): boolean {
  return opening.includes(vendor) || [...live].some(runtime => runtime.vendor === vendor);
}

export async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  throwIfAborted(options.signal);
  const bound = boundRuntimes[options.model];
  if (!bound && !options.discoverModelsOnly && !vendorOf(options.model)) {
    throw new UnavailableModelError(unavailableModelMessage(options.model));
  }
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  options = { ...options, signal };
  starting.add(controller);
  const started = openingOn(options.vendor, Promise.resolve().then(async () => {
    throwIfAborted(signal);
    const runtime = bound ? await bound(options) : await startAcpRuntime(options);
    if (signal.aborted) {
      runtime.dispose();
      throw abortReason(signal);
    }
    return trackRuntime(runtime);
  }).finally(() => starting.delete(controller)));
  return abortable(started, signal);
}

function toolKind(kind: unknown): ToolKind {
  return (TOOL_KINDS as readonly unknown[]).includes(kind) ? kind as ToolKind : 'other';
}

// codex-acp sends whole-file diffs with _meta.kind and no line number.
function diffLine(
  item: { path: string; oldText?: string | null; _meta?: { [key: string]: unknown } | null },
  location: { path: string; line?: number | null } | undefined,
): number | undefined {
  if (location?.path === item.path && typeof location.line === 'number') return location.line;
  return item.oldText == null || typeof item._meta?.kind === 'string' ? 1 : undefined;
}

function toolContent(
  content: ToolCall['content'] | ToolCallUpdate['content'],
  locations: ToolCall['locations'] | ToolCallUpdate['locations'],
): ToolCallContent[] | undefined {
  if (!content) return undefined;
  const blocks: ToolCallContent[] = [];
  let diffs = 0;
  for (const item of content) {
    if (item.type === 'diff') {
      const line = diffLine(item, locations?.[diffs++]);
      blocks.push({
        type: 'diff', path: item.path, oldText: item.oldText ?? null, newText: item.newText,
        ...(line !== undefined ? { line } : {}),
      });
    } else if (item.type === 'content' && item.content.type === 'text') {
      blocks.push({ type: 'text', text: item.content.text });
    }
  }
  return blocks;
}

function toolLocations(locations: ToolCall['locations'] | ToolCallUpdate['locations']): ToolCallLocation[] | undefined {
  if (!locations) return undefined;
  return locations.map(location => ({
    path: location.path,
    ...(typeof location.line === 'number' ? { line: location.line } : {}),
  }));
}

export function toolCallBlockFrom(call: ToolCall | ToolCallUpdate, existing?: ToolCallBlock): ToolCallBlock {
  const base: ToolCallBlock = existing ?? {
    type: 'tool_call',
    id: call.toolCallId,
    title: '',
    kind: 'other',
    status: 'pending',
    locations: [],
    content: [],
  };
  const content = toolContent(call.content, call.locations ?? base.locations);
  const locations = toolLocations(call.locations);
  return {
    ...base,
    ...(typeof call.title === 'string' && call.title ? { title: call.title } : {}),
    ...(call.kind ? { kind: toolKind(call.kind) } : {}),
    ...(call.status ? { status: call.status } : {}),
    ...(locations ? { locations } : {}),
    ...(content ? { content } : {}),
    ...(call.rawInput !== undefined ? { input: call.rawInput } : {}),
    ...(call.rawOutput !== undefined ? { output: call.rawOutput } : {}),
  };
}
