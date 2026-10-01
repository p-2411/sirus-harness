import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import Chat, { keepView } from "./chat/Chat";
import Sidebar, { COLLAPSED_SIDEBAR_WIDTH, SIDEBAR_WIDTH, type SessionListing } from "./Sidebar";
import { Session, renamedSnapshot, startingNotice } from "../agent_runtime/session";
import {
  loadSavedSession,
  loadSavedSessions,
  loadSessionRevisions,
  readSessionFile,
  savedSessionOf,
  takeSession,
  saveSessionSnapshot,
  describeRefusal,
  deletedElsewhere,
  type SaveRefusal,
  saveSessionMetadata,
  deleteSessionSnapshot,
  SavedSession,
  type DamagedSessionFile,
  type LoadedSnapshot,
  type SessionFileRead,
} from "../persistence/sessions";
import { SessionSaves } from "../persistence/sessionSaves";
import { UNREADABLE } from "../persistence/atomicJson";
import {
  PHONE_SERVER, claimPhoneServer, claimSession, claimsNotKeptNotice, foreignOwners, foreignOwnersInBackground, forgetSession, holdsSession,
  openElsewhere, ownerUnknown, releaseAllSessions, releaseSession,
  watchClaimsKept, type ForeignClaims, type SessionOwner,
  type UnknownOwner,
} from "../persistence/sessionOwners";
import { loadSessionDefaults, openSettings } from "../persistence/settings";
import { errorMessage } from "../abort";
import { useTextSelection } from "./interaction/useTextSelection";
import { useTerminalFocus } from "./interaction/useTerminalFocus";
import { useNotifications } from "./useNotifications";
import ResumePicker from './ResumePicker';
import UnreadableSession from './UnreadableSession';
import { resolveResumeSelection, resumeMatches, type CliOptions } from '../cli';
import type { SessionSnapshot } from '../agent_runtime/session';
import { checkSirusUpdate, onUpdateState, type UpdateState } from '../updater';
import { onProviderChange } from '../agent_runtime/providers/sources';
import { keepAwake, type KeepAwake } from '../keepAwake';
import { setRemoteFocus, syncRemoteSessions } from '../remote';
import type { WindowCapabilities } from '../input';

export function nextSessionName(sessions: readonly SessionListing[]): string {
  let sessionCount = sessions.length + 1;
  while (sessions.some(session => session.getName() === `Session ${sessionCount}`)) sessionCount++;
  return `Session ${sessionCount}`;
}

// A window works on the sessions it holds and lists the rest (see "Session
// ownership" in docs/ARCHITECTURE.md). It holds a whole `Session` for a
// session it has claimed, and for one begun here that its first save will
// claim, and keeps it until it exits; every other saved session is only what
// its file says of it, and the one on screen among those is a read-only view
// built from its file, which is never saved.
export function createWorkspace(
  saved: readonly SavedSession[],
  launchDirectory: string,
) {
  return {
    // The sessions this window holds: the ones it owns, and ones begun here
    // that are claimed by their first save. It runs, saves and deletes these.
    sessions: [] as Session[],
    // Every other saved session, as its file lists it.
    saved: [...saved],
    // What is on screen in place of the draft, which null shows: a session,
    // one of `sessions` or a read-only view of a session another window owns;
    // or the id of a listed session whose file this build could not make a
    // session of, where why it cannot be opened shows as a conversation would
    // (its listing is the one in `saved`).
    screen: null as { session: Session } | { damagedId: string } | null,
    draftSession: createDraft(saved, launchDirectory),
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;

// The session on screen, or null for the draft or a file that cannot be opened.
export function selectedOf(workspace: Workspace): Session | null {
  return workspace.screen && 'session' in workspace.screen ? workspace.screen.session : null;
}

// The listing of the session file on screen that cannot be opened, if that is
// what is on screen and it is still listed.
function damagedOf(workspace: Workspace): SavedSession | null {
  const screen = workspace.screen;
  return screen && 'damagedId' in screen ? workspace.saved.find(item => item.getId() === screen.damagedId) ?? null : null;
}

function screenId(workspace: Workspace): string | null {
  const screen = workspace.screen;
  return screen ? 'session' in screen ? screen.session.getId() : screen.damagedId : null;
}

// What is on screen: a session file that cannot be opened, a session, or,
// where it is null, the draft.
function onScreen(workspace: Workspace): SessionListing | null {
  return damagedOf(workspace) ?? selectedOf(workspace);
}

// The workspace with `session` on screen, or the draft where it is null.
function showing(workspace: Workspace, session: Session | null): Workspace {
  return { ...workspace, screen: session ? { session } : null };
}

// The workspace with a session whose file cannot be opened listed as such, in
// place of what was listed of it, and on screen if `show` says so or it is
// there already.
function showingDamaged(workspace: Workspace, listing: SavedSession, show: boolean): Workspace {
  const id = listing.getId();
  const shown = show || screenId(workspace) === id;
  return {
    ...workspace,
    saved: workspace.saved.some(item => item.getId() === id)
      ? workspace.saved.map(item => item.getId() === id ? listing : item) : [...workspace.saved, listing],
    ...shown ? { screen: { damagedId: id } } : {},
  };
}

// The workspace with nothing of the session left in it: not held, not listed,
// not on screen. A list it was not in stays the same list.
function without(workspace: Workspace, id: string): Workspace {
  const drop = <T extends SessionListing>(items: T[]) => items.some(item => item.getId() === id) ? items.filter(item => item.getId() !== id) : items;
  return {
    ...workspace,
    sessions: drop(workspace.sessions),
    saved: drop(workspace.saved),
    screen: screenId(workspace) === id ? null : workspace.screen,
  };
}

function listed(workspace: Workspace): SessionListing[] {
  return [...workspace.sessions, ...workspace.saved];
}

// The draft runs on the model a new session starts on, whatever that is when
// it is read, until its first prompt or a choice keeps one, and in the mode
// and at the level new sessions start in, as saved when the window last looked.
function createDraft(sessions: readonly SessionListing[], directory: string): Session {
  const { permissionMode, thinkingLevel } = loadSessionDefaults();
  return new Session({
    name: nextSessionName(sessions), directory, ...startingNotice(openSettings().get('sirusModel')), autoNamePending: true,
    ...(permissionMode ? { permissionMode } : {}), ...(thinkingLevel ? { thinkingLevel } : {}), followsDefaults: true,
  });
}

// The workspace with `session` among the ones this window holds, in place of
// its listing and of any view of it on screen, and on screen if `show` says so.
function holding(workspace: Workspace, session: Session, show: boolean): Workspace {
  const id = session.getId();
  const held = {
    ...workspace,
    sessions: [...workspace.sessions.filter(item => item.getId() !== id), session],
    saved: workspace.saved.filter(item => item.getId() !== id),
  };
  return show || screenId(workspace) === id ? showing(held, session) : held;
}

export function startSession(
  workspace: Workspace,
  session: Session,
  launchDirectory: string,
): Workspace {
  if (workspace.sessions.includes(session)) {
    return showing(workspace, session);
  }
  const next = holding(workspace, session, true);
  return { ...next, draftSession: createDraft(listed(next), launchDirectory) };
}

// A streaming session notifies up to twenty times a second, and a save writes
// the session whole and synchronously on the thread that reads input, so a
// session's changes are gathered into one save at most this long after the
// first.
export const PERSIST_DELAY_MS = 500;

// How often the window looks at the data directory for what other windows
// changed, and for a session on screen whose owner has gone.
export const REFRESH_MS = 1500;

// How long a message about something the window refused stays up.
const NOTICE_MS = 5000;

// How a session this window held and another window claimed is said to have
// been lost, whether its save or the refresh found out.
const TAKEN_OVER = 'was taken over by another Sirus window';

// What the window says when it could not read which window has a session, so
// did not do what was asked: it neither takes the session nor takes it to be
// free on a look that failed.
function ownersUnreadable(session: SessionListing, action: string): string {
  return `${ownerUnknown(session.getName())}, so it was not ${action}.`;
}

function couldNotSave(session: SessionListing, refusal: SaveRefusal): string {
  return `Could not save ${session.getName()}: ${describeRefusal(refusal)}. Your conversation is still in memory.`;
}

function removedElsewhere(session: SessionListing): string {
  return `${session.getName()} was removed by another window. The copy in memory will not recreate it.`;
}

// Whether two looks at the sessions another window owns found the same ones,
// so that a look that changed nothing changes nothing on screen.
function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every(id => right.has(id));
}

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

// The list as the last render had it where its items are the same, so that
// what is set up for it is not set up again for a list that did not change.
function useSteadyItems<T>(items: readonly T[]): readonly T[] {
  const kept = useRef(items);
  if (!sameItems(kept.current, items)) kept.current = items;
  return kept.current;
}

// The snapshot a view is built from again, with each message the view before
// it showed that has not changed in its place, the same object: the rows that
// draw a message are drawn again only when the object changes (`MessageBody`
// in `chat/ChatMessage.tsx`), so a view that follows a long session redraws
// only what its owner changed.
function keepingUnchanged(next: SessionSnapshot, earlier: SessionSnapshot): SessionSnapshot {
  const before = new Map(earlier.messages.map(message => [message.seq, message]));
  return {
    ...next,
    messages: next.messages.map(message => {
      const kept = before.get(message.seq);
      return kept && JSON.stringify(kept) === JSON.stringify(message) ? kept : message;
    }),
  };
}

export default function App({ launchDirectory = process.cwd(), startup }: { launchDirectory?: string; startup?: CliOptions }) {
  // What this window last saved or read of each session it holds, and how it
  // saves them (see `sessionSaves.ts`).
  const saves = useRef(new SessionSaves());
  // What each read-only view was built from, and the revision of its file then.
  const views = useRef(new WeakMap<Session, LoadedSnapshot>());
  // Session objects the window has disposed of, and the disposal still under
  // way for each id (see `retire`). A retired session is never saved again:
  // it was deleted, found to be another's, or the window is closing.
  const retired = useRef(new WeakSet<Session>());
  const retiring = useRef(new Map<string, Promise<void>>());
  // Sessions the person has been told were removed outside the window.
  const toldRemoved = useRef(new WeakSet<Session>());
  // Sessions being claimed and read, not yet in the workspace, and the open
  // under way for each.
  const opening = useRef(new Map<string, Promise<Session | null>>());
  const initialNotices = useRef<string[]>([]);

  // A session to hold, built from its file as read after it was claimed.
  const holdLoaded = (loaded: LoadedSnapshot): Session => {
    const session = Session.fromSnapshot(loaded.snapshot);
    saves.current.hold(session, loaded.revision);
    return session;
  };

  // A read-only view of a session another window owns, built from its file,
  // in place of the view `before` it where there is one.
  const viewLoaded = (loaded: LoadedSnapshot, before?: Session | null): Session => {
    const earlier = before && views.current.get(before);
    const snapshot = earlier ? keepingUnchanged(loaded.snapshot, earlier.snapshot) : loaded.snapshot;
    const view = Session.fromSnapshot(snapshot);
    views.current.set(view, { snapshot, revision: loaded.revision });
    return view;
  };

  // The file of a session another window owns, read live: what that window
  // has going mid-turn is shown as still going.
  const readView = (id: string, notices: string[]): SessionFileRead =>
    readSessionFile(id, undefined, launchDirectory, notices, 'view');

  // A session whose file cannot be opened, as the list shows it.
  const listingOf = (file: DamagedSessionFile) => SavedSession.damaged(file);

  const take = (id: string, notices: string[]) => takeSession(id, undefined, launchDirectory, notices);

  // What other windows that are still running have: the sessions they own,
  // for the sidebar's mark, and whether one serves the phone; the refresh
  // reads them from the disk.
  const [elsewhere, setElsewhere] = useState<ForeignClaims>(() => foreignOwners() ?? { sessions: new Set(), phoneServer: false });
  const ownedElsewhere: ReadonlySet<string> = elsewhere.sessions;
  const [workspace, setWorkspace] = useState(() => {
    const listing = loadSavedSessions(undefined, launchDirectory);
    const notices = [...listing.notices ?? []];
    let initial = createWorkspace(listing.sessions, launchDirectory);
    let resumed: SavedSession | null = null;
    if (startup?.continueSession) resumed = resolveResumeSelection(listing.sessions, { ...startup, directory: launchDirectory });
    if (startup?.resume) {
      const matches = resumeMatches(listing.sessions, startup.resume, session => ({ id: session.getId(), name: session.getName() }));
      resumed = matches.length === 1 ? matches[0] : null;
    }
    // What the window opens on is its own unless another window has it: the
    // session it resumes. One another window has is shown read-only instead.
    // A session left serving /rc is not opened: the phone reaches it through
    // the one window that serves the phone (`PHONE_SERVER`), which opens it
    // when the phone does.
    if (resumed) {
      const taken = take(resumed.getId(), notices);
      if ('loaded' in taken) initial = holding(initial, holdLoaded(taken.loaded), true);
      else if ('failed' in taken) {
        if (taken.failed === 'unreadable') initial = showingDamaged(initial, listingOf(taken.damaged), true);
      } else if (taken.owner === 'unreadable') notices.push(ownersUnreadable(resumed, 'opened'));
      else {
        const read = readView(resumed.getId(), notices);
        if (read && 'loaded' in read) initial = showing(initial, viewLoaded(read.loaded));
        else if (read) initial = showingDamaged(initial, listingOf(read.damaged), true);
      }
    }
    initialNotices.current = notices;
    const active = selectedOf(initial) ?? initial.draftSession;
    if (!selectedOf(initial) || initial.sessions.includes(active)) {
      if (startup?.model) active.changeParticipantModel(active.toSnapshot().defaultModel.name, startup.model);
      if (startup?.permissionMode) active.setPermissionMode(startup.permissionMode);
    }
    return initial;
  });
  // Every change to the workspace goes through `change`, which makes it known
  // here at once rather than at the next render: which sessions the window
  // holds decides whether a session is claimed and built, and a session asked
  // for twice in quick succession must be built once.
  const currentWorkspace = useRef(workspace);
  const change = (next: (current: Workspace) => Workspace) => {
    const updated = next(currentWorkspace.current);
    if (updated === currentWorkspace.current) return;
    currentWorkspace.current = updated;
    setWorkspace(updated);
  };
  // The session object this window holds for the id, if any.
  const heldSession = (id: string) =>
    currentWorkspace.current.sessions.find(session => session.getId() === id && !retired.current.has(session)) ?? null;
  // What an open found of one session: whose it is is known without another
  // look at every claim.
  const markOwnedElsewhere = (id: string, owned: boolean) => setElsewhere(previous => {
    if (previous.sessions.has(id) === owned) return previous;
    const sessions = new Set(previous.sessions);
    if (owned) sessions.add(id);
    else sessions.delete(id);
    return { ...previous, sessions };
  });
  // What stays up until something replaces it, and what is said once and goes:
  // the second never takes the first's place.
  const [storageNotice, setStorageNotice] = useState(initialNotices.current.join('\n'));
  // A line of its own, up for as long as it is so: where the data directory
  // will not keep claims, a window works as it did before there were owners,
  // and nothing but the revision check before each save stands between two
  // windows.
  const [claimsNotice, setClaimsNotice] = useState('');
  useEffect(() => watchClaimsKept(kept => setClaimsNotice(kept ? '' : claimsNotKeptNotice())), []);
  const [flash, setFlash] = useState('');
  const flashNotice = (text: string) => {
    setFlash(text);
    const timer = setTimeout(() => setFlash(current => current === text ? '' : current), NOTICE_MS);
    timer.unref?.();
  };
  const [resumeQuery, setResumeQuery] = useState<string | null>(() => startup?.resume != null && !onScreen(workspace) ? startup.resume : null);
  const [sidebarFocused, setSidebarFocused] = useState(false);
  // The prompt given on the command line, until the conversation first on
  // screen takes it as if it had been typed there (Chat's `initialPrompt`),
  // or it is dropped because that session cannot take it (below).
  const [startupPrompt, setStartupPrompt] = useState(startup?.prompt ?? null);
  const { sessions, saved, draftSession } = workspace;
  const selectedSession = selectedOf(workspace);
  const damaged = damagedOf(workspace);
  const activeSession = selectedSession ?? draftSession;
  // Why the session file on screen cannot be opened, where one is.
  const unreadable = damaged?.getProblem() ?? null;
  // A session on screen that this window does not hold is a view of another
  // window's, and can only be read.
  const readOnly = selectedSession !== null && !sessions.includes(selectedSession);
  const listings = useMemo(() => listed(workspace), [sessions, saved]);
  const { stdout } = useStdout();
  const { exit } = useApp();
  const [terminalHeight, setTerminalHeight] = useState(() => stdout.rows ?? 24);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const sidebarWidth = sidebarCollapsed ? COLLAPSED_SIDEBAR_WIDTH : SIDEBAR_WIDTH;
  // tracked so width-only resizes also re-render (the header rule spans the width)
  const [terminalWidth, setTerminalWidth] = useState(() => stdout.columns ?? 80);
  // mouse tracking and drag-to-copy live for the whole app, not per chat
  useTextSelection();
  // focus reporting and the notifications that depend on it, likewise
  useTerminalFocus();
  // What this window runs: the sessions it owns and the draft. Only these
  // notify, and of these the ones with /rc on are served to the phone. A
  // session another window is running has /rc on in its file, and this window
  // must not serve it too.
  const processSessions = useMemo(() => [...sessions, draftSession], [sessions, draftSession]);
  // The sessions serving /rc that no running window holds: the phone reaches
  // them through one window, the one with the phone's claim (`PHONE_SERVER`),
  // which opens one when the phone does. The same list while its sessions are
  // the same, however often another window's save changes the rest.
  const unheldForPhone = useSteadyItems(useMemo(
    () => saved.filter(item => item.isRemote() && !item.getProblem() && !ownedElsewhere.has(item.getId())), [saved, ownedElsewhere]));
  useNotifications(processSessions);
  // One watcher, handed the current list, so that opening a session does not
  // restart the `caffeinate` a working one needs.
  const awake = useRef<KeepAwake | null>(null);
  useEffect(() => {
    awake.current = keepAwake();
    return () => awake.current?.stop();
  }, []);
  // Remote control serves whichever of them have /rc on, and opens the phone
  // at the session and agent on screen here. The sessions nobody holds are
  // served too while this window has the phone's claim, which it takes while
  // there are some and no other running window has it, as the last look
  // found, and lets go of once there are none. Whatever the phone reaches
  // through this window keeps the Mac awake.
  const phoneServedElsewhere = elsewhere.phoneServer;
  useEffect(() => {
    const servesPhone = unheldForPhone.length > 0 && !phoneServedElsewhere && claimPhoneServer();
    if (!servesPhone && holdsSession(PHONE_SERVER)) releaseSession(PHONE_SERVER);
    awake.current?.watch(processSessions, servesPhone);
    return syncRemoteSessions(processSessions, setStorageNotice, {
      listed: servesPhone ? unheldForPhone : [],
      open: id => {
        const listing = currentWorkspace.current.saved.find(item => item.getId() === id);
        return listing ? open(listing, false) : Promise.resolve(heldSession(id));
      },
    });
  }, [processSessions, unheldForPhone, phoneServedElsewhere]);
  useEffect(() => {
    const focus = () => setRemoteFocus(activeSession.getId(), activeSession.getSelectedParticipant());
    focus();
    return activeSession.subscribe(focus);
  }, [activeSession]);
  // A draft with /rc on that the phone sent the first message to becomes a
  // session, as typing one into it does, without taking over the screen: it
  // stays on screen only where the draft was.
  useEffect(() => draftSession.subscribe(() => {
    if (!draftSession.isRemote() || draftSession.isEmpty()) return;
    const known = currentWorkspace.current;
    if (known.draftSession !== draftSession || known.sessions.includes(draftSession)) return;
    change(current => current.draftSession !== draftSession || current.sessions.includes(draftSession) ? current
      : { ...startSession(current, draftSession, launchDirectory), screen: current.screen ?? { session: draftSession } });
  }), [draftSession]);

  useEffect(() => {
    let mounted = true;
    const warm = () => queueMicrotask(() => {
      if (mounted) void activeSession.warmup().catch(() => { /* The first turn reports a failed startup. */ });
    });
    warm();
    const stopSession = activeSession.subscribe(warm);
    const stopSources = onProviderChange(warm);
    return () => {
      mounted = false;
      stopSession();
      stopSources();
      activeSession.releaseWarmup();
    };
  }, [activeSession]);

  useInput((input, key) => {
    if (key.ctrl && input === 'b' && key.eventType !== 'release' && !sidebarFocused) setSidebarCollapsed(collapsed => !collapsed);
  });

  useEffect(() => {
    let disposed = false;
    let activeController: AbortController | undefined;
    const checkForUpdate = () => {
      activeController?.abort();
      activeController = new AbortController();
      void checkSirusUpdate(activeController.signal)
        .then(state => {
          if (!disposed) setUpdateState(state);
        })
        .catch(() => void 0);
    };
    // `/update` publishes what its install left, so the header asks for a
    // restart at once rather than at the next hourly check.
    const stopListening = onUpdateState(setUpdateState);
    checkForUpdate();
    const timer = setInterval(checkForUpdate, 60 * 60 * 1000);
    return () => {
      disposed = true;
      stopListening();
      clearInterval(timer);
      activeController?.abort();
    };
  }, []);

  useEffect(() => {
    const updateTerminalSize = () => {
      setTerminalHeight(stdout.rows ?? 24);
      setTerminalWidth(stdout.columns ?? 80);
    };
    stdout.on("resize", updateTerminalSize);
    return () => {
      stdout.off("resize", updateTerminalSize);
    };
  }, [stdout]);

  // Disposes a session object the window no longer keeps. Another object for
  // the same id is built only once that is done (`settled`): disposal
  // unregisters the id's tool server binding and workers, and must not take
  // the new object's with them.
  const retire = (session: Session) => {
    if (retired.current.has(session)) return;
    retired.current.add(session);
    const id = session.getId();
    const done = Promise.all([retiring.current.get(id), session.dispose().catch(() => undefined)]).then(() => undefined);
    retiring.current.set(id, done);
    void done.then(() => { if (retiring.current.get(id) === done) retiring.current.delete(id); });
  };
  const settled = (id: string) => retiring.current.get(id) ?? Promise.resolve();

  // A read-only view lives as long as it is on screen.
  useEffect(() => {
    if (!readOnly || !selectedSession) return;
    const view = selectedSession;
    return () => {
      if (selectedOf(currentWorkspace.current) !== view) retire(view);
    };
  }, [selectedSession, readOnly]);

  // What the window said on losing a session, until it holds the session
  // again, read from its file: then, whenever that is, it says so instead.
  const stoppedSavingOf = useRef(new Map<string, { notice: string; readAgain: string }>());
  const heldAgain = (id: string) => {
    const said = stoppedSavingOf.current.get(id);
    if (!said) return;
    stoppedSavingOf.current.delete(id);
    setStorageNotice(current => current !== said.notice ? current : said.readAgain);
  };

  // The window has found that a session it holds is not its own any more:
  // `why` says how, to follow its name. It stops saving and running it, lets
  // go of the claim if it still has it, and from then on treats the session as
  // it does any other: listed, and opened again if it is on screen, which
  // reads its file as it is now. What the person is told is what came of that:
  // a session this window holds again after the open is saved again.
  const lose = (session: Session, why: string) => {
    if (retired.current.has(session)) return;
    const name = session.getName();
    const stoppedSaving = `${name} ${why}, so this window has stopped saving it.`;
    setStorageNotice(stoppedSaving);
    stoppedSavingOf.current.set(session.getId(), {
      notice: stoppedSaving,
      readAgain: `${name} was read again from its file, since it ${why}; what changed here after its last save was not kept.`,
    });
    releaseSession(session.getId());
    const shown = selectedOf(currentWorkspace.current) === session;
    retire(session);
    change(current => ({ ...current, sessions: current.sessions.filter(item => item !== session) }));
    if (shown) void show(session);
  };

  // Saves a session this window holds if it changed (see `SessionSaves`), and
  // says what came of it where there is something to say. That its file was
  // removed is said once, as losing it is: the session stays here, and each
  // change to it would say it again over whatever was said since.
  const persist = (session: Session, final = false) => {
    if (retired.current.has(session)) return;
    const outcome = saves.current.save(session, final);
    if (outcome === 'removed') {
      if (!toldRemoved.current.has(session)) setStorageNotice(removedElsewhere(session));
      toldRemoved.current.add(session);
    } else if (outcome === 'taken') lose(session, TAKEN_OVER);
    else if (outcome === 'changed') lose(session, 'was changed outside this window');
    else if (typeof outcome === 'object') setStorageNotice(couldNotSave(session, outcome.refused));
  };

  useEffect(() => {
    const persistableSessions = [...new Set([...sessions, draftSession])];
    const pending = new Set<Session>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const persistPending = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      const due = [...pending];
      pending.clear();
      for (const waiting of due) persist(waiting);
    };
    const persistSoon = (session: Session) => {
      pending.add(session);
      if (timer) return;
      timer = setTimeout(persistPending, PERSIST_DELAY_MS);
      timer.unref?.();
    };
    const unsubscribe = persistableSessions.map(session => session.subscribe(() => persistSoon(session)));
    for (const session of persistableSessions) persist(session);
    // Another list taking this one's place saves what was still waiting, and
    // only that: the sessions in both go on being saved as they change. The
    // window's last saves are below.
    return () => {
      for (const stop of unsubscribe) stop();
      persistPending();
    };
  }, [sessions, draftSession]);

  // A synchronous save of every session the window holds, and the draft, when
  // the process exits or the window closes, captures each one's final
  // in-memory snapshot, whatever its version says (see `SessionSaves.save`).
  // The claims go after the last save. A process that is killed before it
  // gets here leaves them behind, and another window sees a dead owner as no
  // owner.
  const persistOnExit = () => {
    const { sessions, draftSession } = currentWorkspace.current;
    for (const session of new Set([...sessions, draftSession])) persist(session, true);
  };
  useEffect(() => {
    const releaseOnExit = () => releaseAllSessions();
    process.on('exit', persistOnExit);
    process.on('exit', releaseOnExit);
    return () => {
      process.off('exit', persistOnExit);
      process.off('exit', releaseOnExit);
    };
  }, []);

  // The order of the sessions this window holds goes into `index.json` when
  // which it holds changes, and at no other time.
  const heldIds = JSON.stringify(sessions.filter(session => !session.isEmpty()).map(session => session.getId()));
  useEffect(() => {
    saveSessionMetadata(JSON.parse(heldIds) as string[], null);
  }, [heldIds]);

  // When the window closes. React runs this after the save effect above has
  // saved what was waiting, and it makes the last saves before anything is
  // retired, since a retired session is not saved.
  useEffect(() => () => {
    persistOnExit();
    const { sessions, draftSession } = currentWorkspace.current;
    const selectedSession = selectedOf(currentWorkspace.current);
    for (const session of new Set([...sessions, draftSession, ...selectedSession ? [selectedSession] : []])) retire(session);
    releaseAllSessions();
  }, []);

  // The reader's place in a session read again from its file: the agent tab,
  // and where each agent's history was scrolled to.
  const keepPlace = (from: Session, to: Session) => {
    const agent = from.getSelectedParticipant();
    if (to.getParticipants().some(participant => participant.name === agent)) to.selectParticipant(agent);
    keepView(from, to);
  };

  // A session no longer on disk leaves the list, and the screen. What reading
  // it said, as a migration that could not be done does, is kept before that.
  const dropMissing = (listing: SessionListing, notices: readonly string[]) => {
    const id = listing.getId();
    setStorageNotice([...notices, deletedElsewhere(listing.getName())].join('\n'));
    change(current => without(current, id));
  };

  // Opens a session this window does not hold, to put it on screen, or, for
  // the phone, without touching what is on screen. It is claimed and then
  // read, and is this window's from then on. Where another window has it, it
  // is not claimed, and is read live as a read-only view. A view of it on
  // screen gives way to what is read now, keeping the reader's place. Null
  // where the session could not be read: where its file is there and this
  // build could not make a session of it, why shows in its place. A session
  // asked for while it is being opened is opened once: the second asking gets
  // the first open.
  function open(listing: SessionListing, show = true): Promise<Session | null> {
    const id = listing.getId();
    const underWay = opening.current.get(id);
    if (underWay) return underWay;
    const opened = openNow(listing, show).finally(() => opening.current.delete(id));
    opening.current.set(id, opened);
    return opened;
  }

  async function openNow(listing: SessionListing, show: boolean): Promise<Session | null> {
    const id = listing.getId();
    const notices: string[] = [];
    const taken = take(id, notices);
    const owner = 'owner' in taken ? taken.owner : null;
    if (owner === 'unreadable') {
      flashNotice(ownersUnreadable(listing, 'opened'));
      return null;
    }
    // The phone asked for one it was told nobody had: it is another window's
    // to serve, and nothing of it is read or built here.
    if (owner && !show) {
      markOwnedElsewhere(id, true);
      return null;
    }
    const read: SessionFileRead = 'owner' in taken ? readView(id, notices)
      : 'loaded' in taken ? { loaded: taken.loaded }
      : taken.failed === 'unreadable' ? { damaged: taken.damaged } : null;
    if (!read) {
      dropMissing(listing, notices);
      return null;
    }
    if (notices.length) setStorageNotice(notices.join('\n'));
    markOwnedElsewhere(id, owner !== null);
    if ('damaged' in read) {
      change(current => showingDamaged(current, listingOf(read.damaged), show));
      return null;
    }
    const before = onScreen(currentWorkspace.current);
    const selected = selectedOf(currentWorkspace.current);
    const replaced = before === selected && selected?.getId() === id ? selected : null;
    if (replaced) retire(replaced);
    await settled(id);
    const session = owner ? viewLoaded(read.loaded, replaced) : holdLoaded(read.loaded);
    if (replaced) keepPlace(replaced, session);
    // Another session chosen in the meantime stays on screen.
    const wanted = show && onScreen(currentWorkspace.current) === before;
    if (owner) {
      if (!wanted) {
        retire(session);
        return null;
      }
      change(current => showing(current, session));
    } else {
      change(current => holding(current, session, wanted));
      heldAgain(id);
    }
    return session;
  }

  // The view on screen follows its owner's saves, from what the refresh read
  // of the file, and claims nothing: the look that read it found the owner
  // running, and the next look takes the session over once it has gone. Only
  // the messages the owner changed are drawn again (`keepingUnchanged`).
  async function follow(view: Session, loaded: LoadedSnapshot) {
    retire(view);
    await settled(view.getId());
    const next = viewLoaded(loaded, view);
    keepPlace(view, next);
    if (selectedOf(currentWorkspace.current) !== view) {
      retire(next);
      return;
    }
    change(current => showing(current, next));
  }

  // Puts a session on screen, or why it cannot be opened, and says whether
  // either is there.
  async function show(listing: SessionListing): Promise<boolean> {
    const held = heldSession(listing.getId());
    if (held) {
      change(current => showing(current, held));
      return true;
    }
    await open(listing);
    return onScreen(currentWorkspace.current)?.getId() === listing.getId();
  }

  // Another window may add, change, rename or delete a session, or take one,
  // let go of it or die. The look at the directory reads no session: only a
  // listed file whose revision changed is read again. A view on screen follows
  // its file, and is taken over once its owner is gone. Whether owners are
  // still running is asked without holding up the window (`ps` can hang).
  useEffect(() => {
    let refreshing = false;
    let disposed = false;
    const timer = setInterval(async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const claims = await foreignOwnersInBackground();
        const revisions = loadSessionRevisions();
        if (disposed) return;
        // A look that failed says nothing of what other windows did: nothing
        // is dropped, taken or marked on it.
        if (!claims || !revisions) {
          setStorageNotice('Could not refresh sessions: the data directory could not be read.');
          return;
        }
        const owners = claims.sessions;
        // The draft takes up what another window saved for new sessions.
        currentWorkspace.current.draftSession.followSessionDefaults();
        const notices: string[] = [];
        const previous = currentWorkspace.current;
        const held = new Set(previous.sessions.map(session => session.getId()));
        // A view on screen whose owner is running and has saved since it was
        // built: its file is read once, live, for the list and the view both.
        const view = selectedOf(previous);
        const viewed = view && !held.has(view.getId()) && !retired.current.has(view) && owners.has(view.getId())
          && revisions.get(view.getId()) !== UNREADABLE
          && views.current.get(view)?.revision !== revisions.get(view.getId()) ? view.getId() : null;
        let viewRead: SessionFileRead = null;
        // One this window holds that another window has since claimed, which
        // it did because it judged this one gone. The look only says where to
        // ask: its claims were read before `ps` ran, and this window may have
        // claimed the session since. So the session is claimed again, as a
        // save does, and lost only where that finds another window has it now.
        for (const session of previous.sessions) {
          if (!owners.has(session.getId())) continue;
          const owner = claimSession(session.getId());
          if (owner && owner !== 'unreadable') lose(session, TAKEN_OVER);
        }
        // The list keeps its order: a file that changed is read again in its
        // place, and a new one goes at the end. One that cannot be opened is
        // listed as such, and read again, like any other, once it changes.
        const listing: SavedSession[] = [];
        // A file that could not be looked at is listed as it was, if it was.
        const reread = (id: string, old?: SavedSession) => {
          if (held.has(id) || opening.current.has(id)) return;
          if (id === viewed) viewRead = readView(id, notices);
          const revision = revisions.get(id);
          const item = id === viewed ? savedSessionOf(viewRead)
            : old?.revision === revision || revision === UNREADABLE ? old
            : loadSavedSession(id, undefined, launchDirectory, notices);
          if (item) listing.push(item);
        };
        for (const old of previous.saved) if (revisions.has(old.getId())) reread(old.getId(), old);
        const known = new Set(previous.saved.map(item => item.getId()));
        for (const id of revisions.keys()) if (!known.has(id)) reread(id);
        if (notices.length) setStorageNotice(notices.join('\n'));
        // One this window holds whose file was removed outside it, as its own
        // save found, goes once it is off screen and nothing runs in it.
        const removed = previous.sessions.filter(session => saves.current.knows(session.getId())
          && !revisions.has(session.getId()) && session !== selectedOf(previous) && !session.isActive());
        for (const session of removed) {
          retire(session);
          forgetSession(session.getId());
        }
        if (disposed) return;
        // Each list is kept as it was where nothing in it changed: what
        // watches the sessions this window holds (their saves, keeping the
        // Mac awake, the phone) is not set up again for another window's save.
        change(current => {
          const holds = new Set(current.sessions.map(session => session.getId()));
          const nextSaved = listing.filter(item => !holds.has(item.getId()));
          const nextSessions = current.sessions.filter(session => !removed.includes(session));
          const savedSame = sameItems(current.saved, nextSaved);
          const sessionsSame = sameItems(current.sessions, nextSessions);
          return savedSame && sessionsSame ? current : {
            ...current, sessions: sessionsSame ? current.sessions : nextSessions, saved: savedSame ? current.saved : nextSaved,
          };
        });
        // The marks are the look's, but for the sessions this window holds now,
        // which it knows as of now and the look knew as of before `ps` ran.
        const holdsNow = new Set(currentWorkspace.current.sessions.map(session => session.getId()));
        const marked = new Set([...owners].filter(id => !holdsNow.has(id)));
        setElsewhere(before => sameIds(before.sessions, marked) && before.phoneServer === claims.phoneServer ? before
          : { sessions: sameIds(before.sessions, marked) ? before.sessions : marked, phoneServer: claims.phoneServer });
        // What is on screen and not held here: a view, or a file that could
        // not be opened. Either one whose file has gone gives way to the draft.
        const screen = currentWorkspace.current.screen;
        const shownId = screenId(currentWorkspace.current);
        if (screen && shownId && !held.has(shownId) && !('session' in screen && retired.current.has(screen.session))) {
          if (!revisions.has(shownId)) {
            // Its listing went with the file, in the change above.
            const name = 'session' in screen ? screen.session.getName() : previous.saved.find(item => item.getId() === shownId)?.getName();
            change(current => current.screen === screen ? showing(current, null) : current);
            if (name) flashNotice(deletedElsewhere(name));
          } else if ('damagedId' in screen) {
            // Opened once it can be; until then its listing says what the file says now.
            const now = damagedOf(currentWorkspace.current);
            if (now && !now.getProblem()) await show(now);
          } else if (!owners.has(shownId)) await show(screen.session);
          else if (screen.session === view) {
            // Set by `reread`, which the compiler does not follow into.
            const read = viewRead as SessionFileRead;
            if (read && 'loaded' in read) await follow(view, read.loaded);
            else if (read) change(current => current.screen === screen ? showingDamaged(current, listingOf(read.damaged), true) : current);
          }
        }
      } catch (error) {
        if (!disposed) setStorageNotice(`Could not refresh sessions: ${errorMessage(error)}`);
      } finally {
        refreshing = false;
      }
    }, REFRESH_MS);
    return () => { disposed = true; clearInterval(timer); };
  }, [launchDirectory]);

  // The startup prompt is for the session the window opens on. One that
  // cannot take it, held by another window or unreadable, drops it and says
  // so, rather than leaving it to go to whichever session is opened next.
  useEffect(() => {
    if (!startupPrompt || resumeQuery !== null) return;
    const refused = readOnly ? openElsewhere(activeSession.getName())
      : damaged && unreadable ? `${damaged.getName()} can't be opened`
      : null;
    if (!refused) return;
    setStartupPrompt(null);
    flashNotice(`${refused}, so the prompt was not sent.`);
  }, [startupPrompt, resumeQuery, readOnly, unreadable]);

  async function selectSession(listing: SessionListing) {
    if (await show(listing)) setResumeQuery(null);
  }

  function focusDraftSession() {
    change(current => showing(current, null));
  }

  function shows(session: Session): boolean {
    const workspace = currentWorkspace.current;
    return (workspace.screen ? selectedOf(workspace) : workspace.draftSession) === session;
  }

  // What only this window can do for a command typed in `from`, all of it made
  // here. A command can run a while after it was typed, once what it waits for
  // is free (`CommandSpec.waitsFor`), by when the user may have gone to
  // another session, and it never takes them from where they went: a new
  // session, the search and quitting are done only while `from` is still on
  // screen, and the command says why where it is not; a fork is kept all the
  // same, in the sidebar, and goes on screen only if `from` is. Deleting
  // takes the user nowhere: it is the session the command was typed in that
  // goes.
  function windowFor(from: Session): WindowCapabilities {
    const whileShown = <A extends unknown[]>(otherwise: string, act: (...args: A) => void) => (...args: A) => {
      if (!shows(from)) throw new Error(`This session was no longer on screen by the time this could run, so ${otherwise}; you can run it again.`);
      act(...args);
    };
    return {
      newSession: whileShown('nothing was opened', () => {
        const fresh = from.successor(nextSessionName(listed(currentWorkspace.current)));
        change(current => ({ ...showing(current, null), draftSession: fresh }));
      }),
      resumeSession: whileShown('nothing was opened', (query: string = '') => setResumeQuery(query)),
      // The command is not left in the input it was typed into.
      exit: whileShown('Sirus did not quit', () => {
        from.setInputContent('');
        exit();
      }),
      openSession: snapshot => {
        const show = shows(from);
        change(current => holding(current, Session.fromSnapshot(snapshot), show));
      },
      deleteSession: () => { void deleteSession(from); },
    };
  }

  // A session begun here, from the draft or as a fork, has no file that
  // another window could open, and is claimed by its first save (`persist`):
  // one that never has anything to save leaves no claim behind.
  function activateSession(session: Session) {
    change(current => startSession(current, session, launchDirectory));
  }

  // What another window owns is that window's to change: say whose it is and
  // leave it alone.
  function refuseElsewhere(session: SessionListing, action: string) {
    flashNotice(`${openElsewhere(session.getName())}, so it cannot be ${action} here.`);
  }

  // A claim that did not make the session this window's: another window has
  // it, or which one does could not be read.
  function refuseTaken(session: SessionListing, owner: SessionOwner | UnknownOwner, action: string) {
    if (owner === 'unreadable') flashNotice(ownersUnreadable(session, action));
    else refuseElsewhere(session, action);
  }

  // Waits out any open of the session under way. What is done to a session
  // being opened goes by whose the open finds it to be, and would otherwise be
  // undone by the open when it finishes.
  async function openSettled(id: string) {
    for (let underWay = opening.current.get(id); underWay; underWay = opening.current.get(id)) await underWay;
  }

  // Renaming a session does not open it. One this window holds is renamed in
  // place. One nobody has is claimed for as long as it takes to read it,
  // rename it and save it, and let go of again, so that it is nobody's after
  // as it was before, and nothing of it is left here to change or run. One
  // being opened is renamed once the open has decided whose it is.
  async function renameSession(listing: SessionListing, name: string) {
    const id = listing.getId();
    await openSettled(id);
    const held = heldSession(id);
    if (held) {
      held.setName(name);
      return;
    }
    const notices: string[] = [];
    const taken = take(id, notices);
    if (notices.length) setStorageNotice(notices.join('\n'));
    if ('owner' in taken) {
      refuseTaken(listing, taken.owner, 'renamed');
      return;
    }
    if ('failed' in taken) {
      if (taken.failed === 'gone') {
        dropMissing(listing, notices);
        return;
      }
      // A file this build cannot read is listed as such, and left as it is.
      const listed = listingOf(taken.damaged);
      change(current => showingDamaged(current, listed, false));
      flashNotice(`Could not rename ${listing.getName()}. ${taken.damaged.reason}`);
      return;
    }
    const renamed = renamedSnapshot(taken.loaded.snapshot, name);
    const saved = saveSessionSnapshot(renamed);
    releaseSession(id);
    if (!('revision' in saved)) {
      setStorageNotice(`Could not rename ${listing.getName()}: ${describeRefusal(saved.refused)}.`);
      return;
    }
    const item = new SavedSession(renamed, saved.revision);
    change(current => ({ ...current, saved: current.saved.map(saved => saved.getId() === id ? item : saved) }));
  }

  // One being opened is deleted once the open has decided whose it is, as a
  // rename is.
  async function deleteSession(listing: SessionListing) {
    const id = listing.getId();
    await openSettled(id);
    const { draftSession } = currentWorkspace.current;
    const session = heldSession(id) ?? (draftSession.getId() === id ? draftSession : null);
    // A turn or a worker running stops it; a command does not, /delete being
    // one, and deleting the session ends any other.
    if (session && (session.getStatus() === 'working' || session.hasWorkingWorkers())) {
      setStorageNotice('Stop this session and its workers before deleting it.');
      return;
    }
    // Claiming is what makes the delete this window's: an owner that appears
    // between a look and the delete could otherwise lose its session.
    const owner = session ? null : claimSession(id);
    if (owner) {
      refuseTaken(listing, owner, 'deleted');
      return;
    }
    if (!deleteSessionSnapshot(id)) {
      if (!session) releaseSession(id);
      setStorageNotice(`Could not delete ${listing.getName()}.`);
      return;
    }
    if (session) {
      retire(session);
    }
    change(current => ({
      ...without(current, id),
      draftSession: current.draftSession.getId() === id ? createDraft(listed(current), launchDirectory) : current.draftSession,
    }));
  }

	return (
    // Always a full-screen frame: the sidebar spans the terminal and messages
    // render inside the chat column (bottom-anchored, clipped at the top), so
    // nothing ever lands in scrollback outside the viewport.
    <Box flexDirection="row" width={terminalWidth} height={Math.max(terminalHeight, 14)}>
      <Sidebar isActive={resumeQuery === null} sessions={listings} directory={launchDirectory} onFocusChange={focused => {
        setSidebarFocused(focused);
        if (focused) setSidebarCollapsed(false);
      }} currSession={onScreen(workspace)} selectSession={selectSession} focusDraftSession={focusDraftSession} deleteSession={deleteSession} renameSession={renameSession} collapsed={sidebarCollapsed} updateState={updateState} ownedElsewhere={ownedElsewhere} onRefuse={refuseElsewhere} />
      <Box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}>
      {claimsNotice && <Text color="yellow">{claimsNotice}</Text>}
      {storageNotice && <Text color="yellow">{storageNotice}</Text>}
      {flash && <Text color="yellow">{flash}</Text>}
      {resumeQuery !== null && <ResumePicker sessions={listings} directory={launchDirectory} initialQuery={resumeQuery} onSelect={selectSession} onClose={() => setResumeQuery(null)} ownedElsewhere={ownedElsewhere} />}
      {sidebarFocused && <Box padding={3}><Text>Manage sessions in the sidebar. Esc returns to the conversation.</Text></Box>}
      <Box display={resumeQuery !== null || sidebarFocused ? 'none' : 'flex'} flexGrow={1} minHeight={0}>
      {damaged && unreadable ? <UnreadableSession
        active={resumeQuery === null && !sidebarFocused}
        name={damaged.getName()}
        problem={unreadable}
      /> : <Chat
        active={resumeQuery === null && !sidebarFocused}
        key={activeSession.getId()}
        currSession={activeSession}
        windowCapabilities={windowFor(activeSession)}
        sidebarWidth={sidebarWidth}
        onStartSession={selectedSession === null ? activateSession : undefined}
        readOnly={readOnly}
        initialPrompt={resumeQuery === null && !readOnly ? startupPrompt ?? undefined : undefined}
        onInitialPromptTaken={() => setStartupPrompt(null)}
      />}
      </Box>
      </Box>
    </Box>
	);
}
