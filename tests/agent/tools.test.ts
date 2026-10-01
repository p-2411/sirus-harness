import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import http from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { agentDefinitions } from '../../src/agent_runtime/tools/subagents/definitions';
import { MODELS, rememberListedModels } from '../../src/agent_runtime/providers/catalog';
import type { EmbeddingProvider } from '../../src/memory/embeddings';
import { signInToVendors } from '../support/runtime';

// The local embedding model is a download the memory tools do not need for
// these tests: the store only asks for a vector of the declared size.
class TestEmbeddingProvider implements EmbeddingProvider {
  readonly model = 'test-embedding-v1';
  readonly dimensions = 3;

  async embed(text: string): Promise<Float32Array> {
    const length = Math.max(1, text.length);
    return new Float32Array([1 / length, 1 - 1 / length, 0.5]);
  }
}

const embeddings = await import('../../src/memory/embeddings');
mock.module('../../src/memory/embeddings', () => ({ ...embeddings, LocalEmbeddingProvider: TestEmbeddingProvider }));

const { toolRegistry, visibleTools } = await import('../../src/agent_runtime/tools');
const { isMemoryAccessEnabled } = await import('../../src/agent_runtime/memory-access');
const {
  registerToolSession,
  sirusMcpServerEntry,
  stopSirusMcpServer,
  unregisterToolSession,
  workerRequester,
} = await import('../../src/agent_runtime/tools/server');
const { closeAllMemoryStores } = await import('../../src/memory/store');
const { openSettings } = await import('../../src/persistence/settings');
const { createWorktree, removeUnchangedWorktree } = await import('../../src/agent_runtime/tools/subagents/worktree');
const { awaitForeground } = await import('../../src/agent_runtime/tools/subagents/run');
const checkpointStore = await import('../../src/checkpoints');

type SubagentHost = import('../../src/agent_runtime/tools/types').SubagentHost;
type SubagentSpawnCall = import('../../src/agent_runtime/tools/types').SubagentSpawnCall;
type WorkerContext = import('../../src/agent_runtime/types').WorkerContext;

const MEMORY_TOOLS = ['SaveMemory', 'GetMemory', 'SearchMemories', 'DeleteMemory'];
const AGENT_TOOLS = ['SpawnAgent', 'CheckAgent', 'SendMessage', 'WaitAgent', 'CancelAgent', 'ListAgents'];
const SESSION = 'tools-test-session';

let testDirectory: string;
let previousDataDirectory: string | undefined;
let memoryOn: boolean;
let spawned: { prompt: string; context: WorkerContext; call: SubagentSpawnCall }[];
let messaged: { id: string; text: string }[];

const findTool = (name: string) => toolRegistry.find(tool => tool.name === name) ?? null;

const stubHost: SubagentHost = {
  async spawn(prompt, options, call) {
    const context = options.context ?? 'fresh';
    spawned.push({ prompt, context, call });
    return {
      id: 'run-1',
      model: 'stub-model',
      thinkingLevel: 'high',
      status: 'working',
      branch: 'sirus/run-1',
      context,
    };
  },
  async wait(ids) { return ids.map(id => ({ id, status: 'done' })); },
  check(id) { return { id, status: 'done' }; },
  async cancel(id) { return { id, status: 'cancelled' }; },
  async message(id, text) {
    messaged.push({ id, text });
    return { id, status: 'working', delivered: text };
  },
  list() { return spawned.map((run, index) => ({ id: `run-${index + 1}`, task: run.prompt })); },
};

beforeEach(() => {
  testDirectory = mkdtempSync(join(tmpdir(), 'sirus-tools-'));
  previousDataDirectory = process.env.SIRUS_DATA_DIR;
  process.env.SIRUS_DATA_DIR = testDirectory;
  memoryOn = true;
  spawned = [];
  messaged = [];
  registerToolSession(SESSION, {
    directory: testDirectory,
    memoryEnabled: () => memoryOn,
    // Only sirus may delegate here; any other participant has no host.
    hostFor: participant => participant === 'sirus' ? stubHost : null,
  });
});

afterEach(() => {
  unregisterToolSession(SESSION);
  closeAllMemoryStores();
  if (previousDataDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
  else process.env.SIRUS_DATA_DIR = previousDataDirectory;
  rmSync(testDirectory, { recursive: true, force: true });
});

afterAll(() => {
  stopSirusMcpServer();
  // Idempotent: the app's shutdown may run it after a test already has.
  stopSirusMcpServer();
});

test('worktree setup falls back only outside Git and rejects unborn or invalid repositories', async () => {
  const project = join(testDirectory, 'project');
  mkdirSync(project);
  expect(await createWorktree(project, SESSION, 'nonrepo')).toBeNull();
  execFileSync('git', ['init', '-q', project]);
  await expect(createWorktree(project, SESSION, 'unborn')).rejects.toThrow('Could not create a worktree');
  const invalid = join(testDirectory, 'invalid');
  mkdirSync(invalid);
  writeFileSync(join(invalid, '.git'), 'invalid gitfile');
  await expect(createWorktree(invalid, SESSION, 'invalid')).rejects.toThrow('Could not inspect the repository');
});

test('worktree cleanup preserves a branch that advances after the checkout is removed', async () => {
  const project = join(testDirectory, 'project');
  mkdirSync(project);
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const worktree = await createWorktree(project, SESSION, 'advanced');
  expect(worktree).not.toBeNull();
  git('commit', '-q', '--allow-empty', '-m', 'later');
  const advanced = git('rev-parse', 'HEAD');
  const projectGit = checkpointStore.projectGit;
  const remove = spyOn(checkpointStore, 'projectGit').mockImplementation(async (directory, args, timeout, signal) => {
    const result = await projectGit(directory, args, timeout, signal);
    if (args[0] === 'worktree' && args[1] === 'remove') {
      git('update-ref', `refs/heads/${worktree!.branch}`, advanced);
    }
    return result;
  });
  try {
    expect(await removeUnchangedWorktree(project, worktree!)).toBe(true);
    expect(git('rev-parse', worktree!.branch)).toBe(advanced);
  } finally {
    remove.mockRestore();
  }
});

test('aborted foreground delivery requeues a result that already completed', async () => {
  const run = { id: 'completed-foreground', status: 'done', runInBackground: false, reported: true } as import('../../src/agent_runtime/tools/subagents').SubagentRun;
  let reports = 0;
  const owner = { workerFinished() { reports++; run.reported = true; } } as unknown as import('../../src/agent_runtime/agent').SessionAgent;
  const controller = new AbortController();
  controller.abort();
  await expect(awaitForeground(run, owner, 100, controller.signal)).rejects.toThrow();
  expect(run.runInBackground).toBe(true);
  expect(reports).toBe(1);
});

// The MCP client as a runtime would be configured: the entry's URL and
// headers, with the token or the requester header overridden to test refusal.
async function connect(
  requester: string,
  override: { token?: string; requester?: string | null } = {},
): Promise<Client> {
  const entry = await sirusMcpServerEntry(SESSION, requester);
  expect(entry.name).toBe('sirus');
  const headers = Object.fromEntries(entry.headers.map(header => [header.name, header.value]));
  if (override.token !== undefined) headers.Authorization = `Bearer ${override.token}`;
  if (override.requester === null) delete headers['X-Sirus-Requester'];
  const client = new Client({ name: 'tools-test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers } }));
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map(tool => tool.name);
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = await client.callTool({ name, arguments: args });
  const [block] = result.content as { type: string; text: string }[];
  expect(block.type).toBe('text');
  return { text: block.text, isError: result.isError === true };
}

describe('tool registry', () => {
  test('registers the memory tools then the agent tools', () => {
    expect(toolRegistry.map(tool => tool.name)).toEqual([...MEMORY_TOOLS, ...AGENT_TOOLS]);
    expect(findTool('SaveMemory')?.args).toEqual(expect.objectContaining({
      scope: expect.objectContaining({ type: 'string', enum: ['global', 'project'] }),
      name: expect.objectContaining({ type: 'string' }),
      content: expect.objectContaining({ type: 'string' }),
      links: expect.objectContaining({
        type: 'array',
        items: expect.objectContaining({ type: 'object' }),
      }),
    }));
    expect(findTool('SearchMemories')?.args).toEqual(expect.objectContaining({
      scope: expect.objectContaining({ type: 'string', enum: ['available', 'global', 'project'] }),
      query: expect.objectContaining({ type: 'string' }),
      limit: expect.objectContaining({ type: 'integer' }),
    }));
  });

  test('describes scoped memory without exposing a directory argument', () => {
    expect(findTool('SaveMemory')?.description).toContain('global');
    expect(findTool('SaveMemory')?.description).toContain('current-project');
    expect(findTool('SearchMemories')?.args.scope?.description).toContain('no other project');
    for (const name of MEMORY_TOOLS) {
      expect(findTool(name)?.args).not.toHaveProperty('directory');
    }
  });

  test('SpawnAgent takes the prompt and an optional context; the model is a session setting', () => {
    const spawn = findTool('SpawnAgent');
    expect(Object.keys(spawn?.args ?? {})).toEqual(['prompt', 'description', 'name', 'model', 'thinkingLevel', 'agentType', 'isolation', 'cwd', 'runInBackground', 'context']);
    expect(spawn?.args.prompt).toEqual(expect.objectContaining({ type: 'string' }));
    expect(spawn?.args.context).toEqual(expect.objectContaining({ type: 'string', enum: ['fresh', 'owner'], default: 'fresh' }));
    expect(spawn?.description).toContain('/model subagent');
    // The owner is told what it gets back: an id, not a finished result.
    expect(spawn?.description).toContain('return immediately');
    expect(spawn?.description).toContain('starting a turn if idle');
    for (const name of AGENT_TOOLS) {
      expect(findTool(name)?.audience).toEqual({ subagent: false });
    }
  });

  test('CheckAgent no longer waits and SendMessage carries an id and a message', () => {
    expect(Object.keys(findTool('CheckAgent')?.args ?? {})).toEqual(['id']);
    expect(findTool('CheckAgent')?.description).toContain('status and progress now');
    expect(Object.keys(findTool('SendMessage')?.args ?? {})).toEqual(['to', 'message', 'interrupt']);
    expect(Object.keys(findTool('CancelAgent')?.args ?? {})).toEqual(['id']);
    expect(Object.keys(findTool('ListAgents')?.args ?? {})).toEqual([]);
  });

  // A runtime reads the tool list once, so nothing that can change while it
  // runs may decide what is listed: only the audience does.
  test('a subagent audience sees no agent tools, and the memory switch hides nothing', () => {
    const availableTools = (audience = {}) => visibleTools(toolRegistry, audience);
    expect(availableTools().map(tool => tool.name)).toEqual([...MEMORY_TOOLS, ...AGENT_TOOLS]);
    expect(availableTools({ subagent: true }).map(tool => tool.name)).toEqual(MEMORY_TOOLS);

    expect(openSettings().set({ memoryEnabled: false })).toBe(true);
    expect(availableTools().map(tool => tool.name)).toEqual([...MEMORY_TOOLS, ...AGENT_TOOLS]);
    expect(availableTools({ subagent: true }).map(tool => tool.name)).toEqual(MEMORY_TOOLS);
  });
});

describe('Sirus MCP server', () => {
  test('lists every tool to a participant and only the memory tools to a worker', async () => {
    const participant = await connect('sirus');
    const worker = await connect(workerRequester('run-1'));
    try {
      expect(await toolNames(participant)).toEqual([...MEMORY_TOOLS, ...AGENT_TOOLS]);
      expect(await toolNames(worker)).toEqual(MEMORY_TOOLS);

      // An argument with a default is the one kind a caller may leave out.
      const spawn = (await participant.listTools()).tools.find(tool => tool.name === 'SpawnAgent');
      expect(spawn?.inputSchema).toEqual({
        type: 'object',
        properties: expect.objectContaining({
          prompt: expect.objectContaining({ type: 'string' }),
          context: expect.objectContaining({ enum: ['fresh', 'owner'], default: 'fresh' }),
        }),
        required: ['prompt'],
      });
    } finally {
      await participant.close();
      await worker.close();
    }
  });

  test('SaveMemory then GetMemory round-trips through the store in the data directory', async () => {
    const client = await connect('sirus');
    try {
      const saved = await call(client, 'SaveMemory', {
        scope: 'project',
        name: 'preferred-database',
        content: 'The project uses SQLite for local storage.',
      });
      expect(saved.isError).toBe(false);
      expect(JSON.parse(saved.text)).toMatchObject({ name: 'preferred-database', scope: 'project' });

      const fetched = await call(client, 'GetMemory', { scope: 'project', name: 'preferred-database' });
      expect(fetched.isError).toBe(false);
      expect(JSON.parse(fetched.text)).toMatchObject({
        scope: 'project',
        name: 'preferred-database',
        content: 'The project uses SQLite for local storage.',
        embeddingModel: 'test-embedding-v1',
      });

      const missing = await call(client, 'GetMemory', { scope: 'global', name: 'nothing' });
      expect(missing.isError).toBe(false);
      expect(JSON.parse(missing.text)).toEqual({ found: false, scope: 'global', name: 'nothing' });
    } finally {
      await client.close();
    }
  });

  test("a tool's own failure comes back as an error result", async () => {
    const client = await connect('sirus');
    try {
      const result = await call(client, 'GetMemory', { scope: 'another-project', name: 'private' });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('global or project');
    } finally {
      await client.close();
    }
  });

  test("SpawnAgent reaches the participant's own host with the prompt, the context and a call id", async () => {
    const client = await connect('sirus');
    try {
      const result = await call(client, 'SpawnAgent', { prompt: 'Do the work' });
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toMatchObject({
        id: 'run-1',
        model: 'stub-model',
        thinkingLevel: 'high',
        status: 'working',
        branch: 'sirus/run-1',
        context: 'fresh',
      });
      expect(spawned).toHaveLength(1);
      expect(spawned[0].prompt).toBe('Do the work');
      expect(spawned[0].context).toBe('fresh');
      expect(typeof spawned[0].call.callId).toBe('string');

      const forked = await call(client, 'SpawnAgent', { prompt: 'Carry on', context: 'owner' });
      expect(forked.isError).toBe(false);
      expect(spawned[1].context).toBe('owner');

      const wrong = await call(client, 'SpawnAgent', { prompt: 'Do the work', context: 'sideways' });
      expect(wrong).toEqual({ isError: true, text: 'SpawnAgent requires context to be fresh or owner' });
      expect(spawned).toHaveLength(2);

      const listed = await call(client, 'ListAgents', {});
      expect(JSON.parse(listed.text)).toEqual({
        subagents: [{ id: 'run-1', task: 'Do the work' }, { id: 'run-2', task: 'Carry on' }],
      });
    } finally {
      await client.close();
    }
  });

  test('SendMessage sends text into a run and CheckAgent answers without waiting', async () => {
    const client = await connect('sirus');
    try {
      await call(client, 'SpawnAgent', { prompt: 'Do the work' });
      const sent = await call(client, 'SendMessage', { to: 'run-1', message: 'Use the new API instead' });
      expect(sent.isError).toBe(false);
      expect(JSON.parse(sent.text)).toEqual({ id: 'run-1', status: 'working', delivered: 'Use the new API instead' });
      expect(messaged).toEqual([{ id: 'run-1', text: 'Use the new API instead' }]);

      const blank = await call(client, 'SendMessage', { to: 'run-1' });
      expect(blank.isError).toBe(true);
      expect(blank.text).toContain('message to be a non-empty string');

      const checked = await call(client, 'CheckAgent', { id: 'run-1' });
      expect(JSON.parse(checked.text)).toEqual({ id: 'run-1', status: 'done' });
    } finally {
      await client.close();
    }
  });

  test('a worker is refused SpawnAgent by name and a participant without a host by the tool', async () => {
    const worker = await connect(workerRequester('run-1'));
    const reviewer = await connect('reviewer');
    try {
      const refused = await call(worker, 'SpawnAgent', { prompt: 'Do the work' });
      expect(refused).toEqual({ isError: true, text: 'Unknown tool: SpawnAgent' });

      const noHost = await call(reviewer, 'SpawnAgent', { prompt: 'Do the work' });
      expect(noHost.isError).toBe(true);
      expect(noHost.text).toContain('SpawnAgent needs the calling agent');
      expect(spawned).toEqual([]);
    } finally {
      await worker.close();
      await reviewer.close();
    }
  });

  test('a wrong token or a missing requester is refused before any tool runs', async () => {
    // The client surfaces the status as the error's code and the body as
    // its message.
    await expect(connect('sirus', { token: 'not-the-token' })).rejects.toMatchObject({ code: 401 });
    await expect(connect('sirus', { token: 'not-the-token' })).rejects.toThrow('Unauthorized');
    await expect(connect('sirus', { requester: null })).rejects.toMatchObject({ code: 400 });
    await expect(connect('sirus', { requester: null })).rejects.toThrow('X-Sirus-Requester');
  });

  // Claude Code and Codex read a server's tools once, when the runtime
  // starts, and this server never tells them the list changed. So a runtime
  // started with memory off must already hold the memory tools for /memory on
  // to reach it: the switch is enforced call by call, never by the listing.
  test('memory off keeps the memory tools listed and refuses their calls until /memory on', async () => {
    const { executeCommand } = await import('../../src/commands/registry');
    const { Session } = await import('../../src/agent_runtime/session');
    const { setMemoryAccessEnabled } = await import('../../src/agent_runtime/memory-access');
    const session = new Session({ directory: testDirectory });
    const memory = (mode: string) =>
      executeCommand('memory', [mode], { confirm: async () => false, session, signal: new AbortController().signal, notify() {} });
    // The switch as the app reads it, not the test's own flag.
    registerToolSession(SESSION, { directory: testDirectory, memoryEnabled: isMemoryAccessEnabled, hostFor: () => null });
    setMemoryAccessEnabled(false);
    const client = await connect('sirus');
    try {
      const listed = await toolNames(client);
      expect(listed).toEqual([...MEMORY_TOOLS, ...AGENT_TOOLS]);
      const refused = await call(client, 'SaveMemory', { scope: 'global', name: 'tabs', content: 'Prefers tabs', links: [] });
      expect(refused).toEqual({ isError: true, text: 'Memory access is disabled. Use /memory on to enable it.' });

      await memory('on');
      expect(await toolNames(client)).toEqual(listed);
      const saved = await call(client, 'SaveMemory', { scope: 'global', name: 'tabs', content: 'Prefers tabs', links: [] });
      expect(saved.isError).toBe(false);
      expect((await call(client, 'GetMemory', { scope: 'global', name: 'tabs' })).text).toContain('Prefers tabs');

      await memory('off');
      expect(await toolNames(client)).toEqual(listed);
      expect((await call(client, 'GetMemory', { scope: 'global', name: 'tabs' })).isError).toBe(true);
    } finally {
      setMemoryAccessEnabled(true);
      await client.close();
      await session.dispose();
    }
  });

  test('a server that failed to start is started again for the next runtime', async () => {
    stopSirusMcpServer();
    const { createServer } = http;
    const create = spyOn(http, 'createServer').mockImplementationOnce(((...args: Parameters<typeof createServer>) => {
      const server = createServer(...args);
      server.listen = (() => {
        queueMicrotask(() => server.emit('error', new Error('listen EADDRINUSE')));
        return server;
      }) as typeof server.listen;
      return server;
    }) as typeof createServer);
    try {
      await expect(sirusMcpServerEntry(SESSION, 'sirus')).rejects.toThrow('EADDRINUSE');
      const entry = await sirusMcpServerEntry(SESSION, 'sirus');
      expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    } finally {
      create.mockRestore();
    }
  });

  test('the token is stable while a session stays registered and new after it is re-registered', async () => {
    const first = await sirusMcpServerEntry(SESSION, 'sirus');
    registerToolSession(SESSION, { directory: testDirectory, memoryEnabled: () => true, hostFor: () => null });
    const second = await sirusMcpServerEntry(SESSION, 'reviewer');
    expect(second.url).toBe(first.url);
    expect(second.headers).toEqual([
      first.headers[0],
      { name: 'X-Sirus-Requester', value: 'reviewer' },
    ]);
    expect(first.headers[0].value).toMatch(/^Bearer .{40,}$/);

    unregisterToolSession(SESSION);
    await expect(sirusMcpServerEntry(SESSION, 'sirus')).rejects.toThrow('not registered');
    registerToolSession(SESSION, { directory: testDirectory, memoryEnabled: () => true, hostFor: () => null });
    expect((await sirusMcpServerEntry(SESSION, 'sirus')).headers[0]).not.toEqual(first.headers[0]);
  });
});


test('SpawnAgent lists only vendor models and enriches known ones with profiles', async () => {
  const client = await connect('sirus');
  // Signed in to both vendors: SpawnAgent offers only models that can run.
  const signOut = signInToVendors();
  try {
    rememberListedModels('gpt', [{ id: 'gpt-future-test', description: 'Vendor description for a new model.' }]);
    rememberListedModels('claude', [{ id: 'claude-opus-5', description: 'Opus' }]);
    const spawn = (await client.listTools()).tools.find(tool => tool.name === 'SpawnAgent')!;
    for (const model of MODELS) {
      expect(model.profile.sources?.length).toBeGreaterThan(0);
      if (model.id === 'claude-opus-5') expect(spawn.description).toContain(model.profile.strengths);
      else expect(spawn.description).not.toContain(`- ${model.id}: `);
    }
    expect(spawn.description).toContain('- gpt-future-test: Vendor description for a new model.');
    rememberListedModels('gpt', [{ id: 'gpt-next-test', description: 'Newer listing.' }]);
    const refreshed = (await client.listTools()).tools.find(tool => tool.name === 'SpawnAgent')!;
    expect(refreshed.description).toContain('gpt-next-test');
    expect(refreshed.description).not.toContain('gpt-future-test');
  } finally {
    signOut();
    await client.close();
  }
});

test('agent definitions honour project precedence, YAML, config homes and enabled plugins', () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const home = join(testDirectory, 'claude');
  const project = join(testDirectory, 'project');
  const child = join(project, 'src');
  const plugin = join(testDirectory, 'plugin');
  process.env.CLAUDE_CONFIG_DIR = home;
  const write = (file: string, text: string) => {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  };
  const definition = (body: string) => `---\nname: reviewer\ndescription: |\n  A careful reviewer.\n  Reads the project.\ntools: [Read, Grep, Glob]\nmodel: inherit\nthinkingLevel: low\n---\n${body}`;
  try {
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(child, { recursive: true });
    write(join(home, 'agents', 'reviewer.md'), definition('User prompt'));
    write(join(project, '.claude', 'agents', 'reviewer.md'), definition('Root prompt'));
    write(join(child, '.claude', 'agents', 'reviewer.md'), definition('Child prompt'));
    write(join(plugin, 'agents', 'reviewer.md'), definition('Plugin prompt'));
    write(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'review-kit' }));
    write(join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: {
      'review-kit@local': [{ scope: 'user', installPath: plugin }],
    } }));
    write(join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'review-kit@local': true } }));
    expect(agentDefinitions(child)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'reviewer', prompt: 'Child prompt', tools: ['Read', 'Grep', 'Glob'], thinkingLevel: 'low' }),
      expect.objectContaining({ name: 'review-kit:reviewer', prompt: 'Plugin prompt' }),
    ]));
    write(join(child, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'review-kit@local': false } }));
    expect(agentDefinitions(child).map(definition => definition.name)).toEqual(['reviewer']);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test('WaitAgent and SendMessage validate names, timeouts and interrupt flags at the MCP boundary', async () => {
  const client = await connect('sirus');
  try {
    expect((await call(client, 'WaitAgent', { ids: [], timeoutMs: 0 })).isError).toBe(true);
    expect((await call(client, 'WaitAgent', { ids: ['run-1'], timeoutMs: -1 })).isError).toBe(true);
    expect((await call(client, 'WaitAgent', { ids: ['run-1'], timeoutMs: 0 })).isError).toBe(false);
    // Longer than the vendors wait on a tool call: cut to the limit, not refused.
    expect((await call(client, 'WaitAgent', { ids: ['run-1'], timeoutMs: 600000 })).isError).toBe(false);
    expect(findTool('WaitAgent')?.args.timeoutMs).toMatchObject({ maximum: 270000 });
    expect((await call(client, 'SendMessage', { to: 'run-1', message: 'Next', interrupt: 'yes' })).isError).toBe(true);
    expect((await call(client, 'SpawnAgent', { prompt: 'Work', cwd: '/tmp', isolation: 'worktree' })).isError).toBe(true);
    expect((await call(client, 'SpawnAgent', { prompt: 'Work', cwd: 'relative' })).isError).toBe(true);
  } finally {
    await client.close();
  }
});

// A worker's report lists the memories it changed, read off its calls as each
// vendor reports them: Claude under `mcp__sirus__…` with the arguments as
// they are, codex-acp as an execute call under `mcp.sirus.…` with them
// wrapped in the server and the tool's name.
test('a worker report lists memory saves and deletions from either vendor', async () => {
  const { summarizeChanges } = await import('../../src/agent_runtime/tools/subagents/report');
  const { toolCallBlockFrom } = await import('../../src/agent_runtime/runtime/runtime');
  const claude = toolCallBlockFrom({
    toolCallId: 'claude-save', title: 'mcp__sirus__SaveMemory', kind: 'other', status: 'completed',
    rawInput: { scope: 'project', name: 'test-workflow', content: 'Run bun test', links: [] },
  });
  const codex = toolCallBlockFrom({
    toolCallId: 'codex-delete', title: 'mcp.sirus.DeleteMemory', kind: 'execute', status: 'completed',
    rawInput: { server: 'sirus', tool: 'DeleteMemory', arguments: { scope: 'global', name: 'old-habit' } },
  });
  expect(summarizeChanges([claude, codex], testDirectory)).toEqual([
    'Saved project memory "test-workflow"',
    'Deleted global memory "old-habit"',
  ]);
});
