import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { createElement } from 'react';
import { render } from 'ink';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import * as updater from '../../src/updater';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Session } from '../../src/agent_runtime/session';
import * as naming from '../../src/agent_runtime/session/naming';
import { providerFor } from '../../src/agent_runtime/providers';
import { asSignedIn, bindScriptedRuntime, signInToVendors, textTurn, unbindRuntime } from '../support/runtime';
import { isAbortError } from '../../src/abort';
import App, { PERSIST_DELAY_MS, REFRESH_MS, createWorkspace, nextSessionName, selectedOf, startSession } from '../../src/frontend/app';
import { changeModel } from '../../src/commands/agents/behavior';
import { rememberListedModels } from '../../src/agent_runtime/providers/catalog';
import { openSettings } from '../../src/persistence/settings';
import { appendPromptHistory, readPromptHistory } from '../../src/persistence/promptHistory';
import { enableCheckpoints } from '../../src/checkpoints';
import * as sessionFile from '../../src/persistence/sessions';
import {
  SavedSession, deleteSessionSnapshot, loadSavedSessions, loadSessionRevision, loadSessionSnapshot, loadSessionSnapshots, saveSessionSnapshot,
  saveSessionSnapshots,
} from '../../src/persistence/sessions';
import { PHONE_SERVER, foreignOwner, holdsSession } from '../../src/persistence/sessionOwners';
import * as sessionOwners from '../../src/persistence/sessionOwners';
import * as processStart from '../../src/persistence/processStart';
import * as remote from '../../src/remote';
import { viewOf } from '../../src/remote/view';
import * as keepAwake from '../../src/keepAwake';
import type { CliOptions } from '../../src/cli';
import type { SessionSnapshot } from '../../src/agent_runtime/session';
import { claimFromAnotherWindow, crash, deleteFrom, letGoFrom, otherWindow, quit, renameFrom } from '../support/window';

// The model the sessions these tests build are saved with, and run on where a
// scripted runtime is bound to it.
const SESSION_MODEL = 'gpt-5.6-luna';

describe('app workspace startup', () => {
  let settingsDirectory: string;
  let previousDirectory: string | undefined;
  beforeEach(() => {
    settingsDirectory = mkdtempSync(join(tmpdir(), 'sirus-workspace-'));
    previousDirectory = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = settingsDirectory;
    rememberListedModels('gpt', [{ id: 'gpt-6-sol', description: 'Sol' }]);
    rememberListedModels('claude', [{ id: 'claude-haiku-4-5', description: 'Haiku' }]);
  });
  afterEach(() => {
    if (previousDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
    else process.env.SIRUS_DATA_DIR = previousDirectory;
    rmSync(settingsDirectory, { recursive: true, force: true });
  });
  test.each([
    ['legacy', '\u0003'],
    ['Kitty', '\u001b[99;5u'],
    ['Kitty press', '\u001b[99;5:1u'],
    ['Kitty repeat', '\u001b[99;5:2u'],
  ])('%s Ctrl+C exits only on the second press', async (_name, sequence) => {
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true, setRawMode() {}, ref() {}, unref() {},
    });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 });
    stdout.resume();
    const app = render(createElement(App, { launchDirectory: settingsDirectory }), {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    let exited = false;
    const exit = app.waitUntilExit().then(() => { exited = true; });
    const flush = async () => {
      await new Promise(resolve => setImmediate(resolve));
      await app.waitUntilRenderFlush();
    };
    // The second press counts only within a second of the first; the clock
    // stands still so a busy machine can't spread the presses further apart.
    setSystemTime(new Date(2026, 8, 30, 12));
    try {
      await flush();
      // Plain typing, other shortcuts, and releasing Ctrl+C must not quit.
      for (const input of ['c', '\u001b[99u', '\u0015', '\u001b[99;5:3u']) {
        stdin.write(input);
        await flush();
        expect(exited).toBe(false);
      }
      stdin.write(sequence);
      await flush();
      expect(exited).toBe(false);
      stdin.write(sequence);
      await flush();
      expect(exited).toBe(true);
      await exit;
    } finally {
      setSystemTime();
      app.unmount();
      stdin.destroy();
      stdout.destroy();
      update.mockRestore();
    }
  });

  test('new sessions keep the saved or starting model through the first prompt', async () => {
    const name = spyOn(naming, 'generateSessionName').mockResolvedValue(null);
    const preferred = 'claude-fable-5-1';
    providerFor('gpt').sources.addApiKey('test-openai-key');
    providerFor('claude').sources.addApiKey('test-anthropic-key');
    const startingRuntime = bindScriptedRuntime('claude-haiku-4-5', textTurn('Done'));
    const preferredRuntime = bindScriptedRuntime(preferred, textTurn('Done'));
    try {
      for (const preference of [null, preferred]) {
        expect(openSettings().set({ sirusModel: preference })).toBe(true);
        const { draftSession } = createWorkspace([], settingsDirectory);
        const model = preference ?? 'claude-haiku-4-5';
        expect(draftSession.getModel()).toBe(model);
        await draftSession.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Review this project' }] });
        expect(draftSession.getModel()).toBe(model);
        expect(draftSession.toSnapshot().defaultModel.model).toBe(model);
      }
      expect(startingRuntime.starts).toHaveLength(1);
      expect(preferredRuntime.starts).toHaveLength(1);
    } finally {
      name.mockRestore();
      unbindRuntime('claude-haiku-4-5');
      unbindRuntime(preferred);
    }
  });

  // There is no built-in model. A new session starts on the saved default
  // when it can run; else on the first model a vendor the user is signed in
  // to lists, Claude's before Codex's and each in the vendor's own order,
  // which puts its recommended model first; and on no model at all while no
  // vendor is signed in.
  test('a new session starts on what the user can run, and on no model without a sign-in', () => {
    rememberListedModels('gpt', [{ id: 'gpt-6-sol', description: 'Sol' }, { id: 'gpt-6-luna', description: 'Luna' }]);
    rememberListedModels('claude', [{ id: 'opus[1m]', description: 'Opus' }, { id: 'claude-haiku-4-5', description: 'Haiku' }]);
    const starting = (preference: string | null) => {
      expect(openSettings().set({ sirusModel: preference })).toBe(true);
      const { draftSession } = createWorkspace([], settingsDirectory);
      expect(draftSession.getNotice()).toBeNull();
      return draftSession.getModel();
    };
    expect(starting(null)).toBe('');
    expect(starting('gpt-6-luna')).toBe('');
    const codex = providerFor('gpt').sources.addApiKey('test-openai-key');
    expect(starting(null)).toBe('gpt-6-sol');
    expect(starting('gpt-6-luna')).toBe('gpt-6-luna');
    expect(starting('claude-haiku-4-5')).toBe('gpt-6-sol');
    providerFor('claude').sources.addApiKey('test-anthropic-key');
    expect(starting(null)).toBe('opus[1m]');
    expect(starting('gpt-6-luna')).toBe('gpt-6-luna');
    providerFor('gpt').sources.remove(codex.id);
    expect(starting('gpt-6-luna')).toBe('opus[1m]');
  });

  // An empty session with no model to run says to sign in when prompted, and
  // takes the model a new session would start on once there is one to run.
  test('an empty session without a model asks for a sign-in, and follows the first sign-in', async () => {
    rememberListedModels('claude', [{ id: 'opus[1m]', description: 'Opus' }]);
    const binding = bindScriptedRuntime('opus[1m]', textTurn('Ready'));
    const { draftSession } = createWorkspace([], settingsDirectory);
    try {
      expect(draftSession.getModel()).toBe('');
      // The phone shows no model, as the terminal does.
      expect(viewOf(draftSession, 'sirus').header.participants[0]).not.toHaveProperty('model');
      await expect(draftSession.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Hello' }] }))
        .rejects.toThrow('No vendor is signed in yet. Use /login to sign in to Claude or Codex, or add an API key.');
      expect(draftSession.isEmpty()).toBe(true);
      expect(draftSession.getNotice()).toBeNull();
      providerFor('claude').sources.addApiKey('test-anthropic-key');
      await draftSession.warmup();
      expect(draftSession.getModel()).toBe('opus[1m]');
      expect(binding.starts).toHaveLength(1);
    } finally {
      await draftSession.dispose();
      unbindRuntime('opus[1m]');
    }
  });

  // An empty session runs on the model a new session would start on until
  // one is chosen on it, so how the window got to a state does not change
  // what it runs: signing out of the last vendor leaves an open draft with no
  // model, as a fresh start in that state has none, and nothing to send.
  test('signing out of the last vendor leaves an open draft with no model', async () => {
    rememberListedModels('claude', [{ id: 'opus[1m]', description: 'Opus' }, { id: 'sonnet', description: 'Sonnet' }]);
    const claude = providerFor('claude').sources.addApiKey('test-anthropic-key');
    expect(openSettings().set({ sirusModel: 'opus[1m]' })).toBe(true);
    const { draftSession } = createWorkspace([], settingsDirectory);
    // The terminal and the phone redraw a session when it changes.
    let changes = 0;
    const stopWatching = draftSession.subscribe(() => { changes++; });
    // What /new opens from the draft is a draft as well.
    const next = draftSession.successor('Session 2');
    try {
      expect(draftSession.getModel()).toBe('opus[1m]');
      expect(next.getModel()).toBe('opus[1m]');
      providerFor('claude').sources.remove(claude.id);
      expect(openSettings().get('sirusModel')).toBeNull();
      expect(changes).toBeGreaterThan(0);
      await draftSession.warmup();
      expect(draftSession.getModel()).toBe('');
      expect(next.getModel()).toBe('');
      expect(viewOf(draftSession, 'sirus').header.participants[0]).not.toHaveProperty('model');
      await expect(draftSession.sendMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] }))
        .rejects.toThrow('No vendor is signed in yet. Use /login to sign in to Claude or Codex, or add an API key.');
      expect(draftSession.isEmpty()).toBe(true);
      expect(openSettings().get('sirusModel')).toBeNull();
    } finally {
      stopWatching();
      await draftSession.dispose();
      await next.dispose();
    }
  });

  // On an empty draft, choosing @sirus's model is saving the default, so the
  // draft goes on following the default: signing out of its vendor forgets
  // it, and the draft moves to a model of a vendor still signed in, or to none
  // once none is. A model given for one run (`--model`) saves no default, and
  // moves on as well: an empty session is never left on a vendor signed out.
  test('a model chosen on a draft is the default, and signing out of its vendor moves the draft on', async () => {
    rememberListedModels('claude', [{ id: 'opus[1m]', description: 'Opus' }, { id: 'sonnet', description: 'Sonnet' }]);
    const claude = providerFor('claude').sources.addApiKey('test-anthropic-key');
    const codex = providerFor('gpt').sources.addApiKey('test-openai-key');
    const { draftSession } = createWorkspace([], settingsDirectory);
    const forThisRun = createWorkspace([], settingsDirectory).draftSession;
    try {
      expect(draftSession.getModel()).toBe('opus[1m]');
      changeModel('sirus', 'sonnet', draftSession);
      expect(openSettings().get('sirusModel')).toBe('sonnet');
      expect(draftSession.getModel()).toBe('sonnet');
      forThisRun.changeParticipantModel('sirus', 'opus[1m]');
      expect(openSettings().get('sirusModel')).toBe('sonnet');
      providerFor('claude').sources.remove(claude.id);
      expect(openSettings().get('sirusModel')).toBeNull();
      expect(draftSession.getModel()).toBe('gpt-6-sol');
      expect(forThisRun.getModel()).toBe('gpt-6-sol');
      providerFor('gpt').sources.remove(codex.id);
      for (const draft of [draftSession, forThisRun]) {
        expect(draft.getModel()).toBe('');
        expect(viewOf(draft, 'sirus').header.participants[0]).not.toHaveProperty('model');
        await expect(draft.sendMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] }))
          .rejects.toThrow('No vendor is signed in yet. Use /login to sign in to Claude or Codex, or add an API key.');
        expect(draft.isEmpty()).toBe(true);
      }
      expect(openSettings().get('sirusModel')).toBeNull();
    } finally {
      await draftSession.dispose();
      await forThisRun.dispose();
    }
  });

  // An empty session never sits on a model of a vendor the user is signed out
  // of, however it came by its model: /new and /clear from a conversation
  // keep the conversation's, and a rewind to before the first prompt leaves
  // it too. Signing out of that vendor moves each to the model a new session
  // would start on, and to none once no vendor is signed in, as a fresh start
  // in that state is; signing back in before a prompt gives it back, to a
  // session /new opened from one that had moved too. Its first prompt keeps
  // the model it ran on, and a conversation stays on it.
  test('an empty session holding a model moves off it when its vendor is signed out', async () => {
    const name = spyOn(naming, 'generateSessionName').mockResolvedValue(null);
    rememberListedModels('claude', [{ id: 'opus[1m]', description: 'Opus' }, { id: 'sonnet', description: 'Sonnet' }]);
    const claude = providerFor('claude').sources.addApiKey('test-anthropic-key');
    const codex = providerFor('gpt').sources.addApiKey('test-openai-key');
    const project = mkdtempSync(join(tmpdir(), 'sirus-held-'));
    enableCheckpoints();
    bindScriptedRuntime('sonnet', textTurn('Done'));
    const conversation = new Session({ model: 'sonnet', directory: project });
    await conversation.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });
    unbindRuntime('sonnet');
    const [checkpoint] = conversation.getCheckpoints();
    const rewound = Session.fromSnapshot((await conversation.rewind(checkpoint!.id, { files: false, chat: true })).fork!);
    const next = conversation.successor('Session 2');
    const answering = bindScriptedRuntime('gpt-6-sol', textTurn('Done'));
    const later = conversation.successor('Session 3');
    let moved: Session | undefined;
    try {
      expect([next.getModel(), rewound.getModel(), rewound.isEmpty()]).toEqual(['sonnet', 'sonnet', true]);
      providerFor('claude').sources.remove(claude.id);
      expect(openSettings().get('sirusModel')).toBeNull();
      for (const empty of [next, rewound, later]) {
        expect(empty.getModel()).toBe('gpt-6-sol');
        expect(viewOf(empty, 'sirus').header.participants[0]?.model).toBe('gpt-6-sol');
      }
      moved = next.successor('Session 4');
      expect(moved.getModel()).toBe('gpt-6-sol');
      // The conversation itself stays on its model, and says to sign in.
      expect(conversation.getModel()).toBe('sonnet');
      await later.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Hi' }] });
      expect(answering.starts.map(start => start.model)).toEqual(['gpt-6-sol']);
      providerFor('claude').sources.addApiKey('test-anthropic-key');
      expect([later.getModel(), later.toSnapshot().defaultModel.model]).toEqual(['gpt-6-sol', 'gpt-6-sol']);
      expect([rewound.getModel(), moved.getModel()]).toEqual(['sonnet', 'sonnet']);
      providerFor('claude').sources.remove(providerFor('claude').sources.list()[0]!.id);
      providerFor('gpt').sources.remove(codex.id);
      for (const empty of [next, rewound]) {
        expect(empty.getModel()).toBe('');
        expect(viewOf(empty, 'sirus').header.participants[0]).not.toHaveProperty('model');
        await expect(empty.sendMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] }))
          .rejects.toThrow('No vendor is signed in yet. Use /login to sign in to Claude or Codex, or add an API key.');
        expect(empty.isEmpty()).toBe(true);
      }
      expect(openSettings().get('sirusModel')).toBeNull();
    } finally {
      name.mockRestore();
      unbindRuntime('gpt-6-sol');
      enableCheckpoints(false);
      await Promise.all([conversation, rewound, next, later, moved].map(session => session?.dispose()));
      rmSync(project, { recursive: true, force: true });
    }
  });

  // A deleted session is told nothing more, though whoever watched it has
  // not said they have stopped.
  test('a deleted session stops watching sign-ins', async () => {
    const claude = providerFor('claude').sources.addApiKey('test-anthropic-key');
    const session = new Session();
    let changes = 0;
    session.subscribe(() => { changes++; });
    await session.dispose();
    changes = 0;
    providerFor('claude').sources.remove(claude.id);
    expect(changes).toBe(0);
  });

  // A saved default no list names yet, while a vendor that could list it has
  // still to, is waited for rather than called gone: the draft says nothing
  // of it, and moves to it once it is listed, while it is still empty. A
  // restored session on such a model is not told it has gone either.
  test('a saved default whose vendor has not listed yet is waited for, not called gone', () => {
    rememberListedModels('claude', []);
    providerFor('claude').sources.addApiKey('test-anthropic-key');
    providerFor('gpt').sources.addApiKey('test-openai-key');
    expect(openSettings().set({ sirusModel: 'opus[1m]' })).toBe(true);
    const { draftSession } = createWorkspace([], settingsDirectory);
    const restored = Session.fromSnapshot({ ...new Session({ model: 'gpt-6-sol' }).toSnapshot(), defaultModel: { name: 'sirus', model: 'opus[1m]' }, participants: [] });
    expect(draftSession.getNotice()).toBeNull();
    expect(restored.getNotice()).toBeNull();
    expect(draftSession.getModel()).toBe('gpt-6-sol');
    rememberListedModels('claude', [{ id: 'opus[1m]', description: 'Opus' }]);
    expect(draftSession.getModel()).toBe('opus[1m]');
    // Once every vendor signed in has listed, one that none lists is gone.
    rememberListedModels('claude', [{ id: 'sonnet', description: 'Sonnet' }]);
    expect(createWorkspace([], settingsDirectory).draftSession.getNotice()?.notice.title)
      .toBe('Your default model opus[1m] is no longer available, so this session starts on sonnet. /model sets a new default.');
  });

  test('menus keep pane widths fixed and Ctrl+B leaves the dots in place', async () => {
    // The model picker offers only vendors the user is signed in to.
    providerFor('claude').sources.addApiKey('test-anthropic-key');
    const sessions = ['First', 'Second'].map(name => {
      const session = new Session({ name, directory: `/projects/${name}`, autoNamePending: true });
      session.append({ role: 'user', content: [{ type: 'text', text: 'Existing history' }] });
      return session;
    });
    saveSessionSnapshots(sessions.filter(s => !s.isEmpty()).map(s => s.toSnapshot()), null);
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'available', running: '1.0.0', installed: '1.0.0', latest: '1.2.9',
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true, setRawMode() {}, ref() {}, unref() {},
    });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 60 });
    let output = '';
    stdout.on('data', chunk => {
      const frame = stripAnsi(chunk.toString());
      if (frame.trim()) output = frame;
    });
    const app = render(createElement(App, { launchDirectory: '/projects/current' }), {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const flush = async () => {
      await new Promise(resolve => setImmediate(resolve));
      await app.waitUntilRenderFlush();
    };
    const type = async (input: string) => {
      stdin.write(input);
      if (input === '\u001b') await new Promise(resolve => setTimeout(resolve, 100));
      await flush();
    };
    const dots = () => output.split('\n').flatMap((line, row) =>
      /^[ ]○/.test(line) ? [{ row, column: line.indexOf('○') }] : []);
    const expectPanes = (sidebarWidth: number) => {
      const lines = output.trimEnd().split('\n');
      expect(lines.length).toBe(60);
      for (const line of lines) {
        expect(['│', '├']).toContain(line[sidebarWidth - 1]!);
        expect(stringWidth(line)).toBeLessThanOrEqual(stdout.columns);
      }
      const rule = lines.find(line => line.includes('├'))!;
      expect(stringWidth(rule)).toBe(stdout.columns);
      const inputBorder = lines.find(line => line.includes('╭'))!;
      expect(stringWidth(inputBorder)).toBe(stdout.columns - 1);
    };
    try {
      await flush();
      expectPanes(26);
      // The sidebar header shows the update in the clock's place; nothing sits above the chat.
      expect(output).toMatch(/^ sirus +\/update │/m);
      expect(output).not.toMatch(/\d{1,2}:\d{2} (?:AM|PM)/);
      expect(output).not.toContain('available');
      const originalDots = dots();
      expect(originalDots).toHaveLength(2);
      for (const command of ['/help', '/login', '/model']) {
        await type(command);
        expectPanes(26);
        await type('\r');
        expectPanes(26);
        expect(dots()).toEqual(originalDots);
        await type('\u001b');
      }
      await type('/model');
      await type('\r');
      await type('\u0002'); // Ctrl+B, including while a menu is open.
      expectPanes(4);
      // Collapsed, the sidebar has no header, so the notice is not shown.
      expect(output).not.toContain('/update');
      expect(dots()).toEqual(originalDots);
      for (const { row } of originalDots) {
        expect(output.split('\n')[row]!.slice(0, 4)).toBe(' ○ │');
      }
      // Signed in to Claude alone: Codex is not offered.
      expect(output).toMatch(/^ {3}│ {3}Claude/m);
      expect(output).not.toContain('Codex');
      expect(output).not.toContain('First');
      expect(output).not.toContain('Second');
      expect(output).not.toContain('new session');
      await type('\u001b');
      await type('unfinished draft');
      await type('\u0002');
      expectPanes(26);
      expect(dots()).toEqual(originalDots);
      expect(output).toContain('unfinished draft');
      stdout.columns = 120;
      stdout.emit('resize');
      await flush();
      expectPanes(26);
      await type('\u0002');
      expectPanes(4);
      expect(dots()).toEqual(originalDots);
      await type('\u0006'); // Ctrl+F expands the sidebar and opens management.
      expect(output).toContain('search: ▌__');
      expect(output).toContain('Manage sessions in the sidebar');
      expect(output).not.toContain('manage session');
      await type('Second');
      expect(output).not.toContain('First');
      expect(output).toContain('Second');
      await type('\u0012'); // Start renaming the highlighted session.
      await type('Discarded rename');
      expect(output).toContain('Discarded rename');
      await type('\u001b');
      expect(output).toContain('Manage sessions in the sidebar');
      expect(output).toContain('search: Second▌');
      expect(output).toContain('Second');
      expect(output).not.toContain('Discarded rename');
      expect(output).not.toContain('unfinished draft');
      await type('\u001b');
      expectPanes(26);
      expect(output).toContain('unfinished draft');
      expect(output).toContain('Second');
      expect(output).not.toContain('Discarded rename');
      expect(output).toMatch(/manage session\s+ctrl\+f/);
      expect(output).not.toContain('search:');
      expect(dots()).toEqual(originalDots);
      await type('\u0002');
      expectPanes(4);
      // The sidebar remains interactive when collapsed.
      await type('\u001b[1;3B'); // Option+Down switches to a saved session.
      expect(output).toContain('Existing history');
      expectPanes(4);
      await type('\u000e'); // Ctrl+N focuses the existing draft.
      expect(dots()).toHaveLength(2);
      await type('\u000e');
      expect(dots()).toHaveLength(2);
      expectPanes(4);
    } finally {
      app.unmount();
      stdin.destroy();
      stdout.destroy();
      update.mockRestore();
    }
  // Some thirty keys, each drawing the whole window, and six pauses for Ink to
  // take a lone Escape as a key: over a second on an idle machine, several
  // times that on a busy one, so the default five would not do.
  }, 15_000);
  test('reloads inactive sessions, preserves other files, and never resurrects an external deletion', async () => {
    const first = new Session({ id: 'external-first', name: 'Original title', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'First history' }] }] }).toSnapshot();
    const second = { ...first, id: 'external-second', name: 'Untouched title' };
    saveSessionSnapshots([first, second], null);
    const revision = loadSessionRevision(second.id);
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40 });
    let output = '';
    stdout.on('data', chunk => { const frame = stripAnsi(chunk.toString()); if (frame.trim()) output = frame; });
    const app = render(createElement(App, { launchDirectory: settingsDirectory }), {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await app.waitUntilRenderFlush(); };
    const untilOutput = (check: () => boolean, description: string) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { stdout.off('data', onData); reject(new Error(`Timed out waiting for ${description}`)); }, 6_000);
      const onData = () => {
        if (!check()) return;
        clearTimeout(timeout);
        stdout.off('data', onData);
        resolve();
      };
      stdout.on('data', onData);
      onData();
    });
    try {
      await flush();
      expect(loadSessionRevision(second.id)).toBe(revision);
      saveSessionSnapshot({ ...first, name: 'External title', inputContent: 'External draft' });
      await untilOutput(() => output.includes('External title'), 'external session title to render');
      await flush();
      expect(output).toContain('External title');
      expect(output).not.toContain('Original title');
      expect(loadSessionRevision(second.id)).toBe(revision);
      // Switch before another poll, which also exercises the direct disk read.
      saveSessionSnapshot({ ...first, name: 'Newest title', inputContent: 'Newest draft' });
      stdin.write('\u001b[1;3B');
      await flush();
      expect(output).toContain('Newest draft');
      expect(deleteSessionSnapshot(first.id)).toBe(true);
      stdin.write(' additional text');
      await flush();
      expect(loadSessionSnapshot(first.id)).toBeNull();
      stdin.write('\u000e');
      await flush();
      await untilOutput(() => !output.split('\n').some(line => line.split('│')[0]?.includes('Newest title')),
        'deleted session to leave the sidebar');
      await flush();
      expect(loadSessionSnapshots().snapshots.map(snapshot => snapshot.id)).toEqual([second.id]);
      expect(loadSessionRevision(second.id)).toBe(revision);
    } finally {
      app.unmount(); stdin.destroy(); stdout.destroy(); update.mockRestore();
    }
    expect(loadSessionSnapshot(first.id)).toBeNull();
  }, 12_000);

  test('shows a session another window owns read-only, follows its saves, and takes it over once that window is gone', async () => {
    const owned = new Session({ id: 'owned-elsewhere', name: 'Owned', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Owner history' }] }] }).toSnapshot();
    saveSessionSnapshots([owned], null);
    const revision = loadSessionRevision(owned.id);
    const owner = await otherWindow(owned.id, settingsDirectory);
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40 });
    let output = '';
    stdout.on('data', chunk => { const frame = stripAnsi(chunk.toString()); if (frame.trim()) output = frame; });
    const startup = {
      directory: settingsDirectory, help: false, version: false, continueSession: false, resume: owned.id,
      prompt: null, print: false, model: null, permissionMode: null,
    };
    const app = render(createElement(App, { launchDirectory: settingsDirectory, startup }), {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await app.waitUntilRenderFlush(); };
    const untilOutput = (check: () => boolean, description: string) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { stdout.off('data', onData); reject(new Error(`Timed out waiting for ${description}`)); }, 6_000);
      const onData = () => {
        if (!check()) return;
        clearTimeout(timeout);
        stdout.off('data', onData);
        resolve();
      };
      stdout.on('data', onData);
      onData();
    });
    try {
      await flush();
      // On screen, marked in the sidebar, with a note where the input would be.
      expect(output).toContain('Owner history');
      expect(output).toContain('◐ Owned');
      expect(output).toContain('Open in another Sirus window');
      expect(output).not.toContain('message sirus');
      expect(holdsSession(owned.id)).toBe(false);
      // Nothing typed reaches it, and this window writes nothing.
      for (const key of 'abc') { stdin.write(key); await flush(); }
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(output).not.toContain('abc');
      expect(loadSessionRevision(owned.id)).toBe(revision);
      // Its owner saves, and this window follows it on the next look.
      writeFileSync(join(settingsDirectory, 'sessions', 'session-owned-elsewhere.json'),
        JSON.stringify({ ...owned, name: 'Renamed by owner' }));
      await untilOutput(() => output.includes('Renamed by owner'), 'the owner\'s save to show');
      expect(holdsSession(owned.id)).toBe(false);
      // Its owner goes without letting go: the session is free and on screen,
      // so this window takes it over, and it is this window's to write.
      await crash(owner);
      await untilOutput(() => output.includes('message sirus'), 'the input bar to come back');
      expect(holdsSession(owned.id)).toBe(true);
      expect(output).not.toContain('Open in another Sirus window');
      stdin.write('x');
      await flush();
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(loadSessionSnapshot(owned.id)?.inputContent).toBe('x');
    } finally {
      owner.kill();
      app.unmount(); stdin.destroy(); stdout.destroy(); update.mockRestore();
    }
  }, 15_000);

  test('keeps a session that is running after leaving it, and saves its whole reply', async () => {
    const first = new Session({ id: 'running-first', name: 'Running', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Running history' }] }] }).toSnapshot();
    const second = new Session({ id: 'running-second', name: 'Other', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Other history' }] }] }).toSnapshot();
    saveSessionSnapshots([first, second], null);
    const originalRestore = Session.fromSnapshot;
    let restored!: Session;
    const restore = spyOn(Session, 'fromSnapshot').mockImplementation(snapshot => {
      const session = originalRestore(snapshot);
      if (snapshot.id === first.id) restored = session;
      return session;
    });
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    providerFor('gpt').sources.addApiKey('test-openai-key');
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(SESSION_MODEL, async (_input, emit) => {
      started = true;
      emit({ type: 'text', text: 'Answer' });
      await gate;
      emit({ type: 'text', text: ' and the end' });
    });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40 });
    let output = '';
    stdout.on('data', chunk => { const frame = stripAnsi(chunk.toString()); if (frame.trim()) output = frame; });
    const startup = {
      directory: settingsDirectory, help: false, version: false, continueSession: false, resume: first.id,
      prompt: null, print: false, model: null, permissionMode: null,
    };
    const app = render(createElement(App, { launchDirectory: settingsDirectory, startup }), {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await app.waitUntilRenderFlush(); };
    let turn: Promise<unknown> | undefined;
    try {
      await flush();
      expect(holdsSession(first.id)).toBe(true);
      turn = restored.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work on it' }] });
      const deadline = Date.now() + 2000;
      while (!started && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
      expect(started).toBe(true);
      // Leave it for the other session: it is still running, so it is still this window's.
      stdin.write('\u001b[1;3B');
      await flush();
      expect(output).toContain('Other history');
      expect(holdsSession(second.id)).toBe(true);
      expect(holdsSession(first.id)).toBe(true);
      expect(claimFromAnotherWindow(first.id, settingsDirectory)).toMatchObject({ pid: process.pid });
      // Its turn ends: what it holds is saved, the whole reply and not what
      // had arrived when the window last looked, and it stays this window's.
      release();
      await turn;
      await until(() => JSON.stringify(loadSessionSnapshot(first.id)?.messages.at(-1)).includes('Answer and the end'),
        'the whole reply to be saved');
      expect(loadSessionSnapshot(first.id)?.messages.at(-1)).toMatchObject({ role: 'assistant' });
      expect(binding.runtimes.every(runtime => !runtime.disposed)).toBe(true);
      expect(holdsSession(first.id)).toBe(true);
      expect(claimFromAnotherWindow(first.id, settingsDirectory)).toMatchObject({ pid: process.pid });
      expect(holdsSession(second.id)).toBe(true);
    } finally {
      release();
      await turn?.catch(() => undefined);
      app.unmount(); stdin.destroy(); stdout.destroy();
      restore.mockRestore(); update.mockRestore(); unbindRuntime(SESSION_MODEL);
    }
  }, 12_000);

  // /fork and /new typed while the session works wait for its turn to end, by
  // when the user may be in another session. They do not take the user from
  // there: the fork is kept in the sidebar, and /new says why it opened none.
  test('a fork, new session or quit queued in a session left for another does not change the screen', async () => {
    const first = new Session({ id: 'queued-first', name: 'Busy', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Busy history' }] }] }).toSnapshot();
    const second = new Session({ id: 'queued-second', name: 'Other', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Other history' }] }] }).toSnapshot();
    saveSessionSnapshots([first, second], null);
    const originalRestore = Session.fromSnapshot;
    let restored!: Session;
    const restore = spyOn(Session, 'fromSnapshot').mockImplementation(snapshot => {
      const session = originalRestore(snapshot);
      if (snapshot.id === first.id) restored = session;
      return session;
    });
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    providerFor('gpt').sources.addApiKey('test-openai-key');
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    bindScriptedRuntime(SESSION_MODEL, async (_input, emit) => {
      started = true;
      await gate;
      emit({ type: 'text', text: 'Answer' });
    });
    const window = mountApp(settingsDirectory, first.id);
    let turn: Promise<unknown> | undefined;
    try {
      await window.flush();
      turn = restored.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work on it' }] });
      await until(() => started, 'the turn to start');
      for (const command of ['/fork', '/new', '/quit']) {
        await window.press(command);
        await window.press('\r');
      }
      expect(restored.getQueuedMessages().map(message => message.text)).toEqual(['/fork', '/new', '/quit']);
      await window.press('\u001b[1;3B');
      expect(window.screen()).toContain('Other history');
      release();
      await turn;
      await until(() => restored.getQueuedMessageCount() === 0, 'the queued commands to run');
      await window.flush();
      expect(window.screen()).toContain('Other history');
      expect(window.screen()).toContain('Busy (fork)');
      expect(window.exited()).toBe(false);
      expect(restored.getSaid('sirus')?.feedback).toMatchObject({ kind: 'error', text: expect.stringContaining('no longer on screen') });
    } finally {
      release();
      await turn?.catch(() => undefined);
      window.close();
      restore.mockRestore(); update.mockRestore(); unbindRuntime(SESSION_MODEL);
    }
  }, 12_000);

  test('keeps a session it saved and then left, with its warm runtime and context gauge', async () => {
    const first = new Session({ id: 'left-first', name: 'Left', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Left history' }] }] }).toSnapshot();
    const second = new Session({ id: 'left-second', name: 'Other', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Other history' }] }] }).toSnapshot();
    saveSessionSnapshots([first, second], null);
    const originalRestore = Session.fromSnapshot;
    const restored: Session[] = [];
    const restore = spyOn(Session, 'fromSnapshot').mockImplementation(snapshot => {
      const session = originalRestore(snapshot);
      if (snapshot.id === first.id) restored.push(session);
      return session;
    });
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    providerFor('gpt').sources.addApiKey('test-openai-key');
    const binding = bindScriptedRuntime(SESSION_MODEL, (_input, emit) => {
      emit({ type: 'text', text: 'Answer' });
      emit({ type: 'context', usage: { tokens: 12_345, window: 200_000 } });
    });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40 });
    let output = '';
    stdout.on('data', chunk => { const frame = stripAnsi(chunk.toString()); if (frame.trim()) output = frame; });
    const startup = {
      directory: settingsDirectory, help: false, version: false, continueSession: false, resume: first.id,
      prompt: null, print: false, model: null, permissionMode: null,
    };
    const app = render(createElement(App, { launchDirectory: settingsDirectory, startup }), {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await app.waitUntilRenderFlush(); };
    try {
      await flush();
      const left = restored[0]!;
      await left.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work in it' }] });
      const gauge = left.getContextUsage();
      expect(gauge).not.toBeNull();
      // Let the save land, then switch to the other session and let two polls pass.
      await new Promise(resolve => setTimeout(resolve, 700));
      stdin.write('\u001b[1;3B');
      await flush();
      expect(output).toContain('Other history');
      await new Promise(resolve => setTimeout(resolve, 3_200));
      // Its own save is not another window's change: the same object, still
      // running, is what the workspace holds.
      expect(restored).toHaveLength(1);
      expect(restored[0]).toBe(left);
      expect(binding.runtimes.every(runtime => !runtime.disposed)).toBe(true);
      expect(left.getContextUsage()).toEqual(gauge);
    } finally {
      app.unmount(); stdin.destroy(); stdout.destroy();
      restore.mockRestore(); update.mockRestore(); unbindRuntime(SESSION_MODEL);
    }
  }, 12_000);

  test.each(['exit', 'cleanup'])('%s saves a final stream chunk before its throttled notification', async finalSave => {
    const first = new Session({ id: 'streaming-final', name: 'Streaming', directory: settingsDirectory,
      model: SESSION_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: 'Existing history' }] }] }).toSnapshot();
    const second = { ...first, id: 'untouched-final', name: 'Untouched' };
    saveSessionSnapshots([first, second], null);
    const untouchedRevision = loadSessionRevision(second.id);
    const originalRestore = Session.fromSnapshot;
    let restored!: Session;
    const restore = spyOn(Session, 'fromSnapshot').mockImplementation(snapshot => {
      const session = originalRestore(snapshot);
      if (snapshot.id === first.id) restored = session;
      return session;
    });
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    providerFor('gpt').sources.addApiKey('test-openai-key');
    let emitChunk: ((text: string) => void) | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(SESSION_MODEL, async (_input, emit) => {
      emitChunk = text => emit({ type: 'text', text });
      await gate;
    });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 });
    stdout.resume();
    const previousExitListeners = new Set(process.listeners('exit'));
    // The window owns, and so saves, the session it has open.
    const startup = {
      directory: settingsDirectory, help: false, version: false, continueSession: false, resume: first.id,
      prompt: null, print: false, model: null, permissionMode: null,
    };
    const app = render(createElement(App, { launchDirectory: settingsDirectory, startup }), {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    let turn: ReturnType<Session['sendMessage']> | undefined;
    try {
      await new Promise(resolve => setImmediate(resolve));
      await app.waitUntilRenderFlush();
      turn = restored.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Stream a reply' }] }).catch(error => {
        if (!isAbortError(error)) throw error;
        return restored.getMessages();
      });
      const deadline = Date.now() + 2000;
      while (!emitChunk && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
      expect(emitChunk).toBeDefined();
      emitChunk!('Saved chunk');
      await new Promise(resolve => setTimeout(resolve, 75));
      // Force a notification now, then append a chunk inside the 50 ms window.
      restored.setInputContent('draft');
      const version = restored.getVersion();
      emitChunk!(' and final chunk');
      expect(restored.getVersion()).toBe(version);
      const text = () => loadSessionSnapshot(first.id)!.messages.flatMap(message =>
        message.content.flatMap(block => block.type === 'text' ? [block.text] : [])).join('\n');
      expect(text()).not.toContain('final chunk');
      if (finalSave === 'exit') {
        const listener = process.listeners('exit').find(candidate =>
          !previousExitListeners.has(candidate) && candidate.name === 'persistOnExit');
        expect(listener).toBeDefined();
        listener!(0);
      } else {
        app.unmount();
      }
      expect(text()).toContain('Saved chunk and final chunk');
      expect(loadSessionRevision(second.id)).toBe(untouchedRevision);
    } finally {
      app.unmount();
      release();
      await turn;
      expect(binding.runtimes.every(runtime => runtime.disposed)).toBe(true);
      await restored?.dispose();
      restore.mockRestore(); update.mockRestore(); unbindRuntime(SESSION_MODEL);
      stdin.destroy(); stdout.destroy();
    }
  });

  test('gathers a burst of session changes into one save, and saves what is left on unmount', async () => {
    const saved = new Session({ id: 'burst', name: 'Burst', directory: settingsDirectory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Existing history' }] }] }).toSnapshot();
    saveSessionSnapshots([saved], null);
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    const save = spyOn(sessionFile, 'saveSessionSnapshot');
    const gathered = holdGatheredSaves();
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true, setRawMode() {}, ref() {}, unref() {},
    });
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 });
    stdout.resume();
    // Continue the saved session, so what is typed is a change to it.
    const startup = {
      directory: settingsDirectory, help: false, version: false, continueSession: true, resume: null,
      prompt: null, print: false, model: null, permissionMode: null,
    };
    const app = render(createElement(App, { launchDirectory: settingsDirectory, startup }), {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const flush = async () => {
      await new Promise(resolve => setImmediate(resolve));
      await app.waitUntilRenderFlush();
    };
    try {
      await flush();
      const mounted = save.mock.calls.length;
      // Every key changes the draft, and every change notifies.
      for (const key of 'draft') {
        stdin.write(key);
        await flush();
      }
      expect(save.mock.calls.length).toBe(mounted);
      gathered.due();
      expect(save.mock.calls.length).toBe(mounted + 1);
      expect(loadSessionSnapshot(saved.id)?.inputContent).toBe('draft');

      stdin.write('!');
      await flush();
      app.unmount();
      expect(save.mock.calls.length).toBe(mounted + 2);
      expect(loadSessionSnapshot(saved.id)?.inputContent).toBe('draft!');
      // Nothing was left waiting to be saved again.
      gathered.due();
      expect(save.mock.calls.length).toBe(mounted + 2);
    } finally {
      app.unmount();
      stdin.destroy();
      stdout.destroy();
      gathered.restore();
      save.mockRestore();
      update.mockRestore();
    }
  });

  test('uses a collision-safe name for the startup draft', () => {
    const existing = new Session({ name: 'Session 2', directory: '/projects/previous', autoNamePending: true });

    expect(nextSessionName([existing])).toBe('Session 3');
    expect(createWorkspace([new SavedSession(existing.toSnapshot(), 'revision')], '/projects/current')
      .draftSession.getName()).toBe('Session 3');
  });

  test('opens on an unselected draft, listing saved sessions without holding any', () => {
    const previous = new Session({ name: 'Previous', directory: '/projects/previous', autoNamePending: true });
    previous.append({ role: 'user', content: [{ type: 'text', text: 'Existing history' }] });
    const listed = new SavedSession(previous.toSnapshot(), 'revision');

    const workspace = createWorkspace([listed], '/projects/current');

    expect(workspace.sessions).toHaveLength(0);
    expect(workspace.saved).toEqual([listed]);
    expect(workspace.screen).toBeNull();
    expect(workspace.draftSession.getDirectory()).toBe('/projects/current');
    expect(workspace.draftSession.isEmpty()).toBe(true);
  });

  test('promotes the draft to a selected session on its first message', () => {
    const workspace = createWorkspace([], '/projects/current');
    workspace.draftSession.append({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });

    const started = startSession(workspace, workspace.draftSession, '/projects/current');

    expect(started.sessions).toEqual([workspace.draftSession]);
    expect(selectedOf(started)).toBe(workspace.draftSession);
    expect(started.draftSession).not.toBe(workspace.draftSession);
    expect(started.draftSession.isEmpty()).toBe(true);
  });

  test('preserves saved session models and applies the preference only to the new draft', () => {
    const first = new Session({ id: 'first', name: 'First', model: 'gpt-5.6-luna' });
    const second = new Session({ id: 'second', name: 'Second', model: 'gpt-5.6-terra' });
    asSignedIn(() => second.addParticipant('reviewer', 'claude-fable-5-1'));
    expect(openSettings().set({ sirusModel: 'claude-sonnet-5' })).toBe(true);
    const workspace = asSignedIn(() => createWorkspace([first, second].map(session => new SavedSession(session.toSnapshot(), 'revision')),
      '/projects/current'));

    expect(asSignedIn(() => [first, second].map(session => Session.fromSnapshot(session.toSnapshot()).getModel())))
      .toEqual(['gpt-5.6-luna', 'gpt-5.6-terra']);
    expect(asSignedIn(() => workspace.draftSession.getModel())).toBe('claude-sonnet-5');
    expect(Session.fromSnapshot(second.toSnapshot()).getParticipants()[1]).toEqual({ name: 'reviewer', model: 'claude-fable-5-1' });
  });

  test('an empty-session choice supplies future defaults while populated-session choices survive restart', () => {
    // A saved default is a model the user can run, so both vendors are
    // signed in throughout.
    const signOut = signInToVendors();
    try {
      const workspace = createWorkspace([], '/projects/current');
      changeModel('sirus', 'sol', workspace.draftSession);
      workspace.draftSession.append({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });
      changeModel('sirus', 'haiku', workspace.draftSession);
      const started = startSession(workspace, workspace.draftSession, '/projects/current');
      expect(selectedOf(started)?.getModel()).toBe('claude-haiku-4-5');
      expect(started.draftSession.getModel()).toBe('gpt-6-sol');
      saveSessionSnapshots(
        started.sessions.filter(s => !s.isEmpty()).map(s => s.toSnapshot()),
        selectedOf(started)!.getId(),
      );
      const saved = loadSessionSnapshots();
      const restored = createWorkspace(loadSavedSessions().sessions, '/projects/current');
      expect(Session.fromSnapshot(saved.snapshots[0]!).getModel()).toBe('claude-haiku-4-5');
      expect(restored.draftSession.getModel()).toBe('gpt-6-sol');
    } finally {
      signOut();
    }
  });
});

// The window as a person at the terminal sees it, with the sessions in the
// data directory as they are when it starts.
function mountApp(directory: string, resume: string | null = null, prompt: string | null = null, options: Partial<CliOptions> = {}) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40 });
  let screen = '';
  stdout.on('data', chunk => { const frame = stripAnsi(chunk.toString()); if (frame.trim()) screen = frame; });
  const startup: CliOptions = {
    directory, help: false, version: false, continueSession: false, resume,
    prompt, print: false, model: null, permissionMode: null, ...options,
  };
  const app = render(createElement(App, { launchDirectory: directory, startup }), {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await app.waitUntilRenderFlush(); };
  let exited = false;
  void app.waitUntilExit().then(() => { exited = true; }, () => { exited = true; });
  return {
    screen: () => screen,
    exited: () => exited,
    flush,
    async press(input: string) { stdin.write(input); await flush(); },
    close() { app.unmount(); stdin.destroy(); stdout.destroy(); },
  };
}

// Waits for something another window, a timer or the disk does, as long as it
// takes up to a limit, where a fixed pause would be too short on a slow run.
async function until(check: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

// The window's look at the data directory, run when the test says instead of
// on its timer: what it makes of a session depends on what happened since the
// last look, and a timer would leave that to chance.
function holdRefresh() {
  const timers = globalThis.setInterval;
  const looks: (() => Promise<void>)[] = [];
  const spy = spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => Promise<void>, delay?: number, ...rest: unknown[]) => {
    if (delay !== REFRESH_MS) return (timers as (...args: unknown[]) => unknown)(handler, delay, ...rest);
    looks.push(handler);
    // Something for the window to clear when it goes.
    const placeholder = timers(() => {}, 60_000);
    placeholder.unref?.();
    return placeholder;
  }) as typeof setInterval);
  return {
    look: async () => { await looks.at(-1)!(); },
    restore: () => spy.mockRestore(),
  };
}

// The window's gathered saves, run when the test says the half second is up
// instead of on their timer: a busy machine can take longer than that over a
// burst of keys, and the save would land in the middle of it.
function holdGatheredSaves() {
  const timers = globalThis.setTimeout;
  const waiting: (() => void)[] = [];
  const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, delay?: number, ...rest: unknown[]) => {
    if (delay !== PERSIST_DELAY_MS) return (timers as (...args: unknown[]) => unknown)(handler, delay, ...rest);
    waiting.push(handler);
    // Something for the window to clear when it goes.
    const placeholder = timers(() => {}, 60_000);
    placeholder.unref?.();
    return placeholder;
  }) as typeof setTimeout);
  return {
    due: () => { for (const handler of waiting.splice(0)) handler(); },
    restore: () => spy.mockRestore(),
  };
}

// The `caffeinate` a window starts to keep the Mac awake, counted instead of
// run: how often it was started, and how often stopped.
function countCaffeinate() {
  const spawn = childProcess.spawn;
  const counts = { started: 0, stopped: 0 };
  const spy = spyOn(childProcess, 'spawn').mockImplementation(((command: string, ...rest: unknown[]) => {
    if (command !== 'caffeinate') return (spawn as (...args: unknown[]) => unknown)(command, ...rest);
    counts.started++;
    return Object.assign(new EventEmitter(), { kill() { counts.stopped++; return true; } });
  }) as typeof childProcess.spawn);
  return { counts, restore: () => spy.mockRestore() };
}

describe('session ownership in a window', () => {
  let directory: string;
  let previousDirectory: string | undefined;
  let updates: ReturnType<typeof spyOn>;
  const snapshotOf = (id: string, name: string, extra: ConstructorParameters<typeof Session>[0] = {}): SessionSnapshot =>
    new Session({ id, name, directory, model: SESSION_MODEL, ...extra,
      messages: extra.messages ?? [{ role: 'user', content: [{ type: 'text', text: `${name} history` }] }] }).toSnapshot();
  // These wait on other processes and on the window's own timers, and say what
  // they waited for when it does not happen, well before the test would time out.
  const scenario = (name: string, run: () => Promise<void>) => test(name, run, 30_000);
  // Every Session the window builds from a file, by session id, oldest first.
  let built: Map<string, Session[]>;
  let restore: ReturnType<typeof spyOn>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sirus-ownership-'));
    previousDirectory = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    updates = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0',
    });
    built = new Map();
    const originalRestore = Session.fromSnapshot;
    restore = spyOn(Session, 'fromSnapshot').mockImplementation(snapshot => {
      const session = originalRestore(snapshot);
      built.set(snapshot.id, [...built.get(snapshot.id) ?? [], session]);
      return session;
    });
  });
  afterEach(() => {
    restore.mockRestore();
    updates.mockRestore();
    if (previousDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
    else process.env.SIRUS_DATA_DIR = previousDirectory;
    rmSync(directory, { recursive: true, force: true });
  });

  // --resume reads a query as --print does: an id by its start, not by any
  // run of its characters. What matches no one session opens the picker.
  scenario('resumes by the start of an id, as --print does, and asks when the query only falls inside one', async () => {
    const first = snapshotOf('resume-abc-1', 'First');
    saveSessionSnapshots([first], null);
    const refresh = holdRefresh();
    const inside = mountApp(directory, 'abc');
    try {
      await inside.flush();
      expect(holdsSession(first.id)).toBe(false);
      expect(inside.screen()).toContain('Search name, id or directory: abc');
    } finally {
      inside.close();
    }
    const start = mountApp(directory, 'resume-a');
    try {
      await start.flush();
      expect(holdsSession(first.id)).toBe(true);
    } finally {
      start.close();
      refresh.restore();
    }
  });

  // The prompt given on the command line is read as a typed one is: its
  // commands run, and only what is left goes to the agents.
  scenario('runs the commands in a startup prompt the way a typed prompt runs them', async () => {
    const refresh = holdRefresh();
    const window = mountApp(directory, null, '/rename Named at start');
    try {
      await until(() => window.screen().includes('Named at start'), 'the rename to show');
      expect(window.screen()).not.toContain('not signed in');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  // A startup prompt whose command fails is kept, as a typed one is: in the
  // input, ready to be corrected and sent again.
  scenario('keeps a startup prompt in the input when one of its commands fails', async () => {
    const refresh = holdRefresh();
    const window = mountApp(directory, null, '/thinking @nobody high fix the parser');
    try {
      await until(() => window.screen().includes('Participant nobody not found'), 'the command to fail');
      await window.flush();
      expect(window.screen()).toContain('/thinking @nobody high fix the parser');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  // A resumed session's unsent draft outlives a startup prompt: it is back in
  // the input once the prompt is taken.
  scenario('keeps a resumed session\'s saved draft once its startup prompt is taken', async () => {
    const mine = snapshotOf('mine', 'Mine', { inputContent: 'half typed note' });
    saveSessionSnapshots([mine], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, 'mine', '/rename Renamed');
    try {
      await until(() => window.screen().includes('Renamed'), 'the rename to show');
      await window.flush();
      expect(built.get(mine.id)?.at(-1)?.getInputContent()).toBe('half typed note');
      expect(window.screen()).toContain('half typed note');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  // A turn refused puts the prompt back only into an empty input, so the
  // saved draft, back in the input, is not written over; the prompt is then
  // one ↑ away.
  scenario('keeps a resumed session\'s saved draft when the turn its startup prompt starts is refused', async () => {
    const mine = snapshotOf('mine', 'Mine', { inputContent: 'half typed note' });
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([mine, other], null);
    appendPromptHistory(directory, 'an older prompt');
    const refresh = holdRefresh();
    try {
      for (const [session, draft] of [[mine, 'half typed note'], [other, 'fix the parser']] as const) {
        const window = mountApp(directory, session.id, 'fix the parser');
        try {
          await until(() => window.screen().includes('is not signed in'), 'the turn to be refused');
          await window.flush();
          expect(built.get(session.id)?.at(-1)?.getInputContent()).toBe(draft);
          if (session === mine) {
            await window.press('\u001b[A');
            expect(built.get(session.id)?.at(-1)?.getInputContent()).toBe('fix the parser');
          }
        } finally {
          window.close();
        }
      }
    } finally {
      refresh.restore();
    }
  });

  // A startup prompt left in the input to be corrected pushes the saved
  // draft out of it the way Esc does: one ↑ away, and in the prompt history,
  // since the session file now keeps the prompt in its place.
  scenario('keeps a resumed session\'s saved draft one ↑ away when its startup prompt stays in the input', async () => {
    const mine = snapshotOf('mine', 'Mine', { inputContent: 'half typed note' });
    saveSessionSnapshots([mine], null);
    appendPromptHistory(directory, 'an older prompt');
    const refresh = holdRefresh();
    const window = mountApp(directory, 'mine', '/thinking @nobody high fix the parser');
    try {
      await until(() => window.screen().includes('Participant nobody not found'), 'the command to fail');
      await window.flush();
      expect(built.get(mine.id)?.at(-1)?.getInputContent()).toBe('/thinking @nobody high fix the parser');
      await window.press('\u001b[A');
      expect(built.get(mine.id)?.at(-1)?.getInputContent()).toBe('half typed note');
      expect(readPromptHistory(directory)).toContain('half typed note');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('renames a session nobody has open and leaves it nobody\'s, with nothing of it here to change', async () => {
    const first = snapshotOf('rename-first', 'First');
    const second = snapshotOf('rename-second', 'Second');
    saveSessionSnapshots([first, second], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, first.id);
    try {
      await window.flush();
      expect(holdsSession(first.id)).toBe(true);
      expect(holdsSession(second.id)).toBe(false);
      await window.press('\u0006'); // Ctrl+F: manage sessions
      await window.press('Second');
      await window.press('\u0012'); // Ctrl+R: rename the highlighted one
      await window.press('Renamed');
      await window.press('\r');
      await until(() => loadSessionSnapshot(second.id)?.name === 'Renamed', 'the rename to reach the disk');
      // Renaming it did not open it: no claim is left, so any window may take
      // it, and nothing was built from its file that this window could change.
      expect(holdsSession(second.id)).toBe(false);
      expect(claimFromAnotherWindow(second.id, directory)).toBeNull();
      expect(built.get(second.id)).toBeUndefined();
      expect(loadSessionSnapshot(first.id)?.name).toBe('First');
      // The list shows the new name at once, not at the next look.
      await window.press('\u0015'); // clear the search
      expect(window.screen()).toContain('Renamed');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('renames a session from what its file holds once it is claimed, not from what the list read', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const shared = snapshotOf('shared', 'Shared');
    saveSessionSnapshots([mine, shared], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // Another window had it, saved it and let go of it; this one has not looked yet.
      expect(saveSessionSnapshot({ ...shared, inputContent: 'Their draft' })).toHaveProperty('revision');
      await renameInSidebar(window, 'Shared', 'Renamed here');
      await until(() => loadSessionSnapshot(shared.id)?.name === 'Renamed here', 'the rename to reach the disk');
      expect(loadSessionSnapshot(shared.id)?.inputContent).toBe('Their draft');
      expect(holdsSession(shared.id)).toBe(false);
      expect(window.screen()).not.toContain('dropped');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('stops writing a session whose claim another window has taken, and says so', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const revision = loadSessionRevision(mine.id);
    const window = mountApp(directory, mine.id);
    // A running window that took the session because it judged this one dead.
    const other = await otherWindow('unrelated', directory);
    try {
      await window.flush();
      expect(holdsSession(mine.id)).toBe(true);
      writeFileSync(join(directory, 'owners', 'mine.2'), readFileSync(join(directory, 'owners', 'unrelated.1')));
      await window.press('x');
      await until(() => window.screen().includes('stopped saving'), 'the window to notice it lost the session');
      expect(window.screen()).toContain('Open in another Sirus window');
      expect(holdsSession(mine.id)).toBe(false);
      expect(loadSessionRevision(mine.id)).toBe(revision);
    } finally {
      other.kill();
      window.close();
    }
  });

  scenario('drops a session that serves /rc in another window from the list when that window deletes it', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const served = snapshotOf('served', 'Served', { remote: true });
    saveSessionSnapshots([mine, served], null);
    const owner = await otherWindow(served.id, directory);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('◐ Served');
      expect(await deleteFrom(owner, served.id)).toBe(true);
      await until(() => !window.screen().includes('Served'), 'the deleted session to leave the sidebar');
      expect(loadSessionSnapshot(served.id)).toBeNull();
    } finally {
      owner.kill();
      window.close();
    }
  });

  scenario('settles the tool calls of a session it takes over from a window that crashed mid-turn', async () => {
    const withOpenCall = (snapshot: SessionSnapshot): SessionSnapshot => ({ ...snapshot, messages: [
      snapshot.messages[0]!,
      { role: 'assistant', participant: 'sirus', seq: 1, content: [
        { type: 'tool_call', id: 'running', title: 'sleep 60', kind: 'execute', status: 'in_progress', locations: [], content: [] },
      ] } as SessionSnapshot['messages'][number],
    ] });
    const crashed = withOpenCall(snapshotOf('crashed', 'Crashed'));
    saveSessionSnapshots([crashed], null);
    const owner = await otherWindow(crashed.id, directory);
    const window = mountApp(directory, crashed.id);
    const callOf = (session: Session) => session.getMessages()[1]!.content[0] as { status: string };
    try {
      await window.flush();
      // Its owner is running the call, so the copy shows it going.
      expect(callOf(built.get(crashed.id)![0]!).status).toBe('in_progress');
      await crash(owner);
      await until(() => holdsSession(crashed.id), 'the window to take the session over');
      await until(() => callOf(built.get(crashed.id)!.at(-1)!).status !== 'in_progress', 'the call to be settled');
      expect(callOf(built.get(crashed.id)!.at(-1)!).status).toBe('failed');
    } finally {
      owner.kill();
      window.close();
    }
  });

  scenario('a message that goes after a moment does not take the place of one that stays', async () => {
    // An older build's sessions this build cannot migrate are said so at startup, and it stays said.
    writeFileSync(join(directory, 'sessions.json'), '{ not json');
    const mine = snapshotOf('mine', 'Mine');
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('Could not migrate');
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\u0012'); // rename, which another window's session refuses
      expect(window.screen()).toContain('Theirs is open in another Sirus window, so it cannot be renamed here.');
      expect(window.screen()).toContain('Could not migrate');
    } finally {
      owner.kill();
      window.close();
    }
  });

  scenario('quits on the second Ctrl+C in a read-only view, and not on the first', async () => {
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const window = mountApp(directory, theirs.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('Open in another Sirus window');
      // Two presses count only within a second of each other; the clock
      // stands still so a busy machine can't spread them further apart.
      setSystemTime(new Date(2026, 8, 30, 12));
      await window.press('\u0003');
      expect(window.screen()).toContain('ctrl+c again to exit');
      expect(window.exited()).toBe(false);
      // Anything else in between starts the count again.
      await window.press('\u001b[C');
      await window.press('\u0003');
      expect(window.exited()).toBe(false);
      await window.press('\u0003');
      setSystemTime();
      await until(() => window.exited(), 'the window to quit');
    } finally {
      setSystemTime();
      owner.kill();
      window.close();
    }
  });

  // A session serving /rc that no window has open is the phone's to reach
  // through a window that is running, which opens it when the phone does;
  // nothing claims it at startup.
  scenario('hands the phone the sessions it owns, and lists the ones serving /rc that nobody has open', async () => {
    const plain = snapshotOf('plain', 'Plain');
    const free = snapshotOf('free', 'Free');
    const left = snapshotOf('left', 'Left serving', { remote: true });
    const theirs = snapshotOf('theirs', 'Theirs', { remote: true });
    saveSessionSnapshots([plain, free, left, theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const watch = mock((_sessions: readonly Session[]) => {});
    const awake = spyOn(keepAwake, 'keepAwake').mockImplementation(() => ({ watch, stop() {} }));
    const window = mountApp(directory, plain.id);
    const idsOf = (spy: { mock: { calls: unknown[][] } }) => (spy.mock.calls.at(-1)![0] as Session[]).map(session => session.getId());
    const listedIds = () => (serve.mock.calls.at(-1)![2] as remote.UnheldSessions).listed.map(session => session.getId());
    try {
      await window.flush();
      // Its own: the one on screen, and its draft. Not a free session it has
      // no reason to run, nor one left serving /rc, nor one another window
      // serves.
      expect(idsOf(serve)).toContain('plain');
      expect(idsOf(serve)).toHaveLength(2);
      for (const id of ['free', 'left', 'theirs']) expect(idsOf(serve)).not.toContain(id);
      expect(holdsSession(left.id)).toBe(false);
      // The one left serving /rc is listed for the phone; the one another
      // window serves is that window's to list.
      expect(listedIds()).toEqual(['left']);
      expect(idsOf(watch)).toEqual(idsOf(serve));
      // Opened for the phone, it is this window's, and the screen stays.
      const open = (serve.mock.calls.at(-1)![2] as remote.UnheldSessions).open;
      const opened = await open(left.id);
      expect(opened?.getId()).toBe(left.id);
      expect(holdsSession(left.id)).toBe(true);
      await window.flush();
      await until(() => idsOf(serve).includes('left'), 'the opened session to be handed over');
      expect(listedIds()).toEqual([]);
      expect(window.screen()).toContain('Plain history');
    } finally {
      owner.kill();
      window.close();
      serve.mockRestore();
      awake.mockRestore();
    }
  });

  // However many windows run, one serves the phone the sessions nobody has
  // open, so it lists each once and only one window listens for it: the one
  // with the phone's claim, until it has gone and another takes it over.
  scenario('lists the sessions serving /rc that nobody has open only while no other running window serves the phone', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const left = snapshotOf('left', 'Left serving', { remote: true });
    saveSessionSnapshots([mine, left], null);
    const server = await otherWindow(PHONE_SERVER, directory);
    const refresh = holdRefresh();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    const listedIds = () => (serve.mock.calls.at(-1)![2] as remote.UnheldSessions).listed.map(session => session.getId());
    try {
      await window.flush();
      expect(listedIds()).toEqual([]);
      expect(holdsSession(PHONE_SERVER)).toBe(false);
      // The window serving the phone is gone: this one takes over.
      await crash(server);
      await refresh.look();
      await window.flush();
      expect(listedIds()).toEqual(['left']);
      expect(claimFromAnotherWindow(PHONE_SERVER, directory)).toMatchObject({ pid: process.pid });
    } finally {
      server.kill();
      window.close();
      serve.mockRestore();
      refresh.restore();
    }
  });

  // What the phone is handed is handed again only when it changes: another
  // window's save of a session it works on is no reason to set remote control
  // up again, and a Tailscale that is down is not asked again at every look.
  scenario('hands the phone the sessions nobody has open again only when they change, not at another window\'s save', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const left = snapshotOf('left', 'Left serving', { remote: true });
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, left, theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    const listedIds = () => (serve.mock.calls.at(-1)![2] as remote.UnheldSessions).listed.map(session => session.getId());
    try {
      await window.flush();
      await refresh.look();
      await window.flush();
      expect(listedIds()).toEqual(['left']);
      const handed = serve.mock.calls.length;
      expect(await renameFrom(owner, theirs.id, 'Renamed')).toBe(true);
      await refresh.look();
      await window.flush();
      expect(window.screen()).toContain('Renamed');
      expect(serve.mock.calls.length).toBe(handed);
    } finally {
      owner.kill();
      window.close();
      serve.mockRestore();
      refresh.restore();
    }
  });

  // The phone's claim is this window's only while it serves the phone a
  // session nobody has open: once the phone has opened the last of them here,
  // another window is free to serve the next one left serving /rc.
  scenario('lets go of the phone\'s claim once it serves the phone no session that nobody has open', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const left = snapshotOf('left', 'Left serving', { remote: true });
    saveSessionSnapshots([mine, left], null);
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(holdsSession(PHONE_SERVER)).toBe(true);
      const { open } = serve.mock.calls.at(-1)![2] as remote.UnheldSessions;
      expect((await open(left.id))?.getId()).toBe(left.id);
      await until(() => !holdsSession(PHONE_SERVER), 'the phone\'s claim to be let go');
      expect(claimFromAnotherWindow(PHONE_SERVER, directory)).toBeNull();
    } finally {
      window.close();
      serve.mockRestore();
    }
  });

  // Where the disk will not keep claims, every window would hold the phone's
  // claim in its own memory, and each would open its own copy of a session
  // for the phone: none serves the sessions nobody has open.
  scenario('serves the phone no session that nobody has open where the data directory will not keep its claim', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const left = snapshotOf('left', 'Left serving', { remote: true });
    saveSessionSnapshots([mine, left], null);
    const owners = join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    chmodSync(owners, 0o500);
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      await window.flush();
      expect(window.screen()).toContain('Sirus cannot keep track');
      expect((serve.mock.calls.at(-1)![2] as remote.UnheldSessions).listed).toEqual([]);
      expect(holdsSession(PHONE_SERVER)).toBe(false);
    } finally {
      chmodSync(owners, 0o700);
      window.close();
      serve.mockRestore();
    }
  });

  // The phone reaches a session nobody has open through this window, so the
  // Mac stays awake for it as it does for one this window holds.
  scenario('keeps the Mac awake while it serves the phone a session nobody has open', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const left = snapshotOf('left', 'Left serving', { remote: true });
    saveSessionSnapshots([mine, left], null);
    const awake = countCaffeinate();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(awake.counts).toEqual({ started: 1, stopped: 0 });
      // Opened for the phone, it is held here, and the Mac stays awake for it
      // without a restart in between.
      const { open } = serve.mock.calls.at(-1)![2] as remote.UnheldSessions;
      await open(left.id);
      await until(() => holdsSession(left.id), 'the opened session to be held');
      await window.flush();
      expect(awake.counts).toEqual({ started: 1, stopped: 0 });
    } finally {
      window.close();
      serve.mockRestore();
      awake.restore();
    }
  });

  // A listing can be out of date: the phone opening a session that another
  // window has opened since reads and builds nothing of it here.
  scenario('a phone open of a session another window has opened since reads and builds nothing here', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const left = snapshotOf('left', 'Left serving', { remote: true });
    saveSessionSnapshots([mine, left], null);
    const refresh = holdRefresh();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    let owner: Awaited<ReturnType<typeof otherWindow>> | undefined;
    try {
      await window.flush();
      const { open } = serve.mock.calls.at(-1)![2] as remote.UnheldSessions;
      owner = await otherWindow(left.id, directory);
      const read = spyOn(sessionFile, 'readSessionFile');
      try {
        expect(await open(left.id)).toBeNull();
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
      expect(built.get(left.id)).toBeUndefined();
      expect(window.screen()).toContain('Mine history');
    } finally {
      owner?.kill();
      window.close();
      serve.mockRestore();
      refresh.restore();
    }
  });

  // A change to which sessions the window holds saves those that changed, and
  // does not serialise again every session it holds to find that out.
  scenario('opening a session saves nothing of the sessions it holds that did not change', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const free = snapshotOf('free', 'Free');
    saveSessionSnapshots([mine, free], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      const held = built.get(mine.id)!.at(-1)!;
      const snapshots = spyOn(held, 'toSnapshot');
      await window.press('\u0006');
      await window.press('Free');
      await window.press('\r');
      await until(() => holdsSession(free.id), 'Free to be opened');
      await window.flush();
      expect(snapshots).not.toHaveBeenCalled();
      snapshots.mockRestore();
    } finally {
      window.close();
      refresh.restore();
    }
  });

  // Quitting saves the session it was typed in without the command left in
  // its input.
  scenario('/exit quits and saves the session it was typed in without the command in its input', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      await window.press('/exit');
      expect(built.get(mine.id)!.at(-1)!.getInputContent()).toBe('/exit');
      await window.press('\r');
      await until(() => window.exited(), 'the window to quit');
      expect(loadSessionSnapshot(mine.id)?.inputContent).toBe('');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('refuses to delete a session another window owns, in the words of the refusal', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const free = snapshotOf('free', 'Free');
    saveSessionSnapshots([mine, free], null);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // The window has not seen the other one arrive yet.
      const owner = await otherWindow(free.id, directory);
      try {
        await window.press('\u0006');
        await window.press('Free');
        await window.press('\u0004'); // Ctrl+D
        await window.press('y');
        await until(() => window.screen().includes('Free is open in another Sirus window, so it cannot be deleted here.'),
          'the refusal to be said');
        expect(loadSessionSnapshot(free.id)).not.toBeNull();
      } finally {
        owner.kill();
      }
    } finally {
      window.close();
    }
  });

  scenario('a look at the data directory that fails changes nothing, and says so', async () => {
    const first = snapshotOf('first', 'First');
    const second = snapshotOf('second', 'Second');
    saveSessionSnapshots([first, second], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, first.id);
    try {
      await window.flush();
      // First is held off screen once Second is opened.
      await window.press('\u0006');
      await window.press('Second');
      await window.press('\r');
      await until(() => holdsSession(second.id), 'Second to open');
      const sessions = join(directory, 'sessions');
      // It can be listed but nothing in it can be looked at: each session is
      // left as it was, and there is nothing to say.
      // Files can be opened in it but it cannot be listed: that is said.
      for (const mode of [0o400, 0o300]) {
        chmodSync(sessions, mode);
        try {
          await refresh.look();
          await window.flush();
        } finally {
          chmodSync(sessions, 0o700);
        }
        if (mode === 0o300) expect(window.screen()).toContain('Could not refresh sessions');
        else expect(window.screen()).not.toContain('Could not refresh sessions');
        expect(window.screen()).toContain('First');
        await refresh.look();
        await window.flush();
        expect(holdsSession(first.id)).toBe(true);
      }
      built.get(first.id)!.at(-1)!.setName('First, renamed');
      await until(() => loadSessionSnapshot(first.id)?.name === 'First, renamed', 'the change to First to be saved');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('says once that a session it holds was removed outside it, not again at each change', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    // Each save looks at the file first: counting the looks tells when one was made.
    const looks = spyOn(sessionFile, 'loadSessionRevision');
    const saved = async (input: string) => {
      const before = looks.mock.calls.length;
      await window.press(input);
      await until(() => looks.mock.calls.length > before, `the change "${input}" to be saved`);
      await window.flush();
    };
    try {
      await window.flush();
      rmSync(join(directory, 'sessions', 'session-mine.json'));
      await saved('x');
      expect(window.screen()).toContain('Mine was removed by another window');
      // Something else is said after it, and the session changes again.
      const sessions = join(directory, 'sessions');
      chmodSync(sessions, 0o300);
      try {
        await refresh.look();
        await window.flush();
      } finally {
        chmodSync(sessions, 0o700);
      }
      expect(window.screen()).toContain('Could not refresh sessions');
      await saved('y');
      expect(window.screen()).toContain('Could not refresh sessions');
      expect(window.screen()).not.toContain('Mine was removed by another window');
      expect(loadSessionRevision(mine.id)).toBeNull();
    } finally {
      looks.mockRestore();
      window.close();
      refresh.restore();
    }
  });

  // What the chat column shows, as one line: the sidebar left out and wrapped
  // lines joined, so that a long path can be found whole.
  const chatText = (screen: string) =>
    screen.split('\n').map(line => line.split('│').slice(1).join('│').trim()).join('');

  scenario('lists a session file it cannot read with a mark, shows why in place of the conversation, and opens it once it can', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const broken = snapshotOf('broken', 'Broken');
    saveSessionSnapshots([mine, broken], null);
    const file = join(directory, 'sessions', 'session-broken.json');
    writeFileSync(file, '{ not json');
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('✕ session-broken');
      expect(window.screen()).not.toContain('Could not');
      await window.press('\u0006');
      await window.press('broken');
      await window.press('\r');
      await until(() => window.screen().includes('can\'t be opened'), 'why it cannot be opened to show');
      const shown = chatText(window.screen());
      expect(shown).toContain(file);
      expect(shown).toContain('not a session this Sirus can read');
      expect(shown).toContain('delete it');
      // There is nothing to type into.
      expect(window.screen()).not.toContain('message sirus');
      expect(holdsSession(broken.id)).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('{ not json');
      expect(existsSync(join(directory, 'invalid'))).toBe(false);
      // Mended by hand, it opens at the next look.
      writeFileSync(file, JSON.stringify(broken));
      await refresh.look();
      await window.flush();
      await until(() => holdsSession(broken.id) && window.screen().includes('Broken history'), 'the mended session to open');
      expect(window.screen()).not.toContain('can\'t be opened');
      expect(window.screen()).not.toContain('✕');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('says it saves a session again once the mended file of one it stopped saving is opened', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const file = join(directory, 'sessions', 'session-mine.json');
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      writeFileSync(file, '{ not json');
      await window.press('x');
      await until(() => window.screen().includes('can\'t be opened'), 'why Mine cannot be opened to show');
      expect(window.screen()).toContain('stopped saving');
      writeFileSync(file, JSON.stringify(mine));
      await refresh.look();
      await until(() => holdsSession(mine.id) && window.screen().includes('Mine history'), 'the mended session to open');
      await window.flush();
      expect(window.screen()).not.toContain('stopped saving');
      expect(window.screen()).toContain('Mine was read again');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('a session file it cannot look at stays listed as it was, and the rest of the look goes on', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const looped = snapshotOf('looped', 'Looped');
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([mine, looped, other], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('Looped');
      // A link to itself: looking at it fails, with ELOOP.
      const file = join(directory, 'sessions', 'session-looped.json');
      rmSync(file);
      symlinkSync(file, file);
      expect(saveSessionSnapshot({ ...other, name: 'Other, renamed' })).toHaveProperty('revision');
      await refresh.look();
      await window.flush();
      expect(window.screen()).not.toContain('Could not refresh');
      expect(window.screen()).toContain('Other, renamed');
      expect(window.screen()).toContain('Looped');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('--continue goes on with the latest session it can open, passing over one it cannot', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    // Newer, in this project, and written by a build this one cannot read.
    writeFileSync(join(directory, 'sessions', 'session-newer.json'),
      JSON.stringify({ ...snapshotOf('newer', 'Newer'), permissionMode: 'from-a-newer-build', updatedAt: Date.now() + 60_000 }));
    // Nothing says where this one was.
    writeFileSync(join(directory, 'sessions', 'session-broken.json'), '{ not json');
    const refresh = holdRefresh();
    const window = mountApp(directory, null, null, { continueSession: true });
    try {
      await until(() => holdsSession(mine.id) && window.screen().includes('Mine history'), 'Mine to be continued');
      expect(window.screen()).not.toContain('can\'t be opened');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('a draft the phone sent a first message to is kept without taking the place of why a session cannot be opened', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    writeFileSync(join(directory, 'sessions', 'session-broken.json'), '{ not json');
    // Signed in, so the draft has a model to begin a conversation on.
    rememberListedModels('gpt', [{ id: SESSION_MODEL, description: '' }]);
    providerFor('gpt').sources.addApiKey('test-openai-key');
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const refresh = holdRefresh();
    const window = mountApp(directory, 'broken');
    try {
      await until(() => window.screen().includes('can\'t be opened'), 'why the session cannot be opened to show');
      // The window runs its own sessions and the draft, the draft last.
      const draft = (serve.mock.calls.at(-1)![0] as Session[]).at(-1)!;
      draft.setRemote(true);
      draft.append({ role: 'user', content: [{ type: 'text', text: 'From the phone' }] });
      await window.flush();
      expect((serve.mock.calls.at(-1)![0] as Session[]).map(session => session.getId())).toContain(draft.getId());
      expect(window.screen()).toContain('can\'t be opened');
      expect(window.screen()).not.toContain('From the phone');
    } finally {
      window.close();
      serve.mockRestore();
      refresh.restore();
    }
  });

  scenario('says a session on screen was deleted in the same words whether or not its file could be opened', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, theirs], null);
    const broken = join(directory, 'sessions', 'session-broken.json');
    writeFileSync(broken, '{ not json');
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, 'broken');
    try {
      await until(() => window.screen().includes('can\'t be opened'), 'why the session cannot be opened to show');
      rmSync(broken);
      await refresh.look();
      await until(() => window.screen().includes('session-broken.json was deleted outside this window'), 'the deletion to be said');
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Theirs to show read-only');
      expect(await deleteFrom(owner, theirs.id)).toBe(true);
      await refresh.look();
      await until(() => window.screen().includes('Theirs was deleted outside this window'), 'the deletion to be said');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  // A listed session whose file is gone by the time it is opened is said to
  // have been deleted in the words used of one on screen.
  scenario('says a listed session deleted before it was opened was deleted outside this window', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([mine, other], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, 'mine');
    try {
      await until(() => window.screen().includes('Other'), 'Other to be listed');
      expect(deleteSessionSnapshot(other.id)).toBe(true);
      await window.press('\u0006');
      await window.press('Other');
      await window.press('\r');
      await until(() => window.screen().includes('Other was deleted outside this window'), 'the deletion to be said');
    } finally {
      window.close();
      refresh.restore();
    }
  });

  // A startup prompt is aimed at the session the window opens on. When that
  // one cannot be opened the prompt is dropped, and said so, rather than
  // waiting to go to whichever session is opened next.
  scenario('drops a startup prompt aimed at a session it cannot open, and says so', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const broken = snapshotOf('broken', 'Broken');
    saveSessionSnapshots([mine, broken], null);
    writeFileSync(join(directory, 'sessions', 'session-broken.json'), '{ not json');
    const refresh = holdRefresh();
    const window = mountApp(directory, 'broken', 'Aimed at the broken one');
    try {
      await until(() => window.screen().includes('can\'t be opened, so the prompt was not sent'), 'the prompt to be dropped');
      await window.press('\u0006');
      await window.press('Mine');
      await window.press('\r');
      await until(() => window.screen().includes('Mine history'), 'the other session to open');
      await window.flush();
      expect(window.screen()).not.toContain('Aimed at the broken one');
      expect(built.get(mine.id)?.at(-1)?.getInputContent()).toBe('');
      expect(built.get(mine.id)?.at(-1)?.getMessages()).toHaveLength(1);
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('deletes a session whose file it cannot read from the sidebar', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const file = join(directory, 'sessions', 'session-broken.json');
    writeFileSync(file, JSON.stringify({ id: 'broken', name: 'Newer build', version: 99 }));
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('✕ Newer build');
      await window.press('\u0006');
      await window.press('newer');
      await window.press('\u0004'); // Ctrl+D: delete the highlighted one
      await window.press('y');
      await until(() => !existsSync(file), 'the file to be deleted');
      await window.flush();
      expect(window.screen()).not.toContain('Newer build');
      expect(loadSessionSnapshots().damaged).toEqual([]);
      expect(claimFromAnotherWindow('broken', directory)).toBeNull();
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('shows why a listed session whose file went bad cannot be opened, and does not rename it', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const opened = snapshotOf('opened', 'Opened');
    const renamed = snapshotOf('renamed', 'Renamed');
    saveSessionSnapshots([mine, opened, renamed], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // Both were listed, and then something wrote them over with what this build cannot read.
      writeFileSync(join(directory, 'sessions', 'session-opened.json'), '{ not json');
      writeFileSync(join(directory, 'sessions', 'session-renamed.json'), '{ not json');
      await window.press('\u0006');
      await window.press('Opened');
      await window.press('\r');
      await until(() => window.screen().includes('can\'t be opened'), 'why Opened cannot be opened to show');
      expect(chatText(window.screen())).toContain(join(directory, 'sessions', 'session-opened.json'));
      expect(window.screen()).toContain('✕ session-opened');
      await renameInSidebar(window, 'Renamed', 'Named again');
      await until(() => window.screen().includes('Could not rename Renamed'), 'the rename to be refused');
      expect(window.screen()).toContain('✕ session-renamed');
      expect(readFileSync(join(directory, 'sessions', 'session-renamed.json'), 'utf8')).toBe('{ not json');
      expect(holdsSession(opened.id)).toBe(false);
      expect(holdsSession(renamed.id)).toBe(false);
      expect(existsSync(join(directory, 'invalid'))).toBe(false);
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('neither renames, deletes nor saves a session when it cannot read which window has it', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const free = snapshotOf('free', 'Free');
    saveSessionSnapshots([mine, free], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    // A running window that took Mine because it judged this one dead.
    const other = await otherWindow('unrelated', directory);
    const owners = join(directory, 'owners');
    try {
      await window.flush();
      const revisions = [loadSessionRevision(mine.id), loadSessionRevision(free.id)];
      writeFileSync(join(owners, 'mine.2'), readFileSync(join(owners, 'unrelated.1')));
      // Claims can still be made in it, but it cannot be listed.
      chmodSync(owners, 0o300);
      try {
        await renameInSidebar(window, 'Free', 'Renamed');
        await until(() => window.screen().includes('Sirus could not read which window has Free open, so it was not renamed.'),
          'the rename to be refused');
        await window.press('\u0004'); // Ctrl+D
        await window.press('y');
        await until(() => window.screen().includes('so it was not deleted'), 'the delete to be refused');
        await window.press('\u001b'); // back to the conversation
        await until(() => !window.screen().includes('Manage sessions'), 'the sidebar to let go of the keys');
        await window.press('x');
        await until(() => window.screen().includes('Could not save Mine'), 'the save to wait');
      } finally {
        chmodSync(owners, 0o700);
      }
      expect([loadSessionRevision(mine.id), loadSessionRevision(free.id)]).toEqual(revisions);
    } finally {
      other.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('deletes a session being opened once the open is done, and it stays deleted', async () => {
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, theirs.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('Open in another Sirus window');
      // The view takes a while to go, and the open that takes the session
      // over waits for it.
      let viewGone!: () => void;
      spyOn(built.get(theirs.id)![0]!, 'dispose').mockImplementation(() => new Promise<void>(resolve => { viewGone = resolve; }));
      await crash(owner);
      const look = refresh.look();
      await until(() => holdsSession(theirs.id), 'the open to claim the session');
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\u0004'); // Ctrl+D
      await window.press('y');
      viewGone();
      await look;
      await until(() => loadSessionSnapshot(theirs.id) === null, 'the session to be deleted');
      await window.press('\u0015'); // clear the search
      await window.press('\u001b');
      await until(() => !window.screen().includes('Manage sessions'), 'the sidebar to close');
      expect(window.screen()).not.toContain('Theirs');
      expect(window.screen()).not.toContain('removed by another window');
      expect(holdsSession(theirs.id)).toBe(false);
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('says why a save wrote nothing, and saves the change once it can', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const window = mountApp(directory, mine.id);
    const sessions = join(directory, 'sessions');
    try {
      await window.flush();
      // Nothing new can be written in it.
      chmodSync(sessions, 0o500);
      try {
        await window.press('x');
        await until(() => window.screen().includes('Could not save Mine: the disk refused the write.'), 'the refusal to be said');
      } finally {
        chmodSync(sessions, 0o700);
      }
      await window.press('y');
      await until(() => loadSessionSnapshot(mine.id)?.inputContent === 'xy', 'the change to be saved');
    } finally {
      window.close();
    }
  });

  // Shared by the scenarios below.
  const withReviewer = (id: string, name: string): SessionSnapshot => {
    const session = new Session({ id, name, directory, model: SESSION_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: `${name} history` }] }] });
    asSignedIn(() => session.addParticipant('reviewer', SESSION_MODEL));
    return session.toSnapshot();
  };
  const fileOf = (id: string) => join(directory, 'sessions', `session-${id}.json`);
  // Changes are gathered for half a second before they are saved, and one
  // more session changed now goes out in the same go: once it is on the disk,
  // the save has looked at everything that was waiting before it.
  let renames = 0;
  async function letWaitingSavesRun(window: ReturnType<typeof mountApp>, id: string) {
    const name = `Renamed ${++renames}`;
    built.get(id)![0]!.setName(name);
    await until(() => loadSessionSnapshot(id)?.name === name, 'the gathered save to run');
    await window.flush();
  }
  // Renames a session in the sidebar, as a person does.
  async function renameInSidebar(window: ReturnType<typeof mountApp>, current: string, name: string) {
    await window.press('\u0006');
    await window.press(current);
    await window.press('\u0012');
    await window.press(name);
    await window.press('\r');
  }

  scenario('switches agent in a view it may only read without treating that as a change to the session', async () => {
    const theirs = withReviewer('theirs', 'Theirs');
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([theirs, other], null);
    const revision = loadSessionRevision(theirs.id);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, other.id);
    try {
      await window.flush();
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Theirs to show read-only');
      await window.press('\u001b[C');
      expect(built.get(theirs.id)![0]!.getSelectedParticipant()).toBe('reviewer');
      await letWaitingSavesRun(window, other.id);
      // Where this window is reading is not something the owner's session
      // holds: nothing to save, nothing to claim, nothing to say.
      expect(window.screen()).not.toContain('dropped');
      await refresh.look();
      await window.flush();
      expect(window.screen()).not.toContain('dropped');
      expect(built.get(theirs.id)).toHaveLength(1);
      expect(built.get(theirs.id)![0]!.getSelectedParticipant()).toBe('reviewer');
      expect(holdsSession(theirs.id)).toBe(false);
      expect(loadSessionRevision(theirs.id)).toBe(revision);
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('switches agent after the owner is gone and before this window takes over, and keeps that agent', async () => {
    const theirs = withReviewer('theirs', 'Theirs');
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([theirs, other], null);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, other.id);
    try {
      await window.flush();
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Theirs to show read-only');
      // The owner saves for the last time and goes; this window has not looked yet.
      writeFileSync(fileOf(theirs.id), JSON.stringify({ ...theirs, name: 'Theirs at its last save' }));
      await crash(owner);
      await window.press('\u001b[C');
      await letWaitingSavesRun(window, other.id);
      expect(window.screen()).not.toContain('dropped');
      // The look that takes the session over shows what the owner saved, on the agent this window was reading.
      await refresh.look();
      await window.flush();
      expect(holdsSession(theirs.id)).toBe(true);
      expect(window.screen()).not.toContain('dropped');
      expect(window.screen()).not.toContain('Open in another Sirus window');
      expect(built.get(theirs.id)).toHaveLength(2);
      expect(built.get(theirs.id)!.at(-1)!.getName()).toBe('Theirs at its last save');
      expect(built.get(theirs.id)!.at(-1)!.getSelectedParticipant()).toBe('reviewer');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('renames a session whose owner crashed mid-turn from its file, with the calls nobody runs ended', async () => {
    const withOpenCall = (snapshot: SessionSnapshot): SessionSnapshot => ({ ...snapshot, messages: [
      snapshot.messages[0]!,
      { role: 'assistant', participant: 'sirus', seq: 1, content: [
        { type: 'tool_call', id: 'running', title: 'sleep 60', kind: 'execute', status: 'in_progress', locations: [], content: [] },
      ] } as SessionSnapshot['messages'][number],
    ] });
    const mine = snapshotOf('mine', 'Mine');
    const crashed = withOpenCall(snapshotOf('crashed', 'Crashed'));
    saveSessionSnapshots([mine, crashed], null);
    const owner = await otherWindow(crashed.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    const savedCall = () => (JSON.parse(readFileSync(fileOf(crashed.id), 'utf8')).messages[1].content[0] as { status: string }).status;
    try {
      await window.flush();
      await crash(owner);
      await refresh.look();
      await window.flush();
      await renameInSidebar(window, 'Crashed', 'Renamed');
      await until(() => loadSessionSnapshot(crashed.id)?.name === 'Renamed', 'the rename to reach the disk');
      // Read once it was claimed, as nobody's running session, and let go of.
      expect(savedCall()).toBe('failed');
      expect(holdsSession(crashed.id)).toBe(false);
      expect(built.get(crashed.id)).toBeUndefined();
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('takes over a session its owner saved and let go of between two looks, and goes on from the owner\'s save', async () => {
    const alpha = snapshotOf('alpha', 'Alpha');
    const bravo = snapshotOf('bravo', 'Bravo');
    saveSessionSnapshots([alpha, bravo], null);
    const refresh = holdRefresh();
    // This window read Alpha before another window came to own it.
    const window = mountApp(directory, bravo.id);
    const owner = await otherWindow(alpha.id, directory);
    try {
      await window.flush();
      await window.press('\u0006');
      await window.press('Alpha');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Alpha to show read-only');
      expect(holdsSession(alpha.id)).toBe(false);
      // Its owner renames it and leaves it for another session: the rename is
      // saved and the claim let go of in the same moment.
      expect(await renameFrom(owner, alpha.id, 'Renamed')).toBe(true);
      await letGoFrom(owner, alpha.id);
      await refresh.look();
      await window.flush();
      expect(holdsSession(alpha.id)).toBe(true);
      expect(built.get(alpha.id)!.at(-1)!.getName()).toBe('Renamed');
      expect(window.screen()).not.toContain('Open in another Sirus window');
      // What this window saves next goes on from the owner's save.
      await window.press('x');
      await until(() => loadSessionSnapshot(alpha.id)?.inputContent === 'x', 'the change made here to be saved');
      expect(loadSessionSnapshot(alpha.id)?.name).toBe('Renamed');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('keeps a session opened while a look waits on ps, though that look found another window had it', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, theirs], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    let owner: Awaited<ReturnType<typeof otherWindow>> | undefined;
    // The look's `ps` answers only when the test says, as a slow one would.
    const describeProcesses = processStart.describeProcessesInBackground;
    let answer!: () => void;
    const answered = new Promise<void>(resolve => { answer = resolve; });
    const slow = spyOn(processStart, 'describeProcessesInBackground').mockImplementation(async pids => {
      await answered;
      return describeProcesses(pids);
    });
    try {
      await window.flush();
      // A window this one has not seen before has Theirs, so the look asks ps about it.
      owner = await otherWindow(theirs.id, directory);
      const look = refresh.look();
      await window.flush();
      // While ps runs, that window lets go, and Theirs is opened here and typed into.
      await letGoFrom(owner, theirs.id);
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\r');
      await until(() => holdsSession(theirs.id) && built.has(theirs.id), 'Theirs to be opened here');
      await window.flush();
      await window.press('z');
      answer();
      await look;
      await window.flush();
      expect(window.screen()).not.toContain('taken over');
      // Nor is it marked as another window's: this window knows it has it.
      expect(window.screen()).not.toContain('◐ Theirs');
      expect(holdsSession(theirs.id)).toBe(true);
      expect(built.get(theirs.id)).toHaveLength(1);
      await until(() => loadSessionSnapshot(theirs.id)?.inputContent === 'z', 'what was typed into Theirs to be saved');
    } finally {
      slow.mockRestore();
      answer();
      owner?.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('selects a session its owner saved and let go of since the last look, and goes on from the owner\'s save', async () => {
    const alpha = snapshotOf('alpha', 'Alpha');
    const bravo = snapshotOf('bravo', 'Bravo');
    saveSessionSnapshots([alpha, bravo], null);
    const owner = await otherWindow(alpha.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, bravo.id);
    try {
      await window.flush();
      expect(await renameFrom(owner, alpha.id, 'Renamed')).toBe(true);
      await letGoFrom(owner, alpha.id);
      await window.press('\u0006');
      await window.press('Alpha');
      await window.press('\r');
      await until(() => holdsSession(alpha.id) && built.get(alpha.id)!.at(-1)!.getName() === 'Renamed', 'Alpha to be taken as saved');
      await window.flush();
      expect(window.screen()).not.toContain('Open in another Sirus window');
      await window.press('x');
      await until(() => loadSessionSnapshot(alpha.id)?.inputContent === 'x', 'the change made here to be saved');
      expect(loadSessionSnapshot(alpha.id)?.name).toBe('Renamed');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('does not open a session serving /rc that it renamed while nobody had it, and lists it for the phone', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const served = snapshotOf('served', 'Served', { remote: true });
    saveSessionSnapshots([mine, served], null);
    const owner = await otherWindow(served.id, directory);
    const refresh = holdRefresh();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    const served_ = () => (serve.mock.calls.at(-1)![0] as Session[]).map(session => session.getId());
    try {
      await window.flush();
      expect(served_()).not.toContain(served.id);
      // Its window is gone and nobody serves it: the sidebar lets it be renamed.
      await crash(owner);
      await refresh.look();
      await window.flush();
      await renameInSidebar(window, 'Served', 'Renamed');
      await until(() => loadSessionSnapshot(served.id)?.name === 'Renamed', 'the rename to reach the disk');
      expect(holdsSession(served.id)).toBe(false);
      expect(built.get(served.id)).toBeUndefined();
      await window.flush();
      expect(served_()).not.toContain(served.id);
      expect((serve.mock.calls.at(-1)![2] as remote.UnheldSessions).listed.map(session => session.getName())).toEqual(['Renamed']);
      // /rc stays on in its file for whichever window opens it next.
      expect(loadSessionSnapshot(served.id)?.remote).toBe(true);
    } finally {
      owner.kill();
      window.close();
      serve.mockRestore();
      refresh.restore();
    }
  });

  scenario('keeps the Mac awake without a restart while the sessions it owns change', async () => {
    const mine = snapshotOf('mine', 'Mine', { remote: true });
    const free = snapshotOf('free', 'Free');
    saveSessionSnapshots([mine, free], null);
    const awake = countCaffeinate();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // The one it resumed serves /rc, and is kept awake for.
      expect(holdsSession(mine.id)).toBe(true);
      expect(awake.counts).toEqual({ started: 1, stopped: 0 });
      // Another session opened and on screen, and the Mac is still not let go
      // of in between.
      await window.press('\u0006');
      await window.press('Free');
      await window.press('\r');
      await until(() => holdsSession(free.id), 'Free to be opened');
      await window.flush();
      expect(awake.counts).toEqual({ started: 1, stopped: 0 });
    } finally {
      window.close();
      serve.mockRestore();
      awake.restore();
    }
  });

  scenario('leaves the claim of a window that is running a session it cannot read alone', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // Its file is damaged where this window cannot tell what is in it.
      writeFileSync(fileOf(theirs.id), '{ not json');
      await window.press('\u001b[1;3B');
      await until(() => window.screen().includes('can\'t be opened'), 'why the session cannot be opened to show');
      // It is no more free for that than the window running it is.
      expect(foreignOwner(theirs.id)).toMatchObject({ pid: owner.pid });
    } finally {
      owner.kill();
      window.close();
    }
  });

  scenario('keeps a session it owns after switching away from it while it is idle, so another window can only read it', async () => {
    const first = snapshotOf('kept-first', 'First');
    const second = snapshotOf('kept-second', 'Second');
    saveSessionSnapshots([first, second], null);
    const refresh = holdRefresh();
    const window = mountApp(directory, first.id);
    try {
      await window.flush();
      expect(holdsSession(first.id)).toBe(true);
      await window.press('\u001b[1;3B'); // Option+Down: the other session
      await until(() => window.screen().includes('Second history'), 'the other session to show');
      // Nothing runs in the first one, its last change is saved, and the
      // window has looked at the data directory since.
      await letWaitingSavesRun(window, second.id);
      await refresh.look();
      await window.flush();
      expect(holdsSession(first.id)).toBe(true);
      expect(holdsSession(second.id)).toBe(true);
      // Another window would be told it is this one's.
      expect(claimFromAnotherWindow(first.id, directory)).toMatchObject({ pid: process.pid });
    } finally {
      window.close();
      refresh.restore();
    }
  });

  scenario('selecting a session another window owns neither claims it nor builds anything this window could change', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, theirs], null);
    const revision = loadSessionRevision(theirs.id);
    const owner = await otherWindow(theirs.id, directory);
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const watch = mock((_sessions: readonly Session[]) => {});
    const awake = spyOn(keepAwake, 'keepAwake').mockImplementation(() => ({ watch, stop() {} }));
    const idsOf = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.flatMap(call => (call[0] as Session[]).map(session => session.getId()));
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // Listed from its file, with the mark, and nothing built for it.
      expect(window.screen()).toContain('◐ Theirs');
      expect(built.get(theirs.id)).toBeUndefined();
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Theirs to show read-only');
      expect(window.screen()).toContain('Theirs history');
      expect(holdsSession(theirs.id)).toBe(false);
      // One view, built from its file, that is neither run nor served.
      expect(built.get(theirs.id)).toHaveLength(1);
      expect(idsOf(serve)).not.toContain(theirs.id);
      expect(idsOf(watch)).not.toContain(theirs.id);
      // A change to the view, as a late event could make, is not this
      // window's to save: nothing is claimed, written or said.
      built.get(theirs.id)![0]!.setName('Changed in the view');
      await letWaitingSavesRun(window, mine.id);
      await refresh.look();
      await window.flush();
      expect(loadSessionRevision(theirs.id)).toBe(revision);
      expect(holdsSession(theirs.id)).toBe(false);
      expect(window.screen()).not.toContain('dropped');
      expect(foreignOwner(theirs.id)).toMatchObject({ pid: owner.pid });
    } finally {
      owner.kill();
      window.close();
      serve.mockRestore();
      awake.mockRestore();
      refresh.restore();
    }
  });

  scenario('takes over the session on screen when its owner renames it and exits, from the owner\'s last save', async () => {
    const alpha = snapshotOf('alpha', 'Alpha');
    const bravo = snapshotOf('bravo', 'Bravo');
    saveSessionSnapshots([alpha, bravo], null);
    const owner = await otherWindow(alpha.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, bravo.id);
    try {
      await window.flush();
      // Only listed until it is selected, and then only read.
      expect(built.get(alpha.id)).toBeUndefined();
      await window.press('\u0006');
      await window.press('Alpha');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Alpha to show read-only');
      expect(built.get(alpha.id)).toHaveLength(1);
      // Its owner renames it, saves, and is closed.
      expect(await renameFrom(owner, alpha.id, 'Renamed')).toBe(true);
      await quit(owner);
      await refresh.look();
      await window.flush();
      expect(holdsSession(alpha.id)).toBe(true);
      expect(window.screen()).not.toContain('Open in another Sirus window');
      // Read again once it was claimed: the owner's last save, not the view.
      expect(built.get(alpha.id)).toHaveLength(2);
      expect(built.get(alpha.id)!.at(-1)!.getName()).toBe('Renamed');
      await window.press('x');
      await until(() => loadSessionSnapshot(alpha.id)?.inputContent === 'x', 'the change made here to be saved');
      expect(loadSessionSnapshot(alpha.id)?.name).toBe('Renamed');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('lists a session whose owner crashed as free, and selecting it claims it and loads the owner\'s last save', async () => {
    const withOpenCall = (snapshot: SessionSnapshot): SessionSnapshot => ({ ...snapshot, messages: [
      snapshot.messages[0]!,
      { role: 'assistant', participant: 'sirus', seq: 1, content: [
        { type: 'tool_call', id: 'running', title: 'sleep 60', kind: 'execute', status: 'in_progress', locations: [], content: [] },
      ] } as SessionSnapshot['messages'][number],
    ] });
    const mine = snapshotOf('mine', 'Mine');
    const crashed = withOpenCall(snapshotOf('crashed', 'Crashed'));
    saveSessionSnapshots([mine, crashed], null);
    const owner = await otherWindow(crashed.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    const callOf = (session: Session) => session.getMessages()[1]!.content[0] as { status: string };
    try {
      await window.flush();
      expect(window.screen()).toContain('◐ Crashed');
      // Its owner saves once more and dies mid-turn.
      expect(await renameFrom(owner, crashed.id, 'Last save')).toBe(true);
      await crash(owner);
      await refresh.look();
      await window.flush();
      expect(window.screen()).toContain('Last save');
      expect(window.screen()).not.toContain('◐');
      // Free, but nobody has opened it: nothing is claimed or built for it.
      expect(holdsSession(crashed.id)).toBe(false);
      expect(built.get(crashed.id)).toBeUndefined();
      await window.press('\u0006');
      await window.press('Last save');
      await window.press('\r');
      await until(() => holdsSession(crashed.id), 'the session to be claimed');
      await window.flush();
      expect(built.get(crashed.id)).toHaveLength(1);
      const taken = built.get(crashed.id)![0]!;
      expect(taken.getName()).toBe('Last save');
      // Nobody runs its call any more, and it is not shown as if somebody did.
      expect(callOf(taken).status).toBe('failed');
      expect(window.screen()).not.toContain('Open in another Sirus window');
      await window.press('x');
      await until(() => loadSessionSnapshot(crashed.id)?.inputContent === 'x', 'the change made here to be saved');
      expect(loadSessionSnapshot(crashed.id)?.name).toBe('Last save');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('renames a session it is opening once the open is done, rather than dropping the rename', async () => {
    const alpha = snapshotOf('alpha', 'Alpha');
    const bravo = snapshotOf('bravo', 'Bravo');
    saveSessionSnapshots([alpha, bravo], null);
    const owner = await otherWindow(alpha.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, bravo.id);
    try {
      await window.flush();
      await window.press('\u0006');
      await window.press('Alpha');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Alpha to show read-only');
      // The view is slow to go, and the open that takes the session over
      // waits for it.
      const view = built.get(alpha.id)![0]!;
      const dispose = view.dispose.bind(view);
      let letGo: (() => void) | null = null;
      const gone = new Promise<void>(resolve => { letGo = resolve; });
      spyOn(view, 'dispose').mockImplementation(async () => { await gone; await dispose(); });
      await quit(owner);
      const look = refresh.look();
      await until(() => letGo !== null, 'the open to wait for the view');
      await renameInSidebar(window, 'Alpha', 'Renamed here');
      letGo!();
      await look;
      await until(() => loadSessionSnapshot(alpha.id)?.name === 'Renamed here', 'the rename to reach the disk');
      expect(holdsSession(alpha.id)).toBe(true);
      expect(built.get(alpha.id)!.at(-1)!.getName()).toBe('Renamed here');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('reads again a session on screen that was changed outside it, and says that rather than that it stopped saving', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(holdsSession(mine.id)).toBe(true);
      // Something other than this window writes the file.
      expect(saveSessionSnapshot({ ...mine, inputContent: 'Written outside' })).toHaveProperty('revision');
      await window.press('x');
      await until(() => built.get(mine.id)!.length === 2 && holdsSession(mine.id), 'the session to be read again');
      await until(() => window.screen().includes('Mine was read again'), 'the notice to say so');
      expect(window.screen()).not.toContain('stopped saving');
      // And this window goes on saving it, from what was written outside.
      await window.press('y');
      await until(() => loadSessionSnapshot(mine.id)?.inputContent?.includes('y') === true, 'the change made here to be saved');
      expect(loadSessionSnapshot(mine.id)?.inputContent?.replace('y', '')).toBe('Written outside');
    } finally {
      window.close();
    }
  });

  scenario('follows the owner\'s saves in a view without claiming, keeps what did not change, and leaves its own sessions be', async () => {
    const theirs = snapshotOf('theirs', 'Theirs');
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([theirs, mine], null);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\r');
      await until(() => window.screen().includes('Open in another Sirus window'), 'Theirs to show read-only');
      const claims = spyOn(sessionOwners, 'claimSession');
      const metadata = spyOn(sessionFile, 'saveSessionMetadata');
      try {
        expect(await renameFrom(owner, theirs.id, 'Theirs renamed')).toBe(true);
        await refresh.look();
        await window.flush();
        const [before, after] = built.get(theirs.id)!.slice(-2);
        expect(after!.getName()).toBe('Theirs renamed');
        expect(window.screen()).toContain('THEIRS RENAMED');
        // The message the owner did not change is the very one shown before.
        expect(after!.getMessages()[0]).toBe(before!.getMessages()[0]!);
        expect(claims).not.toHaveBeenCalled();
        expect(metadata).not.toHaveBeenCalled();
      } finally {
        claims.mockRestore();
        metadata.mockRestore();
      }
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('reads a file it cannot open again only once it has changed', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const broken = join(directory, 'sessions', 'session-broken.json');
    writeFileSync(broken, '{ not json');
    const refresh = holdRefresh();
    const reads = spyOn(sessionFile, 'loadSavedSession');
    const readsOfBroken = () => reads.mock.calls.filter(([id]) => id === 'broken').length;
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      for (let look = 0; look < 3; look++) await refresh.look();
      expect(readsOfBroken()).toBe(0);
      // Mended, it is read again and listed.
      writeFileSync(broken, JSON.stringify(snapshotOf('broken', 'Mended')));
      await refresh.look();
      await window.flush();
      expect(readsOfBroken()).toBe(1);
      expect(window.screen()).toContain('Mended');
      expect(window.screen()).not.toContain('✕');
    } finally {
      reads.mockRestore();
      window.close();
      refresh.restore();
    }
  });

  scenario('keeps saying claims are not kept beside other notices, and stops once one is kept again', async () => {
    writeFileSync(join(directory, 'sessions.json'), '{ not json');
    const mine = snapshotOf('mine', 'Mine');
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([mine, other], null);
    const owners = join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    chmodSync(owners, 0o500);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      await window.flush();
      expect(window.screen()).toContain('Sirus cannot keep track');
      expect(window.screen()).toContain('Could not migrate');
      chmodSync(owners, 0o700);
      await window.press('\u0006');
      await window.press('Other');
      await window.press('\r');
      await until(() => holdsSession(other.id), 'Other to open');
      await until(() => !window.screen().includes('Sirus cannot keep track'), 'the notice to go once a claim is kept');
    } finally {
      chmodSync(owners, 0o700);
      window.close();
    }
  });

  scenario('says so where the data directory will not keep claims, and works on as before', async () => {
    const mine = snapshotOf('mine', 'Mine');
    saveSessionSnapshots([mine], null);
    const owners = join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    chmodSync(owners, 0o500);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      await window.flush();
      expect(holdsSession(mine.id)).toBe(true);
      expect(window.screen()).toContain('Sirus cannot keep track');
      await window.press('x');
      await until(() => loadSessionSnapshot(mine.id)?.inputContent === 'x', 'the change made here to be saved');
    } finally {
      chmodSync(owners, 0o700);
      window.close();
    }
  });

  // The draft follows the permission mode and thinking level new sessions
  // start with, as it follows their model, until its first prompt: another
  // window that saves new ones moves it too. One given for the run is its own.
  scenario('an empty draft takes up a permission mode and thinking level saved in another window, and keeps one given for the run', async () => {
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const refresh = holdRefresh();
    // The window runs its own sessions and the draft, the draft last.
    const draftOf = () => (serve.mock.calls.at(-1)![0] as Session[]).at(-1)!;
    const window = mountApp(directory);
    try {
      await window.flush();
      expect([draftOf().getPermissionMode(), draftOf().getThinkingLevel()]).toEqual(['auto', undefined]);
      expect(openSettings().set({ permissionMode: 'ask', thinkingLevel: 'low' })).toBe(true);
      await refresh.look();
      await window.flush();
      expect([draftOf().getPermissionMode(), draftOf().getThinkingLevel()]).toEqual(['ask', 'low']);
    } finally {
      window.close();
      refresh.restore();
    }
    const again = holdRefresh();
    const given = mountApp(directory, null, null, { permissionMode: 'bypass' });
    try {
      await given.flush();
      expect(openSettings().set({ permissionMode: 'auto', thinkingLevel: 'high' })).toBe(true);
      await again.look();
      await given.flush();
      expect([draftOf().getPermissionMode(), draftOf().getThinkingLevel()]).toEqual(['bypass', 'high']);
    } finally {
      given.close();
      again.restore();
      serve.mockRestore();
    }
  });

  scenario('forks an empty draft without leaving a claim behind', async () => {
    const claims = () => existsSync(join(directory, 'owners')) ? readdirSync(join(directory, 'owners')) : [];
    const window = mountApp(directory);
    let open = true;
    try {
      await window.flush();
      await window.press('/fork');
      await window.press('\r');
      await until(() => window.screen().includes('(fork)'), 'the fork to open');
      expect(claims()).toEqual([]);
      window.close();
      open = false;
      expect(claims()).toEqual([]);
    } finally {
      if (open) window.close();
    }
  });
});
