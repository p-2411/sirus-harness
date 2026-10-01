import { describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { createElement } from 'react';
import { Box, render } from 'ink';
import { PassThrough } from 'node:stream';
import stripAnsi from 'strip-ansi';
import { Session } from '../../src/agent_runtime/session';
import { rememberListedModels } from '../../src/agent_runtime/providers/catalog';
import { openSettings } from '../../src/persistence/settings';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { planCall, type Message, type PlanEntry, type ToolCallBlock } from '../../src/agent_runtime/types';
import Chat, { currentPlans, promptHistory, turnPhase } from '../../src/frontend/chat/Chat';
import { formatElapsed } from '../../src/frontend/chat/ChatMessage';
import { usageCommandSpec } from '../../src/commands/authentication/commands';
import { pendingApprovals, requestPermission, resolveApproval } from '../../src/agent_runtime/permissions/approvals';
import {
  beginSelection, clearSelection, extendSelection, getSelectedText, hasSelection,
} from '../../src/frontend/interaction/selection';
import { pressAt, releaseAt } from '../../src/frontend/interaction/clickable';
import { toolCallBlockFrom } from '../../src/agent_runtime/runtime/runtime';
import { sessionEntry, viewOf } from '../../src/remote/view';
import { submit } from '../../src/input';
import { askQuestion, pendingQuestions, resolveQuestion } from '../../src/agent_runtime/permissions/questions';
import { subscribeQuestionNotifications } from '../../src/frontend/useNotifications';
import { questionText } from '../../src/frontend/chat/QuestionCard';
import { asSignedIn, bindScriptedRuntime, signInToVendors, unbindRuntime } from '../support/runtime';
import * as updater from '../../src/updater';

// A Chat in a terminal the test types into. `frame` is the last frame drawn;
// `press` waits out Ink's pause after a lone escape, which it holds briefly
// in case a longer sequence follows.
function mountChat(session: Session, { columns = 120, rows = 40 } = {}) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns, rows });
  let output = '';
  stdout.on('data', chunk => {
    const frame = stripAnsi(chunk.toString());
    if (frame.trim()) output = frame;
  });
  const app = render(createElement(Box, { height: rows, width: columns }, createElement(Chat, { currSession: session })), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await app.waitUntilRenderFlush();
  };
  return {
    frame: () => output,
    flush,
    async press(input: string) {
      stdin.write(input);
      if (input === '\u001b') await new Promise(resolve => setTimeout(resolve, 100));
      await flush();
    },
    async unmount() {
      app.unmount();
      await app.waitUntilExit();
      app.cleanup();
      stdin.destroy();
      stdout.destroy();
    },
  };
}

test('Escape dismisses help, command suggestions, login stages and secret entry', async () => {
  const session = new Session();
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
    ref() {},
    unref() {},
  });
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 60 });
  let output = '';
  stdout.on('data', chunk => {
    const frame = stripAnsi(chunk.toString());
    if (frame.trim()) output = frame;
  });
  const app = render(createElement(Box, { height: 60, width: 140 },
    createElement(Chat, { currSession: session })), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await app.waitUntilRenderFlush();
  };
  const type = async (input: string) => {
    stdin.write(input);
    // Ink buffers bare Escape briefly to distinguish it from arrow sequences.
    if (input === '\u001b') await new Promise(resolve => setTimeout(resolve, 100));
    await flush();
  };
  try {
    await flush();
    await type('/help');
    await type('\r');
    expect(output).toContain('list commands and keys');
    await type('\u001b');
    expect(output).not.toContain('list commands and keys');

    await type('/log');
    expect(output).toContain('add a subscription or API key');
    await type('\u001b');
    expect(output).not.toContain('add a subscription or API key');
    expect(session.getInputContent()).toBe('/log');
    await type('i');
    expect(output).toContain('add a subscription or API key');
    await type('\r');
    expect(output).toContain('Codex');
    await type('\u001b');
    expect(output).not.toContain('› Claude');
    // With no credentials the empty chat keeps its tagline and adds the hint.
    expect(output).toContain('What shall we build?');
    expect(output).toContain('Use /login to sign in to Claude or Codex, or add an API key.');

    await type('/login');
    await type('\r');
    await type('\r');
    expect(output).toContain('Subscription');
    await type('\u001b');
    expect(output).not.toContain('Subscription');

    await type('/login');
    await type('\r');
    await type('\r');
    await type('\u001b[B');
    await type('\r');
    expect(output).toContain('API key for Claude');
    await type('not-a-real-key');
    await type('\u001b');
    expect(output).not.toContain('API key for Claude');
    expect(session.getMessages()).toEqual([]);
  } finally {
    app.unmount();
    stdin.destroy();
    stdout.destroy();
  }
});

// A command has no device of its own: what it asks, the terminal shows
// whoever typed it, and an answer there runs what was chosen.
test('a picker a command typed on the phone opens is answered in the terminal', async () => {
  const session = new Session({ permissionMode: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'Earlier' }] }] });
  const chat = mountChat(session);
  try {
    await chat.flush();
    submit(session, 'sirus', { text: '/permissions' });
    await chat.flush();
    expect(chat.frame()).toContain('enter to select');
    expect(chat.frame()).toContain('› ask for approval');
    await chat.press('\r');
    expect(session.getPermissionMode()).toBe('ask');
    expect(pendingQuestions(session.getId())).toEqual([]);
    expect(chat.frame()).not.toContain('enter to select');
  } finally {
    await chat.unmount();
    await session.dispose();
  }
});

// A picker the user just opened is not the agent asking for them: its tab,
// the session's mark and the phone's keep showing the turn, and only a
// question of the agent's own marks it as needing the user.
test('a command picker opened mid-turn leaves the agent working, not asking', async () => {
  const model = 'test-chat-picker-attention';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  bindScriptedRuntime(model, async (_input, emit) => { await gate; emit({ type: 'text', text: 'Done.' }); });
  const session = new Session({ model, permissionMode: 'auto' });
  session.addParticipant('peer', model);
  const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] }).catch(() => {});
  const chat = mountChat(session);
  const asked = new AbortController();
  try {
    await chat.flush();
    submit(session, 'sirus', { text: '/permissions' });
    await chat.flush();
    expect(chat.frame()).toContain('enter to select');
    expect(chat.frame().split('\n')[0]).not.toContain('sirus!');
    expect(chat.frame()).not.toContain('waiting for your answer');
    const view = viewOf(session, 'sirus');
    expect(view.header.participants.find(agent => agent.name === 'sirus')!.needsYou).toBe(false);
    expect(view.header.status?.thought).not.toBe('waiting for your answer');
    expect(sessionEntry(session).needsYou).toBe(false);
    // The agent's own question does mark it.
    void askAgentQuestion(session, 'peer', asked.signal);
    await chat.flush();
    expect(chat.frame().split('\n')[0]).toContain('peer!');
    expect(viewOf(session, 'sirus').header.participants.find(agent => agent.name === 'peer')!.needsYou).toBe(true);
    expect(sessionEntry(session).needsYou).toBe(true);
  } finally {
    asked.abort();
    release();
    await turn;
    await chat.unmount();
    await session.dispose();
    unbindRuntime(model);
  }
});

// A command's confirmation asked at once is in front of the user who typed
// it. One a queued command asks when its turn comes may find them in another
// session or away, while it holds the whole session: that marks the agent and
// the session, as the agent's own question does, and notifies.
test('a queued command asking once its turn comes marks the session as needing you', async () => {
  const model = 'test-chat-queued-confirm';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  bindScriptedRuntime(model, async (_input, emit) => { await gate; emit({ type: 'text', text: 'Done.' }); });
  const session = new Session({ model, permissionMode: 'auto' });
  session.addParticipant('peer', model);
  const notified: string[] = [];
  const unsubscribe = subscribeQuestionNotifications(() => [session], (_title, body) => { notified.push(body); });
  const chat = mountChat(session);
  const window = { deleteSession: () => {} };
  const confirmation = () => pendingQuestions(session.getId()).find(request => request.prompt?.kind === 'confirm');
  const cancel = () => {
    const asked = confirmation();
    if (asked) resolveQuestion(asked.id, { action: 'accept', content: { choice: 'cancel' } });
  };
  let turn: Promise<unknown> = Promise.resolve();
  try {
    await chat.flush();
    // Asked at once: the user is looking at it.
    submit(session, 'sirus', { text: '/delete' }, { window });
    await chat.flush();
    expect(confirmation()).toBeDefined();
    expect(sessionEntry(session).needsYou).toBe(false);
    expect(notified).toEqual([]);
    cancel();
    await chat.flush();

    turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] }).catch(() => {});
    await chat.flush();
    submit(session, 'sirus', { text: '/delete' }, { window });
    await chat.flush();
    expect(confirmation()).toBeUndefined();
    expect(session.getQueuedMessageCount()).toBe(1);
    release();
    await turn;
    await chat.flush();
    expect(confirmation()).toBeDefined();
    expect(session.canRun('session', 'sirus')).toBe(false);
    expect(sessionEntry(session).needsYou).toBe(true);
    expect(viewOf(session, 'sirus').header.participants.find(agent => agent.name === 'sirus')!.needsYou).toBe(true);
    expect(chat.frame().split('\n')[0]).toContain('sirus!');
    expect(notified).toHaveLength(1);
    expect(notified[0]).toContain('Delete');
  } finally {
    cancel();
    release();
    await turn;
    unsubscribe();
    await chat.unmount();
    await session.dispose();
    unbindRuntime(model);
  }
});

// The phone reads a command's question by its fields, as `questionText`
// does: a confirmation says what it confirms, and a picker is the command's,
// not its first section's.
test('a command\'s question says what it asks where it is read by its fields', () => {
  const session = new Session({ permissionMode: 'auto' });
  try {
    submit(session, 'sirus', { text: '/delete' }, { window: { deleteSession: () => {} } });
    const [confirmation] = pendingQuestions(session.getId());
    expect(questionText(confirmation, confirmation.fields[0])).toEqual({ question: confirmation.message });
    expect(confirmation.message).toContain('This cannot be undone.');
    resolveQuestion(confirmation.id, { action: 'accept', content: { choice: 'cancel' } });

    asSignedIn(() => submit(session, 'sirus', { text: '/model' }));
    const [picker] = pendingQuestions(session.getId());
    expect(picker.prompt?.kind).toBe('menu');
    expect(questionText(picker, picker.fields[0])).toEqual({ question: '/model' });
  } finally {
    for (const request of pendingQuestions(session.getId())) resolveQuestion(request.id, { action: 'decline' });
  }
});

// Ctrl+Enter stops the turn a command waits for and runs it there and then:
// what it asks is in front of the user who pressed it, as when asked at once.
test('a command sent with Ctrl+Enter mid-turn asks without marking the session', async () => {
  const model = 'test-chat-now-confirm';
  bindScriptedRuntime(model, async (_input, emit, _options, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve));
    emit({ type: 'text', text: 'Stopped.' });
  });
  const session = new Session({ model, permissionMode: 'auto' });
  const notified: string[] = [];
  const unsubscribe = subscribeQuestionNotifications(() => [session], (_title, body) => { notified.push(body); });
  const confirmation = () => pendingQuestions(session.getId()).find(request => request.prompt?.kind === 'confirm');
  const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] }).catch(() => {});
  try {
    for (let attempt = 0; attempt < 200 && !session.isParticipantWorking('sirus'); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    submit(session, 'sirus', { text: '/delete' }, { window: { deleteSession: () => {} }, now: true });
    for (let attempt = 0; attempt < 200 && !confirmation(); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(confirmation()).toBeDefined();
    expect(sessionEntry(session).needsYou).toBe(false);
    expect(notified).toEqual([]);
  } finally {
    const asked = confirmation();
    if (asked) resolveQuestion(asked.id, { action: 'accept', content: { choice: 'cancel' } });
    await turn;
    unsubscribe();
    await session.dispose();
    unbindRuntime(model);
  }
});

// Of several commands on a line sent with Ctrl+Enter, each after the first
// waits behind the one before it, so what it asks once its turn comes marks
// the session, as a queued command's question does.
test('a command sent with Ctrl+Enter behind another on its line marks the session when it asks', async () => {
  const model = 'test-chat-now-behind';
  bindScriptedRuntime(model, async (_input, emit, _options, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve));
    emit({ type: 'text', text: 'Stopped.' });
  });
  const session = new Session({ model, permissionMode: 'auto' });
  const asked = (kind: string) => pendingQuestions(session.getId()).find(request => request.prompt?.kind === kind);
  const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] }).catch(() => {});
  try {
    for (let attempt = 0; attempt < 200 && !session.isParticipantWorking('sirus'); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    submit(session, 'sirus', { text: '/delete /permissions' }, { window: { deleteSession: () => {} }, now: true });
    for (let attempt = 0; attempt < 200 && !asked('confirm'); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(sessionEntry(session).needsYou).toBe(false);
    resolveQuestion(asked('confirm')!.id, { action: 'accept', content: { choice: 'cancel' } });
    for (let attempt = 0; attempt < 200 && !asked('menu'); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(asked('menu')).toBeDefined();
    expect(sessionEntry(session).needsYou).toBe(true);
  } finally {
    for (const request of pendingQuestions(session.getId())) resolveQuestion(request.id, { action: 'decline' });
    await turn;
    await session.dispose();
    unbindRuntime(model);
  }
});

// Stop on an agent (Esc, the phone's Stop) ends a command of its that waits
// on the user's answer as well, so a confirmation left open does not go on
// holding the session.
test('stopping an agent puts away the confirmation its command is waiting on', async () => {
  const session = new Session({ permissionMode: 'auto' });
  try {
    submit(session, 'sirus', { text: '/delete' }, { window: { deleteSession: () => {} } });
    expect(pendingQuestions(session.getId())).toHaveLength(1);
    expect(session.canRun('session', 'sirus')).toBe(false);
    // Nothing was running: the command was waiting on the user.
    expect(session.cancelParticipant('sirus')).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(pendingQuestions(session.getId())).toEqual([]);
    expect(session.canRun('session', 'sirus')).toBe(true);
  } finally {
    for (const request of pendingQuestions(session.getId())) resolveQuestion(request.id, { action: 'decline' });
    await session.dispose();
  }
});

// Nothing runs while a command waits on the user's answer, so ctrl+c there
// does what it does with nothing running: it puts the question away and says
// a second one quits.
test('ctrl+c on a command\'s open question puts it away and arms quitting', async () => {
  const session = new Session({ permissionMode: 'auto' });
  const chat = mountChat(session);
  try {
    await chat.flush();
    submit(session, 'sirus', { text: '/delete' }, { window: { deleteSession: () => {} } });
    await chat.flush();
    expect(pendingQuestions(session.getId())).toHaveLength(1);
    await chat.press('\u0003');
    expect(pendingQuestions(session.getId())).toEqual([]);
    expect(chat.frame()).toContain('ctrl+c again to exit');
  } finally {
    for (const request of pendingQuestions(session.getId())) resolveQuestion(request.id, { action: 'decline' });
    await chat.unmount();
    await session.dispose();
  }
});

// A command running for the user is the session at work, as a turn is: the
// agent's tab, the sidebar's spinner and the phone's list all show it, and
// the Mac is kept awake for it, until it waits on the user's answer.
test('a command running with no turn shows the session working everywhere', async () => {
  const session = new Session({ permissionMode: 'auto' });
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  let asking!: () => void;
  const asked = new Promise<void>(resolve => { asking = resolve; });
  try {
    session.runTask('sirus', '/slow', 'nothing', async task => {
      await asked;
      await task.waitOnUser(answered);
      await done;
    });
    expect(session.isParticipantWorking('sirus')).toBe(true);
    expect(session.isActive()).toBe(true);
    expect(sessionEntry(session).working).toBe(true);
    asking();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(session.isParticipantWorking('sirus')).toBe(false);
    expect(session.isActive()).toBe(false);
    answer();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(session.isActive()).toBe(true);
  } finally {
    asking();
    answer();
    finish();
    await session.dispose();
  }
});

// A question as an agent asks one: no command prompt of Sirus's.
function askAgentQuestion(session: Session, participant: string, signal: AbortSignal) {
  return askQuestion({
    sessionId: session.getId(), requester: { participant }, message: 'Which file?',
    fields: [{ kind: 'text', key: 'file', title: 'Which file?', required: true, secret: false }],
  }, signal).answer;
}

test('the status row shows the default model immediately and updates when changed', async () => {
  // Signed in: an empty session is not left on a model of a vendor signed out.
  const signOut = signInToVendors();
  const session = new Session({ model: 'gpt-5.6-luna' });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 40 });
  let output = '';
  stdout.on('data', chunk => {
    const frame = stripAnsi(chunk.toString());
    if (frame.trim()) output = frame;
  });
  const app = render(createElement(Box, { height: 40, width: 140 }, createElement(Chat, { currSession: session })), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await app.waitUntilRenderFlush();
  };
  try {
    await flush();
    expect(output).toContain('gpt-5.6-luna');
    expect(output).not.toContain('TypeSafe AI API key');
    session.changeParticipantModel('sirus', 'gpt-5.6-terra');
    await flush();
    // No level was chosen, so none is claimed until the model's default is known.
    expect(output).toContain('gpt-5.6-terra');
    expect(output).not.toContain('gpt-5.6-terra · high');
  } finally {
    signOut();
    app.unmount();
    await app.waitUntilExit();
    app.cleanup();
    stdin.destroy();
    stdout.destroy();
  }
});

test('help and usage stay scrollable above the editor in an 80 by 24 terminal', async () => {
  // The gauge is the runtime's own report, so the history comes from a turn
  // rather than a seeded entry.
  const model = 'test-chat-scrolling';
  bindScriptedRuntime(model, (_input, emit) => {
    emit({ type: 'text', text: [
      'Conversation remains available.',
      ...Array.from({ length: 24 }, (_, i) => `Conversation row ${i}.`),
    ].join('\n\n') });
    emit({ type: 'context', usage: { tokens: 120, window: 400_000 } });
  });
  const session = new Session({ model });
  await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Go on.' }] });
  const originalMessages = [...session.getMessages()];
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, setRawMode() {}, ref() {}, unref() {},
  });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
  let output = '';
  stdout.on('data', chunk => {
    const frame = stripAnsi(chunk.toString());
    if (frame.trim()) output = frame;
  });
  const app = render(createElement(Box, { width: 80, height: 24 },
    createElement(Box, { width: 26, flexShrink: 0 }),
    createElement(Chat, { currSession: session })), {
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
  const expectEditor = () => {
    expect(output.split('\n').length).toBeLessThanOrEqual(24);
    expect(output).toContain('enter ↵');
    expect(output).toContain('ctx 120');
    expect(output).toContain('esc closes');
  };
  // The command layer has separate provider tests, and /usage's own menu has
  // usage_menu.test.tsx. Keep this rendering test offline, with /usage as a
  // command whose short output arrives asynchronously.
  const usageMenu = spyOn(usageCommandSpec, 'menu').mockReturnValue(null);
  const usage = spyOn(usageCommandSpec, 'run').mockImplementation(() => Promise.resolve({
    kind: 'info' as const, showIcon: false,
    text: ['claude · you@example.com · 5h 70% · 7d 45%', 'session · 100 in · 20 out'].join('\n'),
  }));
  try {
    await flush();
    await type('\u001b[1;5H');
    expect(output).toContain('Conversation remains available.');
    await type('/help');
    await type('\r');
    expect(output).toContain('commands');
    expect(output).not.toContain('ctrl+u');
    expectEditor();
    const firstPage = output;
    await type('\u001b[6~');
    expect(output).not.toBe(firstPage);
    expectEditor();
    await type('\u001b[5~');
    expect(output).toBe(firstPage);
    await type('\u001b[1;5F');
    // The end of /help is its notes on the mouse and the vendors' commands.
    expect(output).toContain('checkpoint');
    expect(output).toContain('history.');
    expectEditor();
    await type('\u001b[1;5H');
    expect(output).toBe(firstPage);
    await type('\u001b');
    expect(output).toContain('Conversation remains available.');
    expect(output).not.toContain('esc closes');

    // Short output stays pinned above the editor instead of taking the panel.
    await type('/usage');
    await type('\r');
    expect(usage).toHaveBeenCalledTimes(1);
    expect(output).toContain('claude · you@example.com · 5h 70% · 7d 45%');
    expect(output).toContain('session · 100 in · 20 out');
    expect(output).toContain('enter ↵');
    expect(output).not.toContain('esc closes');
    await type('\u001b[1;5F');
    // End scrolls the history behind the pinned output.
    expect(output).toContain('Conversation row 23.');
    expect(output).toContain('session · 100 in · 20 out');
    await type('\u001b');
    expect(output).not.toContain('session · 100 in');
    expect(session.getMessages()).toEqual(originalMessages);
  } finally {
    usage.mockRestore();
    usageMenu.mockRestore();
    app.unmount();
    stdin.destroy();
    stdout.destroy();
    session.dispose();
    unbindRuntime(model);
  }
});

// A full chat with its real input handler, so pinned rows and their shortcuts
// are exercised together with the draft and transcript.
function renderChat(session: Session) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 48 });
  let output = '';
  stdout.on('data', chunk => {
    const frame = stripAnsi(chunk.toString());
    if (frame.trim()) output = frame;
  });
  const app = render(createElement(Box, { height: 48, width: 140 }, createElement(Chat, { currSession: session })), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await app.waitUntilRenderFlush();
  };
  return {
    output: () => output,
    flush,
    async type(input: string) {
      stdin.write(input);
      if (input === '\u001b') await new Promise(resolve => setTimeout(resolve, 100));
      await flush();
    },
    async waitFor(text: string) {
      const deadline = Date.now() + 2000;
      while (!output.includes(text) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
        await flush();
      }
      expect(output).toContain(text);
    },
    async close() {
      app.unmount();
      await app.waitUntilExit();
      app.cleanup();
      stdin.destroy();
      stdout.destroy();
    },
  };
}

test('/update shows its own progress and reserves thinking for an actual agent turn', async () => {
  let finishUpdate!: () => void;
  const updating = new Promise<void>(resolve => { finishUpdate = resolve; });
  let notify!: (text: string) => void;
  const update = spyOn(updater, 'updateSirus').mockImplementation(async onProgress => {
    notify = onProgress!;
    notify('Checking npm for a newer Sirus release…');
    await updating;
    return { updated: true, state: { kind: 'restart', running: '1.0.0', installed: '1.0.1', latest: '1.0.1' } };
  });
  const model = 'test-update-progress';
  let finishTurn!: () => void;
  const working = new Promise<void>(resolve => { finishTurn = resolve; });
  bindScriptedRuntime(model, async (_input, emit) => { await working; emit({ type: 'text', text: 'Done.' }); });
  const session = new Session({ model });
  const chat = renderChat(session);
  try {
    await chat.flush();
    await chat.type('/update');
    await chat.type('\r');
    await chat.waitFor('Checking npm for a newer Sirus release…');
    expect(chat.output()).not.toContain('thinking');
    notify('Updating Sirus 1.0.0 → 1.0.1…');
    await chat.flush();
    expect(chat.output()).toContain('Updating Sirus 1.0.0 → 1.0.1…');
    expect(chat.output()).not.toContain('thinking');
    expect(session.getStatus()).toBe('idle');
    finishUpdate();
    await chat.waitFor('Updated 1.0.0 → 1.0.1.');
    await chat.type('Work');
    await chat.type('\r');
    await chat.waitFor('thinking');
    finishTurn();
    await chat.waitFor('Done.');
  } finally {
    finishUpdate();
    finishTurn();
    update.mockRestore();
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});

test('thinking runs immediately while other commands queue and can be taken back', async () => {
  const model = 'test-chat-command-queue';
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  bindScriptedRuntime(model, async (_input, emit) => {
    started();
    await gate;
    emit({ type: 'text', text: 'Finished.' });
  });
  const session = new Session({ model });
  const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] });
  const chat = renderChat(session);
  try {
    await ready;
    await chat.flush();
    await chat.type('/thinking high');
    await chat.type('\r');
    expect(chat.output()).toContain('@sirus thinking set to high.');
    expect(session.getStatus()).toBe('working');
    await chat.type('/help');
    await chat.type('\r');
    expect(session.getQueuedMessages().map(message => message.text)).toEqual(['/help']);
    await chat.flush();
    await chat.type('\u001b[A');
    expect(session.getQueuedMessageCount()).toBe(0);
    expect(session.getInputContent()).toBe('/help');
    release();
    await turn;
    await chat.flush();
    // The draft's command menu names /help; its panel has not opened.
    expect(chat.output()).not.toContain('pgup / pgdn · ctrl+home / end · esc closes');
    await chat.type('\r');
    await chat.flush();
    expect(session.getQueuedMessageCount()).toBe(0);
    expect(chat.output()).toContain('list commands and keys');
  } finally {
    release();
    await turn;
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});

// With /undo gone, Esc twice on an empty draft is the way back: it opens
// /rewind's picker, whose newest entry is the last turn.
test('Esc twice on an empty draft opens the rewind picker', async () => {
  const session = new Session();
  const checkpoints = spyOn(session, 'getCheckpoints').mockReturnValue([
    { id: '1'.repeat(40), seq: 0, summary: 'first turn', createdAt: Date.now() },
    { id: '2'.repeat(40), seq: 2, summary: 'second turn', createdAt: Date.now() },
  ]);
  const chat = renderChat(session);
  try {
    await chat.flush();
    await chat.type('\u001b');
    await chat.type('\u001b');
    await chat.waitFor('Rewind to before…');
    expect(chat.output()).toContain('2. second turn');
    expect(chat.output().indexOf('2. second turn')).toBeLessThan(chat.output().indexOf('1. first turn'));
  } finally {
    checkpoints.mockRestore();
    await chat.close();
    await session.dispose();
  }
});

// A picker only reads the session, so it opens whatever the agents are
// doing; a rewind that is chosen waits for them, in the queue where it shows.
test('Esc twice opens the rewind picker at once while a peer works', async () => {
  const peerModel = 'test-chat-rewind-peer';
  let release!: () => void;
  const peerGate = new Promise<void>(resolve => { release = resolve; });
  bindScriptedRuntime(peerModel, async (_input, emit) => { await peerGate; emit({ type: 'text', text: 'Done.' }); });
  const session = new Session();
  asSignedIn(() => session.addParticipant('peer', peerModel));
  const checkpoints = spyOn(session, 'getCheckpoints').mockReturnValue([
    { id: '1'.repeat(40), seq: 0, summary: 'first turn', createdAt: Date.now() },
  ]);
  const peerTurn = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Take your time' }] }).catch(() => {});
  const chat = renderChat(session);
  try {
    await chat.flush();
    await chat.type('\u001b');
    await chat.type('\u001b');
    await chat.waitFor('Rewind to before…');
    expect(session.getQueuedMessageCount()).toBe(0);
    await chat.type('\r');
    await chat.waitFor('Restore files and chat');
    await chat.type('\r');
    expect(session.getQueuedMessages().map(item => item.text)).toEqual(['/rewind 1 all']);
    expect(chat.output()).toContain('/rewind 1 all');
  } finally {
    release();
    checkpoints.mockRestore();
    await chat.close();
    await session.dispose();
    await peerTurn;
    unbindRuntime(peerModel);
  }
});

test('brief command confirmations expire without clearing newer feedback', async () => {
  // Thinking chosen in an empty session, and /notify, are saved settings.
  const previousDirectory = process.env.SIRUS_DATA_DIR;
  process.env.SIRUS_DATA_DIR = mkdtempSync(join(tmpdir(), 'sirus-chat-feedback-'));
  const session = new Session();
  const chat = renderChat(session);
  try {
    await chat.type('/thinking high');
    await chat.type('\r');
    expect(chat.output()).toContain('@sirus thinking set to high.');
    await new Promise(resolve => setTimeout(resolve, 1400));
    await chat.type('/notify off');
    await chat.type('\r');
    expect(chat.output()).toContain('Notifications set to off.');
    await new Promise(resolve => setTimeout(resolve, 1300));
    await chat.flush();
    expect(chat.output()).toContain('Notifications set to off.');
    await new Promise(resolve => setTimeout(resolve, 1300));
    await chat.flush();
    expect(chat.output()).not.toContain('Notifications set to off.');

    await chat.type('/thinking invalid');
    await chat.type('\r');
    expect(chat.output()).toContain('Unknown thinking level.');
    await new Promise(resolve => setTimeout(resolve, 2600));
    await chat.flush();
    expect(chat.output()).toContain('Unknown thinking level.');

    await chat.type('/help');
    await chat.type('\r');
    expect(chat.output()).toContain('list commands and keys');
    await new Promise(resolve => setTimeout(resolve, 2600));
    await chat.flush();
    expect(chat.output()).toContain('list commands and keys');
  } finally {
    await chat.close();
    await session.dispose();
    rmSync(process.env.SIRUS_DATA_DIR!, { recursive: true, force: true });
    if (previousDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
    else process.env.SIRUS_DATA_DIR = previousDirectory;
  }
}, 12000);

test.each(['\u001b[13;5u', '\u0018\u0013'])('Enter queues, Tab completes only, %j sends now, and Escape sends the remaining queue', async shortcut => {
  const model = 'test-chat-claude-input';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const binding = bindScriptedRuntime(model, async (input, emit) => {
    if (input.text === 'Work') await gate;
    emit({ type: 'text', text: 'Finished.' });
  });
  const session = new Session({ model });
  const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] }).catch(() => {});
  const chat = renderChat(session);
  try {
    await chat.waitFor('Work');
    await chat.type('First follow-up');
    await chat.type('\t');
    expect(session.getInputContent()).toBe('First follow-up');
    expect(session.getQueuedMessageCount()).toBe(0);
    await chat.type('\r');
    expect(session.getInputContent()).toBe('');
    expect(session.getQueuedMessages().map(message => message.text)).toEqual(['First follow-up']);
    await chat.type('Second follow-up');
    await chat.type('\r');
    // ↑ takes both back as one draft, and Enter queues it again as one entry.
    await chat.type('\u001b[A');
    expect(session.getQueuedMessageCount()).toBe(0);
    expect(session.getInputContent()).toBe('First follow-up\nSecond follow-up');
    await chat.type('\r');
    expect(session.getQueuedMessages().map(message => message.text)).toEqual(['First follow-up\nSecond follow-up']);
    expect(binding.runtimes[0].steers).toEqual([]);
    await chat.type('Draft sent now');
    // The alternate chord must work across separate keyboard events.
    if (shortcut === '\u0018\u0013') {
      await chat.type('\u0018');
      await chat.type('\u0013');
    } else await chat.type(shortcut);
    expect(binding.runtimes[0].steers).toEqual(['First follow-up\nSecond follow-up', 'Draft sent now']);
    expect(session.getQueuedMessageCount()).toBe(0);
    await chat.type('After interrupt');
    await chat.type('\r');
    await chat.type('\u001b');
    await turn;
    await chat.waitFor('Finished.');
    expect(binding.runtimes[0].prompts.map(prompt => prompt.text)).toEqual(['Work', 'After interrupt']);
    expect(session.getInputContent()).toBe('');
    expect(session.getQueuedMessageCount()).toBe(0);
  } finally {
    release();
    await turn;
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});

// A command holding the agent (`/login` waiting on the browser, say) is not
// a turn, but Ctrl+Enter on text for that agent stops it as it would one,
// and the text goes.
test('Ctrl+Enter on text for an agent a running command holds stops the command and sends the text', async () => {
  const model = 'test-chat-send-now-task';
  const binding = bindScriptedRuntime(model, (_input, emit) => emit({ type: 'text', text: 'Hello back.' }));
  const session = new Session({ model });
  let stopped = false;
  session.runTask('sirus', '/login claude subscription', 'agent', task => new Promise<void>(resolve => {
    task.signal.addEventListener('abort', () => { stopped = true; resolve(); });
  }));
  const chat = renderChat(session);
  try {
    await chat.flush();
    await chat.type('hello');
    await chat.type('\u001b[13;5u');
    await chat.waitFor('Hello back.');
    expect(stopped).toBe(true);
    expect(binding.runtimes[0].prompts.map(prompt => prompt.text)).toEqual(['hello']);
    expect(session.getQueuedMessageCount()).toBe(0);
  } finally {
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});

// A message for a working agent waits for its tool boundary, whether it is
// typed on that agent's tab or mentions it from another one.
test('a mention of a working agent typed on another tab waits as a message on its own tab does', async () => {
  const model = 'test-chat-mention-queue';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const binding = bindScriptedRuntime(model, async (input, emit) => {
    if (input.text === 'Work') await gate;
    emit({ type: 'text', text: 'Finished.' });
  });
  const session = new Session({ model });
  session.addParticipant('peer', model);
  const turn = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Work' }] }).catch(() => {});
  const chat = renderChat(session);
  try {
    while (binding.runtimes[0]?.prompts.length !== 1) await new Promise(resolve => setTimeout(resolve, 5));
    session.selectParticipant('sirus');
    await chat.flush();
    await chat.type('@peer look here too');
    await chat.type('\r');
    expect(binding.runtimes[0].steers).toEqual([]);
    expect(session.getQueuedMessages().map(message => message.text)).toEqual(['@peer look here too']);
  } finally {
    release();
    await turn;
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});

describe('pinned plans', () => {
  const entries: PlanEntry[] = [
    { content: 'Read the source', status: 'completed' },
    { content: 'Update the source', status: 'in_progress' },
    { content: 'Check the result', status: 'pending' },
  ];

  test('reads the latest plan per current participant, in roster order', () => {
    const reviewer: PlanEntry[] = [{ content: 'Review the change', status: 'pending' }];
    const messages: Message[] = [
      { seq: 0, role: 'assistant', content: [planCall([{ content: 'Old task', status: 'pending' }])] },
      { seq: 1, role: 'assistant', participant: 'reviewer', content: [planCall(reviewer)] },
      { seq: 2, role: 'assistant', participant: 'Sirus', content: [planCall([]), planCall(entries)] },
      { seq: 3, role: 'assistant', participant: 'sirus', content: [{ type: 'text', text: 'Continuing.' }] },
      { seq: 4, role: 'user', content: [planCall([])] },
      { seq: 5, role: 'assistant', participant: 'removed', content: [planCall(entries)] },
    ];
    expect(currentPlans(messages, [{ name: 'sirus' }, { name: 'Reviewer' }])).toEqual([
      { participant: 'sirus', entries },
      { participant: 'Reviewer', entries: reviewer },
    ]);
  });

  test('an empty or completed replacement clears a participant’s previous plan', () => {
    const messages: Message[] = [
      { seq: 0, role: 'assistant', content: [planCall(entries)] },
      { seq: 1, role: 'assistant', participant: 'reviewer', content: [planCall(entries)] },
      { seq: 2, role: 'assistant', content: [planCall([])] },
      { seq: 3, role: 'assistant', participant: 'reviewer', content: [
        planCall(entries.map(entry => ({ ...entry, status: 'completed' }))),
      ] },
    ];
    expect(currentPlans(messages, [{ name: 'sirus' }, { name: 'reviewer' }])).toEqual([]);
    // Rewinding to before the replacements makes those earlier lists current.
    expect(currentPlans(messages.slice(0, 2), [{ name: 'sirus' }, { name: 'reviewer' }])).toHaveLength(2);
  });

  test('shows only the selected participant’s restored plan', async () => {
    const original = new Session({ name: 'Restored plans' });
    asSignedIn(() => original.addParticipant('reviewer', 'gpt-5.6-luna'));
    original.append({ role: 'assistant', participant: 'sirus', content: [planCall(entries)] });
    original.append({ role: 'assistant', participant: 'reviewer', content: [
      planCall([{ content: 'Review the change', status: 'pending' }]),
    ] });
    const session = Session.fromSnapshot(original.toSnapshot());
    const chat = renderChat(session);
    try {
      await chat.flush();
      expect(chat.output()).toContain('▸ Update the source');
      expect(chat.output()).not.toContain('○ Review the change');
      session.selectParticipant('reviewer');
      await chat.flush();
      expect(chat.output()).toContain('○ Review the change');
      expect(chat.output()).not.toContain('Update the source');
      session.selectParticipant('sirus');
      await chat.flush();
      expect(chat.output()).toContain('ctrl+t to hide tasks');

      session.append({ role: 'assistant', participant: 'reviewer', content: [planCall([])] });
      await chat.flush();
      expect(chat.output()).toContain('▸ Update the source');
      expect(chat.output()).not.toContain('Review the change');
      expect(chat.output()).not.toContain('○ Review the change');

      session.append({ role: 'assistant', participant: 'sirus', content: [planCall([])] });
      await chat.flush();
      expect(chat.output()).not.toContain('Update the source');
      expect(chat.output()).not.toContain('ctrl+t');
    } finally {
      await chat.close();
      await session.dispose();
      await original.dispose();
    }
  });

  test('toggles without changing the draft, keeps unfinished tasks at idle, and hides completed tasks during a turn', async () => {
    const model = 'test-chat-pinned-plan';
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    let turnNumber = 0;
    bindScriptedRuntime(model, async (_input, emit) => {
      turnNumber++;
      if (turnNumber === 1) {
        emit({ type: 'plan', entries });
        await firstGate;
      } else {
        emit({ type: 'plan', entries: entries.map(entry => ({ ...entry, status: 'completed' })) });
        await secondGate;
      }
    });
    const session = new Session({ name: 'Live plan', model });
    const chat = renderChat(session);
    let turn = Promise.resolve<Message[]>([]);
    try {
      turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
      await chat.waitFor('▸ Update the source');
      expect(session.getStatus()).toBe('working');
      expect(chat.output()).toContain('Updated plan · 1 of 3 done');
      expect(chat.output()).toContain('ctrl+t to hide tasks');
      expect(chat.output()).not.toContain('@sirus');
      await chat.type('Continue after checking');
      await chat.type('\u0014');
      expect(chat.output()).not.toContain('Update the source');
      expect(chat.output()).toContain('ctrl+t to show tasks');
      expect(session.getInputContent()).toBe('Continue after checking');
      await chat.type('\u0014');
      expect(chat.output()).toContain('▸ Update the source');
      expect(chat.output()).toContain('ctrl+t to hide tasks');
      expect(session.getInputContent()).toBe('Continue after checking');

      releaseFirst();
      await turn;
      await chat.flush();
      expect(session.getStatus()).not.toBe('working');
      expect(chat.output()).toContain('▸ Update the source');
      expect(chat.output()).toContain('ctrl+t to hide tasks');

      turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Finish' }] });
      await chat.waitFor('Updated plan · 3 of 3 done');
      expect(session.getStatus()).toBe('working');
      expect(chat.output()).not.toContain('Update the source');
      expect(chat.output()).not.toContain('ctrl+t');
      await chat.type('\u0014');
      expect(chat.output()).not.toContain('Update the source');
      releaseSecond();
      await turn;
      await chat.flush();
      expect(chat.output()).not.toContain('Update the source');
      expect(chat.output()).not.toContain('ctrl+t');
    } finally {
      releaseFirst();
      releaseSecond();
      await turn.catch(() => {});
      await chat.close();
      await session.dispose();
      unbindRuntime(model);
    }
  });
});

test('notices between turns appear as input feedback without adding transcript entries', async () => {
  const model = 'test-chat-idle-notice';
  const binding = bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Ready.' }); });
  const session = new Session({ name: 'Idle notice', model });
  await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Inspect' }] });
  const before = structuredClone(session.getMessages());
  const chat = renderChat(session);
  try {
    await chat.flush();
    for (const severity of ['warning', 'error', 'vendor-info']) {
      binding.starts[0].onUpdate({
        type: 'notice', severity, title: 'Configuration\nchanged', description: 'A vendor\tdetail.',
      });
      await chat.flush();
      expect(chat.output()).toContain(`${severity === 'vendor-info' ? '' : '! '}@sirus: Configuration changed · A vendor detail.`);
      expect(session.getMessages()).toEqual(before);
      await chat.type('\u001b');
      expect(chat.output()).not.toContain('Configuration changed');
    }
    await chat.type('A draft after the notice');
    expect(chat.output()).not.toContain('Configuration changed');
    expect(session.getMessages()).toEqual(before);
  } finally {
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});

// A worker's notice shows where its approvals do: on its owner's tab, under
// the worker's own name, never on a participant's that it happens to share.
test('a worker’s notice shows on its owner’s tab, not on a participant’s of the same name', async () => {
  const model = 'test-chat-worker-notice';
  const binding = bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Ready.' }); });
  const session = new Session({ name: 'Worker notice', model });
  session.addParticipant('peer', model);
  await session.subagentHostFor('sirus')!.spawn('Work', { name: 'peer', runInBackground: false }, { callId: 'spawn' });
  const chat = renderChat(session);
  try {
    session.selectParticipant('peer');
    await chat.flush();
    const worker = binding.starts.find(options => options.systemPrompt.includes('You are a Sirus subagent'))!;
    worker.onUpdate({ type: 'notice', severity: 'warning', title: 'Worker trouble' });
    await chat.flush();
    expect(chat.output()).not.toContain('Worker trouble');
    session.selectParticipant('sirus');
    await chat.flush();
    expect(chat.output()).toContain('! peer (@sirus): Worker trouble');
  } finally {
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});

test('the approval prompt keeps the choice the arrows moved to while the chat renders again', async () => {
  const session = new Session();
  const chat = mountChat(session);
  const answer = requestPermission(
    { sessionId: session.getId(), requester: { participant: 'sirus' } },
    {
      toolCall: toolCallBlockFrom({ toolCallId: 'call-held-choice', kind: 'edit', title: 'notes.md' }),
      options: [
        { optionId: 'allow', name: 'Yes', kind: 'allow_once' },
        { optionId: 'reject', name: 'No', kind: 'reject_once' },
      ],
    },
  );
  try {
    await chat.flush();
    expect(chat.frame()).toContain('wants to edit notes.md');
    await chat.press('\u001b[B');
    expect(chat.frame()).toContain('› No');
    // Any change to the session draws the chat again, as a streaming turn
    // or a worker's progress does many times a second.
    session.setName('Renamed');
    await chat.flush();
    expect(chat.frame()).toContain('› No');
    await chat.press('\r');
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
  } finally {
    for (const approval of pendingApprovals(session.getId())) resolveApproval(approval.id, 'deny');
    await chat.unmount();
    session.dispose();
  }
});

test('escape closes what is open before it cancels the turn', async () => {
  // The model menu opens only for a signed-in vendor, and offers only the
  // models it has listed; both live in a data directory of the test's own.
  const previousDirectory = process.env.SIRUS_DATA_DIR;
  process.env.SIRUS_DATA_DIR = mkdtempSync(join(tmpdir(), 'sirus-chat-escape-'));
  openSettings().set({ providerSources: { gpt: [{ id: 'escape-test', type: 'api', key: 'sk-test-escape' }] } });
  rememberListedModels('gpt', [{ id: 'gpt-5.6-luna', description: 'Luna' }]);
  const model = 'test-chat-escape';
  // A turn that runs until it is cancelled.
  bindScriptedRuntime(model, () => new Promise<void>(() => {}));
  // The mention menu lists the session's directory beneath its agents, so an
  // empty one keeps the checkout's folders from pushing @sirus out of view.
  const directory = mkdtempSync(join(tmpdir(), 'sirus-chat-escape-directory-'));
  const session = new Session({ model, directory });
  const chat = mountChat(session);
  const turns: Promise<unknown>[] = [];
  const startTurn = async () => {
    turns.push(session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Go on.' }] }).catch(() => undefined));
    await chat.flush();
    expect(session.getStatus()).toBe('working');
  };
  const cancelsTurn = async () => {
    await chat.press('\u001b');
    await turns[turns.length - 1];
    await chat.flush();
    expect(session.getStatus()).not.toBe('working');
  };
  try {
    await chat.flush();
    // A menu of the chat's own, open when a turn starts on its own (a
    // worker's report arriving, say).
    await chat.press('/model');
    await chat.press('\r');
    expect(chat.frame()).toContain('enter to select');
    await startTurn();
    await chat.press('\u001b');
    expect(chat.frame()).not.toContain('enter to select');
    expect(session.getStatus()).toBe('working');

    // The command menu the draft opened.
    await chat.press('/mod');
    expect(chat.frame()).toContain('set an agent\'s model');
    await chat.press('\u001b');
    expect(chat.frame()).not.toContain('set an agent\'s model');
    expect(session.getStatus()).toBe('working');
    await chat.press('\u0015');

    // The mention menu.
    await chat.press('@');
    expect(chat.frame()).toContain('@sirus');
    await chat.press('\u001b');
    expect(chat.frame()).not.toContain('@sirus');
    expect(session.getStatus()).toBe('working');
    await chat.press('\u0015');

    // A message queued behind the turn has nothing open to close: ↑ takes
    // it back into the draft, and clearing the draft drops it, so no turn
    // follows the cancel below.
    await chat.press('later');
    await chat.press('\r');
    expect(session.getQueuedMessageCount()).toBe(1);
    await chat.press('\u001b[A');
    expect(session.getQueuedMessageCount()).toBe(0);
    expect(session.getStatus()).toBe('working');
    await chat.press('\u0015');

    // A text selection.
    beginSelection({ line: 4, col: 2 });
    extendSelection({ line: 5, col: 12 });
    expect(hasSelection()).toBe(true);
    await chat.press('\u001b');
    expect(hasSelection()).toBe(false);
    expect(session.getStatus()).toBe('working');

    // With nothing left open, escape is the turn's cancel.
    await cancelsTurn();

    // A command's panel, open when the next turn starts.
    await chat.press('/help');
    await chat.press('\r');
    expect(chat.frame()).toContain('esc closes');
    await startTurn();
    await chat.press('\u001b');
    expect(chat.frame()).not.toContain('esc closes');
    expect(session.getStatus()).toBe('working');
    // Past the window in which a second escape is the double press.
    await new Promise(resolve => setTimeout(resolve, 600));
    await cancelsTurn();
  } finally {
    clearSelection();
    session.cancel();
    await Promise.all(turns);
    await chat.unmount();
    session.dispose();
    unbindRuntime(model);
    rmSync(directory, { recursive: true, force: true });
    rmSync(process.env.SIRUS_DATA_DIR!, { recursive: true, force: true });
    if (previousDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
    else process.env.SIRUS_DATA_DIR = previousDirectory;
  }
});

test('Chat leaves a queued prompt visible after its attachment fails before acceptance', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sirus-chat-queued-failure-'));
  const model = 'test-chat-queued-failure';
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  bindScriptedRuntime(model, async input => { if (input.text === 'Work') await gate; });
  const session = new Session({ model, directory });
  const chat = mountChat(session);
  const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] });
  try {
    await chat.flush();
    session.queueMessage('Read @"missing.txt"');
    const queuedId = session.getQueuedMessages()[0]!.id;
    finish();
    await turn;
    await chat.flush();
    expect(session.getQueuedMessages().map(item => item.id)).toEqual([queuedId]);
    expect(chat.frame()).toContain('Read @"missing.txt"');
  } finally {
    finish();
    await turn;
    await chat.unmount();
    await session.dispose();
    unbindRuntime(model);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('copying from the history copies the lines on screen after a row was opened', async () => {
  const model = 'test-chat-copy';
  bindScriptedRuntime(model, (_input, emit) => {
    emit({ type: 'tool_call', call: {
      type: 'tool_call', id: 'copy-edit', kind: 'edit', title: 'notes.md', status: 'completed',
      locations: [], content: [{ type: 'diff', path: 'notes.md', oldText: 'old line', newText: 'new line' }],
    } });
    emit({ type: 'text', text: 'The edit is done.' });
  });
  const session = new Session({ model });
  await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Edit the notes.' }] });
  const chat = mountChat(session);
  // Where a marker sits in the frame, as the mouse would report it.
  const cellOf = (marker: string) => {
    const lines = chat.frame().split('\n');
    const line = lines.findIndex(text => text.includes(marker));
    expect(line).toBeGreaterThanOrEqual(0);
    return { line, col: lines[line]!.indexOf(marker) };
  };
  try {
    await chat.flush();
    // A finished edit stays closed; a click opens it, and the lines below
    // move down by the diff's height.
    expect(chat.frame()).not.toContain('+ new line');
    const row = cellOf('● Edit notes.md');
    expect(pressAt(row)).toBe(true);
    expect(releaseAt(row)).toBe(true);
    await chat.flush();
    expect(chat.frame()).toContain('+ new line');

    const reply = cellOf('The edit is done.');
    beginSelection(reply);
    extendSelection({ line: reply.line, col: reply.col + 'The edit is done.'.length - 1 });
    expect(getSelectedText()).toBe('The edit is done.');
  } finally {
    clearSelection();
    await chat.unmount();
    session.dispose();
    unbindRuntime(model);
  }
});

test('a message steered into a reply leaves the rows opened in it alone', async () => {
  const model = 'test-chat-steered-row';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const edit = (id: string, name: string) => ({
    type: 'tool_call' as const, id, kind: 'edit' as const, title: `${name}.md`, status: 'completed' as const,
    locations: [], content: [{ type: 'diff' as const, path: `${name}.md`, oldText: null, newText: `${name} line` }],
  });
  // The reply edits one file, is steered, and then edits another, so the
  // steered message lands between the two and splits the reply around it.
  bindScriptedRuntime(model, async (_input, emit) => {
    emit({ type: 'tool_call', call: edit('first-edit', 'first') });
    await gate;
    emit({ type: 'tool_call', call: edit('second-edit', 'second') });
  });
  const session = new Session({ model });
  const chat = mountChat(session);
  const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'edit' }] });
  try {
    for (let tries = 0; tries < 50 && !chat.frame().includes('● Edit first.md'); tries++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      await chat.flush();
    }
    // A finished edit stays closed; the user opens the first one.
    expect(chat.frame()).not.toContain('+ first line');
    const lines = chat.frame().split('\n');
    const line = lines.findIndex(text => text.includes('● Edit first.md'));
    const row = { line, col: lines[line]!.indexOf('● Edit first.md') };
    expect(pressAt(row)).toBe(true);
    expect(releaseAt(row)).toBe(true);
    await chat.flush();
    expect(chat.frame()).toContain('+ first line');

    await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Also the second file.' }] });
    release();
    await turn;
    await new Promise(resolve => setTimeout(resolve, 60));
    await chat.flush();
    const frame = chat.frame();
    expect(frame.indexOf('● Edit first.md')).toBeLessThan(frame.indexOf('Also the second file.'));
    expect(frame.indexOf('Also the second file.')).toBeLessThan(frame.indexOf('● Edit second.md'));
    // The first stays as the user left it, and the second stays closed.
    expect(frame).toContain('+ first line');
    expect(frame).not.toContain('+ second line');
  } finally {
    release();
    await turn.catch(() => undefined);
    await chat.unmount();
    session.dispose();
    unbindRuntime(model);
  }
});

describe('chat input history', () => {
  test('collects user prompts in order and removes immediate duplicates', () => {
    const messages: Message[] = [
      { seq: 0, role: 'user', content: [{ type: 'text', text: 'first' }] },
      { seq: 1, role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { seq: 2, role: 'user', content: [{ type: 'text', text: 'first' }] },
      { seq: 3, role: 'user', content: [{ type: 'text', text: 'second' }] },
    ];
    expect(promptHistory(messages)).toEqual(['first', 'second']);
  });
});

describe('turn status', () => {
  const running: ToolCallBlock = {
    type: 'tool_call', id: 'call-1', kind: 'execute', title: 'bun test',
    status: 'in_progress', locations: [], content: [],
  };

  test('distinguishes thinking, tool activity, and writing', () => {
    expect(turnPhase([], null)).toBe('thinking');
    expect(turnPhase([], { seq: 0, role: 'assistant', content: [running] })).toBe('running bun test');
    expect(turnPhase([], {
      seq: 0,
      role: 'assistant',
      content: [
        { ...running, status: 'completed' },
        { type: 'text', text: 'All done' },
      ],
    })).toBe('writing');
  });

  test('reads the reply the turn is writing, not the message it answers', () => {
    const handoff: Message = { seq: 4, role: 'assistant', participant: 'sirus', to: ['astra'],
      content: [{ type: 'text', text: '@astra review this.' }] };
    const reply: Message = { seq: -1, role: 'assistant', participant: 'astra', content: [] };
    expect(turnPhase([handoff], reply)).toBe('thinking');
    const earlier: Message = { seq: 2, role: 'assistant', participant: 'astra', content: [{ type: 'text', text: 'Done.' }] };
    expect(turnPhase([earlier], reply)).toBe('thinking');
    Object.assign(reply, { seq: 5, content: [{ type: 'text', text: 'Looks right' }] });
    expect(turnPhase([handoff, reply], reply)).toBe('writing');
  });

  test('cuts a long tool title down to the status line', () => {
    const title = 'bun test --coverage --reporter junit tests/frontend';
    expect(turnPhase([], { seq: 0, role: 'assistant', content: [{ ...running, title }] }))
      .toBe(`running ${title.slice(0, 39)}…`);
  });

  test('describes running calls from their row labels', () => {
    const reading: Message = { seq: 3, role: 'assistant', content: [{ ...running, kind: 'read', title: "Read file '/project/notes.txt'" }] };
    expect(turnPhase([], reading, '/project')).toBe("reading file 'notes.txt'");
    const phase = (kind: ToolCallBlock['kind'], title: string) => turnPhase([],
      { seq: 3, role: 'assistant', content: [{ ...running, kind, title }] },
    );
    expect(phase('other', 'Start subagent opt-3: Sirus')).toBe('starting subagent opt-3: Sirus');
    expect(turnPhase([], { seq: 3, role: 'assistant', content: [{
      ...running, kind: 'other', title: 'mcp__sirus__SpawnAgent',
      input: { name: 'opt-3', description: 'Sirus' },
    }] })).toBe('starting subagent opt-3: Sirus');
    expect(phase('edit', 'Write notes.txt')).toBe('writing notes.txt');
    expect(phase('search', 'Search for todo')).toBe('searching for todo');
    expect(phase('search', 'Web search: Sirus')).toBe('searching the web: Sirus');
    expect(phase('other', 'Docker build')).toBe('running Docker build');
  });

  test('formats elapsed seconds and minutes', () => {
    expect(formatElapsed(999)).toBe('0s');
    expect(formatElapsed(12_400)).toBe('12s');
    expect(formatElapsed(125_000)).toBe('2m 5s');
  });

  // The clock is frozen, so what each tab shows is exact: @sirus started five
  // minutes before @peer, and @peer's line counts from its own start, in the
  // TUI and on the phone, before and after @sirus finishes.
  test('times each agent’s turn from its own start, not the session’s first turn', async () => {
    const [first, second] = ['test-chat-clock-first', 'test-chat-clock-second'];
    const gates = new Map<string, () => void>();
    const gated = (model: string) => bindScriptedRuntime(model, async (_input, emit) => {
      emit({ type: 'thought', text: 'Working' });
      await new Promise<void>(resolve => gates.set(model, resolve));
    });
    gated(first);
    gated(second);
    const until = async (predicate: () => boolean) => {
      while (!predicate()) await new Promise(resolve => setTimeout(resolve, 5));
    };
    const start = 1_800_000_000_000;
    setSystemTime(new Date(start));
    const session = new Session({ name: 'Turn clocks', model: first });
    session.addParticipant('peer', second);
    // The status line reads the clock when it is drawn, so each look mounts
    // a fresh Chat at the frozen time.
    const statusLine = async () => {
      const chat = renderChat(session);
      try {
        await chat.waitFor('Working');
        return chat.output().split('\n').find(line => line.includes('Working')) ?? '';
      } finally {
        await chat.close();
      }
    };
    const own = session.sendMessage({ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'Long job' }] });
    let peers: Promise<unknown> = Promise.resolve();
    try {
      await until(() => gates.has(first));
      setSystemTime(new Date(start + 5 * 60_000));
      peers = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Quick one' }] });
      await until(() => gates.has(second));
      expect(await statusLine()).toContain('Working · 5m 0s');
      session.selectParticipant('peer');
      expect(await statusLine()).toContain('Working · 0s');
      expect(viewOf(session, 'peer').header.status?.startedAt).toBe(start + 5 * 60_000);
      expect(viewOf(session, 'sirus').header.status?.startedAt).toBe(start);

      gates.get(first)!();
      await own;
      setSystemTime(new Date(start + 6 * 60_000));
      expect(await statusLine()).toContain('Working · 1m 0s');
      expect(viewOf(session, 'peer').header.status?.startedAt).toBe(start + 5 * 60_000);
    } finally {
      for (const release of gates.values()) release();
      await Promise.allSettled([own, peers]);
      setSystemTime();
      await session.dispose();
      unbindRuntime(first);
      unbindRuntime(second);
    }
  });
});


test('slash paths and unknown commands are sent as messages', async () => {
  const model = 'test-slash-input';
  const received: string[] = [];
  bindScriptedRuntime(model, (input, emit) => { received.push(input.text); emit({ type: 'text', text: 'Received.' }); });
  const session = new Session({ model });
  const chat = renderChat(session);
  try {
    await chat.flush();
    await chat.type('/tmp/foo.txt what is in this file');
    await chat.type('\r');
    await chat.waitFor('Received.');
    expect(received[0]).toContain('/tmp/foo.txt what is in this file');
    await chat.type('/not-a-command hello');
    await chat.type('\r');
    for (let attempt = 0; attempt < 200 && received.length < 2; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(chat.output()).not.toContain('Unknown command');
    expect(received[1]).toBe('/not-a-command hello');
    expect(session.getInputContent()).toBe('');
  } finally {
    await chat.close();
    await session.dispose();
    unbindRuntime(model);
  }
});


// Quitting leaves every agent, so /quit waits for all of them: a peer at work
// holds it as much as the agent it was typed to.
test.each(['/quit', '/exit'])('%s typed while a peer works waits for the peer', async command => {
  const model = 'test-chat-quit-waits';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const binding = bindScriptedRuntime(model, async (_input, emit) => { await gate; emit({ type: 'text', text: 'Done.' }); });
  const session = new Session({ model });
  session.addParticipant('peer', model);
  const turn = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Work' }] }).catch(() => {});
  let quits = 0;
  try {
    while (binding.runtimes[0]?.prompts.length !== 1) await new Promise(resolve => setTimeout(resolve, 5));
    submit(session, 'sirus', { text: command }, { window: { exit: () => { quits++; } } });
    expect(quits).toBe(0);
    expect(session.getQueuedMessages().map(message => message.text)).toEqual([command]);
    release();
    await turn;
    const deadline = Date.now() + 2000;
    while (quits === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    expect(quits).toBe(1);
  } finally {
    release();
    await turn;
    await session.dispose();
    unbindRuntime(model);
  }
});

// The phone shows what you sent as you typed it, as the terminal does: its
// app reads a paragraph's inline Markdown, so nothing in your words may read
// as any.
test('the phone gets your own words as typed, not read as Markdown', async () => {
  const { marked } = await import('marked');
  const session = new Session({ name: 'Plain words' });
  const typed = '# not a heading\n2) `code` and *x* and **y** \\ [a](b) @peer';
  session.append({ role: 'user', content: [{ type: 'text', text: typed }] });
  const [row] = viewOf(session, 'sirus').rows;
  expect(row!.blocks).toHaveLength(1);
  expect(row!.blocks![0]!.kind).toBe('paragraph');
  expect(marked.parseInline(row!.blocks![0]!.text!)).toBe(typed);
  await session.dispose();
});

// The phone opens a read or a search on what it looked at, as the terminal
// does, from the call as claude-agent-acp reports it to Sirus.
test('the phone opens a read on its file and lines, as the terminal does', async () => {
  const { AcpToolCallRenderer } = await import('@agentclientprotocol/claude-agent-acp/dist/tool-calls/renderer.js');
  const renderer = AcpToolCallRenderer.for({ session: { compaction: {}, notices: {} }, elicitation: { form: {} },
    _meta: { jetbrains: { air: { version: 1, capabilities: ['asyncTasks'] } } } });
  const session = new Session({ name: 'Reads', directory: '/work' });
  const read = { id: 'read-1', type: 'tool_use' as const, name: 'Read', input: { file_path: '/work/src/a.ts', offset: 10, limit: 50 } };
  let call = toolCallBlockFrom(renderer.toolCall(read, { cwd: '/work' }) as never);
  for (const update of renderer.result(read, { type: 'tool_result', tool_use_id: 'read-1', content: 'text', is_error: false } as never, {} as never)) {
    call = toolCallBlockFrom(update as never, call);
  }
  session.append({ role: 'assistant', content: [call] });
  const [row] = viewOf(session, 'sirus').rows;
  expect(row!.tool?.detail).toEqual([{ kind: 'code', text: 'src/a.ts, lines 10–59' }]);
  await session.dispose();
});
