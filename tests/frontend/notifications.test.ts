import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Session, type SessionStatus } from '../../src/agent_runtime/session';
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { pendingApprovals, requestPermission, resolveApproval } from '../../src/agent_runtime/permissions/approvals';
import { toolCallBlockFrom } from '../../src/agent_runtime/runtime/runtime';
import { isMemoryAccessEnabled, setMemoryAccessEnabled } from '../../src/agent_runtime/memory-access';
import { openSettings } from '../../src/persistence/settings';
import { notificationMode, setNotificationMode, shouldNotify, terminalNotificationSequence } from '../../src/frontend/terminal/notifications';
import { parseFocusEvent, recordFocusEvent, resetFocusState } from '../../src/frontend/terminal/window-focus';
import {
  subscribeApprovalNotifications,
  subscribeSessionNotifications,
  subscribeWorkerNotifications,
  turnSummary,
} from '../../src/frontend/useNotifications';
import { notifyCommandSpec } from '../../src/commands/notifications/commands';
import { asSignedIn, bindScriptedRuntime, unbindRuntime } from '../support/runtime';

const quickModel = 'test-notify-quick-model';
const slowModel = 'test-notify-slow-model';
import {
  notifySubagents,
  registerSubagent,
  unregisterSubagent,
  type SubagentRun,
} from '../../src/agent_runtime/tools/subagents';

// A worker record as the notifications read it, with only the fields each
// case is about spelled out.
function workerRun(run: Partial<SubagentRun> & { id: string }): SubagentRun {
  return {
    callId: null, sessionId: 'session', owner: 'sirus', worker: null,
    model: 'claude-sonnet-5', thinkingLevel: 'medium', context: 'fresh',
    prompt: 'Work', directory: '/project', branch: null, status: 'working',
    startedAt: Date.now(), finishedAt: null, updatedAt: Date.now(), transcript: [], content: [],
    finalMessage: null, changes: [], error: null, reported: false, dismissed: false,
    ...run,
  };
}

let directory: string;
let previousDirectory: string | undefined;
let previousTmux: string | undefined;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sirus-notifications-'));
  previousDirectory = process.env.SIRUS_DATA_DIR;
  previousTmux = process.env.TMUX;
  process.env.SIRUS_DATA_DIR = directory;
  delete process.env.TMUX;
  resetFocusState();
  setNotificationMode('background');
});
afterEach(() => {
  setNotificationMode('background');
  resetFocusState();
  if (previousDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
  else process.env.SIRUS_DATA_DIR = previousDirectory;
  if (previousTmux === undefined) delete process.env.TMUX;
  else process.env.TMUX = previousTmux;
  rmSync(directory, { recursive: true, force: true });
});

describe('notification settings and delivery', () => {
  test('background mode waits for reported loss of focus', () => {
    expect(shouldNotify()).toBe(false);
    for (const input of ['\x1b[O', '[O']) expect(parseFocusEvent(input)).toBe('out');
    for (const input of ['\x1b[I', '[I']) expect(parseFocusEvent(input)).toBe('in');
    expect(parseFocusEvent('hello')).toBeNull();
    recordFocusEvent('out');
    expect(shouldNotify()).toBe(true);
    recordFocusEvent('in');
    expect(shouldNotify()).toBe(false);
    setNotificationMode('always');
    expect(shouldNotify()).toBe(true);
    setNotificationMode('off');
    recordFocusEvent('out');
    expect(shouldNotify()).toBe(false);
  });

  // Every window reads one settings file, so `/notify` in another window
  // counts here from then on.
  test('follows a mode another window sets', () => {
    recordFocusEvent('out');
    expect(shouldNotify()).toBe(true);
    const settings = join(import.meta.dir, '../../src/persistence/settings.ts');
    const other = Bun.spawnSync([process.execPath, '-e', `
      const { openSettings } = await import(${JSON.stringify(settings)});
      if (!openSettings().set({ notifications: 'off' })) process.exit(1);
    `], { env: { ...process.env, SIRUS_DATA_DIR: directory }, stderr: 'pipe' });
    expect(other.exitCode).toBe(0);
    expect(notificationMode()).toBe('off');
    expect(shouldNotify()).toBe(false);
  });

  test('persists the selected mode and preserves other settings', () => {
    setMemoryAccessEnabled(false);
    setNotificationMode('always');
    expect(openSettings().get('notifications')).toBe('always');
    expect(isMemoryAccessEnabled()).toBe(false);
    setMemoryAccessEnabled(true);
    expect(openSettings().get('notifications')).toBe('always');
  });

  test('failed persistence leaves the previous mode active', () => {
    const blockedPath = join(directory, 'file');
    writeFileSync(blockedPath, 'not a directory');
    process.env.SIRUS_DATA_DIR = blockedPath;
    try {
      expect(() => setNotificationMode('off')).toThrow('Could not save');
      expect(notificationMode()).toBe('background');
    } finally {
      process.env.SIRUS_DATA_DIR = directory;
    }
  });

  test('rejects extra command arguments before changing preferences', () => {
    expect(() => notifyCommandSpec.run(['off', 'extra'], {} as never)).toThrow('Usage');
    expect(notificationMode()).toBe('background');
  });

  test('sanitizes terminal controls and supports terminal notification protocols', () => {
    expect(terminalNotificationSequence('Sirus;title\x1b', 'done\n\x07now', { TERM_PROGRAM: 'WezTerm' }))
      .toBe('\x1b]777;notify;Sirus,title;done now\x1b\\');
    expect(terminalNotificationSequence('Sirus', 'done', { TERM_PROGRAM: 'iTerm.app' }))
      .toBe('\x1b]9;Sirus: done\x1b\\');
    const kitty = terminalNotificationSequence('Sirus', 'done', { KITTY_WINDOW_ID: '1' });
    expect(kitty).toMatch(/^\x1b\]99;i=([a-f0-9]{8}):d=0;Sirus\x1b\\\x1b\]99;i=\1:p=body;done\x1b\\$/);
    expect(terminalNotificationSequence('Sirus', 'done', {})).toBeNull();
  });

  test('wraps notifications for tmux passthrough', () => {
    process.env.TMUX = '/tmp/tmux';
    expect(terminalNotificationSequence('Sirus', 'done', { TERM_PROGRAM: 'iTerm.app' }))
      .toBe('\x1bPtmux;\x1b\x1b]9;Sirus: done\x1b\x1b\\\x1b\\');
  });
});

describe('notification event subscriptions', () => {
  test('notifies each finished turn once, reports failures, skips cancellation, and cleans up', async () => {
    let outcome: 'answer' | 'fail' | 'wait' = 'answer';
    bindScriptedRuntime(quickModel, async (_input, emit, _options, signal) => {
      if (outcome === 'fail') throw new Error('The vendor fell over.');
      if (outcome === 'wait') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      emit({ type: 'text', text: 'Finished the update.\nMore detail.' });
    });
    const session = new Session({ name: 'Background work', model: quickModel });
    const sent: string[] = [];
    const stop = subscribeSessionNotifications([session], (title, body) => sent.push(`${title}: ${body}`));
    const prompt = () => session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Update it' }] });
    try {
      await prompt();
      expect(sent).toEqual(['Sirus · Background work: @sirus: Finished the update.']);
      outcome = 'fail';
      await prompt().catch(() => {});
      expect(sent[1]).toBe("Sirus · Background work: @sirus's turn failed.");
      outcome = 'wait';
      const stopped = prompt();
      await new Promise(resolve => setTimeout(resolve, 10));
      session.cancelParticipant('sirus');
      await stopped.catch(() => {});
      expect(sent).toHaveLength(2);
      stop();
      outcome = 'answer';
      await prompt();
      expect(sent).toHaveLength(2);
    } finally {
      stop();
      await session.dispose();
      unbindRuntime(quickModel);
    }
  });

  test('an agent that finishes while its peer works is announced then, in its own words', async () => {
    let releasePeer!: () => void;
    const peerGate = new Promise<void>(resolve => { releasePeer = resolve; });
    bindScriptedRuntime(quickModel, (_input, emit) => { emit({ type: 'text', text: 'Fixed the parser.' }); });
    bindScriptedRuntime(slowModel, async (_input, emit) => {
      await peerGate;
      emit({ type: 'text', text: 'Reviewed it all.' });
    });
    const session = new Session({ name: 'Pair', model: quickModel });
    session.addParticipant('peer', slowModel);
    const sent: string[] = [];
    const stop = subscribeSessionNotifications([session], (title, body) => sent.push(`${title}: ${body}`));
    const peerTurn = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Review everything' }] });
    try {
      await session.sendMessage({ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'Fix the parser' }] });
      expect(sent).toEqual(['Sirus · Pair: @sirus: Fixed the parser.']);
      releasePeer();
      await peerTurn;
      expect(sent).toEqual(['Sirus · Pair: @sirus: Fixed the parser.', 'Sirus · Pair: @peer: Reviewed it all.']);
    } finally {
      stop();
      releasePeer();
      await peerTurn.catch(() => {});
      await session.dispose();
      unbindRuntime(quickModel);
      unbindRuntime(slowModel);
    }
  });

  test('never uses a previous turn as the completion summary', () => {
    const session = new Session({ model: 'gpt-5.6-luna' });
    asSignedIn(() => session.addParticipant('reviewer', session.getModel()));
    session.append({ role: 'assistant', participant: 'reviewer', content: [{ type: 'text', text: 'Old answer.' }] });
    session.append({ role: 'user', to: ['reviewer'], content: [{ type: 'text', text: 'New request.' }] });
    expect(turnSummary(session, 'reviewer')).toBe('@reviewer finished.');
    session.append({ role: 'assistant', participant: 'reviewer', content: [{ type: 'text', text: 'Current progress.' }] });
    // An entry that is nothing but tool activity has no closing words of its
    // own, so the summary keeps walking back through this turn.
    session.append({ role: 'assistant', participant: 'reviewer', content: [{
      type: 'tool_call', id: 'call-1', kind: 'read', title: 'notes.md',
      status: 'completed', locations: [], content: [],
    }] });
    expect(turnSummary(session, 'reviewer')).toBe('@reviewer: Current progress.');
  });

  test('passes over an entry the chat never showed', () => {
    const session = new Session({ model: 'gpt-5.6-luna' });
    asSignedIn(() => session.addParticipant('reviewer', session.getModel()));
    session.append({ role: 'user', to: ['reviewer'], content: [{ type: 'text', text: 'Delegate it.' }] });
    session.append({ role: 'assistant', participant: 'reviewer', content: [{ type: 'text', text: 'Spawned a worker.' }] });
    // A worker's report is in the record for the runtimes alone: the user
    // reads it under the SpawnAgent row, so it closes nobody's turn.
    session.append({
      role: 'assistant',
      participant: 'reviewer',
      hidden: true,
      content: [{ type: 'text', text: 'Subagent sub-1234 done after 45s.' }],
    });
    expect(turnSummary(session, 'reviewer')).toBe('@reviewer: Spawned a worker.');
  });

  test('notifies once for each new approval and uses the latest session list', async () => {
    const session = new Session({ name: 'First name' });
    let sessions: Session[] = [];
    const sent: string[] = [];
    const stop = subscribeApprovalNotifications(() => sessions, (title, body) => sent.push(`${title}: ${body}`));
    const approvals: Promise<RequestPermissionResponse>[] = [];
    const request = (id: string) => requestPermission(
      { sessionId: session.getId(), requester: { participant: 'reviewer' } },
      {
        toolCall: toolCallBlockFrom({ toolCallId: id, kind: 'edit', title: 'example.txt', rawInput: { path: 'example.txt' } }),
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    );
    try {
      sessions = [session];
      approvals.push(request('first'));
      approvals.push(request('second'));
      expect(sent).toHaveLength(2);
      expect(sent[0]).toContain('Sirus · First name: @reviewer wants to edit example.txt');
      for (const approval of pendingApprovals(session.getId())) resolveApproval(approval.id, 'allow');
      await Promise.all(approvals);
      expect(sent).toHaveLength(2);
      stop();
      approvals.push(request('after-unsubscribe'));
      expect(sent).toHaveLength(2);
    } finally {
      stop();
      for (const approval of pendingApprovals(session.getId())) resolveApproval(approval.id, 'deny');
      await Promise.all(approvals);
    }
  });

  test('announces a worker that finishes while nothing on screen waits for it', () => {
    const session = new Session({ id: 'worker-owner', name: 'Background work' });
    // The record a restart brings back is already terminal before anything
    // subscribes, so reopening the app never announces last session's work.
    const restored = workerRun({ id: 'sub-restored', sessionId: session.getId(), status: 'interrupted' });
    const finishing = workerRun({ id: 'sub-finishing', sessionId: session.getId() });
    const stopped = workerRun({ id: 'sub-stopped', sessionId: session.getId() });
    for (const run of [restored, finishing, stopped]) registerSubagent(run);
    const sent: string[] = [];
    const stop = subscribeWorkerNotifications(() => [session], (title, body) => sent.push(`${title}: ${body}`));
    const lines = (id: string) => sent.filter(line => line.includes(id));
    try {
      notifySubagents();
      expect(sent).toEqual([]);
      finishing.status = 'done';
      finishing.finalMessage = 'Rewrote the loader.\nIt is on its branch.';
      // The user stopped this one themselves and needs no telling.
      stopped.status = 'cancelled';
      notifySubagents();
      expect(lines('sub-finishing')).toEqual([
        'Sirus · Background work: Worker sub-finishing done; its report went to @sirus: Rewrote the loader.',
      ]);
      expect(lines('sub-stopped')).toEqual([]);
      expect(lines('sub-restored')).toEqual([]);
      notifySubagents();
      expect(lines('sub-finishing')).toHaveLength(1);
      stop();
    } finally {
      stop();
      for (const run of [restored, finishing, stopped]) unregisterSubagent(run.id);
    }
  });

  test('leaves an owner that is working to announce its own turn', () => {
    const session = new Session({ id: 'worker-busy-owner', name: 'Busy' });
    const statusSpy = spyOn(session, 'isParticipantWorking').mockImplementation(name => name === 'sirus');
    const run = workerRun({ id: 'sub-quiet', sessionId: session.getId() });
    registerSubagent(run);
    const sent: string[] = [];
    const stop = subscribeWorkerNotifications(() => [session], (title, body) => sent.push(`${title}: ${body}`));
    try {
      run.status = 'failed';
      notifySubagents();
      expect(sent.filter(line => line.includes('sub-quiet'))).toEqual([]);
    } finally {
      stop();
      unregisterSubagent(run.id);
      statusSpy.mockRestore();
    }
  });
});
