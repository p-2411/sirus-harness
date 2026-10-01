import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { Session } from '../../src/agent_runtime/session';
import type { WorkerRecord } from '../../src/agent_runtime/tools/subagents';
import { appendPromptHistory, readPromptHistory } from '../../src/persistence/promptHistory';
import {
  deleteSessionSnapshot,
  loadSessionRevision,
  loadSessionRevisions,
  loadSessionSnapshot,
  loadSessionSnapshotWithRevision,
  loadSessionSnapshots,
  loadSavedSessions,
  readSessionFile,
  saveSessionMetadata,
  saveSessionSnapshot,
  saveSessionSnapshots,
  takeSession,
} from '../../src/persistence/sessions';
import { SessionSaves } from '../../src/persistence/sessionSaves';
import { openSettings } from '../../src/persistence/settings';
import { createJson, UNREADABLE } from '../../src/persistence/atomicJson';
import * as atomicJson from '../../src/persistence/atomicJson';
import {
  PHONE_SERVER,
  claimSession,
  foreignOwner,
  foreignOwners,
  forgetSession,
  heldClaims,
  holdsSession,
  releaseAllSessions,
  releaseSession,
} from '../../src/persistence/sessionOwners';
import * as sessionOwners from '../../src/persistence/sessionOwners';
import * as processStart from '../../src/persistence/processStart';
import { parseProcStat } from '../../src/persistence/processStart';
import { crash, otherWindow, unreapedWindow, zombieWindow } from '../support/window';
import { asSignedIn } from '../support/runtime';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'sirus-persistence-test-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('prompt history', () => {
  let previousDataDirectory: string | undefined;

  beforeEach(() => {
    previousDataDirectory = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
  });

  afterEach(() => {
    if (previousDataDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
    else process.env.SIRUS_DATA_DIR = previousDataDirectory;
  });

  test('persists multiline prompts privately and separates project directories', () => {
    const project = path.join(directory, 'project');
    expect(readPromptHistory(project)).toEqual([]);
    appendPromptHistory(project, 'first\nsecond');
    appendPromptHistory(project, '  ');
    appendPromptHistory(`${project}/.`, 'next prompt');
    appendPromptHistory(path.join(directory, 'other'), 'other project');
    expect(readPromptHistory(project)).toEqual(['first\nsecond', 'next prompt']);
    expect(readPromptHistory(path.join(directory, 'other'))).toEqual(['other project']);
    const folder = path.join(directory, 'prompt-history');
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    for (const file of readdirSync(folder)) {
      expect(file).toMatch(/^[a-f0-9]{64}\.jsonl$/);
      expect(statSync(path.join(folder, file)).mode & 0o777).toBe(0o600);
    }
  });

  test('keeps the latest thousand valid entries across damaged records', () => {
    const project = path.join(directory, 'project');
    for (let index = 0; index < 1_005; index++) appendPromptHistory(project, `prompt ${index}`);
    const folder = path.join(directory, 'prompt-history');
    const file = path.join(folder, readdirSync(folder)[0]!);
    writeFileSync(file, `${readFileSync(file, 'utf8')}invalid JSON\n42\n`);
    const history = readPromptHistory(project);
    expect(history).toHaveLength(1_000);
    expect(history[0]).toBe('prompt 5');
    expect(history.at(-1)).toBe('prompt 1004');
  });

  test('reads backward across chunk and UTF-8 boundaries without losing older valid prompts', () => {
    const project = path.join(directory, 'project');
    appendPromptHistory(project, 'oldest');
    appendPromptHistory(project, `wide ${'é'.repeat(33_000)}`);
    appendPromptHistory(project, 'newest');
    const folder = path.join(directory, 'prompt-history');
    const file = path.join(folder, readdirSync(folder)[0]!);
    writeFileSync(file, `${readFileSync(file, 'utf8')}broken {\n`);
    expect(readPromptHistory(project)).toEqual(['oldest', `wide ${'é'.repeat(33_000)}`, 'newest']);
  });

  test('concurrent processes append without replacing another window’s prompts', async () => {
    const project = path.join(directory, 'project');
    const module = path.resolve(import.meta.dir, '../../src/persistence/promptHistory.ts');
    const children = Array.from({ length: 4 }, (_, worker) => Bun.spawn([
      process.execPath, '-e',
      `import { appendPromptHistory } from ${JSON.stringify(module)};
       for (let index = 0; index < 40; index++) {
         appendPromptHistory(${JSON.stringify(project)}, ${JSON.stringify(`worker ${worker}: `)} + index);
       }`,
    ], { env: process.env, stdout: 'pipe', stderr: 'pipe' }));
    expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0, 0, 0]);
    const history = readPromptHistory(project);
    expect(history).toHaveLength(160);
    expect(new Set(history).size).toBe(160);
  });

  test('unwritable storage leaves input usable', () => {
    const file = path.join(directory, 'not-a-directory');
    writeFileSync(file, 'file');
    process.env.SIRUS_DATA_DIR = file;
    expect(() => appendPromptHistory(directory, 'prompt')).not.toThrow();
    expect(readPromptHistory(directory)).toEqual([]);
  });
});

describe('session persistence', () => {
  test('retains steering display positions after a session is reopened', () => {
    const injectedAt = { seq: 0, block: 0, offset: 7 };
    const session = new Session({ model: 'gpt-5.6-luna', messages: [
      { seq: 0, role: 'assistant', content: [{ type: 'text', text: 'Before After' }] },
      { seq: 1, role: 'user', content: [{ type: 'text', text: 'Steering' }], injectedAt },
    ] });
    expect(saveSessionSnapshots([session.toSnapshot()], session.getId(), directory)).toBe(true);
    const restored = Session.fromSnapshot(loadSessionSnapshots(directory).snapshots[0]!);
    expect(restored.getMessages()[1]!.injectedAt).toEqual(injectedAt);
    expect(restored.getMessages()[0]!.content).toEqual(session.getMessages()[0]!.content);
  });

  test('drops the Interrupted rows earlier builds saved where a turn was cut short', () => {
    const session = new Session({ model: 'gpt-5.6-luna', messages: [
      { seq: 0, role: 'assistant', content: [
        { type: 'text', text: 'Partial' },
        { type: 'notice', severity: 'interrupted', title: 'Interrupted', description: 'What should @sirus do instead?' },
      ] },
    ] });
    expect(saveSessionSnapshots([session.toSnapshot()], session.getId(), directory)).toBe(true);
    const restored = Session.fromSnapshot(loadSessionSnapshots(directory).snapshots[0]!);
    expect(restored.getMessages()[0]!.content).toEqual([{ type: 'text', text: 'Partial' }]);
  });

  test('round-trips images, checkpoints, tools, notices, compaction and naming metadata together', () => {
    const image = { type: 'image' as const, path: path.join(directory, 'images', 'screenshot.png'), mediaType: 'image/png' as const, bytes: 123 };
    const checkpoint = {
      id: 'b'.repeat(40), seq: 0, summary: '[image]', createdAt: Date.now(),
      changes: [
        { path: 'edited.txt', before: 'original\n', after: 'agent edit\n' },
        { path: 'created.txt', before: null, after: 'created by agent\n' },
        { path: 'deleted.txt', before: 'removed by agent\n', after: null },
        { path: 'conflicted.txt', before: 'original\n', after: 'agent edit\n', conflict: 'User edited this file.' },
      ],
    };
    const session = new Session({
      id: 'image-session',
      name: 'With image',
      directory: '/projects/image',
      participants: [{ name: 'sirus', model: 'gpt-5.6-luna', nativeSession: {
        vendor: 'gpt', sessionId: 'codex-participant', directory: '/projects/image',
        sourceId: null, profileHome: '/profiles/codex', systemPromptHash: 'system-hash',
      } }],
      messages: [
        { role: 'user', to: ['sirus'], creationModels: [{ start: 4, end: 17 }], content: [image, { type: 'text', text: 'Explain this screenshot' }] },
        { role: 'assistant', participant: 'sirus', model: 'gpt-5.6-luna', startedAt: 500, finishedAt: 900,
          usage: { inputTokens: 10, outputTokens: 20, cachedReadTokens: 5, totalTokens: 35, costUsd: 0.01 }, content: [
          { type: 'thought', text: 'Looking at it.', startedAt: 500, endedAt: 700 },
          { type: 'notice', severity: 'warning', title: 'Model fallback', description: 'Using another model.' },
          { type: 'tool_call', id: 'call-1', title: 'ls', kind: 'execute', status: 'completed', locations: [], content: [{ type: 'text', text: 'a.png' }], input: { command: 'ls' }, output: 'a.png' },
          { type: 'tool_call', id: 'call-2', title: 'Write a.txt', kind: 'edit', status: 'failed', outcome: 'declined', locations: [], content: [{ type: 'diff', path: 'a.txt', oldText: null, newText: 'a', line: 1 }] },
          { type: 'text', text: 'Explanation' },
          { type: 'notice', severity: 'vendor-hint', title: 'Finished' },
          { type: 'compaction', summary: 'The screenshot was explained.' },
        ] },
      ],
      checkpoints: [checkpoint],
      permissionMode: 'ask',
      subagentModel: 'claude-sonnet-5',
      autoNamePending: true,
      timing: { updatedAt: 1_000 },
    });

    expect(saveSessionSnapshots([session].filter(s => !s.isEmpty()).map(s => s.toSnapshot()), session.getId(), directory)).toBe(true);
    const restored = loadSessionSnapshots(directory);
    expect(restored.selectedSessionId).toBe(session.getId());
    expect(restored.snapshots[0]).toEqual(session.toSnapshot());
    expect(restored.snapshots[0]!.participants[0]!.nativeSession).toEqual({
      vendor: 'gpt', sessionId: 'codex-participant', directory: '/projects/image',
      sourceId: null, profileHome: '/profiles/codex', systemPromptHash: 'system-hash',
    });
    expect(Session.fromSnapshot(restored.snapshots[0]).toSnapshot().checkpoints?.[0].changes).toEqual(checkpoint.changes);

    // Exercise migration on a scratch copy of a realistic old workspace,
    // including attachments, tools, notices and checkpoints, never real data.
    const original = JSON.stringify({ version: 1, selectedSessionId: session.getId(), sessions: [session.toSnapshot()] });
    const fixture = path.join(directory, 'legacy-fixture.json');
    const copiedDirectory = path.join(directory, 'migration-copy');
    writeFileSync(fixture, original);
    mkdirSync(copiedDirectory);
    copyFileSync(fixture, path.join(copiedDirectory, 'sessions.json'));
    const migrated = loadSessionSnapshots(copiedDirectory);
    expect(migrated.snapshots[0]).toEqual(session.toSnapshot());
    expect(Session.fromSnapshot(migrated.snapshots[0]).toSnapshot().checkpoints?.[0].changes).toEqual(checkpoint.changes);
    expect(migrated.selectedSessionId).toBe(session.getId());
    expect(readFileSync(path.join(copiedDirectory, 'sessions.json.migrated'), 'utf8')).toBe(original);
    expect(readFileSync(fixture, 'utf8')).toBe(original);
  });

  test('restores a call left open as cancelled, and drops usage the old transports wrote', () => {
    const session = new Session({
      id: 'open-call', name: 'Open call', directory: '/projects/open', model: 'gpt-5.6-luna',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Run it' }] },
        { role: 'assistant', participant: 'sirus', content: [
          { type: 'tool_call', id: 'running', title: 'sleep 60', kind: 'execute', status: 'in_progress', locations: [], content: [] },
        ] },
      ],
    });
    const snapshot = session.toSnapshot();
    (snapshot.messages[1] as { usage?: unknown }).usage = { inputTokens: 1, outputTokens: 2, contextTokens: 3 };
    expect(saveSessionSnapshots([snapshot], snapshot.id, directory)).toBe(true);
    const [restored] = loadSessionSnapshots(directory).snapshots;
    expect(restored!.messages[1]!.content[0]).toMatchObject({ status: 'failed', outcome: 'cancelled' });
    expect(restored!.messages[1]!.usage).toBeUndefined();
    // A window that is running the session has not ended the call: reading
    // its file to show it leaves the call going.
    const live = loadSessionSnapshotWithRevision(snapshot.id, directory, undefined, [], 'view');
    expect(live!.snapshot.messages[1]!.content[0]).toMatchObject({ status: 'in_progress' });
  });

  test('drops unknown block kinds without dropping messages or other sessions', () => {
    writeFileSync(path.join(directory, 'sessions.json'), JSON.stringify({
      version: 1,
      selectedSessionId: 'future',
      sessions: [{
        id: 'future', name: 'Future blocks', model: 'gpt-5.6-luna', messages: [
          { role: 'user', content: [{ type: 'text', text: 'Keep this prompt' }] },
          { role: 'assistant', content: [
            { type: 'future-block', payload: { text: 'Ignore this' } },
            { type: 'text', text: 'Keep this answer' },
            { type: 'notice', severity: 'info', title: 'Keep this notice' },
            { type: 'tool_call', id: 'read', title: 'README', kind: 'read', status: 'completed', locations: [], content: [
              { type: 'future-tool-content', text: 'Ignore this too' },
              { type: 'text', text: 'Keep this result' },
            ] },
          ] },
        ],
      }, {
        id: 'ordinary', name: 'Ordinary', model: 'gpt-5.6-luna',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep this session' }] }],
      }],
    }));
    const restored = loadSessionSnapshots(directory);
    expect(restored.selectedSessionId).toBe('future');
    expect(restored.snapshots.map(snapshot => snapshot.id)).toEqual(['future', 'ordinary']);
    expect(restored.snapshots[0].messages).toHaveLength(2);
    expect(restored.snapshots[0].messages[1].content).toEqual([
      { type: 'text', text: 'Keep this answer' },
      { type: 'notice', severity: 'info', title: 'Keep this notice' },
      { type: 'tool_call', id: 'read', title: 'README', kind: 'read', status: 'completed', locations: [], content: [{ type: 'text', text: 'Keep this result' }] },
    ]);
  });

  test('restores sessions, selected session, models, and complete message history', () => {
    const first = new Session({ id: 'first-id', name: 'First', directory: '/projects/first', model: 'claude-fable-5-1' });
    first.append({ role: 'user', content: [{ type: 'text', text: 'Inspect this' }] });
    asSignedIn(() => first.addParticipant('reviewer', 'gpt-5.6-terra'));
    first.setThinkingLevel('medium');
    first.setThinkingLevel('xhigh', 'reviewer');
    first.append({
      role: 'assistant',
      participant: 'sirus',
      model: 'claude-fable-5-1',
      to: ['reviewer'],
      content: [
        { type: 'tool_call', id: 'call-1', title: 'README.md', kind: 'read', status: 'completed', locations: [{ path: 'README.md', line: 1 }], content: [] },
        { type: 'text', text: 'Done. @reviewer over to you.' },
      ],
    });
    const second = new Session({ id: 'second-id', name: 'Second', directory: '/projects/second', model: 'gpt-5.6-sol' });
    second.append({ role: 'user', content: [{ type: 'text', text: 'Keep this too' }] });
    first.setInputContent('Unfinished first message');
    second.setInputContent('  Unfinished second message\nwith whitespace  ');

    expect(saveSessionSnapshots(
      [first, second].filter(s => !s.isEmpty()).map(s => s.toSnapshot()),
      second.getId(),
      directory,
    )).toBe(true);
    const restored = loadSessionSnapshots(directory);

    expect(restored.selectedSessionId).toBe('second-id');
    const restoredSessions = restored.snapshots.map(Session.fromSnapshot);
    expect(restoredSessions.map(session => session.toSnapshot())).toEqual([
      first.toSnapshot(),
      second.toSnapshot(),
    ]);
    expect(restoredSessions[0].getThinkingLevel()).toBe('medium');
    expect(restoredSessions[0].getThinkingLevel('reviewer')).toBe('xhigh');
    expect(restoredSessions[0].getInputContent()).toBe('Unfinished first message');
    expect(restoredSessions[1].getInputContent()).toBe('  Unfinished second message\nwith whitespace  ');
  });

  test('round-trips the session’s workers, transcripts included', async () => {
    const worker: WorkerRecord = {
      nativeSession: {
        vendor: 'claude', sessionId: 'claude-worker',
        directory: path.join(directory, 'worktrees', 'worker-session', 'sub-1a2b3c4d'),
        sourceId: 'subscription-2', profileHome: '/profiles/claude-worker', systemPromptHash: 'worker-hash',
      },
      id: 'sub-1a2b3c4d',
      callId: 'call-spawn',
      owner: 'sirus',
      model: 'claude-sonnet-5',
      thinkingLevel: 'low',
      context: 'owner',
      prompt: 'Rewrite the parser',
      directory: path.join(directory, 'worktrees', 'worker-session', 'sub-1a2b3c4d'),
      branch: 'sirus/sub-1a2b3c4d',
      status: 'done',
      startedAt: 1_000,
      finishedAt: 2_000,
      updatedAt: 2_000,
      transcript: [
        { seq: 0, role: 'user', content: [{ type: 'text', text: 'Rewrite the parser' }] },
        { seq: 1, role: 'assistant', participant: 'sub-1a2b3c4d', model: 'claude-sonnet-5', content: [
          { type: 'notice', severity: 'info', title: 'Model rerouted' },
          { type: 'tool_call', id: 'edit-1', title: 'parser.ts', kind: 'edit', status: 'completed', locations: [{ path: 'parser.ts' }], content: [] },
          { type: 'text', text: 'Rewritten.' },
        ] },
      ],
      finalMessage: 'Rewritten.',
      changes: ['Edited parser.ts'],
      error: null,
      reported: true,
      dismissed: false,
    };
    const session = new Session({
      id: 'worker-session',
      name: 'With workers',
      directory,
      model: 'gpt-5.6-luna',
      messages: [{ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'Delegate it' }] }],
      workers: [worker],
    });
    expect(session.toSnapshot().workers).toEqual([worker]);
    expect(saveSessionSnapshots([session.toSnapshot()], session.getId(), directory)).toBe(true);
    const file = path.join(directory, 'sessions', 'session-worker-session.json');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    raw.workers[0].transcript[1].content.push({ type: 'future-worker-block' });
    writeFileSync(file, JSON.stringify(raw));
    await session.dispose();

    const [stored] = loadSessionSnapshots(directory).snapshots;
    expect(stored.workers).toEqual([worker]);
    const reopened = Session.fromSnapshot(stored);
    try {
      const [run] = reopened.getWorkers();
      expect(run).toMatchObject({ id: worker.id, sessionId: 'worker-session', worker: null, branch: worker.branch });
      // The response is the assistant entry's blocks, not a second copy.
      expect(run.content).toBe(run.transcript[1].content);
    } finally {
      await reopened.dispose();
    }
  });

  test('a session file written before workers existed loads without them', () => {
    const session = new Session({
      id: 'no-workers',
      name: 'No workers',
      directory,
      model: 'gpt-5.6-luna',
      messages: [{ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'Nothing delegated' }] }],
    });
    expect(session.toSnapshot().workers).toBeUndefined();
    expect(saveSessionSnapshots([session.toSnapshot()], session.getId(), directory)).toBe(true);
    expect(loadSessionSnapshots(directory).snapshots[0].workers).toBeUndefined();
  });

  test('restores older participant snapshots with an empty draft', () => {
    const { inputContent, ...snapshot } = new Session().toSnapshot();
    expect(Session.fromSnapshot(snapshot).getInputContent()).toBe('');
  });

  test('draft edits notify subscribers and leave other sessions unchanged', () => {
    const first = new Session();
    const second = new Session();
    const drafts: string[] = [];
    const version = first.getVersion();
    const unsubscribe = first.subscribe(() => drafts.push(first.getInputContent()));
    first.setInputContent('Draft');
    first.setInputContent('Draft');
    first.setInputContent('');
    unsubscribe();

    expect(drafts).toEqual(['Draft', '']);
    expect(first.getVersion()).toBe(version + 2);
    expect(second.getInputContent()).toBe('');
  });

  test('leaves an older build\'s session file it cannot read where it is, and says so once until it changes', () => {
    const legacy = path.join(directory, 'sessions.json');
    writeFileSync(legacy, '{broken');
    expect(loadSessionSnapshots(directory)).toMatchObject({
      snapshots: [], selectedSessionId: null, notices: [expect.stringContaining(`Could not migrate the sessions an older Sirus saved in ${legacy}`)],
    });
    expect(loadSessionSnapshots(directory).notices).toBeUndefined();
    expect(readFileSync(legacy, 'utf8')).toBe('{broken');

    writeFileSync(legacy, JSON.stringify({ version: 999, sessions: [] }));
    expect(loadSessionSnapshots(directory)).toMatchObject({ snapshots: [], selectedSessionId: null, notices: [expect.stringContaining("Could not migrate")] });
    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(path.join(directory, 'invalid'))).toBe(false);
  });

  test('assigns legacy sessions without a directory to the launch directory', () => {
    writeFileSync(path.join(directory, 'sessions.json'), JSON.stringify({
      version: 1,
      selectedSessionId: 'legacy-id',
      sessions: [{
        id: 'legacy-id',
        name: 'Legacy',
        model: 'gpt-5.6-luna',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Legacy history' }] }],
      }],
    }));

    expect(loadSessionSnapshots(directory, '/projects/current-launch').snapshots[0]!.directory)
      .toBe('/projects/current-launch');
    expect(loadSessionSnapshots(directory, '/projects/current-launch').snapshots[0]!.participants)
      .toEqual([{ name: 'sirus', model: 'gpt-5.6-luna' }]);
  });

  test('opens a session an older build archived as an ordinary one', () => {
    writeFileSync(path.join(directory, 'sessions.json'), JSON.stringify({
      version: 1,
      selectedSessionId: null,
      sessions: [{
        id: 'was-archived',
        name: 'Was archived',
        model: 'gpt-5.6-luna',
        archived: true,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Old history' }] }],
      }],
    }));

    const [restored] = loadSessionSnapshots(directory, '/projects/current-launch').snapshots;
    expect(restored!.name).toBe('Was archived');
    expect(restored).not.toHaveProperty('archived');
    expect(Session.fromSnapshot(restored!).toSnapshot()).not.toHaveProperty('archived');
  });

  test('normalises the single-model legacy file into a complete modern snapshot', () => {
    writeFileSync(path.join(directory, 'sessions.json'), JSON.stringify({
      version: 1,
      selectedSessionId: 'legacy-id',
      sessions: [{
        id: 'legacy-id',
        name: 'Legacy',
        model: 'gpt-5.6-luna',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Legacy history' }] }],
      }],
    }));

    const restored = loadSessionSnapshots(directory, '/projects/current-launch');
    expect(restored.selectedSessionId).toBe('legacy-id');
    expect(restored.snapshots).toHaveLength(1);
    // Every field the modern shape carries, so the one remaining migration
    // stays pinned: no participants, no clocks, no draft and no seqs on disk
    // become a single `sirus` participant, an epoch-zero history, an empty
    // draft and seqs by position. Round-tripped through `Session` itself,
    // since a session with no checkpoints omits that key from `toSnapshot()`.
    expect(Session.fromSnapshot(restored.snapshots[0]!).toSnapshot()).toEqual({
      id: 'legacy-id',
      name: 'Legacy',
      directory: '/projects/current-launch',
      participants: [{ name: 'sirus', model: 'gpt-5.6-luna' }],
      defaultModel: { name: 'sirus', model: 'gpt-5.6-luna' },
      messages: [{ seq: 0, role: 'user', content: [{ type: 'text', text: 'Legacy history' }] }],
      inputContent: '',
      permissionMode: 'auto',
      updatedAt: 0,
      conversationStartedAt: 0,
      lastResponseFinishedAt: 0,
      autoNamePending: false,
    });
  });

  test('migrates tool results, Sirus-written summaries and checkpoint indexes from files written before the runtimes ran the tools', () => {
    writeFileSync(path.join(directory, 'sessions.json'), JSON.stringify({
      version: 1,
      selectedSessionId: 'old-id',
      sessions: [{
        id: 'old-id',
        name: 'Old',
        directory: '/projects/old',
        participants: [{ name: 'sirus', model: 'claude-sonnet-5' }],
        defaultModel: { name: 'sirus', model: 'claude-sonnet-5' },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Read the readme' }] },
          { role: 'assistant', participant: 'sirus', model: 'claude-sonnet-5', content: [
            { type: 'tool_call', id: 'call-1', name: 'ReadFile', arguments: { path: 'README.md' } },
            { type: 'tool_result', callId: 'call-1', result: '# Sirus', isError: false },
            { type: 'tool_call', id: 'call-2', name: 'RunShell', arguments: { command: 'false' } },
            { type: 'tool_result', callId: 'call-2', result: 'exit 1', isError: true },
            { type: 'text', text: 'Done.' },
          ], usage: { inputTokens: 1, outputTokens: 1, contextTokens: 1, contextWindow: 200000 } },
          { role: 'user', content: [{ type: 'text', text: 'Earlier conversation compacted: the readme was read.' }],
            model: 'claude-sonnet-5', compaction: { messages: 2, tokensBefore: 128, trigger: 'auto' } },
        ],
        checkpoints: [{ id: 'c'.repeat(40), messageIndex: 0, summary: 'Read the readme', createdAt: 5 }],
        updatedAt: 7,
      }],
    }));

    const [snapshot] = loadSessionSnapshots(directory).snapshots;
    expect(snapshot.messages).toEqual([
      { seq: 0, role: 'user', content: [{ type: 'text', text: 'Read the readme' }] },
      { seq: 1, role: 'assistant', participant: 'sirus', model: 'claude-sonnet-5', content: [
        { type: 'tool_call', id: 'call-1', title: 'ReadFile', kind: 'other', status: 'completed', locations: [], content: [], input: { path: 'README.md' }, output: '# Sirus' },
        { type: 'tool_call', id: 'call-2', title: 'RunShell', kind: 'other', status: 'failed', locations: [], content: [], input: { command: 'false' }, output: 'exit 1' },
        { type: 'text', text: 'Done.' },
      ] },
      { seq: 2, role: 'assistant', participant: 'sirus', model: 'claude-sonnet-5', content: [
        { type: 'compaction', summary: 'Earlier conversation compacted: the readme was read.' },
      ] },
    ]);
    expect(snapshot.checkpoints).toEqual([{ id: 'c'.repeat(40), seq: 0, summary: 'Read the readme', createdAt: 5 }]);
    // Once saved again, the file carries only the current shape.
    expect(saveSessionSnapshots([snapshot], 'old-id', directory)).toBe(true);
    const raw = JSON.parse(readFileSync(path.join(directory, 'sessions', 'session-old-id.json'), 'utf8'));
    expect(JSON.stringify(raw)).not.toContain('tool_result');
    expect(JSON.stringify(raw)).not.toContain('messageIndex');
  });

  test('writes valid JSON without leaving temporary files behind', () => {
    expect(saveSessionSnapshots([new Session()].filter(s => !s.isEmpty()).map(s => s.toSnapshot()), null, directory)).toBe(true);
    expect(() => JSON.parse(readFileSync(path.join(directory, 'sessions', 'index.json'), 'utf8'))).not.toThrow();
    expect(readdirSync(directory)).toEqual(['sessions']);
    expect(readdirSync(path.join(directory, 'sessions'))).toEqual(['index.json']);
  });

  test('migrates each legacy session independently and keeps the exact original file', () => {
    const original = JSON.stringify({ version: 1, selectedSessionId: 'good', sessions: [
      { id: 'good', name: 'Readable', model: 'gpt-5.6-luna', messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep me' }] }] },
      { id: 'bad', name: 'Unexpected mode', model: 'gpt-5.6-luna', permissionMode: 'plan', messages: [] },
    ] }, null, 2);
    writeFileSync(path.join(directory, 'sessions.json'), original);
    const result = loadSessionSnapshots(directory, '/projects/legacy');
    expect(result.snapshots.map(snapshot => snapshot.id)).toEqual(['good']);
    expect(result.selectedSessionId).toBe('good');
    expect(result.notices).toBeUndefined();
    expect(readFileSync(path.join(directory, 'sessions.json.migrated'), 'utf8')).toBe(original);
    expect(existsSync(path.join(directory, 'sessions.json'))).toBe(false);
    // The record this build cannot read is a session file of its own, listed as one that cannot be opened.
    const bad = path.join(directory, 'sessions', 'session-bad.json');
    expect(JSON.parse(readFileSync(bad, 'utf8')).permissionMode).toBe('plan');
    expect(result.damaged).toEqual([expect.objectContaining({ id: 'bad', file: bad, name: 'Unexpected mode' })]);
    expect(existsSync(path.join(directory, 'invalid'))).toBe(false);
    expect(loadSessionSnapshots(directory).notices).toBeUndefined();
  });

  test('lists a session file it cannot make a session of, with where it is and why, and never moves or writes over it', () => {
    const first = new Session({ id: 'first', name: 'First', model: 'gpt-5.6-luna', messages: [{ role: 'user', content: [{ type: 'text', text: 'First' }] }] }).toSnapshot();
    const second = { ...first, id: 'second', name: 'Second' };
    saveSessionSnapshots([first, second], 'first', directory);
    const damagedFile = path.join(directory, 'sessions', 'session-first.json');
    writeFileSync(damagedFile, '{broken original');
    const result = loadSavedSessions(directory, '/projects/current');
    expect(result.notices).toBeUndefined();
    expect(new Map(result.sessions.map(session => [session.getId(), session.getProblem() !== null]))).toEqual(new Map([['first', true], ['second', false]]));
    const damaged = result.sessions.find(session => session.getId() === 'first');
    expect(damaged!.getName()).toBe('session-first.json');
    // Nothing says which project it was in, so it is not taken to be the one
    // Sirus was started in.
    expect(damaged!.getDirectory()).toBe('');
    expect(damaged!.getProblem()).toEqual({ file: damagedFile, reason: expect.stringContaining('not a session this Sirus can read') });
    expect(saveSessionSnapshot(first, directory)).toEqual({ refused: 'file damaged' });
    expect(readFileSync(damagedFile, 'utf8')).toBe('{broken original');
    expect(existsSync(path.join(directory, 'invalid'))).toBe(false);
    // Once it can be read again, it is a session like any other.
    writeFileSync(damagedFile, JSON.stringify(first));
    expect(loadSavedSessions(directory).sessions.map(session => session.getProblem())).toEqual([null, null]);
    expect(saveSessionSnapshot({ ...first, name: 'Saved again' }, directory)).toHaveProperty('revision');
  });

  test('independent windows change only their session and last writer wins for the same session', () => {
    const first = new Session({ id: 'first', model: 'gpt-5.6-luna', messages: [{ role: 'user', content: [{ type: 'text', text: 'First' }] }] }).toSnapshot();
    const second = { ...first, id: 'second', name: 'Second' };
    saveSessionSnapshots([first, second], 'first', directory);
    const secondRevision = loadSessionRevision('second', directory);
    const windowA = loadSessionSnapshot('first', directory)!;
    const windowB = loadSessionSnapshot('second', directory)!;
    // A save reports the revision of the file it wrote, the one a read of that
    // file then shows, so a window can tell its own write from another's.
    const editedInA = (saveSessionSnapshot({ ...windowA, name: 'Edited in A' }, directory) as { revision: string }).revision;
    expect(editedInA).not.toBeNull();
    expect(loadSessionRevision('first', directory)).toBe(editedInA);
    expect(loadSessionSnapshots(directory).revisions.get('first')).toBe(editedInA);
    expect(loadSessionSnapshotWithRevision('first', directory)?.revision).toBe(editedInA);
    expect(loadSessionRevision('second', directory)).toBe(secondRevision);
    expect(saveSessionSnapshot({ ...windowB, name: 'Edited in B' }, directory)).toHaveProperty('revision');
    expect(loadSessionSnapshot('first', directory)?.name).toBe('Edited in A');
    expect(loadSessionSnapshot('second', directory)?.name).toBe('Edited in B');
    expect(saveSessionSnapshot({ ...windowA, name: 'Final writer' }, directory)).toHaveProperty('revision');
    expect(loadSessionSnapshot('first', directory)?.name).toBe('Final writer');
    expect(deleteSessionSnapshot('first', directory)).toBe(true);
    expect(loadSessionSnapshots(directory).snapshots.map(snapshot => snapshot.id)).toEqual(['second']);
  });

  test('a deleted session rejects stale saves and legacy migration', () => {
    const snapshot = new Session({ id: 'deleted', model: 'gpt-5.6-luna', messages: [
      { role: 'user', content: [{ type: 'text', text: 'Original' }] },
    ] }).toSnapshot();
    expect(saveSessionSnapshots([snapshot], snapshot.id, directory)).toBe(true);
    expect(deleteSessionSnapshot(snapshot.id, directory)).toBe(true);
    expect(saveSessionSnapshot({ ...snapshot, name: 'Stale window' }, directory)).toHaveProperty('refused');
    expect(loadSessionSnapshot(snapshot.id, directory)).toBeNull();
    expect(loadSessionRevision(snapshot.id, directory)).toBeNull();
    writeFileSync(path.join(directory, 'sessions.json'), JSON.stringify({
      version: 1, selectedSessionId: snapshot.id, sessions: [snapshot],
    }));
    expect(loadSessionSnapshots(directory)).toMatchObject({ snapshots: [], selectedSessionId: null });
    expect(existsSync(path.join(directory, 'sessions', 'session-deleted.json'))).toBe(false);
    expect(saveSessionSnapshots([snapshot], snapshot.id, directory)).toBe(false);
    const metadata = JSON.parse(readFileSync(path.join(directory, 'sessions', 'index.json'), 'utf8'));
    expect(metadata.sessionIds).not.toContain(snapshot.id);
    expect(metadata.selectedSessionId).toBeNull();
  });

  test('another process cannot save a stale session after deletion', async () => {
    const snapshot = new Session({ id: 'cross-process', model: 'gpt-5.6-luna', messages: [
      { role: 'user', content: [{ type: 'text', text: 'Original' }] },
    ] }).toSnapshot();
    expect(saveSessionSnapshot(snapshot, directory)).toHaveProperty('revision');
    expect(deleteSessionSnapshot(snapshot.id, directory)).toBe(true);
    const module = path.resolve(import.meta.dir, '../../src/persistence/sessions.ts');
    const child = Bun.spawn([process.execPath, '-e', `
      import { saveSessionSnapshot } from ${JSON.stringify(module)};
      if ('revision' in saveSessionSnapshot(${JSON.stringify(snapshot)}, ${JSON.stringify(directory)})) process.exit(2);
      process.exit(0);
    `], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
    // The process starts from a snapshot it could have loaded earlier.
    expect(await child.exited).toBe(0);
    expect(loadSessionSnapshot(snapshot.id, directory)).toBeNull();
    expect(existsSync(path.join(directory, 'sessions', 'session-cross-process.json'))).toBe(false);
  });

  test('migration never replaces a newer per-session file and reserves the metadata filename', () => {
    const snapshot = new Session({ id: 'index', model: 'gpt-5.6-luna', name: 'Newer edit', messages: [{ role: 'user', content: [{ type: 'text', text: 'Retained' }] }] }).toSnapshot();
    saveSessionSnapshot(snapshot, directory);
    writeFileSync(path.join(directory, 'sessions.json'), JSON.stringify({ version: 1, selectedSessionId: 'index', sessions: [{ ...snapshot, name: 'Old name' }] }));
    const result = loadSessionSnapshots(directory);
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0].name).toBe('Newer edit');
    expect(result.selectedSessionId).toBe('index');
    expect(existsSync(path.join(directory, 'sessions.json.migrated'))).toBe(true);
  });

  test('does not save or restore empty sessions', () => {
    const used = new Session({ name: 'Used', directory: '/projects/used', model: 'gpt-5.6-luna', autoNamePending: true });
    used.append({ role: 'user', content: [{ type: 'text', text: 'Persist me' }] });
    const empty = new Session({ name: 'Empty', directory: '/projects/empty', autoNamePending: true });

    // The empty-session filter is `app.tsx`'s save-side rule in production;
    // this test recreates it here so the drop-empty behaviour stays pinned.
    expect(saveSessionSnapshots(
      [used, empty].filter(session => !session.isEmpty()).map(session => session.toSnapshot()),
      empty.getId(),
      directory,
    )).toBe(true);
    const json = JSON.parse(readFileSync(path.join(directory, 'sessions', 'index.json'), 'utf8'));
    expect(json.sessionIds).toEqual([used.getId()]);
    expect(json.selectedSessionId).toBeNull();

    const restored = loadSessionSnapshots(directory);
    expect(restored.snapshots.map(snapshot => snapshot.id)).toEqual([used.getId()]);
    expect(restored.selectedSessionId).toBeNull();
  });
});

describe('subscription preference persistence', () => {
  test('notification preferences survive updates to the other settings', () => {
    expect(openSettings(directory).get('notifications')).toBe('background');
    expect(openSettings(directory).set({ notifications: 'always' })).toBe(true);
    openSettings(directory).set({ subscriptions: { claude: true, gpt: false } });
    openSettings(directory).set({ memoryEnabled: false });
    openSettings(directory).set({ apiKeys: { gpt: 'test-key' } });
    openSettings(directory).set({ sirusModel: 'gpt-5.6-sol' });
    expect(openSettings(directory).get('notifications')).toBe('always');
    expect(openSettings(directory).set({ notifications: 'off' })).toBe(true);
    expect(openSettings(directory).get('apiKeys')).toEqual({ gpt: 'test-key' });
    expect(openSettings(directory).get('memoryEnabled')).toBe(false);
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: true, gpt: false });
    expect(openSettings(directory).get('sirusModel')).toBe('gpt-5.6-sol');
    expect(openSettings(directory).get('notifications')).toBe('off');
  });

  test('defaults to API keys and restores enabled providers', () => {
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: false, gpt: false });
    expect(openSettings(directory).set({ subscriptions: { claude: true, gpt: false } })).toBe(true);
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: true, gpt: false });
  });

  test('preserves memory access while saving subscription preferences', () => {
    expect(openSettings(directory).set({ memoryEnabled: false })).toBe(true);
    expect(openSettings(directory).set({ subscriptions: { claude: true, gpt: false } })).toBe(true);

    expect(openSettings(directory).get('memoryEnabled')).toBe(false);
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: true, gpt: false });
  });

  test('falls back safely when settings are invalid', () => {
    writeFileSync(path.join(directory, 'settings.json'), JSON.stringify({
      version: 1,
      subscriptions: { claude: 'yes', gpt: false },
    }));
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: false, gpt: false });
  });

  test('a section this build cannot read falls back alone and survives saves to the others', () => {
    const file = path.join(directory, 'settings.json');
    const sources = { claude: [{ id: 'work', type: 'api' as const, key: 'sk-ant-work' }] };
    writeFileSync(file, JSON.stringify({
      version: 1,
      subscriptions: { claude: true, gpt: false },
      providerSources: sources,
      apiKeys: { gpt: 'sk-openai-test' },
      // A value a newer build added to the enum.
      notifications: 'mentions',
      futureSetting: { kept: true },
    }));
    expect(openSettings(directory).get('notifications')).toBe('background');
    expect(openSettings(directory).get('apiKeys')).toEqual({ gpt: 'sk-openai-test' });
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: true, gpt: false });
    expect(openSettings(directory).get('providerSources')).toEqual(sources);

    expect(openSettings(directory).set({ memoryEnabled: false })).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      version: 1,
      subscriptions: { claude: true, gpt: false },
      providerSources: sources,
      apiKeys: { gpt: 'sk-openai-test' },
      notifications: 'mentions',
      futureSetting: { kept: true },
      memory: { enabled: false },
    });

    // Changing the setting itself replaces what this build could not read.
    expect(openSettings(directory).set({ notifications: 'always' })).toBe(true);
    expect(openSettings(directory).get('notifications')).toBe('always');
    expect(openSettings(directory).get('apiKeys')).toEqual({ gpt: 'sk-openai-test' });
  });

  test('sets a settings file it cannot read aside before writing over it', () => {
    for (const unreadable of [
      '{ "version": 1, "apiKeys": { "claude": "sk-ant-kept" }, }',
      JSON.stringify({ version: 2, apiKeys: { claude: 'sk-ant-kept' } }),
    ]) {
      rmSync(directory, { recursive: true, force: true });
      mkdirSync(directory);
      writeFileSync(path.join(directory, 'settings.json'), unreadable);
      expect(openSettings(directory).get('apiKeys')).toEqual({});

      expect(openSettings(directory).set({ notifications: 'always' })).toBe(true);
      expect(openSettings(directory).get('notifications')).toBe('always');
      const aside = readdirSync(directory).filter(name => name.startsWith('settings.json.unreadable-'));
      expect(aside).toHaveLength(1);
      expect(readFileSync(path.join(directory, aside[0]!), 'utf8')).toBe(unreadable);
    }
  });

  test('leaves a settings file that could not be read just now where it is, and does not write over it', () => {
    expect(openSettings(directory).set({ notifications: 'always' })).toBe(true);
    const file = path.join(directory, 'settings.json');
    const before = readFileSync(file, 'utf8');
    chmodSync(file, 0o000);
    try {
      expect(openSettings(directory).set({ notifications: 'off' })).toBe(false);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readdirSync(directory).filter(name => name.startsWith('settings.json.unreadable-'))).toEqual([]);
  });
});

describe('memory access preference persistence', () => {
  test('defaults on and preserves subscriptions when toggled', () => {
    expect(openSettings(directory).get('memoryEnabled')).toBe(true);
    expect(openSettings(directory).set({ subscriptions: { claude: false, gpt: true } })).toBe(true);
    expect(openSettings(directory).set({ memoryEnabled: false })).toBe(true);

    expect(openSettings(directory).get('memoryEnabled')).toBe(false);
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: false, gpt: true });
  });
});

describe('Sirus model preference persistence', () => {
  test('defaults unset and survives writes to other settings', () => {
    expect(openSettings(directory).get('sirusModel')).toBeNull();
    expect(openSettings(directory).set({ sirusModel: 'claude-sonnet-5' })).toBe(true);
    expect(openSettings(directory).set({ subscriptions: { claude: true, gpt: false } })).toBe(true);
    expect(openSettings(directory).set({ memoryEnabled: false })).toBe(true);

    expect(openSettings(directory).get('sirusModel')).toBe('claude-sonnet-5');
  });
});

describe('API key persistence', () => {
  test('defaults to no stored keys and restores saved ones', () => {
    expect(openSettings(directory).get('apiKeys')).toEqual({});
    expect(openSettings(directory).set({ apiKeys: { claude: 'sk-ant-test' } })).toBe(true);
    expect(openSettings(directory).get('apiKeys')).toEqual({ claude: 'sk-ant-test' });
  });

  test('keeps stored keys and other settings across each other\'s saves', () => {
    expect(openSettings(directory).set({ apiKeys: { gpt: 'sk-openai-test' } })).toBe(true);
    expect(openSettings(directory).set({ subscriptions: { claude: true, gpt: false } })).toBe(true);
    expect(openSettings(directory).set({ memoryEnabled: false })).toBe(true);

    expect(openSettings(directory).get('apiKeys')).toEqual({ gpt: 'sk-openai-test' });
    expect(openSettings(directory).get('subscriptions')).toEqual({ claude: true, gpt: false });
    expect(openSettings(directory).get('memoryEnabled')).toBe(false);
  });

  test('writes the settings file readable only by the owner', () => {
    expect(openSettings(directory).set({ apiKeys: { claude: 'sk-ant-test' } })).toBe(true);
    const mode = statSync(path.join(directory, 'settings.json')).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe('session ownership', () => {
  const session = (id: string) => new Session({ id, model: 'gpt-5.6-luna', messages: [
    { role: 'user', content: [{ type: 'text', text: `Hello ${id}` }] },
  ] }).toSnapshot();
  const claims = () => existsSync(path.join(directory, 'owners')) ? readdirSync(path.join(directory, 'owners')).sort() : [];

  afterEach(() => {
    releaseAllSessions(directory);
  });

  test('creates a file only where there is none', () => {
    const file = path.join(directory, 'once.json');
    expect(createJson(file, { by: 'first' })).toBe('created');
    expect(createJson(file, { by: 'second' })).toBe('exists');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ by: 'first' });
    expect(readdirSync(directory)).toEqual(['once.json']);
  });

  // The phone's server is claimed beside the sessions, and no session's id,
  // whatever it is, is that claim.
  test('keeps the phone server claim apart from every session claim', async () => {
    const window = await otherWindow('phone-server', directory);
    const other = await otherWindow('@phone-server', directory);
    try {
      expect(claimSession(PHONE_SERVER, directory)).toBeNull();
      expect(holdsSession('phone-server', directory)).toBe(false);
      expect(heldClaims(directory)).toEqual([PHONE_SERVER]);
      const owners = foreignOwners(directory)!;
      expect(owners.sessions.has('phone-server') && owners.sessions.has('@phone-server')).toBe(true);
      expect(owners.phoneServer).toBe(false);
    } finally {
      releaseAllSessions(directory);
      await crash(window);
      await crash(other);
    }
  });

  test('claims a session for one window, lets it go, and never claims a generation twice', () => {
    expect(claimSession('a.b', directory)).toBeNull();
    // A window that has the session claims it again without a conflict.
    expect(claimSession('a.b', directory)).toBeNull();
    expect(claims()).toEqual(['a.b.1']);
    expect(holdsSession('a.b', directory)).toBe(true);
    expect(heldClaims(directory)).toEqual(['a.b']);
    releaseSession('a.b', directory);
    expect(holdsSession('a.b', directory)).toBe(false);
    // Letting go replaces the claim, so 1 stays taken and one file is left.
    expect(claims()).toEqual(['a.b.1']);
    expect(foreignOwner('a.b', directory)).toBeNull();
    expect(claimSession('a.b', directory)).toBeNull();
    expect(claims()).toEqual(['a.b.2']);
    forgetSession('a.b', directory);
    expect(claims()).toEqual([]);
    expect(holdsSession('a.b', directory)).toBe(false);
  });

  test('another window running a session is the only one that writes, deletes or shows it as free', async () => {
    const shared = session('shared');
    expect(saveSessionSnapshot(shared, directory)).toHaveProperty('revision');
    const revision = loadSessionRevision('shared', directory);
    const other = await otherWindow('shared', directory);
    try {
      expect(claimSession('shared', directory)).toMatchObject({ pid: other.pid });
      expect(foreignOwner('shared', directory)).toMatchObject({ pid: other.pid });
      expect(foreignOwners(directory)!.sessions.has('shared')).toBe(true);
      expect(holdsSession('shared', directory)).toBe(false);
      // Nothing this window holds in memory reaches the file, or removes it.
      expect(saveSessionSnapshot({ ...shared, name: 'Stale copy' }, directory)).toHaveProperty('refused');
      expect(deleteSessionSnapshot('shared', directory)).toBe(false);
      expect(loadSessionRevision('shared', directory)).toBe(revision);
      // A crash leaves its claim on disk, and the session is free all the same.
      await crash(other);
      expect(claims()).toEqual(['shared.1']);
      expect(foreignOwner('shared', directory)).toBeNull();
      expect(foreignOwners(directory)!.sessions.size).toBe(0);
      expect(claimSession('shared', directory)).toBeNull();
      expect(claims()).toEqual(['shared.2']);
      expect(saveSessionSnapshot({ ...shared, name: 'Mine' }, directory)).toHaveProperty('revision');
      expect(deleteSessionSnapshot('shared', directory)).toBe(true);
      expect(claims()).toEqual([]);
    } finally {
      other.kill();
    }
  });

  test('a claim whose process number has been given to another process is not a live window', async () => {
    const owners = path.join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    // This test's parent is running; it did not write this claim, and the
    // start time the claim names is not the one it has.
    writeFileSync(path.join(owners, 'reused.1'), JSON.stringify({ pid: process.ppid, startedAt: 'Mon Jan  1 00:00:00 2001' }));
    const gone = Bun.spawn(['true']);
    await gone.exited;
    writeFileSync(path.join(owners, 'gone.1'), JSON.stringify({ pid: gone.pid, startedAt: 'Mon Jan  1 00:00:00 2001' }));
    expect(foreignOwners(directory)!.sessions.size).toBe(0);
    expect(claimSession('reused', directory)).toBeNull();
    expect(claimSession('gone', directory)).toBeNull();
    expect(claims()).toEqual(['gone.2', 'reused.2']);
  });

  test('refuses to save or delete a session another running window has taken the claim of, whatever this one believes', async () => {
    const taken = session('taken');
    expect(saveSessionSnapshot(taken, directory)).toHaveProperty('revision');
    expect(claimSession('taken', directory)).toBeNull();
    // Another window judged this one dead and took the session.
    const other = await otherWindow('other-taken', directory);
    try {
      writeFileSync(path.join(directory, 'owners', 'taken.2'), readFileSync(path.join(directory, 'owners', 'other-taken.1')));
      const revision = loadSessionRevision('taken', directory);
      expect(holdsSession('taken', directory)).toBe(true);
      expect(saveSessionSnapshot({ ...taken, name: 'Late' }, directory)).toHaveProperty('refused');
      expect(deleteSessionSnapshot('taken', directory)).toBe(false);
      expect(loadSessionRevision('taken', directory)).toBe(revision);
      // Claiming again is how the window finds out, and it has let go in its own record.
      expect(claimSession('taken', directory)).toMatchObject({ pid: other.pid });
      expect(holdsSession('taken', directory)).toBe(false);
    } finally {
      other.kill();
    }
  });

  test('a window in another time zone is still a live owner', async () => {
    // A start time read back as text is the local time of whoever reads it.
    const zone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    const other = await otherWindow('zoned', directory, { ...process.env, TZ: 'Asia/Tokyo' });
    try {
      expect(foreignOwner('zoned', directory)).toMatchObject({ pid: other.pid });
      expect(foreignOwners(directory)!.sessions.has('zoned')).toBe(true);
      expect(claimSession('zoned', directory)).toMatchObject({ pid: other.pid });
      expect(holdsSession('zoned', directory)).toBe(false);
    } finally {
      other.kill();
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  test('a released claim keeps its generation, so a window that looked before it cannot take that generation', () => {
    const owners = path.join(directory, 'owners');
    expect(claimSession('used', directory)).toBeNull();
    releaseSession('used', directory);
    expect(claims()).toEqual(['used.1']);
    expect(createJson(path.join(owners, 'used.1'), { pid: process.pid, startedAt: '' })).toBe('exists');
    // Only one file is the newest, whichever windows tried.
    expect(foreignOwner('used', directory)).toBeNull();
    expect(claimSession('used', directory)).toBeNull();
    expect(claims().filter(name => name.startsWith('used.'))).toHaveLength(1);
  });

  test('a claim that loses twice to a generation the window cannot see says it cannot tell, and holds nothing', () => {
    // The directory shows no claim of the session, yet each one made finds its place taken.
    const create = spyOn(atomicJson, 'createJson').mockReturnValue('exists');
    const told: boolean[] = [];
    const stop = sessionOwners.watchClaimsKept(kept => told.push(kept), directory);
    try {
      expect(claimSession('hidden', directory)).toBe('unreadable');
      expect(holdsSession('hidden', directory)).toBe(false);
      // That is not the disk refusing to keep claims.
      expect(told).toEqual([]);
    } finally {
      stop();
      create.mockRestore();
    }
  });

  test('counts a claim it cannot read as held, and knows its own claim as its own even so', () => {
    const owners = path.join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    // Unable to read a claim is no sign that nobody has the session.
    writeFileSync(path.join(owners, 'garbled.1'), '{ not json');
    expect(foreignOwner('garbled', directory)).not.toBeNull();
    expect(foreignOwners(directory)!.sessions.has('garbled')).toBe(true);
    expect(claimSession('garbled', directory)).not.toBeNull();
    expect(holdsSession('garbled', directory)).toBe(false);
    expect(saveSessionSnapshot(session('garbled'), directory)).toHaveProperty('refused');
    // The claim this window made, unreadable for a moment, is still its own.
    expect(claimSession('mine', directory)).toBeNull();
    writeFileSync(path.join(owners, 'mine.1'), '');
    expect(foreignOwner('mine', directory)).toBeNull();
    expect(claimSession('mine', directory)).toBeNull();
    expect(holdsSession('mine', directory)).toBe(true);
    expect(claims()).toEqual(['garbled.1', 'mine.1']);
    releaseSession('mine', directory);
    expect(foreignOwner('mine', directory)).toBeNull();
    expect(claims()).toEqual(['garbled.1', 'mine.1']);
  });

  test('says once, and at once to a listener that comes later, that the disk will not keep claims, holds sessions in memory, and says when it keeps one again', () => {
    const owners = path.join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    chmodSync(owners, 0o500);
    const told: boolean[] = [];
    const stop = sessionOwners.watchClaimsKept(kept => told.push(kept), directory);
    try {
      expect(claimSession('first', directory)).toBeNull();
      expect(claimSession('second', directory)).toBeNull();
      expect(holdsSession('first', directory)).toBe(true);
      expect(holdsSession('second', directory)).toBe(true);
      expect(told).toEqual([false]);
      const late: boolean[] = [];
      sessionOwners.watchClaimsKept(kept => late.push(kept), directory)();
      expect(late).toEqual([false]);
    } finally {
      chmodSync(owners, 0o700);
    }
    // A claim that failed once says nothing of the next.
    expect(claimSession('third', directory)).toBeNull();
    expect(told).toEqual([false, true]);
    const later: boolean[] = [];
    sessionOwners.watchClaimsKept(kept => later.push(kept), directory)();
    expect(later).toEqual([]);
    stop();
  });

  // A claim held in memory is one every window could hold at once, so the
  // phone's server is this window's only with a claim on the disk; another
  // window's is reported apart from the sessions windows own.
  test('has the phone\'s server only with a claim the disk keeps, and says apart from the sessions when another window has it', async () => {
    const owners = path.join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    chmodSync(owners, 0o500);
    try {
      expect(sessionOwners.claimPhoneServer(directory)).toBe(false);
      expect(holdsSession(PHONE_SERVER, directory)).toBe(false);
    } finally {
      chmodSync(owners, 0o700);
    }
    expect(sessionOwners.claimPhoneServer(directory)).toBe(true);
    expect(holdsSession(PHONE_SERVER, directory)).toBe(true);
    releaseSession(PHONE_SERVER, directory);
    const window = await otherWindow(PHONE_SERVER, directory);
    try {
      expect(sessionOwners.claimPhoneServer(directory)).toBe(false);
      expect(foreignOwners(directory)).toEqual({ sessions: new Set(), phoneServer: true });
    } finally {
      await crash(window);
    }
  });

  test('the refresh describes a live owner once while its claim stays as it is, a claim or a save afresh, and a dead one never again', async () => {
    const other = await otherWindow('watched', directory);
    const describe = spyOn(processStart, 'describeProcesses');
    const looksAt = (pid: number) => describe.mock.calls.filter(([pids]) => pids.includes(pid)).length;
    try {
      for (let look = 0; look < 5; look++) expect(foreignOwners(directory)!.sessions.has('watched')).toBe(true);
      expect(looksAt(other.pid)).toBe(1);
      // A pid that answers a signal may be a zombie or another process by
      // now, and taking the session or refusing a save goes by what it is.
      expect(claimSession('watched', directory)).toMatchObject({ pid: other.pid });
      expect(foreignOwner('watched', directory)).toMatchObject({ pid: other.pid });
      expect(looksAt(other.pid)).toBe(3);
      // Gone is seen without describing it, and stays gone.
      await crash(other);
      expect(foreignOwners(directory)!.sessions.size).toBe(0);
      expect(claimSession('watched', directory)).toBeNull();
      expect(looksAt(other.pid)).toBe(3);
    } finally {
      describe.mockRestore();
      other.kill();
    }
  });

  test('an owner seen running that has since died and not been collected does not keep the session from a window that claims it', async () => {
    const owner = await unreapedWindow('undead', directory);
    try {
      expect(foreignOwners(directory)!.sessions.has('undead')).toBe(true);
      await owner.die();
      expect(() => process.kill(owner.pid, 0)).not.toThrow();
      expect(foreignOwner('undead', directory)).toBeNull();
      expect(claimSession('undead', directory)).toBeNull();
      // What the claim found is what the refresh goes by from then on.
      expect(foreignOwners(directory)!.sessions.size).toBe(0);
    } finally {
      owner.end();
    }
  });

  test('judges an owner whose start is not known by its pid each time, never by what was found of an earlier process with the pid', async () => {
    const other = await otherWindow('other-blank', directory);
    // The claim of a window that could not read its own start.
    writeFileSync(path.join(directory, 'owners', 'blank.1'), JSON.stringify({ pid: other.pid, startedAt: '' }));
    // The first look finds no process with the pid: the one that had it then
    // has ended, and the window that has it now came after.
    const exists = spyOn(processStart, 'processExists').mockImplementationOnce(() => false);
    try {
      expect(foreignOwner('blank', directory)).toBeNull();
      expect(foreignOwner('blank', directory)).toMatchObject({ pid: other.pid });
      expect(foreignOwners(directory)!.sessions.has('blank')).toBe(true);
      expect(claimSession('blank', directory)).toMatchObject({ pid: other.pid });
    } finally {
      exists.mockRestore();
      other.kill();
    }
  });

  test('a claim made after other windows have claimed past it is not held, however long the window stopped before making it', async () => {
    const other = await otherWindow('other-stalled', directory);
    const owners = path.join(directory, 'owners');
    expect(claimSession('stalled', directory)).toBeNull();
    releaseSession('stalled', directory);
    const create = atomicJson.createJson;
    const stalled = spyOn(atomicJson, 'createJson').mockImplementationOnce((file, value) => {
      // While this window was stopped between looking and creating, another
      // claimed the session (generation 2) and let go of it, and a third
      // claimed it after (3), removing the claims below its own.
      writeFileSync(path.join(owners, 'stalled.3'), readFileSync(path.join(owners, 'other-stalled.1')));
      unlinkSync(path.join(owners, 'stalled.1'));
      return create(file, value);
    });
    try {
      expect(claimSession('stalled', directory)).toMatchObject({ pid: other.pid });
      expect(holdsSession('stalled', directory)).toBe(false);
      expect(claims()).toEqual(['other-stalled.1', 'stalled.3']);
    } finally {
      stalled.mockRestore();
      other.kill();
    }
  });

  test('looks again after asking whether an owner is running, and makes no claim that others have passed meanwhile', async () => {
    const other = await otherWindow('other-asked', directory);
    const owners = path.join(directory, 'owners');
    // A dead window's claim whose pid is in use by another process, so it
    // takes `ps` to tell. The start is one no other test uses, since what is
    // found gone is remembered.
    writeFileSync(path.join(owners, 'asked.1'), JSON.stringify({ pid: process.ppid, startedAt: 'Tue Jan  2 00:00:00 2001' }));
    const describeNow = processStart.describeProcesses;
    let asked = false;
    const describe = spyOn(processStart, 'describeProcesses').mockImplementation(pids => {
      if (!asked && pids.includes(process.ppid)) {
        asked = true;
        // While `ps` ran, another window took the session over (2) and let
        // go, and a third claimed it after (3), removing the claims below.
        writeFileSync(path.join(owners, 'asked.3'), readFileSync(path.join(owners, 'other-asked.1')));
        unlinkSync(path.join(owners, 'asked.1'));
      }
      return describeNow(pids);
    });
    const create = spyOn(atomicJson, 'createJson');
    try {
      expect(claimSession('asked', directory)).toMatchObject({ pid: other.pid });
      expect(create).not.toHaveBeenCalled();
      expect(claims()).toEqual(['asked.3', 'other-asked.1']);
    } finally {
      describe.mockRestore();
      create.mockRestore();
      other.kill();
    }
  });

  // On Linux a window reads its own start from /proc and spawns nothing.
  test.skipIf(process.platform === 'linux')('a window whose first ps runs while others claim the session and let go of it does not end up holding it beside them', async () => {
    const other = await otherWindow('other-late', directory);
    const owners = path.join(directory, 'owners');
    // A fresh process, whose first `ps` reads its own start. While it runs,
    // one window claims the session and lets go of it, and another claims it
    // after, removing the first claim.
    const bin = mkdtempSync(path.join(os.tmpdir(), 'sirus-busy-ps-'));
    writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\nif [ ! -e "${bin}/ran" ]; then : > "${bin}/ran"; cp "${owners}/other-late.1" "${owners}/late.2"; fi\nexec /bin/ps "$@"\n`, { mode: 0o755 });
    const module = path.resolve(import.meta.dir, '../../src/persistence/sessionOwners.ts');
    try {
      const { stdout } = Bun.spawnSync([process.execPath, '-e', `
        import { claimSession } from ${JSON.stringify(module)};
        console.log(JSON.stringify(claimSession('late', ${JSON.stringify(directory)})));
      `], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(JSON.parse(stdout.toString())).toMatchObject({ pid: other.pid });
      expect(claims()).toEqual(['late.2', 'other-late.1']);
    } finally {
      other.kill();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('reads a Linux process start from the tick count in /proc, past a command name with spaces and parentheses', () => {
    const stat = '4242 (Web Content (x)) S 1 4242 4242 0 -1 4194560 100 0 0 0 5 6 0 0 20 0 3 0 987654 12345678 500 18446744073709551615 1 1 0 0 0';
    expect(parseProcStat(stat, 'boot-a')).toEqual({ started: 'boot-a:987654', zombie: false });
    expect(parseProcStat(stat.replace(') S ', ') Z '), 'boot-a')?.zombie).toBe(true);
    // The same count after another boot is another process.
    expect(parseProcStat(stat, 'boot-b')?.started).not.toBe(parseProcStat(stat, 'boot-a')?.started);
    expect(parseProcStat('4242 (short) S 1', 'boot-a')).toBeNull();
  });

  test('gives up on a ps that hangs, and counts the owner as running', async () => {
    const other = await otherWindow('slow', directory);
    const bin = mkdtempSync(path.join(os.tmpdir(), 'sirus-slow-ps-'));
    writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexec sleep 8\n', { mode: 0o755 });
    const paths = process.env.PATH;
    process.env.PATH = `${bin}:${paths}`;
    try {
      const started = Date.now();
      expect(foreignOwner('slow', directory)).toMatchObject({ pid: other.pid });
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      process.env.PATH = paths;
      other.kill();
      rmSync(bin, { recursive: true, force: true });
    }
  }, 15_000);

  test('counts an owner ps says nothing of as running', async () => {
    const other = await otherWindow('unsaid', directory);
    const bin = mkdtempSync(path.join(os.tmpdir(), 'sirus-mute-ps-'));
    writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const paths = process.env.PATH;
    process.env.PATH = `${bin}:${paths}`;
    try {
      expect(foreignOwner('unsaid', directory)).toMatchObject({ pid: other.pid });
      expect(claimSession('unsaid', directory)).toMatchObject({ pid: other.pid });
    } finally {
      process.env.PATH = paths;
      other.kill();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('a window whose own start could not be read once reads it the next time, and knows its earlier claims as its own', () => {
    // A fresh process, since a window remembers what it read of itself: this
    // one's first `ps` fails and the rest answer.
    const bin = mkdtempSync(path.join(os.tmpdir(), 'sirus-flaky-ps-'));
    writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\nif [ ! -e "${bin}/failed" ]; then : > "${bin}/failed"; exit 1; fi\nexec /bin/ps "$@"\n`, { mode: 0o755 });
    const module = path.resolve(import.meta.dir, '../../src/persistence/sessionOwners.ts');
    try {
      const { stdout } = Bun.spawnSync([process.execPath, '-e', `
        import { claimSession, foreignOwner, holdsSession } from ${JSON.stringify(module)};
        const results = { first: claimSession('first', ${JSON.stringify(directory)}), second: claimSession('second', ${JSON.stringify(directory)}) };
        console.log(JSON.stringify({ ...results, again: claimSession('first', ${JSON.stringify(directory)}),
          foreign: foreignOwner('first', ${JSON.stringify(directory)}), holds: holdsSession('first', ${JSON.stringify(directory)}) }));
      `], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(JSON.parse(stdout.toString())).toEqual({ first: null, second: null, again: null, foreign: null, holds: true });
      const startOf = (id: string) => JSON.parse(readFileSync(path.join(directory, 'owners', `${id}.1`), 'utf8')).startedAt;
      // Not made of a failed look for the life of the process.
      expect(startOf('second')).not.toBe('');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('a window that died and has not been collected is not a live owner', async () => {
    // The process is still listed and its pid still answers a signal.
    const zombie = await zombieWindow('zombie', directory);
    try {
      expect(() => process.kill(zombie.pid, 0)).not.toThrow();
      expect(foreignOwner('zombie', directory)).toBeNull();
      expect(foreignOwners(directory)!.sessions.size).toBe(0);
      expect(claimSession('zombie', directory)).toBeNull();
    } finally {
      zombie.end();
    }
  });

  test('sweeps the staged copy a window left when it died while saving a session', async () => {
    const saved = session('sweep');
    expect(saveSessionSnapshot(saved, directory)).toHaveProperty('revision');
    const gone = Bun.spawn(['true']);
    await gone.exited;
    const leftover = path.join(directory, 'sessions', `session-sweep.json.${gone.pid}.0f9c.tmp`);
    writeFileSync(leftover, '{"half":');
    expect(loadSessionSnapshots(directory).snapshots.map(snapshot => snapshot.id)).toEqual(['sweep']);
    expect(existsSync(leftover)).toBe(false);
  });

  test('sweeps the temporary files of windows that died mid-claim, and leaves those of running ones', async () => {
    const owners = path.join(directory, 'owners');
    mkdirSync(owners, { recursive: true });
    const gone = Bun.spawn(['true']);
    await gone.exited;
    // `<file>.<pid>.<random>.tmp`, as the atomic writes name them.
    writeFileSync(path.join(owners, `swept.1.${gone.pid}.0f9c.tmp`), '{}');
    writeFileSync(path.join(owners, `busy.1.${process.pid}.0f9c.tmp`), '{}');
    expect(claimSession('swept', directory)).toBeNull();
    expect(claims()).toEqual([`busy.1.${process.pid}.0f9c.tmp`, 'swept.1']);
  });

  test('of many windows claiming one session at the same moment, exactly one gets it', async () => {
    const module = path.resolve(import.meta.dir, '../../src/persistence/sessionOwners.ts');
    const barrier = path.join(directory, 'go');
    const round = async () => {
      const windows = Array.from({ length: 12 }, () => Bun.spawn([process.execPath, '-e', `
        import { claimSession } from ${JSON.stringify(module)};
        import { existsSync } from 'node:fs';
        console.log('ready');
        while (!existsSync(${JSON.stringify(barrier)})) { /* every window starts on the same file */ }
        console.log(claimSession('raced', ${JSON.stringify(directory)}) === null ? 'claimed' : 'refused');
        process.stdin.resume();
      `], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }));
      const readers = windows.map(window => (window.stdout as ReadableStream<Uint8Array>).getReader());
      const line = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
        let text = '';
        while (!text.includes('\n')) text += new TextDecoder().decode((await reader.read()).value);
        return text.trim();
      };
      try {
        for (const reader of readers) expect(await line(reader)).toBe('ready');
        writeFileSync(barrier, '');
        const results = await Promise.all(readers.map(line));
        expect(results.filter(result => result === 'claimed')).toHaveLength(1);
        return windows;
      } catch (error) {
        for (const window of windows) window.kill('SIGKILL');
        throw error;
      }
    };
    const first = await round();
    expect(claims()).toEqual(['raced.1']);
    // The winner dies with its claim, and the next moment is the same again.
    for (const window of first) await crash(window);
    rmSync(barrier);
    const second = await round();
    for (const window of second) window.kill('SIGKILL');
    expect(claims()).toEqual(['raced.2']);
  }, 30_000);

  test('lists the revision of every session file without reading any, and not a deleted one', () => {
    const first = session('first');
    const second = session('with space/and slash');
    const third = session('third');
    saveSessionSnapshots([first, second, third], null, directory);
    expect(deleteSessionSnapshot('third', directory)).toBe(true);
    const revisions = loadSessionRevisions(directory)!;
    expect([...revisions.keys()].sort()).toEqual(['first', 'with space/and slash']);
    expect(revisions.get('first')).toBe(loadSessionRevision('first', directory) as string);
    expect(revisions.get('with space/and slash')).toBe(loadSessionSnapshots(directory).revisions.get('with space/and slash')!);
  });

  test('keeps the order other windows saved when the list of sessions could not be read just now', () => {
    saveSessionSnapshots([session('theirs'), session('mine')], null, directory);
    const index = path.join(directory, 'sessions', 'index.json');
    chmodSync(index, 0o000);
    try {
      expect(saveSessionMetadata(['mine'], null, directory)).toBe(false);
    } finally {
      chmodSync(index, 0o600);
    }
    expect(JSON.parse(readFileSync(index, 'utf8')).sessionIds).toEqual(['theirs', 'mine']);
  });

  test('a listing of the session files that fails says nothing, where no directory is no sessions', () => {
    expect(loadSessionRevisions(directory)?.size).toBe(0);
    saveSessionSnapshots([session('listed')], null, directory);
    const sessions = path.join(directory, 'sessions');
    // Files can be opened in it, but it cannot be listed.
    chmodSync(sessions, 0o300);
    try {
      expect(loadSessionRevisions(directory)).toBeNull();
    } finally {
      chmodSync(sessions, 0o700);
    }
    expect([...loadSessionRevisions(directory)!.keys()]).toEqual(['listed']);
  });

  test('a session file that cannot be looked at is not taken to be gone', () => {
    const kept = session('kept');
    expect(saveSessionSnapshot(kept, directory)).toHaveProperty('revision');
    const revision = loadSessionRevision('kept', directory) as string;
    const previousDataDirectory = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const saves = new SessionSaves();
    const held = Session.fromSnapshot(kept);
    saves.hold(held, revision);
    held.setName('Changed here');
    const sessions = path.join(directory, 'sessions');
    // It can be listed, but nothing in it can be looked at.
    chmodSync(sessions, 0o400);
    try {
      expect(loadSessionRevisions(directory)).toEqual(new Map([['kept', UNREADABLE]]));
      expect(loadSessionRevision('kept', directory)).toBe(UNREADABLE);
      expect(takeSession('kept', directory)).toEqual({ failed: 'unreadable', damaged: expect.objectContaining({ id: 'kept', revision: null }) });
      expect(saves.save(held)).toEqual({ refused: 'file unreadable' });
    } finally {
      chmodSync(sessions, 0o700);
      if (previousDataDirectory === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previousDataDirectory;
    }
    // Its claim was let go of, not forgotten with the session.
    expect(claims()).toEqual(['kept.1']);
    expect(loadSessionRevision('kept', directory)).toBe(revision);
  });

  // A file that holds no messages is not listed, as a session with nothing in
  // it is not kept: there is nothing to open, and nothing to say is wrong.
  test('taking a session whose file holds no messages finds it gone', () => {
    const sessions = path.join(directory, 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(sessions, 'session-empty.json'), JSON.stringify({ ...session('empty'), messages: [] }));
    expect(loadSavedSessions(directory).sessions).toEqual([]);
    expect(takeSession('empty', directory)).toEqual({ failed: 'gone' });
    expect(holdsSession('empty', directory)).toBe(false);
  });

  test('a window that cannot read the claims cannot tell who has a session, and neither takes it nor writes or deletes it', async () => {
    const shared = session('shared');
    expect(saveSessionSnapshot(shared, directory)).toHaveProperty('revision');
    const revision = loadSessionRevision('shared', directory);
    const other = await otherWindow('shared', directory);
    const owners = path.join(directory, 'owners');
    // Claims can still be made in it, but it cannot be listed.
    chmodSync(owners, 0o300);
    try {
      expect(claimSession('shared', directory)).toBe('unreadable');
      expect(holdsSession('shared', directory)).toBe(false);
      expect(foreignOwner('shared', directory)).toBe('unreadable');
      expect(foreignOwners(directory)).toBeNull();
      expect(saveSessionSnapshot({ ...shared, name: 'Stale copy' }, directory)).toHaveProperty('refused');
      expect(deleteSessionSnapshot('shared', directory)).toBe(false);
      // Nor is a session nobody has claimed yet taken on a look that failed.
      expect(claimSession('free', directory)).toBe('unreadable');
    } finally {
      chmodSync(owners, 0o700);
      other.kill();
    }
    expect(loadSessionRevision('shared', directory)).toBe(revision);
    expect(claims()).toEqual(['shared.1']);
  });

  test('no reader moves a session file it cannot read; each says where it is and why, and taking it holds nothing', () => {
    const sessions = path.join(directory, 'sessions');
    mkdirSync(sessions, { recursive: true });
    // What a newer build may write: a value this one does not know.
    const newer = path.join(sessions, 'session-newer.json');
    writeFileSync(newer, JSON.stringify({ ...session('newer'), name: 'Newer', permissionMode: 'from-a-newer-build' }));
    // A file that is fine, and cannot be read just now.
    const locked = path.join(sessions, 'session-locked.json');
    writeFileSync(locked, JSON.stringify(session('locked')));
    chmodSync(locked, 0o000);
    try {
      const listed = loadSessionSnapshots(directory);
      expect(listed.snapshots).toEqual([]);
      expect(listed.notices).toBeUndefined();
      expect(listed.damaged).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'newer', file: newer, name: 'Newer',
          reason: expect.stringMatching(/permissionMode.*It may have been written by a newer Sirus\.$/) }),
        expect.objectContaining({ id: 'locked', file: locked, name: null, reason: expect.stringContaining('could not be read: permission denied') }),
      ]));
      for (const reader of ['owner', 'view', 'list'] as const) {
        expect(readSessionFile('newer', directory, directory, [], reader)).toEqual({ damaged: expect.objectContaining({ file: newer }) });
        expect(readSessionFile('locked', directory, directory, [], reader)).toEqual({ damaged: expect.objectContaining({ file: locked }) });
      }
      expect(takeSession('newer', directory)).toEqual({ failed: 'unreadable', damaged: expect.objectContaining({ file: newer }) });
      expect(holdsSession('newer', directory)).toBe(false);
      expect(existsSync(newer)).toBe(true);
      expect(existsSync(locked)).toBe(true);
    } finally {
      chmodSync(locked, 0o600);
    }
    expect(loadSessionSnapshot('locked', directory)?.id).toBe('locked');
    expect(existsSync(path.join(directory, 'invalid'))).toBe(false);
    // Deleting it needs nothing read from it.
    expect(deleteSessionSnapshot('newer', directory)).toBe(true);
    expect(existsSync(newer)).toBe(false);
    expect(loadSessionSnapshots(directory).damaged).toEqual([]);
  });
});
