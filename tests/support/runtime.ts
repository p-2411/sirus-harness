import { randomUUID } from 'crypto';
import { VENDOR_INFO, VENDORS, type Vendor } from '../../src/agent_runtime/providers/catalog';
import { CLAUDE_MODES, CODEX_MODES, startingMode } from '../../src/agent_runtime/runtime/launch';
import {
  boundRuntimes,
  type ForkOptions,
  type PromptInput,
  type Runtime,
  type RuntimeOptions,
  type RuntimeUpdate,
} from '../../src/agent_runtime/runtime/runtime';
import type { StopReason } from '@agentclientprotocol/sdk';
import type { PermissionMode } from '../../src/agent_runtime/types';
import type { ContextUsage } from '../../src/agent_runtime/usage';

export function signInToVendors(vendors: readonly Vendor[] = VENDORS): () => void {
  const previous = vendors.map(vendor => [VENDOR_INFO[vendor].apiKeyEnv, process.env[VENDOR_INFO[vendor].apiKeyEnv]] as const);
  for (const vendor of vendors) process.env[VENDOR_INFO[vendor].apiKeyEnv] = `test-${vendor}-key`;
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

export function asSignedIn<T>(work: () => T): T {
  const signOut = signInToVendors();
  try {
    return work();
  } finally {
    signOut();
  }
}

export function vendorModes(vendor: Vendor) {
  return vendor === 'gpt' ? CODEX_MODES : CLAUDE_MODES;
}

export type ScriptedTurn = (
  input: PromptInput,
  emit: (update: RuntimeUpdate) => void,
  options: RuntimeOptions,
  signal: AbortSignal,
  runtime: ScriptedRuntime,
) => Promise<void | StopReason> | void | StopReason;

export interface ScriptedBinding {
  starts: RuntimeOptions[];
  forks: ForkOptions[];
  runtimes: ScriptedRuntime[];
  nativeSessions?: boolean;
}

export interface ScriptedRuntime extends Omit<Runtime, 'context' | 'model' | 'fork'> {
  context: ContextUsage | null;
  model: string;
  disposed: boolean;
  prompts: PromptInput[];
  permissionMode: string;
  thinkingLevel?: string;
  steers: string[];
  onSteer?: (text: string) => void;
  fork(options: ForkOptions): Promise<ScriptedRuntime>;
}

const turns = new Map<string, ScriptedTurn>();

function scriptedRuntime(model: string, options: RuntimeOptions, binding: ScriptedBinding): ScriptedRuntime {
  let running = false;
  const runtime: ScriptedRuntime = {
    vendor: options.vendor,
    sessionId: options.resume?.sessionId ?? (binding.nativeSessions ? randomUUID() : ''),
    model: options.model,
    get mode() { return { modeId: runtime.permissionMode, name: runtime.permissionMode, permissionMode: runtime.permissionMode as PermissionMode }; },
    context: null,
    disposed: false,
    get lost() { return runtime.disposed; },
    prompts: [],
    permissionMode: startingMode(options),
    thinkingLevel: options.thinkingLevel,
    steers: [],
    async prompt(input, signal) {
      runtime.prompts.push(input);
      if (signal.aborted) throw signal.reason;
      const aborted = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const current = turns.get(model);
      if (!current) throw new Error(`No scripted turn bound for ${model}`);
      running = true;
      let stopReason: void | StopReason;
      try {
        stopReason = await Promise.race([
          current(input, update => {
            if (update.type === 'context') runtime.context = update.usage;
            options.onUpdate(update);
          }, options, signal, runtime),
          aborted,
        ]);
      } finally {
        running = false;
      }
      if (signal.aborted) throw signal.reason;
      return { stopReason: stopReason ?? 'end_turn' };
    },
    async setPermissionMode(mode) {
      runtime.permissionMode = mode;
      return runtime.mode;
    },
    async setModel(model) {
      runtime.model = model;
      return true;
    },
    async setThinkingLevel(level) {
      runtime.thinkingLevel = level;
    },
    async fork(forked) {
      if (runtime.disposed) throw new Error(`The scripted ${model} runtime was disposed`);
      binding.forks.push(forked);
      return scriptedRuntime(model, { ...options, ...forked, resume: undefined }, binding);
    },
    async steer(text) {
      if (runtime.disposed) throw new Error(`The scripted ${model} runtime was disposed`);
      if (!running) throw new Error(`The scripted ${model} runtime is not running a prompt`);
      runtime.steers.push(text);
      runtime.onSteer?.(text);
    },
    dispose() {
      runtime.disposed = true;
    },
  };
  binding.runtimes.push(runtime);
  return runtime;
}

export function bindScriptedRuntime(model: string, turn: ScriptedTurn, nativeSessions = false): ScriptedBinding {
  const binding: ScriptedBinding = { starts: [], forks: [], runtimes: [], nativeSessions };
  turns.set(model, turn);
  boundRuntimes[model] = options => {
    binding.starts.push(options);
    return scriptedRuntime(model, options, binding);
  };
  return binding;
}

export function unbindRuntime(model: string): void {
  delete boundRuntimes[model];
  turns.delete(model);
}

export function textTurn(text: string): ScriptedTurn {
  return (_input, emit) => { emit({ type: 'text', text }); };
}
