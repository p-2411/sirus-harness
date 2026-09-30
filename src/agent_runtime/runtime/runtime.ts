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

// A runtime is one agent process plus one ACP session inside it: the vendor's
// own harness running the vendor's own tools, reached through the protocol.
// Everything above this file is written once against these shapes; a vendor
// is a launch spec (`./launch`) and the ACP client (`./acp`) is the only code
// that speaks the wire protocol.

// Where a compaction the runtime reports stands.
export const COMPACTION_STATUSES = ['in_progress', 'completed', 'failed', 'cancelled'] as const;

export type CompactionStatus = typeof COMPACTION_STATUSES[number];

export interface RuntimeOptions {
  // Cancels startup only; the prompt has its own signal once the runtime is ready.
  signal?: AbortSignal;
  vendor: Vendor;
  model: string;
  // Unset leaves the model at its own default depth.
  thinkingLevel?: ThinkingLevel;
  // Where the session runs; relative paths in tool calls resolve here.
  directory: string;
  // Reopen the vendor's conversation in the directory it was created in.
  // Failure rejects creation; the owner decides whether to seed a fresh one.
  resume?: { sessionId: string; directory: string };
  // Sirus's addendum for this participant (`sirusPrompt`), which goes beside
  // the vendor's own prompt and the project's instruction files the vendor
  // reads itself. The launch spec decides how the vendor receives it.
  systemPrompt: string;
  // The environment of the agent process: the credential and the profile
  // directory, built by `sourceEnvironment`.
  env: NodeJS.ProcessEnv;
  // The Sirus MCP server this session lists in `session/new`, with the
  // per-session token and the participant name in its headers. Null for a
  // bare runtime that gets no Sirus tools at all.
  mcpServer: { name: string; url: string; headers: { name: string; value: string }[] } | null;
  // A bare runtime answers one question and keeps nothing: no Sirus tools and
  // as few native tools as the vendor allows. Session naming uses one.
  bare?: boolean;
  // Read session metadata without selecting a model or preparing a turn.
  discoverModelsOnly?: boolean;
  tools?: readonly string[];
  readOnly?: boolean;
  permissionMode: PermissionMode;
  // Whatever the vendor escalates arrives here. A cancelled prompt must
  // answer `{ outcome: 'cancelled' }`; the signal is the prompt's.
  onPermission: (request: PermissionRequest, signal: AbortSignal) => Promise<RequestPermissionResponse>;
  // A question the agent puts to the user, as a form: Claude's
  // AskUserQuestion, Codex's request_user_input, an MCP server's form. A
  // runtime without it declines them. The signal is the prompt's.
  onElicitation?: (request: CreateElicitationRequest, signal: AbortSignal) => Promise<CreateElicitationResponse>;
  // Every `session/update` the runtime received, already reduced.
  onUpdate: (update: RuntimeUpdate) => void;
}

// What the vendor asks the user to approve. The call is the runtime's own
// block for it, the request's fields laid over what the vendor reported of
// the call before asking: the protocol's request carries a partial update, and
// an adapter that has already sent the diff, the plan or the command does not
// send it again. Nothing downstream reads the raw request.
export interface PermissionRequest {
  toolCall: ToolCallBlock;
  // The vendor's options, in its order.
  options: PermissionOption[];
}

// What the vendor is told about a request nobody will answer: a permission
// request or a question whose prompt was cancelled, and a question there is
// no one to ask.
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

// AIR task updates are extensions to ACP, shared by both adapters. Keep a
// complete task when a progress update carries only one changed field.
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
  // A chunk of the reply. Chunks of one message share its id, when the
  // vendor sends one; a new id starts a new message.
  | { type: 'text'; text: string; messageId?: string }
  | { type: 'thought'; text: string }
  | NoticeBlock
  // A new call, or an update to one already reported: merge by id.
  | { type: 'tool_call'; call: ToolCallBlock }
  | { type: 'context'; usage: ContextUsage }
  // What the turn used, once it has ended.
  | { type: 'usage'; usage: TurnUsage }
  | { type: 'compaction'; status: 'in_progress' | 'completed' | 'failed' | 'cancelled'; summary?: string }
  // The vendor changed the session's mode, on request or on its own.
  | ({ type: 'mode' } & VendorMode)
  // The slash commands the vendor's harness offers now, the whole list.
  | { type: 'commands'; commands: NativeCommand[] }
  // The models the vendor's harness offers, as its session opened.
  | { type: 'models'; models: ListedModel[] }
  // The reasoning depths the vendor's effort option offers for the model the
  // session is on now, empty when it has no such option, and the one the
  // vendor picks for that model when nobody sets one, once the session has seen it.
  | { type: 'efforts'; efforts: string[]; default?: ThinkingLevel }
  // The MCP servers the vendor's harness has for this session and how each
  // connection stands, as Claude Code reports them at the start of a turn.
  | { type: 'mcp_servers'; servers: McpServerState[] }
  // The agent's plan, the whole of it: Claude's todo list, Codex's plan.
  | { type: 'plan'; entries: PlanEntry[] };

// The mode a vendor's session is in: its id and name for it, and which of
// Sirus's three modes that is. `permissionMode` is null for one of the vendor's
// own that Sirus has no mode for, such as Claude's plan or accept-edits: the
// session is then not on the mode Sirus asked for, and is reported as such.
export interface VendorMode {
  modeId: string;
  name: string;
  permissionMode: PermissionMode | null;
}

export interface McpServerState {
  name: string;
  // The vendor's word: connected, failed, needs-auth, pending, disabled.
  status: string;
}

export interface PromptInput {
  text: string;
  images: readonly ImageBlock[];
  // Text that goes ahead of the prompt as a block of its own, so the prompt
  // stays the last text block, where Claude Code reads a slash command.
  context?: string;
}

export interface PromptResult {
  stopReason: StopReason;
}

// What a forked runtime takes from the caller rather than inheriting from
// the runtime it was forked from: it runs somewhere else, for someone else,
// with its own callbacks and its own Sirus tool entry, which both adapters
// do honour. The conversation so far is inherited, and so, in practice, is
// the system prompt: Codex's is the developer instructions the whole process
// was started with (`CODEX_CONFIG`), and Claude ignores the one a fork is
// opened with and keeps what the forked transcript was written under.
// `systemPrompt` is still what a fork would be given, so it is sent; a
// worker that needs its own instructions today has to carry them in its
// first prompt.
export type ForkOptions = Pick<RuntimeOptions,
  'directory' | 'model' | 'thinkingLevel' | 'systemPrompt' | 'permissionMode' | 'mcpServer' | 'onPermission'
  | 'onElicitation' | 'onUpdate' | 'tools' | 'readOnly'> & {
  // The caller's current setup cancellation, distinct from RuntimeOptions'
  // signal, which expires when the original runtime finishes starting.
  setupSignal?: AbortSignal;
};

export interface Runtime {
  readonly vendor: Vendor;
  // The vendor's persisted session/thread id, including for owner forks.
  readonly sessionId: string;
  readonly model: string;
  // The mode the vendor's session is in now.
  readonly mode: VendorMode;
  // The latest usage update, or null before the first.
  readonly context: ContextUsage | null;
  // True once this runtime can take no more prompts: its process ended, it
  // was disposed, or it never answered a cancel. Its owner rebuilds it.
  readonly lost: boolean;
  // Runs one turn: `session/prompt`, resolved when the vendor ends it. Aborting
  // the signal sends `session/cancel` and rejects with the abort reason. Any
  // other rejection means the runtime is lost and must be rebuilt.
  prompt(input: PromptInput, signal: AbortSignal): Promise<PromptResult>;
  // `session/set_mode` to the vendor mode the launch spec maps Sirus's mode to.
  // Resolves to the mode the vendor settled on, which may differ: Claude drops
  // to accept-edits when the model lacks auto mode, and a vendor that does not
  // offer the mode at all stays where it was.
  setPermissionMode(mode: PermissionMode): Promise<VendorMode>;
  // `session/set_config_option` for the model. False when the option cannot
  // apply, in which case the caller rebuilds the runtime.
  setModel(model: string): Promise<boolean>;
  // Undefined puts the session back at its model's default depth.
  setThinkingLevel(level: ThinkingLevel | undefined): Promise<void>;
  // `session/fork`: a second session on the same adapter process that
  // starts from this one's conversation so far, prompted separately from
  // then on. Works while this runtime is mid-prompt. Rejects when the vendor
  // cannot fork, in which case the caller starts a fresh runtime instead.
  // The fork shares this runtime's process: disposing this runtime loses
  // the fork too, and its next prompt rejects like any lost runtime's.
  // What comes back is untracked, so whoever keeps it passes it through
  // `trackRuntime` the way `createRuntime` does for a runtime it started.
  fork(options: ForkOptions): Promise<Runtime>;
  // `_session/steering`: injects text into the prompt in flight, which the
  // vendor folds into the running turn. Rejects when this runtime is running
  // no prompt, when the vendor cannot steer, and when it takes the text some
  // other way than into the running turn; the caller then reports that
  // instead. Resolving means the text reached the turn, not that the turn
  // acted on it.
  steer(text: string): Promise<void>;
  // Stops one background shell without cancelling the participant’s turn.
  stopTask(id: string): Promise<boolean>;
  // Ends the process, or for a fork just its session, leaving the process up
  // for the runtime it was forked from. Idempotent.
  dispose(): void;
}

// A runtime bound directly to a model id, bypassing the catalog and the
// launch specs. Nothing in the app binds one; the test suite binds scripted
// runtimes here so sessions can run without an agent process.
export const boundRuntimes: Record<string, (options: RuntimeOptions) => Runtime | Promise<Runtime>> = {};

const live = new Set<Runtime>();
const starting = new Set<AbortController>();
// The vendor of each runtime being opened, once for each.
const opening: Vendor[] = [];

// Every runtime the process started and has not yet disposed. The app tears
// them all down when Ink exits, so their stdio cannot keep the CLI alive; an
// exit that skips that still takes every agent process down with it.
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

// Counts a runtime of the vendor as opening until `work` settles. Starting
// one counts itself; an agent counts from when it sets out to open one, which
// begins with steps of its own (its MCP server) before the start.
export function openingOn<T>(vendor: Vendor, work: Promise<T>): Promise<T> {
  opening.push(vendor);
  return work.finally(() => { opening.splice(opening.indexOf(vendor), 1); });
}

// Whether this process has a runtime of the vendor running or opening. A
// running one reported the vendor's list as its session opened and an opening
// one is about to, so model discovery leaves such a vendor to it.
export function runsVendor(vendor: Vendor): boolean {
  return opening.includes(vendor) || [...live].some(runtime => runtime.vendor === vendor);
}

// Bumped whenever something every runtime has baked in changes, such as the
// system prompt after /memory on or off. A participant whose runtime predates
// the current generation rebuilds it on its next turn.
let generation = 0;

export function runtimeGeneration(): number {
  return generation;
}

// Nothing is disposed here: a runtime may be in the middle of a turn, a
// worker's included, and ending its process would fail that turn as if its
// credential had. Each one is rebuilt when its participant next prompts it,
// and the tool server reads memory access on every request anyway.
export function invalidateAllRuntimes(): void {
  generation++;
}

// Starts a runtime for the model: a scripted one when the test suite bound
// it, otherwise the vendor's adapter process. A model no vendor knows, such
// as one a vendor has since stopped listing that a restored session or the
// subagent setting still names, has no credential to run on; started anyway,
// its adapter would get this process's whole environment, keys included.
// Discovery names no model: it only reads what one credential's vendor lists.
// Aborting the options' signal ends a startup the adapter has not finished.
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

// ACP tool calls into the block the transcript records. A `tool_call`
// notification starts a block; every `tool_call_update` folds into it, so
// the block always shows the latest of each field the updates carried.

function toolKind(kind: unknown): ToolKind {
  return (TOOL_KINDS as readonly unknown[]).includes(kind) ? kind as ToolKind : 'other';
}

// Where each diff starts. Claude sends one diff per hunk of a change, each
// with a location carrying its line, in the same order. codex-acp sends whole
// files, old and new, tagged with the change's kind in `_meta`; so is a new
// file anyone sends. An excerpt with no line has no position to give.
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
    // A terminal carries nothing to show: Sirus advertises none, yet
    // codex-acp names one for every shell command. The command's output
    // arrives as its raw output instead.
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
  // An update leaves out the fields that have not changed since the last
  // report of the call, locations included, so a diff it carries is placed
  // by the locations the call already has.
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
