import * as doctor from '../src/doctor';
import { openSettings } from '../src/persistence/settings';
import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCliArguments, resolveResumeSelection, runCli, runPrint } from '../src/cli';
import packageManifest from '../package.json';
import { Session, type SessionSnapshot } from '../src/agent_runtime/session';
import { SavedSession, deleteSessionSnapshot, loadSessionRevision, loadSessionSnapshots, saveSessionSnapshot } from '../src/persistence/sessions';
import { holdsSession } from '../src/persistence/sessionOwners';
import * as owners from '../src/persistence/sessionOwners';
import { otherWindow } from './support/window';
import { bindScriptedRuntime, unbindRuntime } from './support/runtime';
import { toolCallBlockFrom } from '../src/agent_runtime/runtime/runtime';
import { stopSirusMcpServer } from '../src/agent_runtime/tools/server';
import * as discoveryModule from '../src/agent_runtime/providers/discovery';
import { rememberListedModels } from '../src/agent_runtime/providers/catalog';
import { enableCheckpoints } from '../src/checkpoints';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

describe('sirus CLI', () => {
  test('is installed as a package-level executable', () => {
    expect(packageManifest.bin).toEqual({ sirus: 'bin/sirus.js' });
    expect(readFileSync(join(import.meta.dir, '..', packageManifest.bin.sirus), 'utf8'))
      .toStartWith('#!/usr/bin/env node');
    expect(packageManifest.dependencies.bun).toBeDefined();
  });

  test('opens a fresh draft in the current directory by default', () => {
    expect(parseCliArguments([], process.cwd())).toEqual({
      directory: process.cwd(), help: false, version: false, continueSession: false,
      resume: null, prompt: null, print: false, model: null, permissionMode: null,
    });
  });

  test('preserves an existing directory argument, with an optional prompt', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sirus-cli-'));
    const project = join(parent, 'project');
    mkdirSync(project);
    try {
      expect(parseCliArguments(['project'], parent)).toMatchObject({ directory: realpathSync(project), prompt: null });
      expect(parseCliArguments(['project', 'fix it', '--model=gpt-6-sol'], parent)).toMatchObject({
        directory: realpathSync(project), prompt: 'fix it', model: 'gpt-6-sol',
      });
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('treats words and file paths as prompt text', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-'));
    const file = join(directory, 'file.txt');
    writeFileSync(file, 'not a directory');
    try {
      expect(parseCliArguments(['fix', 'it'], directory).prompt).toBe('fix it');
      expect(parseCliArguments([file], directory).prompt).toBe(file);
      expect(parseCliArguments(['--', '--explain'], directory).prompt).toBe('--explain');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('supports resume, continue, print, version and permission mode', () => {
    expect(parseCliArguments(['--help'])).toMatchObject({ directory: null, help: true });
    expect(parseCliArguments(['--version'])).toMatchObject({ version: true });
    expect(parseCliArguments(['-c', '-p', 'fix it', '--permission-mode', 'ask'])).toMatchObject({
      continueSession: true, print: true, prompt: 'fix it', permissionMode: 'ask',
    });
    expect(parseCliArguments(['-r'])).toMatchObject({ resume: '' });
    expect(parseCliArguments(['--resume', 'a name'])).toMatchObject({ resume: 'a name' });
    expect(parseCliArguments(['--resume=abc', '-p', 'next'])).toMatchObject({ resume: 'abc', print: true, prompt: 'next' });
    expect(() => parseCliArguments(['--permission-mode', 'plan'])).toThrow('Unknown permission mode');
    expect(() => parseCliArguments(['--model'])).toThrow('requires a value');
    expect(() => parseCliArguments(['--unknown'])).toThrow('Unknown option');
    expect(() => parseCliArguments(['-c', '-r'])).toThrow('either');
    expect(() => parseCliArguments(['-p', '-r'])).toThrow('name or id');
  });

  test('continues the most recent project session and resolves unambiguous names or ids', () => {
    const snapshot = (id: string, name: string, directory: string, updatedAt: number): SessionSnapshot => ({
      id, name, directory, updatedAt, participants: [{ name: 'sirus', model: 'gpt-6-sol' }],
      defaultModel: { name: 'sirus', model: 'gpt-6-sol' }, messages: [],
    });
    const sessions = [snapshot('abc-1', 'Fix build', '/one', 10), snapshot('def-2', 'Fix tests', '/two', 30),
      snapshot('ghi-3', 'New feature', '/one', 20)].map(item => new SavedSession(item, 'revision'));
    const options = { directory: '/one', continueSession: true, resume: null };
    expect(resolveResumeSelection(sessions, options)?.getId()).toBe('ghi-3');
    expect(resolveResumeSelection(sessions, { ...options, directory: '/empty' })).toBeNull();
    const resume = (query: string) => resolveResumeSelection(sessions, { ...options, continueSession: false, resume: query });
    expect(resume('def-2')?.getName()).toBe('Fix tests');
    expect(resume('FIX BUILD')?.getId()).toBe('abc-1');
    expect(resume('ghi')?.getName()).toBe('New feature');
    expect(resume('') === null).toBe(true);
    expect(() => resume('Fix')).toThrow('Several sessions');
    expect(() => resume('unknown')).toThrow('No session matches');
  });

  test('print runs one prompt, declines interactive requests, saves only its session and disposes the runtime', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-print-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-print';
    const binding = bindScriptedRuntime(model, async (input, emit, options, signal) => {
      expect(input.text).toContain('say hello');
      const permission = await options.onPermission({
        toolCall: toolCallBlockFrom({ toolCallId: 'edit', title: 'Edit' }),
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }],
      }, signal);
      expect(permission.outcome).toEqual({ outcome: 'selected', optionId: 'no' });
      const answer = await options.onElicitation!({
        sessionId: 'runtime-session', mode: 'form', message: 'Which?', requestedSchema: { type: 'object', properties: { choice: { type: 'string' } } },
      }, signal);
      expect(answer.action).toBe('decline');
      emit({ type: 'text', text: 'Hello.' });
    });
    const existing = new Session({ directory, model, name: 'Earlier', messages: [{ role: 'user', content: [{ type: 'text', text: 'earlier' }] }] });
    saveSessionSnapshot(existing.toSnapshot());
    try {
      let output = '';
      await runPrint(parseCliArguments(['-p', '--model', model, 'say hello'], directory), 'say hello', text => { output += text; });
      expect(output).toBe('Hello.\n');
      expect(binding.runtimes).toHaveLength(1);
      expect(binding.runtimes[0].disposed).toBe(true);
      const saved = loadSessionSnapshots(undefined, directory);
      expect(saved.snapshots).toHaveLength(2);
      expect(saved.snapshots.find(item => item.id === existing.getId())?.messages).toHaveLength(1);
      expect(saved.snapshots.find(item => item.id !== existing.getId())?.messages).toHaveLength(2);
    } finally {
      await existing.dispose();
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // A run ends with the agent's turn and what was queued: a worker the agent
  // left running is stopped with the session, not waited for.
  test('print ends without waiting for a worker the agent left running', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-worker-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-worker';
    const binding = bindScriptedRuntime(model, async (input, emit, options, signal) => {
      // The worker works until it is stopped.
      if (input.text.includes('Work in the background')) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return 'cancelled';
      }
      // The agent starts it as a vendor runtime would, over the session's own
      // MCP server.
      const server = options.mcpServer!;
      const client = new Client({ name: 'cli-print-worker-test', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])) },
      }));
      try {
        await client.callTool({ name: 'SpawnAgent', arguments: { prompt: 'Work in the background', context: 'fresh' } });
      } finally {
        await client.close();
      }
      emit({ type: 'text', text: 'Started.' });
    });
    try {
      let output = '';
      await runPrint(parseCliArguments(['-p', '--model', model, 'start a worker'], directory), 'start a worker', text => { output += text; });
      expect(output).toBe('Started.\n');
      expect(binding.runtimes).toHaveLength(2);
      expect(binding.runtimes.every(runtime => runtime.disposed)).toBe(true);
    } finally {
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // A prompt given to --print is read as a typed one is: its commands run and
  // say what they say, and only what is left goes to the agent.
  test('print runs the commands a prompt holds, as a typed prompt does', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-commands-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-commands';
    const binding = bindScriptedRuntime(model, (input, emit) => { emit({ type: 'text', text: `Heard: ${input.text}` }); });
    try {
      let output = '';
      await runPrint(parseCliArguments(['-p', '--model', model, '/status'], directory), '/status', text => { output += text; });
      expect(output).toContain(`Sirus ${packageManifest.version}`);
      expect(binding.runtimes.flatMap(runtime => runtime.prompts)).toEqual([]);
      output = '';
      await runPrint(parseCliArguments(['-p', '--model', model], directory), '/permissions ask say hello', text => { output += text; });
      expect(output).toContain('Heard: say hello');
      expect(loadSessionSnapshots(undefined, directory).snapshots.map(snapshot => snapshot.permissionMode)).toEqual(['ask']);
      // Named, as a window names a new session, from what went to the agent.
      expect(loadSessionSnapshots(undefined, directory).snapshots.map(snapshot => snapshot.name)).toEqual(['say hello']);
    } finally {
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Nobody is there to confirm a command's question: as with a picker, the
  // run ends saying so, rather than going on as if the answer were no.
  test('print ends the run on a command that asks for confirmation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-confirm-'));
    const project = join(directory, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'file.txt'), 'before');
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = join(directory, 'data');
    const model = 'test-cli-confirm';
    bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Done.' }); });
    enableCheckpoints();
    try {
      await runPrint(parseCliArguments(['-p', '--model', model, 'first turn'], project), 'first turn', () => {});
      const [saved] = loadSessionSnapshots(undefined, realpathSync(project)).snapshots;
      expect(saved.checkpoints).toHaveLength(1);
      let output = '';
      await expect(runPrint(parseCliArguments(['-p', '--resume', saved.id], project), '/rewind 1 files', text => { output += text; }))
        .rejects.toThrow('--print cannot ask you to confirm');
      expect(output).toBe('');
    } finally {
      enableCheckpoints(false);
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('print refuses a session another window owns, and lets go of the one it runs when it is done', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-owned-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-owned';
    const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Earlier question' }] }];
    const owned = new Session({ id: 'owned', directory, model, name: 'Owned elsewhere', messages });
    const free = new Session({ id: 'free', directory, model, name: 'Free', messages });
    saveSessionSnapshot(owned.toSnapshot());
    saveSessionSnapshot(free.toSnapshot());
    const revision = loadSessionRevision(owned.getId());
    bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Done.' }); });
    const window = await otherWindow(owned.getId(), directory);
    try {
      await expect(runPrint(parseCliArguments(['-p', '--resume', 'owned', 'next'], directory), 'next', () => {}))
        .rejects.toThrow('Owned elsewhere is open in another Sirus window');
      expect(loadSessionRevision(owned.getId())).toBe(revision);
      // A session nobody owns is run, and let go of at the end.
      await runPrint(parseCliArguments(['-p', '--resume', 'free', 'next'], directory), 'next', () => {});
      expect(loadSessionSnapshots(undefined, directory).snapshots.find(item => item.id === 'free')?.messages).toHaveLength(3);
      expect(holdsSession('free')).toBe(false);
    } finally {
      window.kill();
      await owned.dispose();
      await free.dispose();
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('print says a session deleted before it could be claimed is gone, and runs nothing from the copy it listed', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-gone-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-gone';
    const gone = new Session({ id: 'gone', directory, model, name: 'Deleted meanwhile',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Earlier question' }] }] });
    saveSessionSnapshot(gone.toSnapshot());
    let turns = 0;
    bindScriptedRuntime(model, (_input, emit) => { turns++; emit({ type: 'text', text: 'Done.' }); });
    // Another window deletes it after this run listed it and before its claim.
    const claim = owners.claimSession;
    const claims = spyOn(owners, 'claimSession').mockImplementation((id, dataDirectory) => {
      if (typeof id === 'string') deleteSessionSnapshot(id, dataDirectory);
      return claim(id, dataDirectory);
    });
    try {
      await expect(runPrint(parseCliArguments(['-p', '--resume', 'gone', 'next'], directory), 'next', () => {}))
        .rejects.toThrow('Deleted meanwhile was deleted outside this window.');
      expect(turns).toBe(0);
      expect(holdsSession('gone')).toBe(false);
    } finally {
      claims.mockRestore();
      await gone.dispose();
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('print says why a session whose file it cannot read cannot be resumed, and leaves the file as it is', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-damaged-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-damaged';
    let turns = 0;
    bindScriptedRuntime(model, (_input, emit) => { turns++; emit({ type: 'text', text: 'Done.' }); });
    const file = join(directory, 'sessions', 'session-damaged.json');
    mkdirSync(join(directory, 'sessions'), { recursive: true });
    writeFileSync(file, '{ not json');
    // One asked for by the name its file still gives it, as the sidebar lists it.
    const named = join(directory, 'sessions', 'session-named.json');
    writeFileSync(named, JSON.stringify({ id: 'named', name: 'Written by a newer build', version: 99 }));
    try {
      await expect(runPrint(parseCliArguments(['-p', '--model', model, '--resume', 'damaged', 'next'], directory), 'next', () => {}))
        .rejects.toThrow(`session-damaged.json can't be opened. Its contents are not a session this Sirus can read`);
      await expect(runPrint(parseCliArguments(['-p', '--model', model, '--resume', 'newer build', 'next'], directory), 'next', () => {}))
        .rejects.toThrow(`Written by a newer build can't be opened. Its contents are not a session this Sirus can read`);
      expect(turns).toBe(0);
      expect(holdsSession('damaged')).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('{ not json');
    } finally {
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('print says why the session it ran could not be saved', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-unsaved-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-unsaved';
    const kept = new Session({ id: 'kept', directory, model, name: 'Kept',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Earlier question' }] }] });
    saveSessionSnapshot(kept.toSnapshot());
    const sessions = join(directory, 'sessions');
    // Nothing new can be written there once the turn starts.
    bindScriptedRuntime(model, (_input, emit) => { chmodSync(sessions, 0o500); emit({ type: 'text', text: 'Done.' }); });
    const errors = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runPrint(parseCliArguments(['-p', '--resume', 'kept', 'next'], directory), 'next', () => {});
      expect(errors.mock.calls.map(([text]) => String(text))).toContain('sirus: Could not save Kept: the disk refused the write.\n');
    } finally {
      errors.mockRestore();
      chmodSync(sessions, 0o700);
      await kept.dispose();
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // There is no built-in model to print with: a run with no --model starts on
  // a model a signed-in vendor lists, asking for the lists first when none is
  // kept yet, and with no vendor signed in it asks for a sign-in and keeps
  // nothing.
  test('print starts on a signed-in vendor’s model, looking the list up first, and asks for a sign-in without one', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-starting-'));
    const previous = { data: process.env.SIRUS_DATA_DIR, key: process.env.ANTHROPIC_API };
    process.env.SIRUS_DATA_DIR = directory;
    delete process.env.ANTHROPIC_API;
    const model = 'test-cli-listed-claude';
    bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Hello.' }); });
    const discovery = spyOn(discoveryModule, 'discoverModels').mockImplementation(async () => {
      if (!process.env.ANTHROPIC_API) return false;
      rememberListedModels('claude', [{ id: model, description: 'Listed' }]);
      return true;
    });
    try {
      await expect(runPrint(parseCliArguments(['-p', 'hello'], directory), 'hello', () => {}))
        .rejects.toThrow('No vendor is signed in yet. Use /login to sign in to Claude or Codex, or add an API key.');
      expect(loadSessionSnapshots(undefined, directory).snapshots).toHaveLength(0);
      process.env.ANTHROPIC_API = 'test-claude-key';
      let output = '';
      await runPrint(parseCliArguments(['-p', 'hello'], directory), 'hello', text => { output += text; });
      expect(output).toBe('Hello.\n');
      expect(loadSessionSnapshots(undefined, directory).snapshots[0]?.defaultModel.model).toBe(model);
    } finally {
      discovery.mockRestore();
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous.key === undefined) delete process.env.ANTHROPIC_API;
      else process.env.ANTHROPIC_API = previous.key;
      if (previous.data === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous.data;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('print says so where the data directory will not keep claims', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-unkept-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-unkept';
    const owners = join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    chmodSync(owners, 0o500);
    bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Done.' }); });
    const errors = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runPrint(parseCliArguments(['-p', '--model', model, 'hello'], directory), 'hello', () => {});
      expect(errors.mock.calls.map(([text]) => String(text)).join('')).toContain('Sirus cannot keep track of which window has each session');
    } finally {
      errors.mockRestore();
      chmodSync(owners, 0o700);
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('print resumes without printing earlier replies and persists a failed turn', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-cli-resume-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'test-cli-resume';
    const session = new Session({ directory, model, name: 'Named conversation', messages: [
      { role: 'user', content: [{ type: 'text', text: 'Earlier question' }] },
      { role: 'assistant', participant: 'sirus', content: [{ type: 'text', text: 'Earlier reply' }] },
    ] });
    saveSessionSnapshot(session.toSnapshot());
    bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'New reply' }); });
    try {
      const options = parseCliArguments(['-p', '--resume', session.getId(), 'next'], directory);
      let output = '';
      await runPrint(options, 'next', text => { output += text; });
      expect(output).toBe('New reply\n');
      expect(loadSessionSnapshots(undefined, directory).snapshots).toHaveLength(1);
      bindScriptedRuntime(model, () => { throw new Error('Turn failed'); });
      await expect(runPrint(options, 'another', () => {})).rejects.toThrow('Turn failed');
      const saved = loadSessionSnapshots(undefined, directory).snapshots[0];
      expect(saved.messages.filter(message => message.role === 'user')).toHaveLength(3);
      const previousExitCode = process.exitCode;
      const previousHandlers = process.listenerCount('SIGINT');
      const cancelled = bindScriptedRuntime(model, () => { process.emit('SIGINT'); });
      try {
        await expect(runPrint(options, 'cancel this turn', () => {})).rejects.toThrow('Cancelled');
        expect(process.exitCode).toBe(130);
        expect(process.listenerCount('SIGINT')).toBe(previousHandlers);
        expect(cancelled.runtimes[0].disposed).toBe(true);
      } finally {
        process.exitCode = previousExitCode ?? 0;
      }
    } finally {
      await session.dispose();
      unbindRuntime(model);
      stopSirusMcpServer();
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

});


describe('doctor', () => {
  test('reports versions, configured profiles, storage and git without exposing credentials', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-doctor-'));
    const previous = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    try {
      openSettings().set({ providerSources: {
        claude: [{ id: 'api', type: 'api', key: 'secret-api-key' }, { id: 'work', type: 'subscription', profile: 'work' }],
        gpt: [{ id: 'default', type: 'subscription', profile: 'default' }],
      } });
      const checks = await doctor.runDoctor(directory, undefined, async (command, args, env, cwd) => {
        expect(cwd).toBe(directory);
        if (args[0] === '--version') return { code: 0, stdout: command === process.execPath ? '1.4.0' : '2.3.4', stderr: '' };
        if (args[0] === 'auth') {
          expect(env.CLAUDE_CONFIG_DIR).toBe(join(directory, 'subscriptions', 'claude', 'work'));
          expect(env.ANTHROPIC_API_KEY).toBeUndefined();
          return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', token: 'secret-token' }), stderr: '' };
        }
        if (args[0] === 'login') return { code: 0, stdout: '', stderr: 'Logged in using ChatGPT' };
        return { code: 0, stdout: 'true\n', stderr: '' };
      });
      expect(checks.every(check => check.status === 'ok')).toBe(true);
      const output = doctor.formatDoctor(checks);
      for (const name of ['Bun', 'claude-agent-acp', 'codex-acp', 'Claude Code', 'Codex', 'Claude login (work)', 'Codex login', 'Data directory', 'Git']) expect(output).toContain(name);
      expect(output).toContain('validity not checked');
      expect(output).not.toContain('secret');
    } finally {
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('reports old Bun, failed binaries, signed-out vendors and inaccessible data', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-doctor-'));
    const previous = process.env.SIRUS_DATA_DIR;
    writeFileSync(join(directory, 'file'), 'not a directory');
    process.env.SIRUS_DATA_DIR = join(directory, 'file', 'data');
    try {
      const checks = await doctor.runDoctor(directory, undefined, async (command, args) => {
        if (command === process.execPath) return { code: 0, stdout: '1.0.0', stderr: '' };
        if (command === 'git') return { code: 0, stdout: args[0] === '--version' ? 'git version 2.40.0' : 'false', stderr: '' };
        return { code: 1, stdout: 'secret-output', stderr: 'secret-error' };
      });
      expect(checks.find(check => check.name === 'Bun')).toMatchObject({ status: 'error' });
      expect(checks.find(check => check.name === 'Claude Code')).toMatchObject({ status: 'error' });
      expect(checks.find(check => check.name === 'Data directory')).toMatchObject({ status: 'error' });
      expect(checks.find(check => check.name === 'Git')).toMatchObject({ status: 'warning' });
      expect(checks.filter(check => check.name.includes('login')).every(check => check.status === 'warning')).toBe(true);
      expect(doctor.formatDoctor(checks)).not.toContain('secret');
      const controller = new AbortController();
      controller.abort();
      await expect(doctor.runDoctor(directory, controller.signal)).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('CLI doctor prints checks, exits unsuccessfully for errors and rejects arguments', async () => {
    const checks: doctor.DoctorCheck[] = [{ name: 'Bun', status: 'error', detail: 'missing' }];
    const run = spyOn(doctor, 'runDoctor').mockResolvedValue(checks);
    const output = spyOn(process.stdout, 'write').mockImplementation(() => true);
    const previous = process.exitCode;
    try {
      await runCli(['doctor']);
      expect(run).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith(`${doctor.formatDoctor(checks)}\n`);
      expect(process.exitCode).toBe(1);
      await expect(runCli(['doctor', 'extra'])).rejects.toThrow('Usage: sirus doctor');
      expect(parseCliArguments(['--', 'doctor']).prompt).toBe('doctor');
    } finally {
      process.exitCode = previous;
      run.mockRestore();
      output.mockRestore();
    }
  });
});
