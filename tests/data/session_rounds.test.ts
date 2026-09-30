import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { textOf, type ImageBlock } from '../../src/agent_runtime/types';
import { Session } from '../../src/agent_runtime/session';
import { providerFor } from '../../src/agent_runtime/providers';
import { bindScriptedRuntime, unbindRuntime } from '../support/runtime';

const streamingModel = 'test-round-streaming-model';
const failingModel = 'test-round-failing-model';

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  expect(predicate()).toBe(true);
}

afterEach(() => {
  unbindRuntime(streamingModel);
  unbindRuntime(failingModel);
});

describe('Session rounds', () => {
  test('cold reporting retries credentials without retaining failed output or tool authority', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-report-fallback-'));
    const previousData = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'gpt-5.6-luna';
    const sources = providerFor('gpt').sources;
    sources.addApiKey('report-good-key');
    const rejected = sources.addApiKey('report-expired-key');
    const binding = bindScriptedRuntime(model, (input, emit, options) => {
      if (input.text === '/status') {
        expect(options.tools).toEqual([]);
        expect(options.mcpServer).toBeNull();
      }
      if (options.env.OPENAI_API_KEY === 'report-expired-key') {
        emit({ type: 'text', text: 'Discard this failed attempt' });
        throw new Error('401 expired credential');
      }
      emit({ type: 'text', text: 'Ready' });
    });
    const session = new Session({ model, directory });
    try {
      const result = await session.runCommandAside('sirus', '/status', new AbortController().signal);
      expect(result.text).toBe('Ready');
      expect(binding.starts.map(start => start.env.OPENAI_API_KEY)).toEqual(['report-expired-key', 'report-good-key']);
      expect(binding.runtimes.every(runtime => runtime.disposed)).toBe(true);
      expect(session.isEmpty()).toBe(true);

      await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });
      const starts = binding.starts.length;
      const owner = binding.runtimes.at(-1)!;
      sources.promote(rejected.id);
      expect((await session.runCommandAside('sirus', '/status', new AbortController().signal)).text).toBe('Ready');
      expect(binding.starts).toHaveLength(starts);
      expect(binding.forks).toHaveLength(1);
      expect(binding.forks[0]!.mcpServer).toBeNull();
      expect(binding.forks[0]!.tools).toEqual([]);
      expect(owner.disposed).toBe(false);
    } finally {
      await session.dispose();
      unbindRuntime(model);
      if (previousData === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previousData;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('reporting rejects instructions and command arguments before opening a runtime', async () => {
    const binding = bindScriptedRuntime(streamingModel, () => {});
    const session = new Session({ model: streamingModel });
    try {
      for (const text of ['/review', '/mcp reconnect', 'edit a file', '/status\nthen edit']) {
        await expect(session.runCommandAside('sirus', text, new AbortController().signal)).rejects.toThrow('Only reporting commands');
      }
      expect(binding.starts).toHaveLength(0);
      expect(session.isEmpty()).toBe(true);
    } finally {
      await session.dispose();
    }
  });

  test('cancelling a reporting attempt does not start the next credential', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-report-cancel-'));
    const previousData = process.env.SIRUS_DATA_DIR;
    process.env.SIRUS_DATA_DIR = directory;
    const model = 'gpt-5.6-luna';
    providerFor('gpt').sources.addApiKey('report-unused-key');
    providerFor('gpt').sources.addApiKey('report-first-key');
    const controller = new AbortController();
    const binding = bindScriptedRuntime(model, () => { controller.abort(new Error('Report cancelled')); });
    const session = new Session({ model, directory });
    try {
      await expect(session.runCommandAside('sirus', '/status', controller.signal)).rejects.toThrow('Report cancelled');
      expect(binding.starts).toHaveLength(1);
      expect(binding.runtimes[0]!.disposed).toBe(true);
    } finally {
      await session.dispose();
      unbindRuntime(model);
      if (previousData === undefined) delete process.env.SIRUS_DATA_DIR;
      else process.env.SIRUS_DATA_DIR = previousData;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('only the exact streaming reply is live, and peers finish independently', async () => {
    let releaseWriter!: () => void;
    let releasePeer!: () => void;
    const writerGate = new Promise<void>(resolve => { releaseWriter = resolve; });
    const peerGate = new Promise<void>(resolve => { releasePeer = resolve; });
    bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'thought', text: 'Current writer step' });
      await writerGate;
    });
    bindScriptedRuntime(failingModel, async (_input, emit) => {
      emit({ type: 'thought', text: 'Current peer step' });
      await peerGate;
    });
    const session = new Session({ name: 'Live replies', model: streamingModel });
    session.addParticipant('writer', streamingModel);
    session.addParticipant('peer', failingModel);
    session.append({ role: 'assistant', participant: 'writer', content: [{ type: 'thought', text: 'Old writer step' }] });
    const oldReply = session.getMessages()[0]!;
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: '@writer @peer inspect' }] });
    let observedFinishedWriter = false;
    const unsubscribe = session.subscribe(() => {
      const replies = session.getMessages().filter(message => message.role === 'assistant');
      if (replies.length === 3 && !session.isMessageLive(replies[1]!) && session.isMessageLive(replies[2]!)) {
        observedFinishedWriter = true;
      }
    });
    try {
      await waitFor(() => session.getMessages().filter(message => session.isMessageLive(message)).length === 2);
      expect(session.isMessageLive(oldReply)).toBe(false);
      releaseWriter();
      await waitFor(() => observedFinishedWriter);
      expect(session.getStatus()).toBe('working');
      releasePeer();
      await turn;
      expect(session.getMessages().some(message => session.isMessageLive(message))).toBe(false);
      const next = session.sendMessage({ role: 'user', content: [{ type: 'text', text: '@peer again' }] });
      expect(session.isMessageLive(oldReply)).toBe(false);
      await next;
    } finally {
      releaseWriter();
      releasePeer();
      await turn.catch(() => {});
      unsubscribe();
      await session.dispose();
    }
  });

  test.each(['cancel', 'fail'] as const)('clears the live reply when a turn ends with %s', async ending => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'thought', text: 'Interrupted step' });
      await gate;
      if (ending === 'fail') throw new Error('failed after thinking');
    });
    const session = new Session({ name: 'Interrupted reply', model: streamingModel });
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'inspect' }] });
    const result = turn.catch(error => error);
    try {
      await waitFor(() => session.getMessages().some(message => session.isMessageLive(message)));
      if (ending === 'cancel') session.cancel();
      else release();
      expect(await result).toBeInstanceOf(Error);
      expect(session.getMessages().some(message => session.isMessageLive(message))).toBe(false);
    } finally {
      release();
      await result;
      await session.dispose();
    }
  });

  // Every failed participant keeps a readable error, including a failure
  // before the first streamed word.
  test('records an error for a participant that failed before streaming anything', async () => {
    bindScriptedRuntime(streamingModel, (_input, emit) => { emit({ type: 'text', text: 'partial answer' }); });
    bindScriptedRuntime(failingModel, () => { throw new Error('runtime failed before streaming'); });

    const session = new Session({ id: 'rounds-session', name: 'Rounds', model: streamingModel });
    session.addParticipant('writer', streamingModel);
    session.addParticipant('breaker', failingModel);

    const turn = session.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: '@writer @breaker take a look' }],
    });
    await expect(turn).rejects.toThrow('runtime failed before streaming');

    const messages = session.getMessages();
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(messages[1]).toEqual({
      seq: 1,
      role: 'assistant',
      participant: 'writer',
      model: streamingModel,
      content: [{ type: 'text', text: 'partial answer' }],
      startedAt: expect.any(Number),
      finishedAt: expect.any(Number),
    });
    expect(messages[2]).toMatchObject({ participant: 'breaker', content: [{ type: 'notice', severity: 'error' }] });
  });

  test('steers addressed busy participants and prompts idle peers without duplicating delivery', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const busy = bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'text', text: 'Working' });
      await gate;
    });
    const idle = bindScriptedRuntime(failingModel, (_input, emit) => {
      emit({ type: 'text', text: 'Idle peer replied' });
    });
    const session = new Session({ name: 'Steering', model: streamingModel });
    session.addParticipant('peer', failingModel);
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
    try {
      await waitFor(() => busy.runtimes[0]?.prompts.length === 1);
      await session.sendMessage({ role: 'user', content: [{ type: 'text', text: '@sirus @peer focus here' }] });
      expect(busy.runtimes[0]!.steers).toEqual(['@sirus @peer focus here']);
      expect(busy.runtimes[0]!.prompts.length).toBe(1);
      expect(idle.runtimes[0]!.prompts[0]!.text).toBe('@sirus @peer focus here');
      const delivered = session.getMessages().filter(entry => textOf(entry) === '@sirus @peer focus here');
      expect(delivered.length).toBe(1);
      expect(delivered[0]!.to?.slice().sort()).toEqual(['peer', 'sirus']);
      expect(session.getStatus()).toBe('working');
      expect(session.getQueuedMessageCount()).toBe(0);
    } finally {
      release();
      await turn;
      await session.dispose();
    }
  });

  test('a prompt sent before the initial runtime starts is steered into that turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'text', text: 'Working' });
      await gate;
    });
    const session = new Session({ name: 'Early steering', model: streamingModel });
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
    try {
      await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Actually focus here' }] });
      expect(binding.runtimes[0]!.prompts).toHaveLength(1);
      expect(binding.runtimes[0]!.steers).toEqual(['Actually focus here']);
      expect(session.getQueuedMessageCount()).toBe(0);
    } finally {
      release();
      await turn;
      await session.dispose();
    }
  });

  test('explicit feedback recipients override mentions and refused steering queues only for that recipient', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(streamingModel, async (_input, emit, _options, _signal, runtime) => {
      runtime.onSteer = () => { throw new Error('unsupported'); };
      emit({ type: 'text', text: 'Working' });
      await gate;
    });
    const session = new Session({ name: 'Refused steering', model: streamingModel });
    session.addParticipant('peer', streamingModel);
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
    try {
      await waitFor(() => binding.runtimes[0]?.prompts.length === 1);
      await session.sendMessage({ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'Ask @peer later' }] });
      expect(session.getQueuedMessages()[0]!.to).toEqual(['sirus']);
      expect(session.getNotice()?.notice.title).toContain('Message queued');
      expect(session.getMessages().filter(entry => textOf(entry) === 'Ask @peer later')).toHaveLength(0);
      release();
      await turn;
      await waitFor(() => session.getStatus() === 'idle');
      expect(binding.runtimes[0]!.prompts.map(prompt => prompt.text)).toEqual(['Start', 'Ask @peer later']);
      expect(session.getMessages().filter(entry => textOf(entry) === 'Ask @peer later')).toHaveLength(1);
    } finally {
      release();
      await turn;
      await session.dispose();
    }
  });

  // The notice that an image waits is about the agent it waits for.
  test('says on the busy agent’s tab that an image sent to it was queued', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'text', text: 'Working' });
      await gate;
    });
    bindScriptedRuntime(failingModel, (_input, emit) => { emit({ type: 'text', text: 'Idle' }); });
    const image: ImageBlock = { type: 'image', path: '/tmp/test-image.png', mediaType: 'image/png', bytes: 12 };
    const session = new Session({ name: 'Image for peer', model: failingModel });
    session.addParticipant('peer', streamingModel);
    const turn = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Start' }] });
    try {
      await waitFor(() => binding.runtimes[0]?.prompts.length === 1);
      await session.sendMessage({ role: 'user', to: ['peer'], content: [image, { type: 'text', text: 'Inspect this' }] });
      expect(session.getNotice()).toMatchObject({ agents: [{ participant: 'peer' }], notice: { title: expect.stringContaining('Images cannot be steered') } });
    } finally {
      release();
      await turn;
      await session.dispose();
    }
  });

  // Each agent's queue, workers' reports and compaction are its own: a peer
  // that is still working holds up none of them.
  describe('while a peer works', () => {
    let releasePeer!: () => void;
    let peerTurn: Promise<unknown>;
    // @peer takes a long turn; @sirus is free for whatever it is given.
    const withBusyPeer = (sirus: Parameters<typeof bindScriptedRuntime>[1]) => {
      const peerGate = new Promise<void>(resolve => { releasePeer = resolve; });
      const binding = bindScriptedRuntime(streamingModel, sirus);
      bindScriptedRuntime(failingModel, async (_input, emit) => {
        await peerGate;
        emit({ type: 'text', text: 'Peer done' });
      });
      const session = new Session({ name: 'Busy peer', model: streamingModel });
      session.addParticipant('peer', failingModel);
      // Deleting the session at the end of a case stops it.
      peerTurn = session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Take your time' }] }).catch(() => {});
      return { session, binding };
    };
    afterEach(async () => {
      releasePeer();
      await peerTurn;
    });

    test('a follow-up queued for one agent goes when that agent is done', async () => {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      const { session, binding } = withBusyPeer(async (input, emit) => {
        if (input.text === 'First') await firstGate;
        emit({ type: 'text', text: 'Done' });
      });
      try {
        const first = session.sendMessage({ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'First' }] });
        await waitFor(() => binding.runtimes[0]?.prompts.length === 1);
        session.queueMessage('Follow-up', undefined, undefined, ['sirus']);
        releaseFirst();
        await first;
        await waitFor(() => binding.runtimes[0]!.prompts.some(prompt => prompt.text === 'Follow-up'));
        expect(session.isParticipantWorking('peer')).toBe(true);
      } finally {
        releaseFirst();
        await session.dispose();
      }
    });

    test('a worker’s report reaches its owner as soon as the owner is free', async () => {
      let releaseWorker!: () => void;
      const workerGate = new Promise<void>(resolve => { releaseWorker = resolve; });
      let session!: Session;
      let spawned = false;
      const prompts: string[] = [];
      ({ session } = withBusyPeer(async (input, emit, options) => {
        if (options.systemPrompt.includes('You are a Sirus subagent')) {
          await workerGate;
          emit({ type: 'text', text: 'Worker result' });
          return;
        }
        prompts.push(input.text);
        if (!spawned) {
          spawned = true;
          await session.subagentHostFor('sirus')!.spawn('Background task', { context: 'fresh' }, { callId: 'spawn' });
        }
        emit({ type: 'text', text: 'Noted' });
      }));
      try {
        await session.sendMessage({ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'Delegate it' }] });
        const [worker] = session.getWorkers();
        releaseWorker();
        await waitFor(() => worker.reported && prompts.length === 2);
        expect(prompts[1]).toContain(`Subagent ${worker.id} done`);
        expect(session.isParticipantWorking('peer')).toBe(true);
      } finally {
        releaseWorker();
        await session.dispose();
      }
    });

    test('an agent compacts its context while its peer works, and what is sent to it meanwhile waits', async () => {
      let releaseCompaction!: () => void;
      const compactionGate = new Promise<void>(resolve => { releaseCompaction = resolve; });
      const { session, binding } = withBusyPeer(async (input, emit) => {
        if (input.text === '/compact') {
          await compactionGate;
          emit({ type: 'compaction', status: 'completed' });
          return;
        }
        emit({ type: 'text', text: 'Done' });
      });
      try {
        await session.sendMessage({ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'Work' }] });
        const compaction = session.compact(undefined, 'sirus');
        await waitFor(() => binding.runtimes[0]!.prompts.some(prompt => prompt.text === '/compact'));
        expect(session.isCompacting('sirus')).toBe(true);
        expect(session.isCompacting('peer')).toBe(false);
        await session.sendMessage({ role: 'user', to: ['sirus'], content: [{ type: 'text', text: 'After compaction' }] });
        expect(binding.runtimes[0]!.steers).toEqual([]);
        expect(session.getQueuedMessages().map(item => item.text)).toEqual(['After compaction']);
        releaseCompaction();
        await compaction;
        await waitFor(() => binding.runtimes[0]!.prompts.some(prompt => prompt.text === 'After compaction'));
        expect(session.isParticipantWorking('peer')).toBe(true);
      } finally {
        releaseCompaction();
        await session.dispose();
      }
    });
  });

  test('queues images and vendor commands during a turn without attempting steering', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'text', text: 'Working' });
      await gate;
    });
    const image: ImageBlock = { type: 'image', path: '/tmp/test-image.png', mediaType: 'image/png', bytes: 12 };
    const session = new Session({ name: 'Images', model: streamingModel });
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
    try {
      await waitFor(() => binding.runtimes[0]?.prompts.length === 1);
      await session.sendMessage({ role: 'user', content: [image, { type: 'text', text: 'Inspect this' }] });
      expect(session.getNotice()?.notice.title).toContain('Images cannot be steered');
      await session.sendMessage({ role: 'user', content: [{ type: 'text', text: '/vendor-command' }] });
      expect(binding.runtimes[0]!.steers).toEqual([]);
      expect(session.getQueuedMessages().map(item => item.text)).toEqual(['Inspect this', '/vendor-command']);
      release();
      await turn;
      await waitFor(() => session.getStatus() === 'idle');
      expect(binding.runtimes[0]!.prompts[1]!.images).toEqual([image]);
      expect(session.getMessages().find(entry => textOf(entry) === 'Inspect this')!.content).toEqual([
        image, { type: 'text', text: 'Inspect this' },
      ]);
      // Each needs a turn of its own, and has one, in the order queued.
      await waitFor(() => binding.runtimes[0]!.prompts.length === 3 && session.getStatus() === 'idle');
      expect(binding.runtimes[0]!.prompts[2]!.text).toBe('/vendor-command');
      expect(session.getQueuedMessageCount()).toBe(0);
    } finally {
      release();
      await turn;
      await session.dispose();
    }
  });

  test('an image addressed to busy and idle participants starts the idle peer immediately', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const busy = bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'text', text: 'Working' });
      await gate;
    });
    const idle = bindScriptedRuntime(failingModel, (_input, emit) => { emit({ type: 'text', text: 'Saw image' }); });
    const image: ImageBlock = { type: 'image', path: '/tmp/test-image.png', mediaType: 'image/png', bytes: 12 };
    const session = new Session({ name: 'Mixed image recipients', model: streamingModel });
    session.addParticipant('peer', failingModel);
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
    try {
      await waitFor(() => busy.runtimes[0]?.prompts.length === 1);
      await session.sendMessage({ role: 'user', to: ['sirus', 'peer'], content: [image, { type: 'text', text: 'Inspect' }] });
      expect(idle.runtimes[0]!.prompts[0]!.images).toEqual([image]);
      expect(session.getQueuedMessages()[0]!.to).toEqual(['sirus']);
      release();
      await turn;
      await waitFor(() => session.getStatus() === 'idle');
      expect(idle.runtimes[0]!.prompts).toHaveLength(1);
      expect(busy.runtimes[0]!.prompts[1]!.images).toEqual([image]);
    } finally {
      release();
      await turn;
      await session.dispose();
    }
  });

  test('messages taken back from the queue never drain; the rest go out when the turn ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const binding = bindScriptedRuntime(streamingModel, async (_input, emit) => {
      emit({ type: 'text', text: 'Done' });
      await gate;
    });
    const session = new Session({ name: 'Queue take-back', model: streamingModel });
    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
    try {
      session.queueMessage('Taken back');
      session.queueMessage('Later slot');
      const taken = session.getQueuedMessages()[0]!;
      expect(session.takeQueuedMessages([taken.id]).map(item => item.text)).toEqual(['Taken back']);
      expect(session.getQueuedMessages().map(item => item.text)).toEqual(['Later slot']);
      release();
      await turn;
      await waitFor(() => session.getStatus() === 'idle' && session.getQueuedMessageCount() === 0);
      expect(binding.runtimes[0]!.prompts.map(prompt => prompt.text)).toEqual(['Start', 'Later slot']);
    } finally {
      release();
      await turn;
      await session.dispose();
    }
  });

  test('takes back the listed queued messages in queue order, images and all', async () => {
    const session = new Session({ name: 'Queue draft', model: streamingModel });
    const image: ImageBlock = { type: 'image', path: '/tmp/test-image.png', mediaType: 'image/png', bytes: 12 };
    session.queueMessage('First');
    session.queueMessage('Elsewhere', undefined, undefined, ['peer']);
    session.queueMessage('Image', [image], [image, { type: 'text', text: 'Image' }]);
    const [first, , withImage] = session.getQueuedMessages();
    expect(session.takeQueuedMessages([withImage!.id, first!.id])).toMatchObject([
      { text: 'First' },
      { text: 'Image', images: [image], content: [image, { type: 'text', text: 'Image' }] },
    ]);
    expect(session.getQueuedMessages().map(item => item.text)).toEqual(['Elsewhere']);
    expect(session.takeQueuedMessages([first!.id])).toEqual([]);
    await session.dispose();
  });

  // The pause is about the agent whose turn it held back, here @peer.
  test('says on the held agent’s tab that an exchange paused', async () => {
    bindScriptedRuntime(streamingModel, (_input, emit) => { emit({ type: 'text', text: '@peer continue' }); });
    bindScriptedRuntime(failingModel, (_input, emit) => { emit({ type: 'text', text: '@sirus continue' }); });
    const session = new Session({ name: 'Held agent', model: streamingModel });
    session.addParticipant('peer', failingModel);
    try {
      await session.sendMessage({ role: 'user', to: ['peer'], content: [{ type: 'text', text: 'Start' }] });
      expect(session.getNotice()).toMatchObject({ agents: [{ participant: 'peer' }], notice: { title: expect.stringContaining('paused after 8 rounds') } });
    } finally {
      await session.dispose();
    }
  });

  test('pauses an autonomous exchange after eight rounds and resumes pending handoffs on user input', async () => {
    let calls = 0;
    bindScriptedRuntime(streamingModel, (_input, emit) => {
      calls++;
      emit({ type: 'text', text: '@peer continue' });
    });
    bindScriptedRuntime(failingModel, (_input, emit) => {
      calls++;
      emit({ type: 'text', text: '@sirus continue' });
    });
    const session = new Session({ name: 'Round limit', model: streamingModel });
    session.addParticipant('peer', failingModel);
    try {
      await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Start' }] });
      expect(calls).toBe(8);
      expect(session.getStatus()).toBe('idle');
      expect(session.getNotice()?.notice.title).toContain('paused after 8 rounds');
      await session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Continue' }] });
      expect(calls).toBe(16);
      expect(session.getStatus()).toBe('idle');
    } finally {
      await session.dispose();
    }
  });

});
