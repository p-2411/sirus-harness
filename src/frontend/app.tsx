import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Box, Text, useInput, useStdout } from "ink";
import Chat, { keepView } from "./chat/Chat";
import Sidebar, { COLLAPSED_SIDEBAR_WIDTH, SIDEBAR_WIDTH } from "./Sidebar";
import { Session, splitSnapshot, startingModel } from "../agent_runtime/session";
import {
  loadSessionSnapshots,
  loadSessionSnapshotWithRevision,
  loadSessionRevision,
  loadSessionRevisions,
  saveSessionSnapshot,
  saveSessionMetadata,
  deleteSessionSnapshot,
  type LoadedSnapshot,
  type PersistedSessions,
} from "../persistence/sessions";
import { SessionRevisions } from "../persistence/sessionRevisions";
import {
  claimSession, foreignOwners, forgetSession, heldSessions, holdsSession, ownershipChanges, releaseAllSessions, releaseSession,
  subscribeOwnership, type SessionOwner,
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

export function nextSessionName(sessions: readonly Session[]): string {
  let sessionCount = sessions.length + 1;
  while (sessions.some(session => session.getName() === `Session ${sessionCount}`)) sessionCount++;
  return `Session ${sessionCount}`;
}

export function createWorkspace(
  saved: PersistedSessions,
  launchDirectory: string,
  preferredSirusModel: string | null = openSettings().get('sirusModel'),
) {
  return {
    sessions: [...saved.sessions],
    selectedSession: null as Session | null,
    draftSession: createDraft(saved.sessions, launchDirectory, preferredSirusModel),
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;

function createDraft(
  sessions: readonly Session[],
  directory: string,
  preference: string | null = openSettings().get('sirusModel'),
): Session {
  const { permissionMode, thinkingLevel } = loadSessionDefaults();
  return new Session({
    name: nextSessionName(sessions), directory, ...startingModel(preference), autoNamePending: true,
    ...(permissionMode ? { permissionMode } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
  });
}

export function startSession(
  workspace: Workspace,
  session: Session,
  launchDirectory: string,
): Workspace {
  if (workspace.sessions.includes(session)) {
    return { ...workspace, selectedSession: session };
  }
  const sessions = [...workspace.sessions, session];
  return {
    sessions,
    selectedSession: session,
    draftSession: createDraft(sessions, launchDirectory),
  };
}

// A streaming session notifies up to twenty times a second, and a save writes
// the session whole and synchronously on the thread that reads input, so a
// session's changes are gathered into one save at most this long after the
// first.
const PERSIST_DELAY_MS = 500;

// How often the window looks at the data directory for what another window
// changed, and for a session on screen whose owner has let go.
export const REFRESH_MS = 1500;

// How long a message about something the window refused stays up.
const NOTICE_MS = 5000;

// Whether two looks at the sessions another window owns found the same ones
// with the same owners, so that a look that changed nothing changes nothing on
// screen.
function sameOwners(left: ReadonlyMap<string, SessionOwner>, right: ReadonlyMap<string, SessionOwner>): boolean {
  return left.size === right.size && [...left].every(([id, owner]) => right.get(id)?.pid === owner.pid);
}

// What a session's file holds as far as this window knows, in the two parts a
// change is judged by (see `splitSnapshot`).
interface SavedState {
  content: string;
  position: string;
}

function describeSnapshot(snapshot: SessionSnapshot): SavedState {
  const { content, position } = splitSnapshot(snapshot);
  return { content: JSON.stringify(content), position };
}

// The same sessions in the same order, so that a list rebuilt from a look at
// who owns what is not taken for a change when nothing in it is.
function sameSessions(left: readonly Session[], right: readonly Session[]): boolean {
  return left.length === right.length && left.every((session, index) => session === right[index]);
}

export default function App({ launchDirectory = process.cwd(), startup }: { launchDirectory?: string; startup?: CliOptions }) {
  // What this window last saved or read of each session's file, and how it
  // read it. Whether another window changed a session, and whether a copy is
  // what the window goes on from, are answered by this alone.
  const diskRevisions = useRef(new SessionRevisions());
  const savedVersions = useRef(new WeakMap<Session, number>());
  const savedSnapshots = useRef(new WeakMap<Session, SavedState>());
  const removedIds = useRef(new Set<string>());
  const retiredSessions = useRef(new WeakSet<Session>());
  const replacements = useRef(new WeakMap<Session, Promise<Session>>());
  // Sessions being selected: claimed already, on screen once the selection has
  // finished reading them.
  const selecting = useRef(new Set<string>());
  // Copies that changed while this window had no right to write them. They are
  // never saved, and are read again from the file once nothing runs in them.
  const disowned = useRef(new WeakSet<Session>());
  const initialNotices = useRef<string[]>([]);
  // This copy is what the file holds, as of now or as of `state`.
  const markSaved = (session: Session, state: SavedState = describeSnapshot(session.toSnapshot())) => {
    savedVersions.current.set(session, session.getVersion());
    savedSnapshots.current.set(session, state);
  };
  // Whether this window goes on from its copy of a session, by the one rule
  // for it (`SessionRevisions.isCurrent`), for when the window has just taken
  // the session or is selecting it: undefined when the copy is what reading
  // the file now would give, else the file read again, live when another
  // window is running the session. Null when the file is gone or cannot be
  // read. A copy whose changes were dropped is never gone on from.
  const readIfOutOfDate = (session: Session, live: boolean, notices: string[] = []): LoadedSnapshot | null | undefined => {
    const id = session.getId();
    const revision = loadSessionRevision(id);
    if (revision !== null && !disowned.current.has(session) && diskRevisions.current.isCurrent(id, revision, live)) return undefined;
    return loadSessionSnapshotWithRevision(id, undefined, launchDirectory, notices, live);
  };
  // The sessions another window that is still running owns. Which ones this
  // window owns is `sessionOwners`' to say (`holdsSession`), and `ownership`
  // below is how the screen hears of it.
  const [elsewhere, setElsewhere] = useState(() => foreignOwners());
  const [workspace, setWorkspace] = useState(() => {
    const saved = loadSessionSnapshots(undefined, launchDirectory, new Set(elsewhere.keys()));
    initialNotices.current = saved.notices ?? [];
    for (const [id, revision] of saved.revisions) diskRevisions.current.read(id, revision, elsewhere.has(id));
    const initial = createWorkspace({
      sessions: saved.snapshots.map(snapshot => Session.fromSnapshot(snapshot)),
      selectedSessionId: saved.selectedSessionId,
    }, launchDirectory);
    for (const session of initial.sessions) markSaved(session);
    const eligible = initial.sessions.filter(session => session.getDirectory() === launchDirectory);
    if (startup?.continueSession) initial.selectedSession = eligible.sort((a, b) => b.getLastActivity() - a.getLastActivity())[0] ?? null;
    if (startup?.resume) {
      const query = startup.resume.toLocaleLowerCase();
      const exact = initial.sessions.find(session => session.getId().toLocaleLowerCase() === query);
      const names = initial.sessions.filter(session => session.getName().toLocaleLowerCase() === query);
      const matches = initial.sessions.filter(session => session.getId().toLocaleLowerCase().includes(query) || session.getName().toLocaleLowerCase().includes(query));
      initial.selectedSession = exact ?? (names.length === 1 ? names[0] : matches.length === 1 ? matches[0] : null);
    }
    // What this window opens on is its own if no other window has it: the
    // session it resumes, and the ones an earlier run left serving /rc. A
    // session another window has stays on screen, read-only. Once claimed a
    // session is read again if the copy is not what the window goes on from:
    // its last owner may have saved after the first read, or been running it
    // then, and what this window holds it goes on to write.
    initial.sessions = initial.sessions.map(session => {
      if (session !== initial.selectedSession && !session.isRemote()) return session;
      if (claimSession(session.getId()) !== null) return session;
      const fresh = readIfOutOfDate(session, false);
      if (!fresh) return session;
      const rebuilt = Session.fromSnapshot(fresh.snapshot);
      markSaved(rebuilt);
      diskRevisions.current.read(session.getId(), fresh.revision, false);
      if (initial.selectedSession === session) initial.selectedSession = rebuilt;
      void session.dispose();
      return rebuilt;
    });
    const active = initial.selectedSession ?? initial.draftSession;
    if (!initial.selectedSession || holdsSession(active.getId())) {
      if (startup?.model) active.changeParticipantModel(active.toSnapshot().defaultModel.name, startup.model);
      if (startup?.permissionMode) active.setPermissionMode(startup.permissionMode);
    }
    return initial;
  });
  // Moves whenever this window takes a session or lets go of one, whether it
  // chose to or found its claim gone.
  const ownership = useSyncExternalStore(subscribeOwnership, ownershipChanges);
  const refreshElsewhere = (next = foreignOwners()) => {
    setElsewhere(previous => sameOwners(previous, next) ? previous : next);
  };
  const ownedElsewhere = useMemo(() => new Set(elsewhere.keys()), [elsewhere]);
  // What stays up until something replaces it, and what is said once and goes:
  // the second never takes the first's place.
  const [storageNotice, setStorageNotice] = useState(initialNotices.current.join('\n'));
  const [flash, setFlash] = useState('');
  const flashNotice = (text: string) => {
    setFlash(text);
    const timer = setTimeout(() => setFlash(current => current === text ? '' : current), NOTICE_MS);
    timer.unref?.();
  };
  const currentWorkspace = useRef(workspace);
  currentWorkspace.current = workspace;
  const [resumeQuery, setResumeQuery] = useState<string | null>(() => startup?.resume != null && !workspace.selectedSession ? startup.resume : null);
  const [sidebarFocused, setSidebarFocused] = useState(false);
  const promptStarted = useRef(false);
  const { sessions, selectedSession, draftSession } = workspace;
  const activeSession = selectedSession ?? draftSession;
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
  const processSessions = useMemo(() => [...sessions, draftSession], [sessions, draftSession]);
  useNotifications(processSessions);
  // Only the window that owns a session runs it, so only its sessions keep the
  // Mac awake or reach the phone. A session another window is running has /rc
  // on in its file, and this window must not serve it too. Taking a session
  // for one save and letting go of it again changes who owns it twice and the
  // sessions this window owns not at all, so it is the sessions that the
  // effects below are keyed on, not the changes of ownership.
  const lastOwnSessions = useRef<Session[]>([]);
  const ownSessions = useMemo(() => {
    const now = processSessions.filter(session => session.isEmpty() || holdsSession(session.getId()));
    if (!sameSessions(lastOwnSessions.current, now)) lastOwnSessions.current = now;
    return lastOwnSessions.current;
  }, [processSessions, ownership]);
  const awake = useRef<KeepAwake | null>(null);
  useEffect(() => {
    awake.current = keepAwake();
    return () => awake.current?.stop();
  }, []);
  useEffect(() => awake.current?.watch(ownSessions), [ownSessions]);
  // Remote control serves whichever of them have /rc on, and opens the
  // phone at the session and agent on screen here.
  useEffect(() => syncRemoteSessions(ownSessions, setStorageNotice), [ownSessions]);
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
    claimSession(draftSession.getId());
    setWorkspace(current => current.draftSession !== draftSession || current.sessions.includes(draftSession) ? current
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

  // A copy this window is about to replace with its file: it was read while
  // another window ran the session, or its changes were dropped. It is shown,
  // but nothing is typed into it in the meantime.
  const isStale = (session: Session) => diskRevisions.current.readLive(session.getId()) || disowned.current.has(session);

  // Whether this window may change the session from this copy: it owns the
  // session, and the copy is what it goes on from.
  const mayWrite = (session: Session) => holdsSession(session.getId()) && !isStale(session);

  // Changes to a copy this window may not write are not kept: the person is
  // told, and the copy is read again from the file once nothing runs in it.
  const disown = (session: Session, notice: string, persistent = false) => {
    disowned.current.add(session);
    if (persistent) setStorageNotice(notice);
    else flashNotice(notice);
  };

  // Saves the session if it changed since it was last saved, and says whether
  // its file now matches it, which it also does when there was nothing to save.
  // Only the window that owns a session writes it. One this window holds is
  // checked to be still its own before each save, since another window may have
  // taken it (see `claimSession`); one it does not hold is claimed for the save
  // and let go of again once it is saved, which is how a rename or a late name
  // reaches the disk. A copy of a session another window owns is never written:
  // the change is dropped and the copy read again.
  //
  // What is a change is what the session holds. Where a window is reading in it
  // (the agent tab) is saved along with a change by the window that owns it, and
  // by that window alone: a copy this window may not write has it moved by
  // whoever reads it, and nothing in the session has changed that needs anyone's
  // right to write.
  const persist = (session: Session, checkFinal = false): boolean => {
    const id = session.getId();
    if (retiredSessions.current.has(session) || removedIds.current.has(id) || session.isEmpty()) return true;
    if (disowned.current.has(session)) return false;
    // A stream mutates its entry before the throttled change notification.
    // For a session this window is running, check the actual final contents
    // without rewriting unchanged sessions; one it is not running cannot be
    // changing behind its version.
    const wasHeld = holdsSession(id);
    if (savedVersions.current.get(session) === session.getVersion() && !(checkFinal && wasHeld)) return true;
    const snapshot = session.toSnapshot();
    const state = describeSnapshot(snapshot);
    const saved = savedSnapshots.current.get(session);
    if (saved && state.content === saved.content && (state.position === saved.position || !mayWrite(session))) {
      savedVersions.current.set(session, session.getVersion());
      return true;
    }
    const owner = claimSession(id);
    if (owner) {
      if (wasHeld) disown(session, `${session.getName()} was taken over by another Sirus window, so this window has stopped saving it.`, true);
      else disown(session, `${session.getName()} is open in another Sirus window, so the change made here was dropped.`);
      return false;
    }
    const written = writeClaimed(session, snapshot, state);
    if (!wasHeld) releaseAfterSave(session);
    return written;
  };

  // The write of a session this window holds, and whether its file matches it.
  const writeClaimed = (session: Session, snapshot: SessionSnapshot, state: SavedState): boolean => {
    const id = session.getId();
    if (diskRevisions.current.knows(id) && loadSessionRevision(id) === null) {
      removedIds.current.add(id);
      setStorageNotice(`${session.getName()} was removed by another window. The copy in memory will not recreate it.`);
      return true;
    }
    // A write replaces the file only at the revision this copy was read or
    // last saved at. A session this window has held all along is always at
    // it, since nothing else writes it; one it has just claimed may have been
    // saved by the window that had it since this copy was read, and this copy
    // would replace that. A copy read live whose file has not changed since
    // holds what the file holds, its open calls included, and is written like
    // any other: it is read again once it is not what reading the file would
    // give (see `SessionRevisions.saved`).
    const onDisk = loadSessionRevision(id);
    if (onDisk !== null && diskRevisions.current.changedElsewhere(id, onDisk)) {
      disown(session, `${session.getName()} was changed in another Sirus window, so the change made here was dropped.`);
      return false;
    }
    const revision = saveSessionSnapshot(snapshot);
    if (revision) {
      markSaved(session, state);
      diskRevisions.current.saved(id, revision);
    } else setStorageNotice(`Could not save ${session.getName()}. Your conversation is still in memory.`);
    return revision !== null;
  };

  // Whether this window holds the session without showing it, or being about
  // to show it.
  const isHeldOffScreen = (session: Session) => holdsSession(session.getId())
    && session !== currentWorkspace.current.selectedSession && !selecting.current.has(session.getId())
    && !retiredSessions.current.has(session);

  // Lets go of a session once it is off screen and nothing is going on in it,
  // /rc included. Its last state is saved first, since from the moment it is
  // released another window may take it and this one no longer writes it; if
  // that save fails the session is kept, and the refresh tries again.
  const releaseIfIdle = (session: Session) => {
    if (!isHeldOffScreen(session) || session.isOccupied()) return;
    // Nothing of a copy that lost its right to write is left to save.
    if (disowned.current.has(session) || persist(session, true)) releaseSession(session.getId());
  };

  // A claim taken to save one change is given back as soon as the save has been
  // tried, whether it worked or not (a change that was not saved is tried
  // again when the session next changes, and on exit), unless work of this
  // window's is in flight in the session. It is not kept for /rc: serving a
  // phone is chosen by the window that turns it on, or finds it on at startup,
  // and saving a rename of a session that is not being served is neither.
  const releaseAfterSave = (session: Session) => {
    if (isHeldOffScreen(session) && !session.hasWorkInFlight()) releaseSession(session.getId());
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
    const unsubscribe = persistableSessions.map(session => session.subscribe(() => {
      persistSoon(session);
      releaseIfIdle(session);
    }));
    process.on('exit', persistOnExit);
    process.on('exit', releaseOnExit);
    for (const session of persistableSessions) {
      persist(session);
      releaseIfIdle(session);
    }
    saveSessionMetadata(sessions.filter(session => !session.isEmpty()).map(session => session.getId()), selectedSession?.getId() ?? null);
    return () => {
      for (const stop of unsubscribe) stop();
      process.off('exit', persistOnExit);
      process.off('exit', releaseOnExit);
      persistOnExit();
    };
  }, [sessions, selectedSession, draftSession]);

  useEffect(() => () => {
    const { sessions, draftSession } = currentWorkspace.current;
    for (const session of new Set([...sessions, draftSession])) void session.dispose();
    releaseAllSessions();
  }, []);

  // Retire the old object before restoring the same id: disposal unregisters
  // its tool server and workers, which must not remove the new object's bindings.
  function replaceSession(old: Session, snapshot: SessionSnapshot, revision: string, live = false): Promise<Session> {
    const existing = replacements.current.get(old);
    if (existing) return existing;
    retiredSessions.current.add(old);
    const replacement = old.dispose().then(() => {
      const session = Session.fromSnapshot(snapshot);
      // What the file holds, before the reader's own place in it is put back.
      const inFile = describeSnapshot(session.toSnapshot());
      // A copy on screen follows its owner's saves, and the reader's own place
      // in it (the agent tab, the scroll position) must survive each one.
      if (old === currentWorkspace.current.selectedSession) {
        const agent = old.getSelectedParticipant();
        if (session.getParticipants().some(participant => participant.name === agent)) session.selectParticipant(agent);
        keepView(old, session);
      }
      // Recorded as the file has it, place included: the reader's differs, and
      // a window that comes to own the session saves its own place with its
      // first save.
      markSaved(session, inFile);
      diskRevisions.current.read(snapshot.id, revision, live);
      return session;
    });
    replacements.current.set(old, replacement);
    return replacement;
  }

  // Another window may add, change or delete a conversation. A session this
  // window owns keeps its own state, since nothing else writes its file. Any
  // other, the one on screen included, is a copy of its file and follows it.
  // The look at the directory reads no session: only a file whose revision is
  // not the one this window last saved or read, or that is to be read another
  // way than it was, is loaded.
  useEffect(() => {
    let refreshing = false;
    let disposed = false;
    const timer = setInterval(async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const shown = currentWorkspace.current.selectedSession;
        // A session on screen that its owner has let go of is taken over here.
        const takenOver = shown !== null && !holdsSession(shown.getId()) && claimSession(shown.getId()) === null;
        const revisions = loadSessionRevisions();
        // One that its owner deleted has nothing left to own.
        if (takenOver && !revisions.has(shown.getId())) forgetSession(shown.getId());
        const owned = new Set(heldSessions());
        const owners = foreignOwners();
        const notices: string[] = [];
        const previous = currentWorkspace.current;
        const byId = new Map(previous.sessions.map(session => [session.getId(), session]));
        const replacing = new Map<Session, Promise<Session>>();
        const restored = new Map<Session, Session>();
        const added: Session[] = [];
        const unreadable = new Set<string>();
        // Whether a session in memory is to be replaced by its file: its
        // changes were dropped, or it is not what reading the file now would
        // give (see `SessionRevisions.isCurrent`). A copy of someone else's
        // session is replaced when they save it, and when they start or stop
        // running it. One this window holds is what its file holds, as nothing
        // else writes it, unless the window has only just taken it over here
        // or it was read live and saved as it was read.
        const outOfDate = (old: Session, revision: string) => disowned.current.has(old)
          || !diskRevisions.current.isCurrent(old.getId(), revision, owners.has(old.getId()));
        for (const [id, revision] of revisions) {
          if (removedIds.current.has(id)) continue;
          const old = byId.get(id);
          if (old && (old.isActive() || !outOfDate(old, revision))) continue;
          // A change made here that the file has overtaken is told of, not
          // dropped without a word.
          if (old && !owned.has(id)) persist(old);
          const live = owners.has(id);
          const loaded = loadSessionSnapshotWithRevision(id, undefined, launchDirectory, notices, live);
          if (!loaded) {
            unreadable.add(id);
            continue;
          }
          // Each copy is retired as soon as it is judged out of date, before
          // anything else runs: a session just taken over is this window's to
          // write, and its old copy must not be written in the meantime.
          if (old) replacing.set(old, replaceSession(old, loaded.snapshot, loaded.revision, live));
          else {
            const session = Session.fromSnapshot(loaded.snapshot);
            markSaved(session);
            diskRevisions.current.read(id, loaded.revision, live);
            added.push(session);
          }
        }
        for (const [old, replacement] of replacing) restored.set(old, await replacement);
        if (notices.length) setStorageNotice(notices.join('\n'));
        // A session whose file is gone, or cannot be read, is dropped unless
        // this window owns it, in which case its own save decides what to do.
        const dropped = new Set(previous.sessions.filter(old => (!revisions.has(old.getId()) || unreadable.has(old.getId()))
          && !owned.has(old.getId()) && !old.isEmpty()));
        if (disposed) return;
        setWorkspace(current => {
          let changed = false;
          const removed = new Set<Session>();
          const next = current.sessions.flatMap(old => {
            const replacement = restored.get(old);
            if (replacement) { changed = true; return [replacement]; }
            if (dropped.has(old) && !holdsSession(old.getId())) {
              retiredSessions.current.add(old);
              removedIds.current.add(old.getId());
              removed.add(old);
              changed = true;
              void old.dispose();
              return [];
            }
            return [old];
          });
          for (const session of added) {
            if (!next.some(existing => existing.getId() === session.getId())) {
              next.push(session);
              changed = true;
            }
          }
          const selected = current.selectedSession;
          return changed ? {
            ...current, sessions: next,
            selectedSession: selected && !removed.has(selected) ? restored.get(selected) ?? selected : null,
          } : current;
        });
        if (shown && dropped.has(shown)) flashNotice(`${shown.getName()} was deleted in another Sirus window.`);
        // A session that was not let go of when it was idle, because its last
        // save failed, is saved and let go of now.
        for (const session of previous.sessions) releaseIfIdle(session);
        refreshElsewhere(owners);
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
    if (selectedSession && !holdsSession(selectedSession.getId())) {
      flashNotice(`${selectedSession.getName()} is open in another Sirus window, so the prompt was not sent.`);
      return;
    }
    const turn = activeSession.sendMessage({ role: 'user', content: [{ type: 'text', text: startup.prompt }] });
    if (!activeSession.isEmpty()) activateSession(activeSession);
    void turn.catch(error => setStorageNotice(errorMessage(error)));
  }, [startup?.prompt, resumeQuery, activeSession]);

  async function selectSession(session: Session) {
    const id = session.getId();
    // Take the session before reading it, so that what this window reads is
    // what it goes on to change. When another window has it, this one shows a
    // copy of what that window saves and cannot change it.
    const wasHeld = holdsSession(id);
    const owner = claimSession(id);
    selecting.current.add(id);
    try {
      // Refresh at selection too, including switches before the next poll. A
      // session this window already held is up to date: nothing else writes it.
      let selected = session;
      if (!wasHeld) {
        const notices: string[] = [];
        const loaded = readIfOutOfDate(session, owner !== null, notices);
        if (notices.length) setStorageNotice(notices.join('\n'));
        if (loaded === null && !session.isEmpty()) {
          removedIds.current.add(id);
          // Its claims go with the session where it is gone, and no other
          // window has it. A file that cannot be read is not gone, and the
          // claim of the window that is running the session is what keeps
          // this one off it.
          if (owner === null) {
            if (loadSessionRevision(id) === null) forgetSession(id);
            else releaseSession(id);
          }
          refreshElsewhere();
          setStorageNotice(`${session.getName()} is no longer available on disk.`);
          setWorkspace(current => ({ ...current, sessions: current.sessions.filter(item => item !== session) }));
          return;
        }
        if (loaded) selected = await replaceSession(session, loaded.snapshot, loaded.revision, owner !== null);
      }
      refreshElsewhere();
      setResumeQuery(null);
      setWorkspace(current => ({ ...current, sessions: current.sessions.map(item => item === session ? selected : item), selectedSession: selected }));
    } finally {
      selecting.current.delete(id);
    }
  }

  function focusDraftSession() {
    setWorkspace(current => ({ ...current, selectedSession: null }));
  }

  function newSession() {
    const fresh = activeSession.successor(nextSessionName(sessions));
    setWorkspace(current => ({ ...current, selectedSession: null, draftSession: fresh }));
  }

  // A session no window has saved yet has no other owner to wait for.
  function activateSession(session: Session) {
    claimSession(session.getId());
    setWorkspace(current => startSession(current, session, launchDirectory));
  }

  function openSession(snapshot: SessionSnapshot) {
    const session = Session.fromSnapshot(snapshot);
    claimSession(session.getId());
    setWorkspace(current => ({ ...current, sessions: [...current.sessions, session], selectedSession: session }));
  }

  // What another window owns is that window's to change: say whose it is and
  // leave it alone.
  function refuseElsewhere(session: Session, action: string) {
    flashNotice(`${session.getName()} is open in another Sirus window, so it cannot be ${action} here.`);
  }

  function deleteSession(session: Session) {
    if (session.isActive()) {
      setStorageNotice('Stop this session and its workers before deleting it.');
      return;
    }
    // Claiming is what makes the delete this window's: an owner that appears
    // between a look and the delete could otherwise lose its session.
    if (!session.isEmpty() && claimSession(session.getId()) !== null) {
      refuseElsewhere(session, 'deleted');
      return;
    }
    if (!deleteSessionSnapshot(session.getId())) { setStorageNotice(`Could not delete ${session.getName()}.`); return; }
    removedIds.current.add(session.getId());
    void session.dispose();
    setWorkspace(current => ({
      ...current, sessions: current.sessions.filter(candidate => candidate !== session),
      selectedSession: current.selectedSession === session ? null : current.selectedSession,
      draftSession: current.draftSession === session ? createDraft(current.sessions, launchDirectory) : current.draftSession,
    }));
  }

	return (
    // Always a full-screen frame: the sidebar spans the terminal and messages
    // render inside the chat column (bottom-anchored, clipped at the top), so
    // nothing ever lands in scrollback outside the viewport.
    <Box flexDirection="row" width={terminalWidth} height={Math.max(terminalHeight, 14)}>
      <Sidebar isActive={resumeQuery === null} sessions={sessions} directory={launchDirectory} onFocusChange={focused => {
        setSidebarFocused(focused);
        if (focused) setSidebarCollapsed(false);
      }} currSession={selectedSession} selectSession={selectSession} focusDraftSession={focusDraftSession} deleteSession={deleteSession} collapsed={sidebarCollapsed} updateAvailable={updateAvailable} ownedElsewhere={ownedElsewhere} onRefuse={refuseElsewhere} />
      <Box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}>
      {storageNotice && <Text color="yellow">{storageNotice}</Text>}
      {flash && <Text color="yellow">{flash}</Text>}
      {resumeQuery !== null && <ResumePicker sessions={sessions} directory={launchDirectory} initialQuery={resumeQuery} onSelect={selectSession} onClose={() => setResumeQuery(null)} ownedElsewhere={ownedElsewhere} />}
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
        readOnly={selectedSession !== null && !mayWrite(selectedSession)}
      />
      </Box>
      </Box>
    </Box>
	);
}
