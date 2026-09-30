import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as launch from '../../src/agent_runtime/runtime/launch';
import { discoverModels } from '../../src/agent_runtime/providers/discovery';
import { modelIds, rememberListedModels } from '../../src/agent_runtime/providers/catalog';
import { providerFor } from '../../src/agent_runtime/providers';
import { boundRuntimes, createRuntime, disposeAllRuntimes } from '../../src/agent_runtime/runtime/runtime';
import { Session } from '../../src/agent_runtime/session';
import { bindScriptedRuntime, textTurn, unbindRuntime, vendorModes } from '../support/runtime';

let directory: string;
let previous: Record<string, string | undefined>;

beforeEach(() => {
  // Discovery leaves a vendor with a runtime in the process to that runtime,
  // so a runtime another test file left running must not decide these.
  disposeAllRuntimes();
  directory = mkdtempSync(join(tmpdir(), 'sirus-model-discovery-'));
  previous = {
    SIRUS_DATA_DIR: process.env.SIRUS_DATA_DIR,
    ANTHROPIC_API: process.env.ANTHROPIC_API,
    OPENAI_SECRET: process.env.OPENAI_SECRET,
  };
  process.env.SIRUS_DATA_DIR = directory;
  delete process.env.ANTHROPIC_API;
  delete process.env.OPENAI_SECRET;
});

afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

test('cold discovery reads both vendors without choosing a model or sending a prompt', async () => {
  process.env.ANTHROPIC_API = 'test-claude';
  process.env.OPENAI_SECRET = 'test-gpt';
  const requests = join(directory, 'requests.jsonl');
  const spec = spyOn(launch, 'launchFor').mockImplementation(async options => ({
    command: process.execPath,
    args: ['-e', `
      import { createInterface } from 'node:readline';
      import { appendFileSync } from 'node:fs';
      for await (const line of createInterface({ input: process.stdin })) {
        const request = JSON.parse(line);
        appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ vendor: '${options.vendor}', method: request.method }) + '\\n');
        const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
        if (request.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
        else if (request.method === 'session/new') reply({ sessionId: 'discovery', configOptions: [{
          id: 'model', type: 'select', name: 'Model', currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: '${options.vendor === 'claude' ? 'opus[1m]' : 'gpt-vendor-new'}', name: 'Vendor model' },
          ],
        }] });
        else throw new Error('Discovery must not configure or prompt: ' + request.method);
      }
    `],
    env: options.env, mode: 'ask',
    modes: vendorModes(options.vendor), session: () => ({ mcpServers: [] }), forkNeedsResume: false,
  }));
  try {
    expect(await discoverModels(directory)).toBe(true);
    expect(modelIds()).toEqual(['opus[1m]', 'gpt-vendor-new']);
    expect(JSON.parse(readFileSync(join(directory, 'listed-models.json'), 'utf8')).vendors.claude)
      .toEqual([{ id: 'opus[1m]', description: 'Vendor model' }]);
    const calls = readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    for (const vendor of ['claude', 'gpt']) {
      expect(calls.filter(call => call.vendor === vendor).map(call => call.method))
        .toEqual(['initialize', 'session/new']);
    }
    expect(await discoverModels(directory)).toBe(false);
    expect(spec).toHaveBeenCalledTimes(2);
  } finally {
    spec.mockRestore();
  }
});

test('disconnected and failing vendors never contribute built-in choices', async () => {
  expect(await discoverModels(directory)).toBe(false);
  expect(modelIds()).toEqual([]);
  process.env.ANTHROPIC_API = 'test-claude';
  const spec = spyOn(launch, 'launchFor').mockImplementation(() => { throw new Error('offline'); });
  const now = spyOn(Date, 'now').mockReturnValue(10_000);
  try {
    expect(await discoverModels(directory)).toBe(false);
    expect(await discoverModels(directory)).toBe(false);
    expect(spec).toHaveBeenCalledTimes(1);
    now.mockReturnValue(11_001);
    expect(await discoverModels(directory)).toBe(false);
    expect(spec).toHaveBeenCalledTimes(2);
    expect(modelIds()).toEqual([]);
    rememberListedModels('claude', [{ id: 'opus[1m]', description: 'Cached' }]);
    expect(await discoverModels(directory)).toBe(false);
    expect(modelIds()).toEqual(['opus[1m]']);
  } finally {
    now.mockRestore();
    spec.mockRestore();
  }
});

// A vendor signed in with no list yet leaves a new session with no model. A
// prompt is refused before it enters the conversation, saying the list is
// awaited, and once asking for it has failed, why.
test('a session with no model says its vendor has not listed, and why asking failed', async () => {
  providerFor('claude').sources.addApiKey('test-claude');
  const spec = spyOn(launch, 'launchFor').mockImplementation(() => {
    throw new Error('Claude Code native binary not found at /nonexistent.');
  });
  const session = new Session();
  const hi = { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] };
  try {
    expect(session.getModel()).toBe('');
    await expect(session.sendMessage(hi)).rejects.toThrow('Claude has not listed its models yet. Try again in a moment.');
    await session.warmup();
    expect(spec).toHaveBeenCalledTimes(1);
    await expect(session.sendMessage(hi))
      .rejects.toThrow('Claude could not list its models. Claude Code native binary not found at /nonexistent. Try again in a moment.');
    expect(session.isEmpty()).toBe(true);
  } finally {
    await session.dispose();
    spec.mockRestore();
  }
});

test('an empty model list lets discovery try the next credential', async () => {
  providerFor('claude').sources.addApiKey('first-key');
  process.env.ANTHROPIC_API = 'second-key';
  const spec = spyOn(launch, 'launchFor').mockImplementation(async options => ({
    command: process.execPath,
    args: ['-e', `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const request = JSON.parse(line);
        const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
        if (request.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
        else if (request.method === 'session/new') reply({ sessionId: 'discovery', configOptions: [{
          id: 'model', type: 'select', name: 'Model', currentValue: 'default',
          options: ${JSON.stringify(options.env.ANTHROPIC_API_KEY === 'first-key' ? [] : [{ value: 'second-model', name: 'Second model' }])},
        }] });
      }
    `],
    env: options.env, mode: 'ask', modes: vendorModes(options.vendor), session: () => ({ mcpServers: [] }), forkNeedsResume: false,
  }));
  try {
    expect(await discoverModels(directory)).toBe(true);
    expect(modelIds()).toEqual(['second-model']);
    expect(spec).toHaveBeenCalledTimes(2);
  } finally {
    spec.mockRestore();
  }
});

test('concurrent discovery shares an in-flight credential probe', async () => {
  process.env.ANTHROPIC_API = 'one-key';
  const spec = spyOn(launch, 'launchFor').mockImplementation(async options => ({
    command: process.execPath,
    args: ['-e', `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const request = JSON.parse(line);
        const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
        if (request.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
        else if (request.method === 'session/new') {
          await new Promise(resolve => setTimeout(resolve, 25));
          reply({ sessionId: 'discovery', configOptions: [{ id: 'model', type: 'select', name: 'Model',
            currentValue: 'found-model', options: [{ value: 'found-model', name: 'Found model' }] }] });
        }
      }
    `],
    env: options.env, mode: 'ask', modes: vendorModes(options.vendor), session: () => ({ mcpServers: [] }), forkNeedsResume: false,
  }));
  try {
    const first = discoverModels(directory);
    const second = discoverModels(directory);
    expect(await second).toBe(false);
    expect(await first).toBe(true);
    expect(spec).toHaveBeenCalledTimes(1);
    expect(modelIds()).toEqual(['found-model']);
  } finally {
    spec.mockRestore();
  }
});

// A vendor's list is only as current as the last runtime that reported it,
// and a vendor nobody runs never reports again. A list older than its
// refresh age is looked up again; a fresh one is left alone.
test('a list older than a day is discovered again, and a fresh one is not', async () => {
  process.env.ANTHROPIC_API = 'one-key';
  const spec = spyOn(launch, 'launchFor').mockImplementation(async options => ({
    command: process.execPath,
    args: ['-e', `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const request = JSON.parse(line);
        const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
        if (request.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
        else if (request.method === 'session/new') reply({ sessionId: 'discovery', configOptions: [{
          id: 'model', type: 'select', name: 'Model', currentValue: 'newer-model',
          options: [{ value: 'newer-model', name: 'Newer model' }] }] });
      }
    `],
    env: options.env, mode: 'ask', modes: vendorModes(options.vendor), session: () => ({ mcpServers: [] }), forkNeedsResume: false,
  }));
  const day = 24 * 60 * 60 * 1000;
  const now = spyOn(Date, 'now').mockReturnValue(1_000_000_000);
  try {
    rememberListedModels('claude', [{ id: 'older-model', description: 'Older model' }]);
    now.mockReturnValue(1_000_000_000 + day - 1);
    expect(await discoverModels(directory)).toBe(false);
    expect(spec).not.toHaveBeenCalled();
    now.mockReturnValue(1_000_000_000 + day);
    expect(await discoverModels(directory)).toBe(true);
    expect(modelIds()).toEqual(['newer-model']);
    expect(await discoverModels(directory)).toBe(false);
    expect(spec).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
    spec.mockRestore();
  }
});

// Refreshing a list the picker already has is worth one probe a day, and a
// probe that fails (offline, an expired subscription, a missing adapter)
// spends that day as surely as one that answers. The warm-up that asks runs
// on every session change, and every window runs its own, so the attempt is
// kept beside the list, where every window reads it.
test('a stale list whose refresh fails is asked for at most once a day, by any window', async () => {
  process.env.ANTHROPIC_API = 'one-key';
  const spec = spyOn(launch, 'launchFor').mockImplementation(() => { throw new Error('offline'); });
  const day = 24 * 60 * 60 * 1000;
  const start = 1_000_000_000;
  const now = spyOn(Date, 'now').mockReturnValue(start);
  // Another window: the same data directory, with its own copy of discovery.
  const otherWindow: typeof import('../../src/agent_runtime/providers/discovery') =
    await import(`${require.resolve('../../src/agent_runtime/providers/discovery')}?other-window`);
  try {
    rememberListedModels('claude', [{ id: 'older-model', description: 'Older model' }]);
    // A warm-up every minute for most of a day, in both windows.
    for (let minute = 0; minute < 23 * 60; minute++) {
      now.mockReturnValue(start + day + minute * 60_000);
      expect(await discoverModels(directory)).toBe(false);
      expect(await otherWindow.discoverModels(directory)).toBe(false);
    }
    expect(spec).toHaveBeenCalledTimes(1);
    expect(modelIds()).toEqual(['older-model']);
    now.mockReturnValue(start + 2 * day);
    expect(await otherWindow.discoverModels(directory)).toBe(false);
    expect(spec).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    spec.mockRestore();
  }
});

// A runtime of the vendor that is starting or running in this process
// reports the vendor's list as its session opens, so discovery leaves the
// vendor to it rather than starting a second adapter beside it.
test('discovery leaves a vendor whose runtime is starting or running to report its list', async () => {
  process.env.ANTHROPIC_API = 'one-key';
  const spec = spyOn(launch, 'launchFor').mockImplementation(() => { throw new Error('offline'); });
  const model = 'claude-opus-5-5';
  bindScriptedRuntime(model, textTurn('Ready'));
  const scripted = boundRuntimes[model];
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  boundRuntimes[model] = async options => { await opened; return scripted(options); };
  const day = 24 * 60 * 60 * 1000;
  const now = spyOn(Date, 'now').mockReturnValue(1_000_000_000);
  try {
    rememberListedModels('claude', [{ id: 'older-model', description: 'Older model' }]);
    now.mockReturnValue(1_000_000_000 + day);
    const starting = createRuntime({
      vendor: 'claude', model, directory, systemPrompt: '', env: {}, mcpServer: null, permissionMode: 'ask',
      onPermission: async () => ({ outcome: { outcome: 'cancelled' } }), onUpdate: () => {},
    });
    expect(await discoverModels(directory)).toBe(false);
    open();
    const runtime = await starting;
    expect(await discoverModels(directory)).toBe(false);
    expect(spec).not.toHaveBeenCalled();
    runtime.dispose();
    expect(await discoverModels(directory)).toBe(false);
    expect(spec).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
    spec.mockRestore();
    unbindRuntime(model);
  }
});

// A new session opens its agent's runtime and asks for the lists together.
// The runtime's own report refreshes its vendor's list, so the warm-up does
// not probe that vendor as well.
test('warming a session does not probe the vendor its agent is opening a runtime of', async () => {
  process.env.ANTHROPIC_API = 'one-key';
  const spec = spyOn(launch, 'launchFor').mockImplementation(() => { throw new Error('offline'); });
  const model = 'claude-opus-5-5';
  const binding = bindScriptedRuntime(model, textTurn('Ready'));
  const day = 24 * 60 * 60 * 1000;
  const now = spyOn(Date, 'now').mockReturnValue(1_000_000_000);
  rememberListedModels('claude', [{ id: model, description: 'Opus' }]);
  now.mockReturnValue(1_000_000_000 + day);
  const session = new Session({ model });
  try {
    await session.warmup();
    expect(binding.starts).toHaveLength(1);
    expect(spec).not.toHaveBeenCalled();
  } finally {
    await session.dispose();
    now.mockRestore();
    spec.mockRestore();
    unbindRuntime(model);
  }
});
