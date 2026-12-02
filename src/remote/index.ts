import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { ServerWebSocket } from 'bun';
import type { Session } from '../agent_runtime/session';
import { pendingApprovals, resolveApproval, subscribePermissions } from '../agent_runtime/permissions/approvals';
import { pendingQuestions, resolveQuestion, subscribeQuestions, type QuestionAnswer } from '../agent_runtime/permissions/questions';
import { submit } from '../input';
import { APNS_ENVIRONMENTS, openSettings } from '../persistence/settings';
import { subscribeSubagents } from '../agent_runtime/tools/subagents';
import { SIRUS_VERSION } from '../version';
import { completions } from './menus';
import { listedEntry, sessionEntry, viewOf } from './view';
import type { SavedSession } from '../persistence/sessions';

const PORTS = { first: 47470, last: 47479 };
const LIST_THROTTLE_MS = 250;
const VIEW_THROTTLE_MS = 100;
const TAILSCALE_TIMEOUT_MS = 5_000;
const VERDICT_MS = 60_000;
const MAX_DEVICES = 10;
const TAILSCALE_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const loopback = () => process.env.SIRUS_REMOTE_LOOPBACK === '1';

interface Subscription {
  session: Session;
  participant: string;
  stop: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  rows: Map<string, string>;
  rest: string;
  said: number;
}

interface SocketData {
  ip: string;
  subscription: Subscription | null;
  completing: AbortController | null;
}

type Socket = ServerWebSocket<SocketData>;

interface Listener {
  server: ReturnType<typeof Bun.serve<SocketData, never>>;
  host: string;
  port: number;
  user: string;
}

const sessions = new Map<string, Session>();

export interface UnheldSessions {
  listed: readonly SavedSession[];
  open(id: string): Promise<Session | null>;
}
const NONE_UNHELD: UnheldSessions = { listed: [], open: async () => null };
let unheldServed = NONE_UNHELD;
const sockets = new Set<Socket>();
const verdicts = new Map<string, { verdict: Promise<boolean>; at: number }>();
let listener: Listener | null = null;
let starting: Promise<Listener> | null = null;
let focus: { sessionId: string; participant: string; at: number } | null = null;
let listTimer: ReturnType<typeof setTimeout> | null = null;
let lastList = '';
let toldAboutPushes = false;
let lastFailure = '';

function tailscale(args: string[]): Promise<string> {
  const binary = Bun.which('tailscale') ?? (existsSync(TAILSCALE_APP) ? TAILSCALE_APP : null);
  if (!binary) {
    return Promise.reject(new Error('Tailscale is not installed. Install it from tailscale.com/download, sign in, and try /rc again.'));
  }
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: TAILSCALE_TIMEOUT_MS, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

async function tailnetSelf(): Promise<{ ip: string; host: string; user: string }> {
  if (loopback()) return { ip: '127.0.0.1', host: '127.0.0.1', user: '' };
  const notRunning = new Error('Tailscale is not running. Open Tailscale, connect, and try /rc again.');
  let status: { BackendState?: string; Self?: { TailscaleIPs?: string[]; UserID?: number; DNSName?: string } };
  try {
    status = JSON.parse(await tailscale(['status', '--json']));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Tailscale is not installed')) throw error;
    throw notRunning;
  }
  if (status.BackendState === 'NeedsLogin' || status.BackendState === 'NeedsMachineAuth') {
    throw new Error('Tailscale is logged out. Sign in to Tailscale and try /rc again.');
  }
  const ip = status.Self?.TailscaleIPs?.find(address => /^\d+\.\d+\.\d+\.\d+$/.test(address));
  if (status.BackendState !== 'Running' || !ip || status.Self?.UserID === undefined) throw notRunning;
  return { ip, host: status.Self.DNSName?.replace(/\.$/, '') || ip, user: String(status.Self.UserID) };
}

function isLoopback(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

async function trusted(ip: string, user: string): Promise<boolean> {
  if (loopback()) return isLoopback(ip);
  try {
    const whois = JSON.parse(await tailscale(['whois', '--json', ip])) as { UserProfile?: { ID?: number } };
    return whois.UserProfile?.ID !== undefined && String(whois.UserProfile.ID) === user;
  } catch {
    return false;
  }
}

function allowed(ip: string, user: string): Promise<boolean> {
  if ([...sockets].some(socket => socket.data.ip === ip)) return Promise.resolve(true);
  const now = Date.now();
  const cached = verdicts.get(ip);
  if (cached && now - cached.at < VERDICT_MS) return cached.verdict;
  for (const [address, { at }] of verdicts) if (now - at >= VERDICT_MS) verdicts.delete(address);
  const verdict = trusted(ip, user);
  verdicts.set(ip, { verdict, at: now });
  return verdict;
}

// Reject browser Origin headers and foreign Hosts to block DNS rebinding over Tailscale.
function fromBrowser(request: Request, self: { ip: string; host: string }): boolean {
  if (request.headers.has('origin')) return true;
  const authority = request.headers.get('host')?.toLowerCase() ?? '';
  const name = (authority.startsWith('[') ? authority.slice(1, authority.indexOf(']')) : authority.replace(/:\d+$/, '')).replace(/\.$/, '');
  const host = self.host.toLowerCase();
  const names = [self.ip, host, ...(host === self.ip ? [] : [host.split('.')[0]]), ...(loopback() ? ['localhost'] : [])];
  return !names.includes(name);
}

function remoteSessions(): Session[] {
  return [...sessions.values()].filter(session => session.isRemote());
}

function listedSessions(): SavedSession[] {
  return unheldServed.listed.filter(listing => !sessions.has(listing.getId()));
}

function serving(): boolean {
  return remoteSessions().length > 0 || listedSessions().length > 0;
}

function listFrame(): string {
  const available = [...remoteSessions().map(sessionEntry), ...listedSessions().map(listedEntry)];
  return JSON.stringify({
    type: 'sessions',
    focus: focus && available.some(session => session.id === focus!.sessionId) ? focus : null,
    sessions: available,
  });
}

function listChanged(): void {
  if (listTimer || !sockets.size) return;
  listTimer = setTimeout(() => {
    listTimer = null;
    const frame = listFrame();
    if (frame === lastList) return;
    lastList = frame;
    for (const socket of sockets) socket.send(frame);
  }, LIST_THROTTLE_MS);
}

function sendView(socket: Socket, reset = false): void {
  const subscription = socket.data.subscription;
  if (!subscription) return;
  const frame = viewOf(subscription.session, subscription.participant);
  const rows = new Map(frame.rows.map(row => [row.id, JSON.stringify(row)]));
  const rest = JSON.stringify([frame.header, frame.requests]);
  if (!reset) {
    frame.rows = frame.rows.filter(row => subscription.rows.get(row.id) !== rows.get(row.id));
    frame.removed = [...subscription.rows.keys()].filter(id => !rows.has(id));
    if (!frame.rows.length && !frame.removed.length && rest === subscription.rest) return;
  }
  frame.reset = reset;
  subscription.rows = rows;
  subscription.rest = rest;
  socket.send(JSON.stringify(frame));
}

function viewChanged(socket: Socket): void {
  const subscription = socket.data.subscription;
  if (!subscription || subscription.timer) return;
  subscription.timer = setTimeout(() => {
    subscription.timer = null;
    if (socket.data.subscription === subscription) sendView(socket);
  }, VIEW_THROTTLE_MS);
}

function sendSaid(socket: Socket): void {
  const subscription = socket.data.subscription;
  const said = subscription?.session.getSaid(subscription.participant);
  if (!subscription || !said || said.id <= subscription.said) return;
  subscription.said = said.id;
  socket.send(JSON.stringify({ type: 'feedback', sessionId: subscription.session.getId(), participant: subscription.participant,
    text: said.feedback.text, failed: said.feedback.kind === 'error' }));
}

function unsubscribe(socket: Socket): void {
  const subscription = socket.data.subscription;
  if (!subscription) return;
  subscription.stop();
  if (subscription.timer) clearTimeout(subscription.timer);
  socket.data.subscription = null;
}

function subscribe(socket: Socket, session: Session, participant: string, rows = new Map<string, string>()): void {
  const said = socket.data.subscription?.session === session && socket.data.subscription.participant === participant
    ? socket.data.subscription.said : session.getSaid(participant)?.id ?? 0;
  unsubscribe(socket);
  socket.data.subscription = { session, participant, rows, rest: '', timer: null, said, stop: session.subscribe(() => {
    viewChanged(socket);
    sendSaid(socket);
  }) };
}

subscribePermissions(() => {
  listChanged();
  for (const socket of sockets) viewChanged(socket);
});
subscribeQuestions(() => {
  listChanged();
  for (const socket of sockets) viewChanged(socket);
});
subscribeSubagents(() => {
  listChanged();
  for (const socket of sockets) viewChanged(socket);
});

type Frame = Record<string, unknown>;

async function sendText(session: Session, participant: string, text: string): Promise<{ draft?: string }> {
  const submission = submit(session, participant, { text });
  await submission.sent;
  return submission.kept ? { draft: submission.kept } : {};
}

function isListed(id: unknown): boolean {
  return listedSessions().some(listing => listing.getId() === id);
}

async function remoteSession(id: unknown): Promise<Session> {
  const session = typeof id === 'string' ? sessions.get(id) : undefined;
  if (session?.isRemote()) return session;
  if (isListed(id)) {
    const opened = await unheldServed.open(id as string);
    if (opened?.isRemote()) return opened;
    throw new Error('That session could not be opened here: another Sirus window may have it open.');
  }
  throw new Error('That session is not remote controlled.');
}

function participantOf(session: Session, name: unknown): string {
  const participant = typeof name === 'string' ? session.getParticipants().find(agent => agent.name === name) : undefined;
  if (!participant) throw new Error(`${session.getName()} has no participant @${String(name)}.`);
  return participant.name;
}

function isAnswer(value: unknown): value is QuestionAnswer {
  if (typeof value !== 'object' || value === null) return false;
  const answer = value as { action?: unknown; content?: unknown };
  return answer.action === 'decline'
    || (answer.action === 'accept' && typeof answer.content === 'object' && answer.content !== null && !Array.isArray(answer.content));
}

async function handle(socket: Socket, frame: Frame): Promise<void> {
  const id = typeof frame.id === 'string' ? frame.id : '';
  let reply: object = {};
  try {
    switch (frame.type) {
      case 'subscribe': {
        const session = await remoteSession(frame.sessionId);
        subscribe(socket, session, participantOf(session, frame.participant));
        sendView(socket, true);
        break;
      }
      case 'send': {
        const session = await remoteSession(frame.sessionId);
        if (typeof frame.text !== 'string' || !frame.text.trim()) throw new Error('There is nothing to send.');
        reply = await sendText(session, participantOf(session, frame.participant), frame.text);
        break;
      }
      case 'complete': {
        const session = await remoteSession(frame.sessionId);
        if (typeof frame.text !== 'string' || typeof frame.cursor !== 'number') throw new Error('There is nothing to complete.');
        socket.data.completing?.abort();
        const controller = new AbortController();
        socket.data.completing = controller;
        const cursor = Math.max(0, Math.min(frame.text.length, Math.floor(frame.cursor)));
        reply = { items: await completions(session, participantOf(session, frame.participant), frame.text, cursor, controller.signal) };
        if (socket.data.completing === controller) socket.data.completing = null;
        break;
      }
      case 'cancel': {
        if (isListed(frame.sessionId)) break;
        const session = await remoteSession(frame.sessionId);
        const open = socket.data.subscription;
        session.cancelParticipant(participantOf(session, frame.participant ?? (open?.session === session ? open.participant : undefined)));
        break;
      }
      case 'approve': {
        const request = pendingApprovals().find(candidate => candidate.id === frame.requestId);
        if (!request || !sessions.get(request.sessionId)?.isRemote()
          || !request.options.some(option => option.optionId === frame.optionId)
          || !resolveApproval(request.id, { optionId: frame.optionId as string })) throw new Error('That approval is no longer waiting.');
        break;
      }
      case 'answer': {
        const request = pendingQuestions().find(candidate => candidate.id === frame.requestId);
        if (!request || !sessions.get(request.sessionId)?.isRemote()) throw new Error('That question is no longer waiting.');
        if (!isAnswer(frame.answer)) throw new Error('That answer is not one Sirus can read.');
        if (!resolveQuestion(request.id, frame.answer)) throw new Error('That question is no longer waiting.');
        break;
      }
      case 'device': {
        const { apnsToken, environment } = frame;
        if (typeof apnsToken !== 'string' || !/^[0-9a-f]+$/i.test(apnsToken)
          || !APNS_ENVIRONMENTS.includes(environment as typeof APNS_ENVIRONMENTS[number])) throw new Error('That device registration is not one Sirus can read.');
        const settings = openSettings();
        const remote = settings.get('remote');
        const others = (remote.devices ?? []).filter(device => device.token !== apnsToken);
        const known = remote.devices?.find(device => device.token === apnsToken);
        const device = { token: apnsToken, environment: environment as typeof APNS_ENVIRONMENTS[number], firstSeen: known?.firstSeen ?? Date.now() };
        const devices = [...others, device].slice(-MAX_DEVICES);
        if (!settings.set({ remote: { ...remote, devices } })) throw new Error('Sirus could not save this device to its settings.');
        break;
      }
      default:
        return;
    }
    socket.send(JSON.stringify({ type: 'result', id, ok: true, ...reply }));
  } catch (error) {
    socket.send(JSON.stringify({ type: 'result', id, ok: false, error: error instanceof Error ? error.message : 'Something went wrong.' }));
  }
}

function recordFirstConnection(): void {
  const settings = openSettings();
  const remote = settings.get('remote');
  if (remote.firstConnection === undefined) settings.set({ remote: { ...remote, firstConnection: Date.now() } });
}

function listen(self: { ip: string; host: string; user: string }): Listener {
  for (let port = PORTS.first; port <= PORTS.last; port++) {
    try {
      const server = Bun.serve<SocketData, never>({
        hostname: self.ip,
        port,
        async fetch(request, server) {
          const ip = server.requestIP(request)?.address ?? '';
          if (fromBrowser(request, self) || !await allowed(ip, self.user)) return new Response('Forbidden', { status: 403 });
          const { pathname } = new URL(request.url);
          if (request.method === 'GET' && pathname === '/v1/hello') return Response.json({ protocol: 1, sirus: SIRUS_VERSION, pid: process.pid });
          if (request.method === 'GET' && pathname === '/v1/socket') {
            if (server.upgrade(request, { data: { ip, subscription: null, completing: null } })) return undefined;
            return new Response('Expected a WebSocket', { status: 400 });
          }
          return new Response('Not found', { status: 404 });
        },
        websocket: {
          open(socket) {
            sockets.add(socket);
            recordFirstConnection();
            lastList = listFrame();
            socket.send(lastList);
          },
          message(socket, message) {
            let frame: unknown;
            try { frame = JSON.parse(String(message)); } catch { return; }
            if (typeof frame === 'object' && frame !== null && !Array.isArray(frame)) void handle(socket, frame as Frame);
          },
          close(socket) {
            unsubscribe(socket);
            socket.data.completing?.abort();
            sockets.delete(socket);
          },
        },
      });
      return { server, host: self.host, port, user: self.user };
    } catch (error) {
      if ((error as { code?: string }).code !== 'EADDRINUSE') {
        throw new Error(`Remote control could not listen on ${self.ip}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  throw new Error(`No free port for remote control in ${PORTS.first}–${PORTS.last}: other Sirus windows hold them all. Close one and try /rc again.`);
}

function start(): Promise<Listener> {
  if (listener) return Promise.resolve(listener);
  starting ??= tailnetSelf().then(self => {
    listener = listen(self);
    lastFailure = '';
    return listener;
  }).finally(() => { starting = null; });
  return starting;
}

export function stopRemoteControl(): void {
  for (const socket of sockets) {
    unsubscribe(socket);
    socket.close();
  }
  sockets.clear();
  verdicts.clear();
  listener?.server.stop(true);
  listener = null;
  lastList = '';
}

export function remoteAddress(): { host: string; port: number } | null {
  return listener ? { host: listener.host, port: listener.port } : null;
}

export function phoneConnected(): boolean {
  return openSettings().get('remote').firstConnection !== undefined;
}

export async function toggleRemote(session: Pick<Session, 'getId' | 'isRemote' | 'setRemote'>): Promise<string> {
  if (session.isRemote()) {
    session.setRemote(false);
    for (const socket of sockets) {
      if (socket.data.subscription?.session.getId() === session.getId()) unsubscribe(socket);
    }
    if (!serving()) stopRemoteControl();
    listChanged();
    return 'Remote control off.';
  }
  const { host, port } = await start();
  session.setRemote(true);
  listChanged();
  const pushes = !toldAboutPushes && !openSettings().get('remote').apns;
  toldAboutPushes ||= pushes;
  return `Remote control on · ${host}:${port}${pushes ? '\nPush notifications are off: add remote.apns (keyPath, keyId, teamId, bundleId) to settings.json.' : ''}`;
}

export function syncRemoteSessions(all: readonly Session[], report: (text: string) => void, unheld: UnheldSessions = NONE_UNHELD): () => void {
  sessions.clear();
  for (const session of all) sessions.set(session.getId(), session);
  unheldServed = unheld;
  for (const socket of sockets) {
    const subscription = socket.data.subscription;
    if (!subscription) continue;
    const current = sessions.get(subscription.session.getId());
    if (current === subscription.session) continue;
    if (current?.isRemote()) subscribe(socket, current, subscription.participant, subscription.rows);
    else unsubscribe(socket);
  }
  if (serving() && !listener) {
    start().catch((error: unknown) => {
      const failure = `Remote control is not listening. ${error instanceof Error ? error.message : String(error)}`;
      if (failure !== lastFailure) report(failure);
      lastFailure = failure;
    });
  } else if (!serving() && listener) {
    stopRemoteControl();
  }
  listChanged();
  const unsubscribes = all.map(session => session.subscribe(listChanged));
  return () => { for (const stop of unsubscribes) stop(); };
}

export function setRemoteFocus(sessionId: string, participant: string): void {
  if (focus?.sessionId === sessionId && focus.participant === participant) return;
  focus = { sessionId, participant, at: Date.now() };
  listChanged();
}
