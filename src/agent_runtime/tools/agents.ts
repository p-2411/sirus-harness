import path from 'path';
import { statSync } from 'fs';
import { listedDescription, modelInfo, VENDORS, VENDOR_INFO } from '../providers/catalog';
import { runnableModelsOf } from '../providers';
import { parseThinkingLevel, THINKING_LEVELS, WORKER_CONTEXTS, WORKER_ISOLATIONS, type WorkerContext, type WorkerIsolation } from '../types';
import { labelText, requiredString } from './arguments';
import { agentDefinitions } from './subagents/definitions';
import { TOOL_WAIT_LIMIT_MS } from './subagents/run';
import type { SpawnOptions, SubagentHost, Tool, ToolContext } from './types';

// Delegation: starting, watching, steering and stopping subagents. Only a
// participant with a subagent host can use these, which is why the server
// hides them from a worker — a subagent cannot spawn a subagent of its own.

// Whether a vendor's title names a SpawnAgent call: the tool's name comes
// last, after whatever the vendor puts before it for the server.
export function isSpawnAgentTitle(title: string): boolean {
  return /(?:^|[^A-Za-z0-9])SpawnAgent\s*$/.test(title);
}

function host(ctx: ToolContext, toolName: string): SubagentHost {
  if (!ctx.subagents) throw new Error(`${toolName} needs the calling agent`);
  return ctx.subagents;
}

// Computed when tools/list is served, so new vendor models and project agent
// definitions are available to the next caller without restarting Sirus.
// Only models the user can run are offered: a vendor they are not signed in
// to lists none, and a worker on one of its models could only fail.
export function spawnDescription(directory: string): string {
  const lines = VENDORS.flatMap(vendor => [
    `${VENDOR_INFO[vendor].displayName}:`,
    ...runnableModelsOf(vendor).map(model => {
      const strengths = modelInfo(model)?.profile.strengths;
      const description = strengths?.split(/(?<=[.!?])\s+/)[0] || listedDescription(model) || 'Vendor-listed model.';
      return `- ${model}: ${description.replace(/\s+/g, ' ')}`;
    }),
  ]);
  const definitions = agentDefinitions(directory);
  return [agentTools[0].description, '', 'Models:', ...lines, '', 'Agent types:',
    ...definitions.map(definition => `- ${definition.name}: ${definition.description.replace(/\s+/g, ' ')}`),
    ...(definitions.length ? [] : ['No named definitions found.']),
  ].join('\n');
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  if (args[key] === undefined || args[key] === '') return undefined;
  return requiredString(args, key, 'SpawnAgent');
}

function booleanArg(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`${key} must be a boolean`);
  return value;
}

function spawnOptions(args: Record<string, unknown>): SpawnOptions {
  const context = (args.context ?? 'fresh') as WorkerContext;
  if (!WORKER_CONTEXTS.includes(context)) throw new TypeError(`SpawnAgent requires context to be ${WORKER_CONTEXTS.join(' or ')}`);
  const isolation = (args.isolation ?? 'none') as WorkerIsolation;
  if (!WORKER_ISOLATIONS.includes(isolation)) throw new TypeError(`SpawnAgent requires isolation to be ${WORKER_ISOLATIONS.join(' or ')}`);
  const cwd = optionalString(args, 'cwd');
  if (cwd && isolation === 'worktree') throw new TypeError('cwd and worktree isolation are exclusive');
  if (cwd && (!path.isAbsolute(cwd) || !statSync(cwd).isDirectory())) throw new TypeError('cwd must be an absolute directory');
  const thinkingLevel = args.thinkingLevel === undefined || args.thinkingLevel === '' ? undefined : parseThinkingLevel(args.thinkingLevel);
  if (thinkingLevel === null) throw new TypeError(`thinkingLevel must be one of ${THINKING_LEVELS.join(', ')}`);
  const name = optionalString(args, 'name');
  if (name && !/^[a-zA-Z0-9][\w-]*$/.test(name)) throw new TypeError('name must contain only letters, numbers, underscores or hyphens');
  return {
    context, isolation, cwd, name, thinkingLevel,
    description: optionalString(args, 'description'), model: optionalString(args, 'model'),
    agentType: optionalString(args, 'agentType'), runInBackground: booleanArg(args, 'runInBackground', true),
  };
}

export const agentTools: Tool[] = [
  {
    name: 'SpawnAgent',
    description: 'Start a subagent for a self-contained task. Pick a model from either vendor that fits the work; a review or second opinion is worth more on the other vendor. The user’s /model subagent pin wins, then your model argument, then the agent definition’s model, then your own model. Thinking follows your thinkingLevel, the definition, then your own level, else the model’s default. Workers run in your directory by default; isolation "worktree" creates a branch from HEAD and keeps it only if changed. cwd chooses another absolute directory and cannot accompany worktree isolation. Background runs return immediately and notify you when done, steering your current turn or starting a turn if idle. runInBackground false waits and returns the report in this call. Workers cannot ask questions or delegate. SendMessage continues a worker, including one that has finished.',
    args: {
      prompt: { type: 'string', description: 'The complete task, context, constraints, file ownership and expected verification.' },
      description: { type: 'string', default: '', description: 'Short description for the worker strip.' },
      name: { type: 'string', default: '', description: 'Unique name to address with SendMessage, CheckAgent or WaitAgent.' },
      model: { type: 'string', default: '', description: 'Any model in the list below, from either vendor.' },
      thinkingLevel: { type: 'string', enum: THINKING_LEVELS, default: '', description: 'Reasoning depth; otherwise inherited from the definition or owner, else the model’s default.' },
      agentType: { type: 'string', default: '', description: 'A named agent definition from the list below.' },
      isolation: { type: 'string', enum: WORKER_ISOLATIONS, default: 'none' },
      cwd: { type: 'string', default: '', description: 'Absolute working directory, exclusive with worktree isolation.' },
      runInBackground: { type: 'boolean', default: true },
      context: { type: 'string', enum: WORKER_CONTEXTS, default: 'fresh', description: 'Owner carries your conversation. A cross-vendor choice starts fresh with your record as context.' },
    },
    audience: { subagent: false },
    // "Start subagent scout: review the loader", or without a name,
    // "Start subagent: review the loader".
    label: args => {
      const name = labelText(args, 'name');
      const task = labelText(args, 'description', 'prompt');
      if (name) return { verb: 'Start subagent', subject: task ? `${name}: ${task}` : name };
      return { verb: task ? 'Start subagent:' : 'Start subagent', subject: task };
    },
    async run(args, ctx) {
      return host(ctx, 'SpawnAgent').spawn(requiredString(args, 'prompt', 'SpawnAgent'), spawnOptions(args),
        { callId: ctx.callId, ...(ctx.vendorCallId ? { vendorCallId: ctx.vendorCallId } : {}) }, ctx.signal);
    },
  },
  {
    name: 'CheckAgent',
    description: 'Return a worker’s status and progress now, or its completed report. Accepts an id or name. Use WaitAgent to wait for completion.',
    args: { id: { type: 'string', description: 'Worker id or name.' } },
    audience: { subagent: false },
    label: args => ({ verb: 'Check subagent', subject: labelText(args, 'id') }),
    async run(args, ctx) { return host(ctx, 'CheckAgent').check(requiredString(args, 'id', 'CheckAgent')); },
  },
  {
    name: 'SendMessage',
    description: 'Send instructions to a worker by id or name. A running worker receives them in its current turn. interrupt true stops that turn and starts one with the message. A finished, failed or cancelled worker resumes with its conversation intact and reports again when that turn ends.',
    args: {
      to: { type: 'string', description: 'Worker id or name.' },
      message: { type: 'string', description: 'Complete instructions for the worker.' },
      interrupt: { type: 'boolean', default: false },
    },
    audience: { subagent: false },
    label: args => ({ verb: 'Message subagent', subject: labelText(args, 'to') }),
    async run(args, ctx) {
      return host(ctx, 'SendMessage').message(requiredString(args, 'to', 'SendMessage'),
        requiredString(args, 'message', 'SendMessage'), booleanArg(args, 'interrupt', false));
    },
  },
  {
    name: 'WaitAgent',
    description: `Wait up to timeoutMs for the workers named by ids to finish. Returns completed reports and the current status of the rest. Timing out leaves workers running. One call waits at most ${TOOL_WAIT_LIMIT_MS} ms, since a longer tool call is cut off; call again to keep waiting.`,
    args: {
      ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Worker ids or names.' },
      timeoutMs: { type: 'integer', minimum: 0, maximum: TOOL_WAIT_LIMIT_MS, default: 30000 },
    },
    audience: { subagent: false },
    label: args => ({
      verb: Array.isArray(args.ids) && args.ids.length > 1 ? 'Wait for subagents' : 'Wait for subagent',
      subject: labelText(args, 'ids'),
    }),
    async run(args, ctx) {
      if (!Array.isArray(args.ids) || !args.ids.length || args.ids.some(id => typeof id !== 'string' || !id.trim())) {
        throw new TypeError('WaitAgent requires a nonempty array of ids or names');
      }
      // A longer wait is cut to the limit rather than refused.
      const timeout = args.timeoutMs ?? 30000;
      if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 0) {
        throw new TypeError('timeoutMs must be a non-negative integer');
      }
      return { subagents: await host(ctx, 'WaitAgent').wait(args.ids, timeout, ctx.signal) };
    },
  },
  {
    name: 'CancelAgent',
    description: 'Stop a worker and wait for its report. A worker that already finished is reported as it is. SendMessage can resume it later.',
    args: { id: { type: 'string', description: 'Worker id or name.' } },
    audience: { subagent: false },
    label: args => ({ verb: 'Cancel subagent', subject: labelText(args, 'id') }),
    async run(args, ctx) { return host(ctx, 'CancelAgent').cancel(requiredString(args, 'id', 'CancelAgent'), ctx.signal); },
  },
  {
    name: 'ListAgents',
    description: 'List your workers with their ids, names, descriptions, models, thinking levels, statuses, elapsed times, branches and context.',
    args: {}, audience: { subagent: false },
    label: () => ({ verb: 'List subagents', subject: '' }),
    async run(_args, ctx) { return { subagents: host(ctx, 'ListAgents').list() }; },
  },
];
