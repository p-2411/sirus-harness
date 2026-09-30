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

// Choosing a model to run needs its vendor signed in. Signs the test in to
// the vendors with a stand-in key in the environment, as a shell that exports
// their keys would, and returns what signs it out again. Nothing is started
// with the keys: a test that runs a turn binds a scripted runtime.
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

// The same, for the one piece of work that chooses a model.
export function asSignedIn<T>(work: () => T): T {
  const signOut = signInToVendors();
  try {
    return work();
  } finally {
    signOut();
  }
}

// The mode ids an ACP stand-in for the vendor's adapter is launched with, the
// ones the launch specs map Sirus's modes to.
export function vendorModes(vendor: Vendor) {
  return vendor === 'gpt' ? CODEX_MODES : CLAUDE_MODES;
}

// One scripted turn: what a vendor would stream for this prompt. Emit updates
// as they would arrive and return when the turn ends, with the stop reason
// when it is not `end_turn`; throw to fail it. The runtime running the turn
// is the last argument, so a turn can watch itself being steered (see
// `onSteer`).
export type ScriptedTurn = (
  input: PromptInput,
  emit: (update: RuntimeUpdate) => void,
  options: RuntimeOptions,
  signal: AbortSignal,
  runtime: ScriptedRuntime,
) => Promise<void | StopReason> | void | StopReason;

export interface ScriptedBinding {
  // Every start of this model's runtime, in order, with the options it got.
  starts: RuntimeOptions[];
  // Every fork taken of one of them, in order, with the options it got. The
  // forked runtime itself is the matching entry appended to `runtimes`.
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
  // Every text `steer` took, in order.
  steers: string[];
  stoppedTasks: string[];
  // Called by `steer` while the prompt is still running, so a scripted turn
  // can react to being steered: set it from inside the turn, on the runtime
  // the turn was handed, and emit whatever the vendor would have folded into
  // its output.
  onSteer?: (text: string) => void;
  // A fork runs the same scripted turn as the runtime it came from, but with
  // the fork's options laid over that runtime's, so a test can tell a worker
  // by its `systemPrompt` or `mcpServer`. Untracked, like the real one.
  fork(options: ForkOptions): Promise<ScriptedRuntime>;
}

// The turn each model currently runs. Read at prompt time, so rebinding a
// model mid-test also changes what its warm runtimes do next.
const turns = new Map<string, ScriptedTurn>();

// One runtime of the bound model: the one the session started, or one forked
// from it. A fork differs only in the options it answers from.
function scriptedRuntime(model: string, options: RuntimeOptions, binding: ScriptedBinding): ScriptedRuntime {
  // Whether a prompt is in flight, which is all `steer` needs to know.
  let running = false;
  const runtime: ScriptedRuntime = {
    vendor: options.vendor,
    // Tests opt into persistence with a nonempty vendor session id.
    sessionId: options.resume?.sessionId ?? (binding.nativeSessions ? randomUUID() : ''),
    model: options.model,
    // The scripted vendor takes any mode it is asked for.
    get mode() { return { modeId: runtime.permissionMode, name: runtime.permissionMode, permissionMode: runtime.permissionMode as PermissionMode }; },
    context: null,
    disposed: false,
    get lost() { return runtime.disposed; },
    prompts: [],
    // Started in the mode a real runtime starts in.
    permissionMode: startingMode(options),
    thinkingLevel: options.thinkingLevel,
    steers: [],
    stoppedTasks: [],
    async prompt(input, signal) {
      runtime.prompts.push(input);
      if (signal.aborted) throw signal.reason;
      // Like the ACP client: the turn is over the moment the signal fires,
      // whatever the scripted turn is still waiting on.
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
    async stopTask(id) {
      if (runtime.disposed) throw new Error(`The scripted ${model} runtime was disposed`);
      runtime.stoppedTasks.push(id);
      return true;
    },
    dispose() {
      runtime.disposed = true;
    },
  };
  binding.runtimes.push(runtime);
  return runtime;
}

// Binds a scripted runtime to a model id so sessions run without an agent
// process. Unbind in afterEach.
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

// A turn that says one thing.
export function textTurn(text: string): ScriptedTurn {
  return (_input, emit) => { emit({ type: 'text', text }); };
}
