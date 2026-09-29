import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { createElement } from 'react';
import { render } from 'ink';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import * as updater from '../../src/updater';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Session } from '../../src/agent_runtime/session';
import { DEFAULT_MODEL } from '../../src/agent_runtime/providers/catalog';
import * as naming from '../../src/agent_runtime/session/naming';
import { providerFor } from '../../src/agent_runtime/providers';
import { bindScriptedRuntime, textTurn, unbindRuntime } from '../support/runtime';
import { isAbortError } from '../../src/abort';
import App, { REFRESH_MS, createWorkspace, nextSessionName, startSession } from '../../src/frontend/app';
import { changeModel } from '../../src/commands/agents/behavior';
import { rememberListedModels } from '../../src/agent_runtime/providers/catalog';
import * as sessionFile from '../../src/persistence/sessions';
import { deleteSessionSnapshot, loadSessionRevision, loadSessionSnapshot, loadSessionSnapshots, saveSessionSnapshot, saveSessionSnapshots } from '../../src/persistence/sessions';
import { foreignOwner, holdsSession } from '../../src/persistence/sessionOwners';
import * as remote from '../../src/remote';
import * as keepAwake from '../../src/keepAwake';
import type { CliOptions } from '../../src/cli';
import type { SessionSnapshot } from '../../src/agent_runtime/session';
import { claimFromAnotherWindow, crash, deleteFrom, letGoFrom, otherWindow, renameFrom } from '../support/window';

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
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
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
      app.unmount();
      stdin.destroy();
      stdout.destroy();
      update.mockRestore();
    }
  });

  test('new sessions keep the saved or default model through the first prompt', async () => {
    const name = spyOn(naming, 'generateSessionName').mockResolvedValue(null);
    const preferred = 'claude-fable-5-1';
    providerFor('gpt').sources.addApiKey('test-openai-key');
    providerFor('claude').sources.addApiKey('test-anthropic-key');
    const fallbackRuntime = bindScriptedRuntime(DEFAULT_MODEL, textTurn('Done'));
    const preferredRuntime = bindScriptedRuntime(preferred, textTurn('Done'));
    try {
      for (const preference of [null, preferred]) {
        const { draftSession } = createWorkspace({ sessions: [], selectedSessionId: null }, settingsDirectory, preference);
        const model = preference ?? DEFAULT_MODEL;
        expect(draftSession.getModel()).toBe(model);
        await draftSession.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Review this project' }] });
        expect(draftSession.getModel()).toBe(model);
        expect(draftSession.toSnapshot().defaultModel.model).toBe(model);
      }
      expect(fallbackRuntime.starts).toHaveLength(1);
      expect(preferredRuntime.starts).toHaveLength(1);
    } finally {
      name.mockRestore();
      unbindRuntime(DEFAULT_MODEL);
      unbindRuntime(preferred);
    }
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
      updateAvailable: true, currentVersion: '1.0.0', latestVersion: '1.2.9',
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
  });
  test('reloads inactive sessions, preserves other files, and never resurrects an external deletion', async () => {
    const first = new Session({ id: 'external-first', name: 'Original title', directory: settingsDirectory,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'First history' }] }] }).toSnapshot();
    const second = { ...first, id: 'external-second', name: 'Untouched title' };
    saveSessionSnapshots([first, second], null);
    const revision = loadSessionRevision(second.id);
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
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
    const owned = new Session({ id: 'owned-elsewhere', name: 'Owned', directory: settingsDirectory, model: DEFAULT_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Owner history' }] }] }).toSnapshot();
    saveSessionSnapshots([owned], null);
    const revision = loadSessionRevision(owned.id);
    const owner = await otherWindow(owned.id, settingsDirectory);
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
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

  test('keeps a session that is running after leaving it, and lets go of it once it is idle', async () => {
    const first = new Session({ id: 'running-first', name: 'Running', directory: settingsDirectory, model: DEFAULT_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Running history' }] }] }).toSnapshot();
    const second = new Session({ id: 'running-second', name: 'Other', directory: settingsDirectory, model: DEFAULT_MODEL,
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
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
    });
    providerFor('gpt').sources.addApiKey('test-openai-key');
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(DEFAULT_MODEL, async (_input, emit) => {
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
      // Its turn ends: what it holds is saved, and only then is it let go.
      release();
      await turn;
      expect(holdsSession(first.id)).toBe(false);
      // What it was saved with is the whole reply, not what had arrived when
      // the window last looked.
      expect(loadSessionSnapshot(first.id)?.messages.at(-1)).toMatchObject({ role: 'assistant' });
      expect(JSON.stringify(loadSessionSnapshot(first.id)?.messages.at(-1))).toContain('Answer and the end');
      expect(binding.runtimes.every(runtime => !runtime.disposed)).toBe(true);
      expect(claimFromAnotherWindow(first.id, settingsDirectory)).toBeNull();
      // The one it is showing stays its own.
      expect(holdsSession(second.id)).toBe(true);
    } finally {
      release();
      await turn?.catch(() => undefined);
      app.unmount(); stdin.destroy(); stdout.destroy();
      restore.mockRestore(); update.mockRestore(); unbindRuntime(DEFAULT_MODEL);
    }
  }, 12_000);

  test('keeps a session it saved and then left, with its warm runtime and context gauge', async () => {
    const first = new Session({ id: 'left-first', name: 'Left', directory: settingsDirectory, model: DEFAULT_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Left history' }] }] }).toSnapshot();
    const second = new Session({ id: 'left-second', name: 'Other', directory: settingsDirectory, model: DEFAULT_MODEL,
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
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
    });
    providerFor('gpt').sources.addApiKey('test-openai-key');
    const binding = bindScriptedRuntime(DEFAULT_MODEL, (_input, emit) => {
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
      restore.mockRestore(); update.mockRestore(); unbindRuntime(DEFAULT_MODEL);
    }
  }, 12_000);

  test.each(['exit', 'cleanup'])('%s saves a final stream chunk before its throttled notification', async finalSave => {
    const first = new Session({ id: 'streaming-final', name: 'Streaming', directory: settingsDirectory,
      model: DEFAULT_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: 'Existing history' }] }] }).toSnapshot();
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
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
    });
    providerFor('gpt').sources.addApiKey('test-openai-key');
    let emitChunk: ((text: string) => void) | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(DEFAULT_MODEL, async (_input, emit) => {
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
      restore.mockRestore(); update.mockRestore(); unbindRuntime(DEFAULT_MODEL);
      stdin.destroy(); stdout.destroy();
    }
  });

  test('gathers a burst of session changes into one save, and saves what is left on unmount', async () => {
    const saved = new Session({ id: 'burst', name: 'Burst', directory: settingsDirectory,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Existing history' }] }] }).toSnapshot();
    saveSessionSnapshots([saved], null);
    const update = spyOn(updater, 'checkSirusUpdate').mockResolvedValue({
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
    });
    const save = spyOn(sessionFile, 'saveSessionSnapshot');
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
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(save.mock.calls.length).toBe(mounted + 1);
      expect(loadSessionSnapshot(saved.id)?.inputContent).toBe('draft');

      stdin.write('!');
      await flush();
      app.unmount();
      expect(save.mock.calls.length).toBe(mounted + 2);
      expect(loadSessionSnapshot(saved.id)?.inputContent).toBe('draft!');
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(save.mock.calls.length).toBe(mounted + 2);
    } finally {
      app.unmount();
      stdin.destroy();
      stdout.destroy();
      save.mockRestore();
      update.mockRestore();
    }
  });

  test('uses a collision-safe name for the startup draft', () => {
    const existing = new Session({ name: 'Session 2', directory: '/projects/previous', autoNamePending: true });

    expect(nextSessionName([existing])).toBe('Session 3');
    expect(createWorkspace({ sessions: [existing], selectedSessionId: existing.getId() }, '/projects/current')
      .draftSession.getName()).toBe('Session 3');
  });

  test('opens an unselected draft without adding it to saved sessions', () => {
    const previous = new Session({ name: 'Previous', directory: '/projects/previous', autoNamePending: true });
    previous.append({ role: 'user', content: [{ type: 'text', text: 'Existing history' }] });

    const workspace = createWorkspace({
      sessions: [previous],
      selectedSessionId: previous.getId(),
    }, '/projects/current');

    expect(workspace.sessions).toHaveLength(1);
    expect(workspace.sessions[0]).toBe(previous);
    expect(workspace.selectedSession).toBeNull();
    expect(workspace.draftSession.getDirectory()).toBe('/projects/current');
    expect(workspace.draftSession.isEmpty()).toBe(true);
  });

  test('promotes the draft to a selected session on its first message', () => {
    const workspace = createWorkspace({ sessions: [], selectedSessionId: null }, '/projects/current');
    workspace.draftSession.append({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });

    const started = startSession(workspace, workspace.draftSession, '/projects/current');

    expect(started.sessions).toEqual([workspace.draftSession]);
    expect(started.selectedSession).toBe(workspace.draftSession);
    expect(started.draftSession).not.toBe(workspace.draftSession);
    expect(started.draftSession.isEmpty()).toBe(true);
  });

  test('preserves saved session models and applies the preference only to the new draft', () => {
    const first = new Session({ id: 'first', name: 'First', model: 'gpt-5.6-luna' });
    const second = new Session({ id: 'second', name: 'Second', model: 'gpt-5.6-terra' });
    second.addParticipant('reviewer', 'claude-fable-5-1');
    const workspace = createWorkspace({
      sessions: [first, second],
      selectedSessionId: second.getId(),
    }, '/projects/current', 'claude-sonnet-5');

    expect(workspace.sessions.map(session => session.getModel()))
      .toEqual(['gpt-5.6-luna', 'gpt-5.6-terra']);
    expect(workspace.draftSession.getModel()).toBe('claude-sonnet-5');
    expect(second.getParticipants()[1]).toEqual({ name: 'reviewer', model: 'claude-fable-5-1' });
  });

  test('an empty-session choice supplies future defaults while populated-session choices survive restart', () => {
    const workspace = createWorkspace({ sessions: [], selectedSessionId: null }, '/projects/current');
    changeModel('sirus', 'sol', workspace.draftSession);
    workspace.draftSession.append({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });
    changeModel('sirus', 'haiku', workspace.draftSession);
    const started = startSession(workspace, workspace.draftSession, '/projects/current');
    expect(started.selectedSession?.getModel()).toBe('claude-haiku-4-5');
    expect(started.draftSession.getModel()).toBe('gpt-6-sol');
    saveSessionSnapshots(
      started.sessions.filter(s => !s.isEmpty()).map(s => s.toSnapshot()),
      started.selectedSession!.getId(),
    );
    const saved = loadSessionSnapshots();
    const restored = createWorkspace({
      sessions: saved.snapshots.map(snapshot => Session.fromSnapshot(snapshot)),
      selectedSessionId: saved.selectedSessionId,
    }, '/projects/current');
    expect(restored.sessions[0].getModel()).toBe('claude-haiku-4-5');
    expect(restored.draftSession.getModel()).toBe('gpt-6-sol');
  });
});

// The window as a person at the terminal sees it, with the sessions in the
// data directory as they are when it starts.
function mountApp(directory: string, resume: string | null = null) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40 });
  let screen = '';
  stdout.on('data', chunk => { const frame = stripAnsi(chunk.toString()); if (frame.trim()) screen = frame; });
  const startup: CliOptions = {
    directory, help: false, version: false, continueSession: false, resume,
    prompt: null, print: false, model: null, permissionMode: null,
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
    new Session({ id, name, directory, model: DEFAULT_MODEL, ...extra,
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
      updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0',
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

  scenario('saves a session renamed in the sidebar although this window does not hold it, and lets go of it again', async () => {
    const first = snapshotOf('rename-first', 'First');
    const second = snapshotOf('rename-second', 'Second');
    saveSessionSnapshots([first, second], null);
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
      // The claim was taken for the save and is not kept.
      await until(() => !holdsSession(second.id), 'the claim taken for the save to be let go');
      expect(loadSessionSnapshot(first.id)?.name).toBe('First');
    } finally {
      window.close();
    }
  });

  scenario('saves what arrives in a session after it was let go of, and lets go of it again', async () => {
    // A background task's notice, or a name, arrives once the turn is over and
    // the window has moved on.
    const mine = snapshotOf('mine', 'Mine');
    const idle = snapshotOf('idle', 'Idle');
    saveSessionSnapshots([mine, idle], null);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(holdsSession(idle.id)).toBe(false);
      built.get(idle.id)![0]!.append({ role: 'user', content: [{ type: 'text', text: 'Arrived late' }] });
      await until(() => JSON.stringify(loadSessionSnapshot(idle.id)?.messages).includes('Arrived late'), 'the message to reach the disk');
      await until(() => !holdsSession(idle.id), 'the claim taken for the save to be let go');
    } finally {
      window.close();
    }
  });

  scenario('drops a change made here to a session another window owns, and says so', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, theirs], null);
    const revision = loadSessionRevision(theirs.id);
    const owner = await otherWindow(theirs.id, directory);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // A change that got past the sidebar's check: its owner appeared after
      // the last look, or a late result arrived.
      built.get(theirs.id)![0]!.setName('Stolen');
      await until(() => window.screen().includes('the change made here was dropped'), 'the refusal to be said');
      expect(loadSessionRevision(theirs.id)).toBe(revision);
      expect(holdsSession(theirs.id)).toBe(false);
      // The copy is back to what its owner has, not a second version of it.
      await until(() => built.get(theirs.id)!.length > 1 && !window.screen().includes('Stolen'), 'the copy to be read again');
      expect(built.get(theirs.id)!.at(-1)!.getName()).toBe('Theirs');
      expect(loadSessionRevision(theirs.id)).toBe(revision);
    } finally {
      owner.kill();
      window.close();
    }
  });

  scenario('drops a rename of a session that another window has saved since this copy was read, and shows theirs', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const shared = snapshotOf('shared', 'Shared');
    saveSessionSnapshots([mine, shared], null);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // Another window had it, saved it and let go of it; this one has not looked yet.
      expect(saveSessionSnapshot({ ...shared, name: 'Renamed elsewhere' })).not.toBeNull();
      built.get(shared.id)![0]!.setName('Renamed here');
      await until(() => window.screen().includes('was changed in another Sirus window, so the change made here was dropped'),
        'the change to be dropped');
      expect(loadSessionSnapshot(shared.id)?.name).toBe('Renamed elsewhere');
      await until(() => window.screen().includes('Renamed elsewhere') && !window.screen().includes('Renamed here'),
        'the copy to show the other window\'s save');
      expect(holdsSession(shared.id)).toBe(false);
    } finally {
      window.close();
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

  scenario('keeps a session whose last state could not be saved, and lets go of it once it can be', async () => {
    const first = snapshotOf('unsaved-first', 'Unsaved');
    const second = snapshotOf('unsaved-second', 'Other');
    saveSessionSnapshots([first, second], null);
    providerFor('gpt').sources.addApiKey('test-openai-key');
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    bindScriptedRuntime(DEFAULT_MODEL, async (_input, emit) => {
      started = true;
      emit({ type: 'text', text: 'Answer' });
      await gate;
      emit({ type: 'text', text: ' and its last words' });
    });
    const window = mountApp(directory, first.id);
    const text = () => JSON.stringify(loadSessionSnapshot(first.id)?.messages);
    let turn: Promise<unknown> | undefined;
    let save: ReturnType<typeof spyOn> | undefined;
    try {
      await window.flush();
      turn = built.get(first.id)![0]!.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work on it' }] });
      await until(() => started, 'the turn to start');
      await window.press('\u001b[1;3B'); // leave it for the other session
      expect(holdsSession(first.id)).toBe(true);
      // The disk refuses the save that would let go of it.
      save = spyOn(sessionFile, 'saveSessionSnapshot').mockImplementation(() => null);
      release();
      await turn;
      expect(holdsSession(first.id)).toBe(true);
      expect(text()).not.toContain('its last words');
      // Let the changes still on their way (the throttled notification, the
      // gathered save) fail too, so that none of them is what tries again.
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(holdsSession(first.id)).toBe(true);
      // The disk takes it again, and the next look at the session saves it and lets go.
      save.mockRestore();
      await until(() => !holdsSession(first.id), 'the session to be saved and let go of', 8_000);
      expect(text()).toContain('its last words');
    } finally {
      // A failed expectation must not leave the disk refusing every later test's saves.
      save?.mockRestore();
      release();
      await turn?.catch(() => undefined);
      window.close();
      unbindRuntime(DEFAULT_MODEL);
    }
  });

  scenario('drops the copy of a session that serves /rc in another window when that window deletes it', async () => {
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
    // A file this build cannot read is said so at startup, and stays said.
    mkdirSync(join(directory, 'sessions'), { recursive: true });
    writeFileSync(join(directory, 'sessions', 'session-broken.json'), '{ not json');
    const mine = snapshotOf('mine', 'Mine');
    const theirs = snapshotOf('theirs', 'Theirs');
    saveSessionSnapshots([mine, theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('Could not load session-broken.json');
      await window.press('\u0006');
      await window.press('Theirs');
      await window.press('\u0012'); // rename, which another window's session refuses
      expect(window.screen()).toContain('Theirs is open in another Sirus window, so it cannot be renamed here.');
      expect(window.screen()).toContain('Could not load session-broken.json');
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
      await window.press('\u0003');
      expect(window.screen()).toContain('ctrl+c again to exit');
      expect(window.exited()).toBe(false);
      // Anything else in between starts the count again.
      await window.press('\u001b[C');
      await window.press('\u0003');
      expect(window.exited()).toBe(false);
      await window.press('\u0003');
      await until(() => window.exited(), 'the window to quit');
    } finally {
      owner.kill();
      window.close();
    }
  });

  scenario('hands only the sessions it owns to remote control and keep-awake', async () => {
    const plain = snapshotOf('plain', 'Plain');
    const free = snapshotOf('free', 'Free');
    const ours = snapshotOf('ours', 'Ours', { remote: true });
    const theirs = snapshotOf('theirs', 'Theirs', { remote: true });
    saveSessionSnapshots([plain, free, ours, theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const watch = mock((_sessions: readonly Session[]) => {});
    const awake = spyOn(keepAwake, 'keepAwake').mockImplementation(() => ({ watch, stop() {} }));
    const window = mountApp(directory, plain.id);
    const idsOf = (spy: { mock: { calls: unknown[][] } }) => (spy.mock.calls.at(-1)![0] as Session[]).map(session => session.getId());
    try {
      await window.flush();
      // Its own: the one on screen, and the one an earlier run left serving
      // /rc. Not a free session it has no reason to run, and not the one
      // another window serves.
      expect(idsOf(serve)).toContain('plain');
      expect(idsOf(serve)).toContain('ours');
      expect(idsOf(serve)).not.toContain('theirs');
      expect(idsOf(serve)).not.toContain('free');
      expect(idsOf(watch)).toEqual(idsOf(serve));
    } finally {
      owner.kill();
      window.close();
      serve.mockRestore();
      awake.mockRestore();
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

  // Shared by the scenarios below.
  const withReviewer = (id: string, name: string): SessionSnapshot => {
    const session = new Session({ id, name, directory, model: DEFAULT_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: `${name} history` }] }] });
    session.addParticipant('reviewer', DEFAULT_MODEL);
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
    const window = mountApp(directory, theirs.id);
    try {
      await window.flush();
      expect(window.screen()).toContain('Open in another Sirus window');
      await window.press('\u001b[C');
      expect(built.get(theirs.id)![0]!.getSelectedParticipant()).toBe('reviewer');
      await letWaitingSavesRun(window, other.id);
      // Where this window is reading is not something the owner's session
      // holds: nothing to drop, nothing to claim, nothing to say.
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

  scenario('switches agent after the owner let go and before this window takes over, without calling that a conflict', async () => {
    const theirs = withReviewer('theirs', 'Theirs');
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([theirs, other], null);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, theirs.id);
    try {
      await window.flush();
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

  scenario('reads a copy taken while its owner was mid-turn again once that owner is gone, wherever the copy is', async () => {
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
    const savedCall = () => (JSON.parse(readFileSync(fileOf(crashed.id), 'utf8')).messages[1].content[0] as { status: string }).status;
    try {
      await window.flush();
      expect(callOf(built.get(crashed.id)![0]!).status).toBe('in_progress');
      await crash(owner);
      // Not on screen, and not this window's: nobody runs its call any more,
      // and it is not shown as if somebody did.
      await refresh.look();
      expect(built.get(crashed.id)).toHaveLength(2);
      expect(callOf(built.get(crashed.id)!.at(-1)!).status).toBe('failed');
      // What a save writes next is the copy read again, not the one left going.
      await window.flush();
      await renameInSidebar(window, 'Crashed', 'Renamed');
      await until(() => loadSessionSnapshot(crashed.id)?.name === 'Renamed', 'the rename to reach the disk');
      expect(savedCall()).toBe('failed');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('keeps a change to a copy read while its owner ran the session once the owner is gone, and reads it again', async () => {
    const theirs = snapshotOf('theirs', 'Theirs');
    const other = snapshotOf('other', 'Other');
    saveSessionSnapshots([theirs, other], null);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, theirs.id);
    try {
      await window.flush();
      // Its owner goes before this window has looked, so the claim is free to
      // take, and the file is what the copy was read from: the change replaces
      // nothing anyone else saved.
      await crash(owner);
      built.get(theirs.id)![0]!.setName('Changed on the copy that was read live');
      await letWaitingSavesRun(window, other.id);
      expect(loadSessionSnapshot(theirs.id)?.name).toBe('Changed on the copy that was read live');
      expect(window.screen()).not.toContain('dropped');
      // The copy still shows what the owner was running, so it is read-only
      // until the next look reads it again as nobody's running session.
      expect(holdsSession(theirs.id)).toBe(true);
      expect(window.screen()).toContain('Open in another Sirus window');
      await refresh.look();
      await window.flush();
      expect(built.get(theirs.id)).toHaveLength(2);
      expect(built.get(theirs.id)!.at(-1)!.getName()).toBe('Changed on the copy that was read live');
      expect(window.screen()).not.toContain('Open in another Sirus window');
    } finally {
      owner.kill();
      window.close();
      refresh.restore();
    }
  });

  scenario('keeps a rename of an off-screen copy read while its owner ran it, made after the owner let go and before the next look', async () => {
    const withOpenCall = (snapshot: SessionSnapshot): SessionSnapshot => ({ ...snapshot, messages: [
      snapshot.messages[0]!,
      { role: 'assistant', participant: 'sirus', seq: 1, content: [
        { type: 'tool_call', id: 'running', title: 'sleep 60', kind: 'execute', status: 'in_progress', locations: [], content: [] },
      ] } as SessionSnapshot['messages'][number],
    ] });
    const mine = snapshotOf('mine', 'Mine');
    const theirs = withOpenCall(snapshotOf('theirs', 'Theirs'));
    saveSessionSnapshots([mine, theirs], null);
    const owner = await otherWindow(theirs.id, directory);
    const refresh = holdRefresh();
    const window = mountApp(directory, mine.id);
    const callOf = (session: Session) => session.getMessages()[1]!.content[0] as { status: string };
    try {
      await window.flush();
      expect(callOf(built.get(theirs.id)![0]!).status).toBe('in_progress');
      // Its owner quits mid-turn, having saved what it had.
      await letGoFrom(owner, theirs.id);
      // A rename made here before this window has looked again.
      built.get(theirs.id)![0]!.setName('Renamed here');
      await until(() => loadSessionSnapshot(theirs.id)?.name === 'Renamed here', 'the rename to reach the disk');
      await until(() => !holdsSession(theirs.id), 'the claim taken for the save to be let go');
      await window.flush();
      expect(window.screen()).not.toContain('dropped');
      // The next look reads the copy again as nobody's running session.
      await refresh.look();
      expect(built.get(theirs.id)).toHaveLength(2);
      expect(built.get(theirs.id)!.at(-1)!.getName()).toBe('Renamed here');
      expect(callOf(built.get(theirs.id)!.at(-1)!).status).toBe('failed');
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

  scenario('does not take up serving /rc for a session it only saved a rename of', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const served = snapshotOf('served', 'Served', { remote: true });
    saveSessionSnapshots([mine, served], null);
    const owner = await otherWindow(served.id, directory);
    const refresh = holdRefresh();
    const awake = countCaffeinate();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // Its window is gone and nobody serves it: the sidebar lets it be renamed.
      await crash(owner);
      await refresh.look();
      await window.flush();
      await renameInSidebar(window, 'Served', 'Renamed');
      await until(() => loadSessionSnapshot(served.id)?.name === 'Renamed', 'the rename to reach the disk');
      // The claim was for the save. Serving a phone is chosen in the window
      // that turns /rc on, or that finds it on at startup; a rename is neither.
      expect(holdsSession(served.id)).toBe(false);
      await window.flush();
      expect((serve.mock.calls.at(-1)![0] as Session[]).map(session => session.getId())).not.toContain(served.id);
      expect(awake.counts.started).toBe(0);
    } finally {
      owner.kill();
      window.close();
      serve.mockRestore();
      awake.restore();
      refresh.restore();
    }
  });

  scenario('leaves keep-awake and remote control alone when ownership changes but the sessions they serve do not', async () => {
    const mine = snapshotOf('mine', 'Mine');
    const free = snapshotOf('free', 'Free');
    const ours = snapshotOf('ours', 'Ours', { remote: true });
    saveSessionSnapshots([mine, free, ours], null);
    const awake = countCaffeinate();
    const serve = spyOn(remote, 'syncRemoteSessions').mockImplementation(() => () => {});
    const window = mountApp(directory, mine.id);
    try {
      await window.flush();
      // The one an earlier run left serving /rc is kept awake for.
      expect(holdsSession(ours.id)).toBe(true);
      expect(awake.counts).toEqual({ started: 1, stopped: 0 });
      const served = serve.mock.calls.length;
      // A rename of a session that is not held: claimed for the save, and let go of.
      await renameInSidebar(window, 'Free', 'Renamed');
      await until(() => loadSessionSnapshot(free.id)?.name === 'Renamed', 'the rename to reach the disk');
      expect(holdsSession(free.id)).toBe(false);
      await window.flush();
      await window.flush();
      expect(awake.counts).toEqual({ started: 1, stopped: 0 });
      expect(serve.mock.calls.length).toBe(served);
      // Another session on screen changes which ones this window keeps, and
      // the Mac is still not let go of in between.
      await window.press('\u0015'); // clear the search
      await window.press('Renamed');
      await window.press('\u001b[B'); // highlight it
      await window.press('\r');
      await window.flush();
      expect(holdsSession(free.id)).toBe(true);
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
      await until(() => window.screen().includes('no longer available'), 'the session to be said to be gone');
      // It is no more gone for that than the window running it is.
      expect(foreignOwner(theirs.id)?.pid).toBe(owner.pid);
    } finally {
      owner.kill();
      window.close();
    }
  });
});
