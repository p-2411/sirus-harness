import type { ThinkingLevel, WorkerContext, WorkerIsolation } from '../types';

export interface ToolArgumentSchema {
  type: 'array' | 'boolean' | 'integer' | 'number' | 'object' | 'string';
  description?: string;
  default?: unknown;
  [key: string]: unknown;
}

export interface ToolAudience {
  subagent?: boolean;
}

export interface SubagentSpawnCall {
  callId: string;
  vendorCallId?: string;
}

export interface SpawnOptions {
  context?: WorkerContext;
  description?: string;
  name?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  agentType?: string;
  isolation?: WorkerIsolation;
  cwd?: string;
  runInBackground?: boolean;
}

export interface SubagentHost {
  spawn(prompt: string, options: SpawnOptions, call: SubagentSpawnCall, signal?: AbortSignal): Promise<Record<string, unknown>>;
  check(id: string): Record<string, unknown>;
  cancel(id: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  message(id: string, text: string, interrupt?: boolean): Promise<Record<string, unknown>>;
  wait(ids: string[], timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>[]>;
  list(): Record<string, unknown>[];
}

export interface ToolContext {
  directory: string;
  signal?: AbortSignal;
  callId: string;
  vendorCallId?: string;
  subagents?: SubagentHost;
}

export interface Tool<A = Record<string, unknown>> {
  name: string;
  description: string;
  args: Record<string, ToolArgumentSchema>;
  audience?: ToolAudience;
  requires?: 'memory';
  label(args: Record<string, unknown>): { verb: string; subject: string };
  run(args: A, ctx: ToolContext): Promise<unknown>;
}
