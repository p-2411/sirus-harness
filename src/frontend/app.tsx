import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, useStdout } from "ink";
import Chat, { keepView } from "./chat/Chat";
import Sidebar, { COLLAPSED_SIDEBAR_WIDTH, SIDEBAR_WIDTH, type SessionListing } from "./Sidebar";
import { Session, renamedSnapshot, startingModel } from "../agent_runtime/session";
import {
  loadSavedSession,
  loadSavedSessions,
  loadSessionSnapshotWithRevision,
  loadSessionRevision,
  loadSessionRevisions,
  takeSession,
  saveSessionSnapshot,
  describeRefusal,
  type SaveRefusal,
  saveSessionMetadata,
  deleteSessionSnapshot,
  SavedSession,
  type LoadedSnapshot,
} from "../persistence/sessions";
import { SessionRevisions } from "../persistence/sessionRevisions";
import {
  claimSession, claimsNotKeptNotice, foreignOwners, foreignOwnersInBackground, forgetSession, releaseAllSessions, releaseSession,
  watchClaimsKept, type SessionOwner,
  type UnknownOwner,
} from "../persistence/sessionOwners";
import { loadSessionDefaults, openSettings } from "../persistence/settings";
import { errorMessage } from "../abort";
import { useTextSelection } from "./interaction/useTextSelection";
import { useTerminalFocus } from "./interaction/useTerminalFocus";
import { useNotifications } from "./useNotifications";
import ResumePicker from './ResumePicker';
import type { CliOptions } from '../cli';
import type { SessionSnapshot } from '../agent_runtime/session';
import { checkSirusUpdate } from '../updater';
import { onProviderChange } from '../agent_runtime/providers/sources';
import { keepAwake, type KeepAwake } from '../keepAwake';
import { setRemoteFocus, syncRemoteSessions } from '../remote';

export function nextSessionName(sessions: readonly SessionListing[]): string {
  let sessionCount = sessions.length + 1;
  while (sessions.some(session => session.getName() === `Session ${sessionCount}`)) sessionCount++;
  return `Session ${sessionCount}`;
}

// A window works on the sessions it owns and lists the rest (see "Session
// ownership" in docs/ARCHITECTURE.md). It holds a whole `Session` only for a
// session it has claimed, and keeps it until it exits; every other saved
// session is only what its file says of it, and the one on screen among those
// is a read-only view built from its file, which is never saved.
export function createWorkspace(
  saved: readonly SavedSession[],
  launchDirectory: string,
  preferredSirusModel: string | null = openSettings().get('sirusModel'),
) {
  return {
    // The sessions this window owns: it runs, saves and deletes these.
    sessions: [] as Session[],
    // Every other saved session, as its file lists it.
    saved: [...saved],
    // The session on screen: one of `sessions`, or a read-only view of a
    // session another window owns. Null shows the draft.
    selectedSession: null as Session | null,
    draftSession: createDraft(saved, launchDirectory, preferredSirusModel),
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;

function listed(workspace: Workspace): SessionListing[] {
  return [...workspace.sessions, ...workspace.saved];
}

function createDraft(
  sessions: readonly SessionListing[],
  directory: string,
  preference: string | null = openSettings().get('sirusModel'),
): Session {
  const { permissionMode, thinkingLevel } = loadSessionDefaults();
  return new Session({
    name: nextSessionName(sessions), directory, ...startingModel(preference), autoNamePending: true,
    ...(permissionMode ? { permissionMode } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
  });
}

// The workspace with `session` among the ones this window holds, in place of
// its listing and of any view of it on screen, and on screen if `show` says so.
function holding(workspace: Workspace, session: Session, show: boolean): Workspace {
  const id = session.getId();
  return {
    ...workspace,
    sessions: [...workspace.sessions.filter(item => item.getId() !== id), session],
    saved: workspace.saved.filter(item => item.getId() !== id),
    selectedSession: show || workspace.selectedSession?.getId() === id ? session : workspace.selectedSession,
  };
}

export function startSession(
  workspace: Workspace,
  session: Session,
  launchDirectory: string,
): Workspace {
  if (workspace.sessions.includes(session)) {
    return { ...workspace, selectedSession: session };
  }
  const next = holding(workspace, session, true);
  return { ...next, draftSession: createDraft(listed(next), launchDirectory) };
}

// A streaming session notifies up to twenty times a second, and a save writes
// the session whole and synchronously on the thread that reads input, so a
// session's changes are gathered into one save at most this long after the
// first.
const PERSIST_DELAY_MS = 500;

// How often the window looks at the data directory for what other windows
// changed, and for a session on screen whose owner has gone.
export const REFRESH_MS = 1500;

// How long a message about something the window refused stays up.
const NOTICE_MS = 5000;

// What the window says when it could not read which window has a session, so
// did not do what was asked: it neither takes the session nor takes it to be
// free on a look that failed.
function ownersUnreadable(session: SessionListing, action: string): string {
  return `Sirus could not read which window has ${session.getName()} open, so it was not ${action}.`;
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
  // What this window last saved or read of the file of each session it holds.
  // Whether anything else wrote one is answered by this alone.
  const diskRevisions = useRef(new SessionRevisions());
  const savedVersions = useRef(new WeakMap<Session, number>());
  const savedSnapshots = useRef(new WeakMap<Session, string>());
  // What each read-only view was built from, and the revision of its file then.
  const views = useRef(new WeakMap<Session, LoadedSnapshot>());
  // Sessions this window no longer saves: deleted, or found to be another's.
  const stopped = useRef(new WeakSet<Session>());
  // Session objects the window has disposed of, and the disposal still under
  // way for each id (see `retire`).
  const retired = useRef(new WeakSet<Session>());
  const retiring = useRef(new Map<string, Promise<void>>());
  // Sessions being claimed and read, not yet in the workspace, and the open
  // under way for each.
  const opening = useRef(new Map<string, Promise<Session | null>>());
  // The revision of each file the refresh read and could not list, which it
  // reads again only once that moves: it has said why once already.
  const unlisted = useRef(new Map<string, string>());
  const initialNotices = useRef<string[]>([]);
  const markSaved = (session: Session) => {
    savedVersions.current.set(session, session.getVersion());
    savedSnapshots.current.set(session, JSON.stringify(session.toSnapshot()));
  };

  // A session to hold, built from its file as read after it was claimed.
  const holdLoaded = (loaded: LoadedSnapshot): Session => {
    const session = Session.fromSnapshot(loaded.snapshot);
    markSaved(session);
    diskRevisions.current.record(loaded.snapshot.id, loaded.revision);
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
  const readView = (id: string, notices: string[]) =>
    loadSessionSnapshotWithRevision(id, undefined, launchDirectory, notices, 'view');

  const take = (id: string, notices: string[]) => takeSession(id, undefined, launchDirectory, notices);

  // The sessions another window that is still running owns, for the sidebar's
  // mark; the refresh reads them from the disk.
  const [ownedElsewhere, setOwnedElsewhere] = useState<ReadonlySet<string>>(() => foreignOwners() ?? new Set());
  const [workspace, setWorkspace] = useState(() => {
    const listing = loadSavedSessions(undefined, launchDirectory);
    const notices = [...listing.notices ?? []];
    let initial = createWorkspace(listing.sessions, launchDirectory);
    const eligible = listing.sessions.filter(session => session.getDirectory() === launchDirectory);
    let resumed: SavedSession | null = null;
    if (startup?.continueSession) resumed = eligible.sort((a, b) => b.getLastActivity() - a.getLastActivity())[0] ?? null;
    if (startup?.resume) {
      const query = startup.resume.toLocaleLowerCase();
      const exact = listing.sessions.find(session => session.getId().toLocaleLowerCase() === query);
      const names = listing.sessions.filter(session => session.getName().toLocaleLowerCase() === query);
      const matches = listing.sessions.filter(session => session.getId().toLocaleLowerCase().includes(query) || session.getName().toLocaleLowerCase().includes(query));
      resumed = exact ?? (names.length === 1 ? names[0] : matches.length === 1 ? matches[0] : null);
    }
    // What the window opens on is its own unless another window has it: the
    // session it resumes, and the ones an earlier run left serving /rc. The
    // resumed one another window has is shown read-only instead.
    for (const saved of listing.sessions) {
      if (saved !== resumed && !saved.isRemote()) continue;
      const taken = take(saved.getId(), notices);
      if ('loaded' in taken) initial = holding(initial, holdLoaded(taken.loaded), saved === resumed);
      else if (!('owner' in taken)) continue;
      else if (taken.owner === 'unreadable') notices.push(ownersUnreadable(saved, 'opened'));
      else if (saved === resumed) {
        const loaded = readView(saved.getId(), notices);
        if (loaded) initial = { ...initial, selectedSession: viewLoaded(loaded) };
      }
    }
    initialNotices.current = notices;
    const active = initial.selectedSession ?? initial.draftSession;
    if (!initial.selectedSession || initial.sessions.includes(active)) {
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
  const markOwnedElsewhere = (id: string, owned: boolean) => setOwnedElsewhere(previous => {
    if (previous.has(id) === owned) return previous;
    const next = new Set(previous);
    if (owned) next.add(id);
    else next.delete(id);
    return next;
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
  const [resumeQuery, setResumeQuery] = useState<string | null>(() => startup?.resume != null && !workspace.selectedSession ? startup.resume : null);
  const [sidebarFocused, setSidebarFocused] = useState(false);
  const promptStarted = useRef(false);
  const { sessions, saved, selectedSession, draftSession } = workspace;
  const activeSession = selectedSession ?? draftSession;
  // A session on screen that this window does not hold is a view of another
  // window's, and can only be read.
  const readOnly = selectedSession !== null && !sessions.includes(selectedSession);
  const listings = useMemo(() => [...sessions, ...saved], [sessions, saved]);
  const { stdout } = useStdout();
  const [terminalHeight, setTerminalHeight] = useState(() => stdout.rows ?? 24);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const sidebarWidth = sidebarCollapsed ? COLLAPSED_SIDEBAR_WIDTH : SIDEBAR_WIDTH;
  // tracked so width-only resizes also re-render (the header rule spans the width)
  const [terminalWidth, setTerminalWidth] = useState(() => stdout.columns ?? 80);
  // mouse tracking and drag-to-copy live for the whole app, not per chat
  useTextSelection();
  // focus reporting and the notifications that depend on it, likewise
  useTerminalFocus();
  // What this window runs: the sessions it owns and the draft. Only these
  // notify, keep the Mac awake or reach the phone. A session another window
  // is running has /rc on in its file, and this window must not serve it too.
  const processSessions = useMemo(() => [...sessions, draftSession], [sessions, draftSession]);
  useNotifications(processSessions);
  // One watcher, handed the current list, so that opening a session does not
  // restart the `caffeinate` a working one needs.
  const awake = useRef<KeepAwake | null>(null);
  useEffect(() => {
    awake.current = keepAwake();
    return () => awake.current?.stop();
  }, []);
  useEffect(() => awake.current?.watch(processSessions), [processSessions]);
  // Remote control serves whichever of them have /rc on, and opens the
  // phone at the session and agent on screen here.
  useEffect(() => syncRemoteSessions(processSessions, setStorageNotice), [processSessions]);
  useEffect(() => {
    const focus = () => setRemoteFocus(activeSession.getId(), activeSession.getSelectedParticipant());
    focus();
    return activeSession.subscribe(focus);
  }, [activeSession]);
  // A draft with /rc on that the phone sent the first message to becomes a
  // session, as typing one into it does, without taking over the screen.
  useEffect(() => draftSession.subscribe(() => {
    if (!draftSession.isRemote() || draftSession.isEmpty()) return;
    const known = currentWorkspace.current;
    if (known.draftSession !== draftSession || known.sessions.includes(draftSession)) return;
    change(current => current.draftSession !== draftSession || current.sessions.includes(draftSession) ? current
      : { ...startSession(current, draftSession, launchDirectory), selectedSession: current.selectedSession ?? draftSession });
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
        .then(result => {
          if (!disposed) setUpdateAvailable(result.updateAvailable);
        })
        .catch(() => void 0);
    };
    checkForUpdate();
    const timer = setInterval(checkForUpdate, 60 * 60 * 1000);
    return () => {
      disposed = true;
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
      if (currentWorkspace.current.selectedSession !== view) retire(view);
    };
  }, [selectedSession, readOnly]);

  // The window has found that a session it holds is not its own any more:
  // `why` says how, to follow its name. It stops saving and running it, lets
  // go of the claim if it still has it, and from then on treats the session as
  // it does any other: listed, and opened again if it is on screen, which
  // reads its file as it is now. What the person is told is what came of that:
  // a session this window holds again after the open is saved again.
  const lose = (session: Session, why: string) => {
    if (stopped.current.has(session)) return;
    stopped.current.add(session);
    const name = session.getName();
    const stoppedSaving = `${name} ${why}, so this window has stopped saving it.`;
    setStorageNotice(stoppedSaving);
    releaseSession(session.getId());
    const shown = currentWorkspace.current.selectedSession === session;
    retire(session);
    change(current => ({ ...current, sessions: current.sessions.filter(item => item !== session) }));
    if (!shown) return;
    void show(session).then(() => {
      if (!heldSession(session.getId())) return;
      setStorageNotice(current => current !== stoppedSaving ? current
        : `${name} was read again from its file, since it ${why}; what changed here after its last save was not kept.`);
    });
  };

  // Saves a session this window holds if it changed since it was last saved,
  // and says whether its file now matches it. Only the owner writes, and it
  // makes sure it still is before each save: it claims the session again,
  // which is how a window finds out that another has taken it (see
  // `claimSession`) and how a session begun here is claimed in the first
  // place, once it has something to save. The file must be at the revision the
  // window read or last saved, so that nothing written outside it is replaced.
  const persist = (session: Session, checkFinal = false): boolean => {
    const id = session.getId();
    if (stopped.current.has(session) || session.isEmpty()) return true;
    if (!checkFinal && savedVersions.current.get(session) === session.getVersion()) return true;
    const snapshot = session.toSnapshot();
    const serialized = JSON.stringify(snapshot);
    // A stream mutates its entry before the throttled change notification.
    // Check the actual final contents without rewriting unchanged sessions.
    if (savedSnapshots.current.get(session) === serialized) {
      savedVersions.current.set(session, session.getVersion());
      return true;
    }
    // The disk says whether the file is gone, every time: a look that could
    // not tell must not leave the session unsaved for good.
    if (diskRevisions.current.knows(id) && loadSessionRevision(id) === null) {
      setStorageNotice(removedElsewhere(session));
      return true;
    }
    const owner = claimSession(id);
    // Whether the window still owns it cannot be told, so the save waits for
    // the session's next change.
    if (owner === 'unreadable') {
      setStorageNotice(couldNotSave(session, 'owners unreadable'));
      return false;
    }
    if (owner !== null) {
      lose(session, 'was taken over by another Sirus window');
      return false;
    }
    const onDisk = loadSessionRevision(id);
    if (onDisk !== null && diskRevisions.current.changedElsewhere(id, onDisk)) {
      lose(session, 'was changed outside this window');
      return false;
    }
    const saved = saveSessionSnapshot(snapshot);
    if ('revision' in saved) {
      savedVersions.current.set(session, session.getVersion());
      savedSnapshots.current.set(session, serialized);
      diskRevisions.current.record(id, saved.revision);
      return true;
    }
    // What lasts is dealt with as the checks above deal with it; what may
    // pass is said, and the save is made again at the session's next change.
    if (saved.refused === 'owned elsewhere') lose(session, 'was taken over by another Sirus window');
    else setStorageNotice(saved.refused === 'deleted' ? removedElsewhere(session) : couldNotSave(session, saved.refused));
    return false;
  };

  useEffect(() => {
    const persistableSessions = [...new Set([...sessions, draftSession])];
    const pending = new Set<Session>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const persistSoon = (session: Session) => {
      pending.add(session);
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const due = [...pending];
        pending.clear();
        for (const waiting of due) persist(waiting);
      }, PERSIST_DELAY_MS);
      timer.unref?.();
    };
    // A synchronous save on exit, or when this effect is replaced, captures
    // each session's final in-memory snapshot, with whatever was still
    // waiting on the timer.
    const persistOnExit = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      pending.clear();
      for (const session of persistableSessions) persist(session, true);
    };
    // The claims go after the last save. A process that is killed before it
    // gets here leaves them behind, and another window sees a dead owner as
    // no owner.
    const releaseOnExit = () => releaseAllSessions();
    const unsubscribe = persistableSessions.map(session => session.subscribe(() => persistSoon(session)));
    process.on('exit', persistOnExit);
    process.on('exit', releaseOnExit);
    for (const session of persistableSessions) persist(session);
    return () => {
      for (const stop of unsubscribe) stop();
      process.off('exit', persistOnExit);
      process.off('exit', releaseOnExit);
      persistOnExit();
    };
  }, [sessions, draftSession]);

  // The order of the sessions this window holds goes into `index.json` when
  // which it holds changes, and at no other time.
  const heldIds = JSON.stringify(sessions.filter(session => !session.isEmpty()).map(session => session.getId()));
  useEffect(() => {
    saveSessionMetadata(JSON.parse(heldIds) as string[], null);
  }, [heldIds]);

  useEffect(() => () => {
    const { sessions, draftSession, selectedSession } = currentWorkspace.current;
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

  // A session no longer on disk leaves the list, and the screen.
  const dropMissing = (listing: SessionListing) => {
    const id = listing.getId();
    setStorageNotice(`${listing.getName()} is no longer available on disk.`);
    change(current => ({
      ...current, saved: current.saved.filter(item => item.getId() !== id),
      selectedSession: current.selectedSession?.getId() === id ? null : current.selectedSession,
    }));
  };

  // Opens a session this window does not hold, to put it on screen. It is
  // claimed and then read, and is this window's from then on. Where another
  // window has it, it is not claimed, and is read live as a read-only view. A
  // view of it on screen gives way to what is read now, keeping the reader's
  // place. Null where the session could not be read. A session asked for while
  // it is being opened is opened once: the second asking gets the first open.
  function open(listing: SessionListing): Promise<Session | null> {
    const id = listing.getId();
    const underWay = opening.current.get(id);
    if (underWay) return underWay;
    const opened = openNow(listing).finally(() => opening.current.delete(id));
    opening.current.set(id, opened);
    return opened;
  }

  async function openNow(listing: SessionListing): Promise<Session | null> {
    const id = listing.getId();
    const notices: string[] = [];
    const taken = take(id, notices);
    const owner = 'owner' in taken ? taken.owner : null;
    if (owner === 'unreadable') {
      flashNotice(ownersUnreadable(listing, 'opened'));
      return null;
    }
    const loaded = owner ? readView(id, notices) : 'loaded' in taken ? taken.loaded : null;
    if (notices.length) setStorageNotice(notices.join('\n'));
    if (!loaded) {
      // A file that is there and could not be read stays listed, as its
      // notice says.
      if (!('failed' in taken && taken.failed === 'unreadable')) dropMissing(listing);
      return null;
    }
    const before = currentWorkspace.current.selectedSession;
    const replaced = before?.getId() === id ? before : null;
    if (replaced) retire(replaced);
    await settled(id);
    const session = owner ? viewLoaded(loaded, replaced) : holdLoaded(loaded);
    if (replaced) keepPlace(replaced, session);
    markOwnedElsewhere(id, owner !== null);
    // Another session chosen in the meantime stays on screen.
    const wanted = currentWorkspace.current.selectedSession === before;
    if (owner) {
      if (!wanted) {
        retire(session);
        return null;
      }
      change(current => ({ ...current, selectedSession: session }));
    } else change(current => holding(current, session, wanted));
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
    if (currentWorkspace.current.selectedSession !== view) {
      retire(next);
      return;
    }
    change(current => ({ ...current, selectedSession: next }));
  }

  // Puts a session on screen, and says whether it is there.
  async function show(listing: SessionListing): Promise<boolean> {
    const held = heldSession(listing.getId());
    if (held) {
      change(current => ({ ...current, selectedSession: held }));
      return true;
    }
    const opened = await open(listing);
    return opened !== null && currentWorkspace.current.selectedSession === opened;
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
        const owners = await foreignOwnersInBackground();
        const revisions = loadSessionRevisions();
        if (disposed) return;
        // A look that failed says nothing of what other windows did: nothing
        // is dropped, taken or marked on it.
        if (!owners || !revisions) {
          setStorageNotice('Could not refresh sessions: the data directory could not be read.');
          return;
        }
        const notices: string[] = [];
        const previous = currentWorkspace.current;
        const held = new Set(previous.sessions.map(session => session.getId()));
        // A view on screen whose owner is running and has saved since it was
        // built: its file is read once, live, for the list and the view both.
        const view = previous.selectedSession;
        const viewed = view && !held.has(view.getId()) && !retired.current.has(view) && owners.has(view.getId())
          && views.current.get(view)?.revision !== revisions.get(view.getId()) ? view.getId() : null;
        let viewRead: LoadedSnapshot | null = null;
        // One this window holds that another window has since claimed, which
        // it did because it judged this one gone.
        for (const session of previous.sessions) {
          if (owners.has(session.getId())) {
            lose(session, 'was taken over by another Sirus window');
          }
        }
        // The list keeps its order: a file that changed is read again in its
        // place, and a new one goes at the end.
        const listing: SavedSession[] = [];
        const reread = (id: string, old?: SavedSession) => {
          if (held.has(id) || opening.current.has(id)) return;
          const revision = revisions.get(id)!;
          if (id === viewed) viewRead = readView(id, notices);
          if (old?.revision === revision && id !== viewed) {
            listing.push(old);
            return;
          }
          if (unlisted.current.get(id) === revision && id !== viewed) return;
          const item = id === viewed ? viewRead && new SavedSession(viewRead.snapshot, viewRead.revision)
            : loadSavedSession(id, undefined, launchDirectory, notices);
          if (item) listing.push(item);
          if (item) unlisted.current.delete(id);
          else unlisted.current.set(id, revision);
        };
        for (const id of unlisted.current.keys()) if (!revisions.has(id)) unlisted.current.delete(id);
        for (const old of previous.saved) if (revisions.has(old.getId())) reread(old.getId(), old);
        const known = new Set(previous.saved.map(item => item.getId()));
        for (const id of revisions.keys()) if (!known.has(id)) reread(id);
        if (notices.length) setStorageNotice(notices.join('\n'));
        // One this window holds whose file was removed outside it, as its own
        // save found, goes once it is off screen and nothing runs in it.
        const removed = previous.sessions.filter(session => diskRevisions.current.knows(session.getId())
          && !revisions.has(session.getId()) && session !== previous.selectedSession && !session.isActive());
        for (const session of removed) {
          stopped.current.add(session);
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
        setOwnedElsewhere(before => sameIds(before, owners) ? before : owners);
        const shown = currentWorkspace.current.selectedSession;
        if (shown && !held.has(shown.getId()) && !retired.current.has(shown)) {
          const id = shown.getId();
          if (!revisions.has(id)) {
            change(current => current.selectedSession === shown ? { ...current, selectedSession: null } : current);
            flashNotice(`${shown.getName()} was deleted in another Sirus window.`);
          } else if (!owners.has(id)) await show(shown);
          else if (shown === view && viewRead) await follow(shown, viewRead);
        }
      } catch (error) {
        if (!disposed) setStorageNotice(`Could not refresh sessions: ${errorMessage(error)}`);
      } finally {
        refreshing = false;
      }
    }, REFRESH_MS);
    return () => { disposed = true; clearInterval(timer); };
  }, [launchDirectory]);

  useEffect(() => {
    if (!startup?.prompt || promptStarted.current || resumeQuery !== null) return;
    promptStarted.current = true;
    if (readOnly) {
      flashNotice(`${activeSession.getName()} is open in another Sirus window, so the prompt was not sent.`);
      return;
    }
    const turn = activeSession.sendMessage({ role: 'user', content: [{ type: 'text', text: startup.prompt }] });
    if (!activeSession.isEmpty()) activateSession(activeSession);
    void turn.catch(error => setStorageNotice(errorMessage(error)));
  }, [startup?.prompt, resumeQuery, activeSession]);

  async function selectSession(listing: SessionListing) {
    if (await show(listing)) setResumeQuery(null);
  }

  function focusDraftSession() {
    change(current => ({ ...current, selectedSession: null }));
  }

  function newSession() {
    const fresh = activeSession.successor(nextSessionName(listings));
    change(current => ({ ...current, selectedSession: null, draftSession: fresh }));
  }

  // A session begun here, from the draft or as a fork, has no file that
  // another window could open, and is claimed by its first save (`persist`):
  // one that never has anything to save leaves no claim behind.
  function activateSession(session: Session) {
    change(current => startSession(current, session, launchDirectory));
  }

  function openSession(snapshot: SessionSnapshot) {
    change(current => holding(current, Session.fromSnapshot(snapshot), true));
  }

  // What another window owns is that window's to change: say whose it is and
  // leave it alone.
  function refuseElsewhere(session: SessionListing, action: string) {
    flashNotice(`${session.getName()} is open in another Sirus window, so it cannot be ${action} here.`);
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
      if (taken.failed === 'gone') dropMissing(listing);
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
    if (session?.isActive()) {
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
      stopped.current.add(session);
      retire(session);
    }
    change(current => ({
      ...current,
      sessions: current.sessions.filter(candidate => candidate.getId() !== id),
      saved: current.saved.filter(candidate => candidate.getId() !== id),
      selectedSession: current.selectedSession?.getId() === id ? null : current.selectedSession,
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
      }} currSession={selectedSession} selectSession={selectSession} focusDraftSession={focusDraftSession} deleteSession={deleteSession} renameSession={renameSession} collapsed={sidebarCollapsed} updateAvailable={updateAvailable} ownedElsewhere={ownedElsewhere} onRefuse={refuseElsewhere} />
      <Box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}>
      {claimsNotice && <Text color="yellow">{claimsNotice}</Text>}
      {storageNotice && <Text color="yellow">{storageNotice}</Text>}
      {flash && <Text color="yellow">{flash}</Text>}
      {resumeQuery !== null && <ResumePicker sessions={listings} directory={launchDirectory} initialQuery={resumeQuery} onSelect={selectSession} onClose={() => setResumeQuery(null)} ownedElsewhere={ownedElsewhere} />}
      {sidebarFocused && <Box padding={3}><Text>Manage sessions in the sidebar. Esc returns to the conversation.</Text></Box>}
      <Box display={resumeQuery !== null || sidebarFocused ? 'none' : 'flex'} flexGrow={1} minHeight={0}>
      <Chat
        active={resumeQuery === null && !sidebarFocused}
        key={activeSession.getId()}
        currSession={activeSession}
        onNewSession={newSession}
        onOpenSession={openSession}
        onResumeSession={query => setResumeQuery(query ?? '')}
        onDeleteSession={() => deleteSession(activeSession)}
        sidebarWidth={sidebarWidth}
        onStartSession={selectedSession === null ? activateSession : undefined}
        readOnly={readOnly}
      />
      </Box>
      </Box>
    </Box>
	);
}
