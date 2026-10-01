import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Session } from '../src/agent_runtime/session';
import { pendingQuestions, resolveQuestion } from '../src/agent_runtime/permissions/questions';
import { remoteAddress, stopRemoteControl, syncRemoteSessions, toggleRemote } from '../src/remote';
import { SavedSession } from '../src/persistence/sessions';
import { bindScriptedRuntime, unbindRuntime } from './support/runtime';

// The phone's side of remote control, over the loopback listener the smoke
// runs and the simulator use: what it sends reaches the session the way
// typing it into that agent's conversation in the terminal does, whether or
// not a terminal shows the session, and the session carries it through
// whether or not the phone stays.

const model = 'test-remote-model';
const peerModel = 'test-remote-peer-model';

async function until(condition: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  for (let waited = 0; waited < timeoutMs; waited += 5) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// Whether a promise has settled by the time everything already on its way
// has run: a reply that waits on a turn has not.
async function settledSoon<T>(promise: Promise<T>): Promise<boolean> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 50));
  return settled;
}

type Frame = Record<string, unknown>;

// A phone: one WebSocket, requests answered by id, and every frame kept.
class Phone {
  readonly frames: Frame[] = [];
  private readonly socket: WebSocket;
  private readonly waiting = new Map<string, (frame: Frame) => void>();
  private next = 0;
  readonly open: Promise<void>;

  constructor() {
    const { host, port } = remoteAddress()!;
    this.socket = new WebSocket(`ws://${host}:${port}/v1/socket`);
    this.open = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', () => resolve(), { once: true });
      this.socket.addEventListener('error', () => reject(new Error('The phone could not connect.')), { once: true });
    });
    this.socket.addEventListener('message', event => {
      const frame = JSON.parse(String(event.data)) as Frame;
      this.frames.push(frame);
      if (frame.type === 'result') this.waiting.get(frame.id as string)?.(frame);
    });
  }

  request(frame: Frame): Promise<Frame> {
    const id = `request-${this.next++}`;
    const reply = new Promise<Frame>(resolve => this.waiting.set(id, resolve));
    this.socket.send(JSON.stringify({ ...frame, id }));
    return reply;
  }

  close(): void {
    this.socket.close();
  }
}

let phones: Phone[] = [];
let sessions: Session[] = [];

async function servedSession(options: ConstructorParameters<typeof Session>[0]): Promise<Session> {
  const session = new Session(options);
  sessions.push(session);
  syncRemoteSessions(sessions, () => {});
  await toggleRemote(session);
  return session;
}

async function phone(): Promise<Phone> {
  const connected = new Phone();
  phones.push(connected);
  await connected.open;
  return connected;
}

beforeAll(() => { process.env.SIRUS_REMOTE_LOOPBACK = '1'; });
afterAll(() => { delete process.env.SIRUS_REMOTE_LOOPBACK; });
afterEach(async () => {
  for (const connected of phones) connected.close();
  phones = [];
  stopRemoteControl();
  syncRemoteSessions([], () => {});
  await Promise.all(sessions.map(session => session.dispose()));
  sessions = [];
  unbindRuntime(model);
  unbindRuntime(peerModel);
});

describe('the phone', () => {
  test('a slow command is accepted at once and finishes after the phone has gone', async () => {
    let finish!: () => void;
    const compacting = new Promise<void>(resolve => { finish = resolve; });
    const binding = bindScriptedRuntime(model, async (input, emit) => {
      if (input.text.startsWith('/compact')) {
        await compacting;
        emit({ type: 'compaction', status: 'completed' });
        return;
      }
      emit({ type: 'text', text: 'Done' });
    });
    const session = await servedSession({ name: 'Slow command', model });
    await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] });
    const connected = await phone();
    const reply = connected.request({ type: 'send', sessionId: session.getId(), participant: 'sirus', text: '/compact' });
    await until(() => binding.runtimes[0]?.prompts.some(prompt => prompt.text === '/compact'), 'the compaction to start');
    expect(await settledSoon(reply)).toBe(true);
    expect(await reply).toMatchObject({ ok: true });

    connected.close();
    await new Promise(resolve => setTimeout(resolve, 20));
    finish();
    await until(() => session.getMessages().some(message => message.content.some(block => block.type === 'compaction')), 'the compaction to land');
  });

  test('Stop ends a command the phone started, as it ends a turn', async () => {
    let started = false;
    let stopped = false;
    bindScriptedRuntime(model, async (input, emit, _options, signal) => {
      if (input.text.startsWith('/compact')) {
        started = true;
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        stopped = true;
        return;
      }
      emit({ type: 'text', text: 'Done' });
    });
    const session = await servedSession({ name: 'Stopped command', model });
    await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] });
    const connected = await phone();
    void connected.request({ type: 'send', sessionId: session.getId(), participant: 'sirus', text: '/compact' });
    await until(() => started, 'the compaction to start');
    expect(await connected.request({ type: 'cancel', sessionId: session.getId(), participant: 'sirus' })).toMatchObject({ ok: true });
    await until(() => stopped && !session.isParticipantWorking('sirus'), 'the compaction to stop');
  });

  test('a command sent while its agent works runs when that agent is done, with no terminal showing the session', async () => {
    let finish!: () => void;
    const working = new Promise<void>(resolve => { finish = resolve; });
    bindScriptedRuntime(model, async (_input, emit) => {
      await working;
      emit({ type: 'text', text: 'Done' });
    });
    const session = await servedSession({ name: 'Before', model });
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] });
    const connected = await phone();
    expect(await connected.request({ type: 'send', sessionId: session.getId(), participant: 'sirus', text: '/rename After' })).toMatchObject({ ok: true });
    expect(session.getName()).toBe('Before');
    finish();
    await turn;
    await until(() => session.getName() === 'After', 'the queued command to run');
    expect(session.getQueuedMessageCount()).toBe(0);
  });

  test('a command sent to an idle agent runs while its peer works', async () => {
    let finish!: () => void;
    const peerWorking = new Promise<void>(resolve => { finish = resolve; });
    const binding = bindScriptedRuntime(model, async (input, emit) => {
      if (input.text.startsWith('/compact')) emit({ type: 'compaction', status: 'completed' });
      else emit({ type: 'text', text: 'Done' });
    });
    bindScriptedRuntime(peerModel, async (_input, emit) => {
      await peerWorking;
      emit({ type: 'text', text: 'Peer done' });
    });
    const session = await servedSession({ name: 'Idle tab', model });
    session.addParticipant('peer', peerModel);
    await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Work' }] });
    const peerTurn = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Take your time' }] });
    try {
      const connected = await phone();
      await connected.request({ type: 'send', sessionId: session.getId(), participant: 'sirus', text: '/rename Renamed' });
      await connected.request({ type: 'send', sessionId: session.getId(), participant: 'sirus', text: '/compact' });
      await until(() => session.getName() === 'Renamed', 'the rename to run');
      await until(() => binding.runtimes[0]!.prompts.some(prompt => prompt.text === '/compact'), 'the compaction to run');
      expect(session.isParticipantWorking('peer')).toBe(true);
    } finally {
      finish();
      await peerTurn;
    }
  });

  // No window has to hold a session for the phone to reach it: the window
  // serving the phone opens it when the phone does.
  test('a session with /rc on that no window holds is listed, and opened on the spot when the phone opens it', async () => {
    bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Heard it' }); });
    const snapshot = new Session({ id: 'left-serving', name: 'Left serving', model, remote: true,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Earlier' }] }] }).toSnapshot();
    const opened: string[] = [];
    const unheld = {
      listed: [new SavedSession(snapshot, null)],
      open: async (id: string) => {
        opened.push(id);
        const session = Session.fromSnapshot(snapshot);
        sessions.push(session);
        // The window holds it from now on, as any session it opens.
        syncRemoteSessions(sessions, () => {}, { listed: [], open: unheld.open });
        return session;
      },
    };
    syncRemoteSessions([], () => {}, unheld);
    await until(() => remoteAddress() !== null, 'the listener to start');
    const connected = await phone();
    await until(() => connected.frames.some(frame => frame.type === 'sessions'
      && (frame.sessions as { id: string }[]).some(session => session.id === 'left-serving')), 'the session to be listed');
    expect(opened).toEqual([]);
    expect(await connected.request({ type: 'subscribe', sessionId: 'left-serving', participant: 'sirus' })).toMatchObject({ ok: true });
    expect(opened).toEqual(['left-serving']);
    expect(await connected.request({ type: 'send', sessionId: 'left-serving', participant: 'sirus', text: 'Still there?' })).toMatchObject({ ok: true });
    await until(() => sessions[0]!.getMessages().some(message => message.role === 'assistant'), 'the reply');
    expect(opened).toEqual(['left-serving']);
  });

  // Nothing runs in a session no window holds, so the phone's Stop has
  // nothing to stop there, and opens nothing.
  test('Stop on a session with /rc on that no window holds opens nothing', async () => {
    const snapshot = new Session({ id: 'left-idle', name: 'Left idle', model, remote: true }).toSnapshot();
    const opened: string[] = [];
    syncRemoteSessions([], () => {}, { listed: [new SavedSession(snapshot, null)], open: async id => { opened.push(id); return null; } });
    await until(() => remoteAddress() !== null, 'the listener to start');
    const connected = await phone();
    expect(await connected.request({ type: 'cancel', sessionId: 'left-idle', participant: 'sirus' })).toMatchObject({ ok: true });
    expect(opened).toEqual([]);
  });

  // While remote control cannot listen, each time the window hands over what
  // it serves it tries again, and a failure that has not changed is not said
  // again over whatever was said since. Here every port it may use is taken.
  test('says once that remote control is not listening while the failure stays the same', async () => {
    const taken: ReturnType<typeof Bun.serve>[] = [];
    for (let port = 47470; port <= 47479; port++) {
      try {
        taken.push(Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('') }));
      } catch {
        // Something has it already.
      }
    }
    const snapshot = new Session({ id: 'left-offline', name: 'Left offline', model, remote: true }).toSnapshot();
    const unheld = { listed: [new SavedSession(snapshot, null)], open: async () => null };
    const reports: string[] = [];
    try {
      syncRemoteSessions([], text => reports.push(text), unheld);
      await until(() => reports.length === 1, 'the failure to be said');
      expect(reports[0]).toContain('No free port');
      // Trying again fails without waiting on anything.
      syncRemoteSessions([], text => reports.push(text), unheld);
      await new Promise(resolve => setImmediate(resolve));
      expect(remoteAddress()).toBeNull();
      expect(reports).toHaveLength(1);
    } finally {
      for (const server of taken) server.stop(true);
    }
  });

  test('a picker a command opens is a request of the session, answered from any device', async () => {
    bindScriptedRuntime(model, (_input, emit) => { emit({ type: 'text', text: 'Done' }); });
    const session = await servedSession({ name: 'Picker', model, permissionMode: 'auto' });
    const connected = await phone();
    await connected.request({ type: 'subscribe', sessionId: session.getId(), participant: 'sirus' });
    expect(await connected.request({ type: 'send', sessionId: session.getId(), participant: 'sirus', text: '/permissions' })).toMatchObject({ ok: true });
    await until(() => pendingQuestions(session.getId()).length === 1, 'the picker to be asked');
    const [picker] = pendingQuestions(session.getId());
    expect(picker.requester).toEqual({ participant: 'sirus' });
    // The phone is shown it among the session's requests.
    await until(() => connected.frames.some(frame => frame.type === 'view'
      && (frame.requests as { id: string }[]).some(request => request.id === picker.id)), 'the phone to be shown the picker');
    // The terminal answers it: the chosen item runs.
    const [field] = picker.fields;
    const ask = field.kind === 'choice' ? field.options.find(option => option.label.toLowerCase().startsWith('ask')) : undefined;
    expect(ask).toBeDefined();
    resolveQuestion(picker.id, { action: 'accept', content: { [field.key]: ask!.value } });
    await until(() => session.getPermissionMode() === 'ask', 'the chosen mode');
    expect(pendingQuestions(session.getId())).toEqual([]);
  });
});
