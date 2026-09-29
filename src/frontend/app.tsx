import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, useStdout } from "ink";
import Chat, { keepView } from "./chat/Chat";
import Sidebar, { COLLAPSED_SIDEBAR_WIDTH, SIDEBAR_WIDTH } from "./Sidebar";
import { Session, startingModel } from "../agent_runtime/session";
import {
  loadSessionSnapshots,
  loadSessionSnapshotWithRevision,
  loadSessionRevision,
  loadSessionRevisions,
  saveSessionSnapshot,
  saveSessionMetadata,
  deleteSessionSnapshot,
  type PersistedSessions,
} from "../persistence/sessions";
import { SessionRevisions } from "../persistence/sessionRevisions";
import {
  claimSession, foreignOwners, forgetSession, heldSessions, holdsSession, releaseAllSessions, releaseSession, type SessionOwner,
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
import { keepAwake } from '../keepAwake';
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

// How long a message about something the window refused stays up.
const NOTICE_MS = 5000;

// Which sessions this window owns, and which another window that is still
// running does. Every other session is free.
interface Ownership {
  held: ReadonlySet<string>;
  elsewhere: ReadonlyMap<string, SessionOwner>;
}

function readOwnership(): Ownership {
  return { held: new Set(heldSessions()), elsewhere: foreignOwners() };
}

function sameOwnership(left: Ownership, right: Ownership): boolean {
  return left.held.size === right.held.size && [...left.held].every(id => right.held.has(id))
    && left.elsewhere.size === right.elsewhere.size
    && [...left.elsewhere].every(([id, owner]) => right.elsewhere.get(id)?.pid === owner.pid);
}

export default function App({ launchDirectory = process.cwd(), startup }: { launchDirectory?: string; startup?: CliOptions }) {
  // What this window last saved or read of each session's file. Whether
  // another window changed a session is answered by this alone.
  const diskRevisions = useRef(new SessionRevisions());
  const savedVersions = useRef(new WeakMap<Session, number>());
  const savedSnapshots = useRef(new WeakMap<Session, string>());
  const removedIds = useRef(new Set<string>());
  const retiredSessions = useRef(new WeakSet<Session>());
  const replacements = useRef(new WeakMap<Session, Promise<Session>>());
  // Sessions being selected: claimed already, on screen once the selection has
  // finished reading them.
  const selecting = useRef(new Set<string>());
  const initialNotices = useRef<string[]>([]);
  const [workspace, setWorkspace] = useState(() => {
    const saved = loadSessionSnapshots(undefined, launchDirectory);
    initialNotices.current = saved.notices ?? [];
    for (const [id, revision] of saved.revisions) diskRevisions.current.record(id, revision);
    const initial = createWorkspace({
      sessions: saved.snapshots.map(snapshot => Session.fromSnapshot(snapshot)),
      selectedSessionId: saved.selectedSessionId,
    }, launchDirectory);
    for (const session of initial.sessions) {
      savedVersions.current.set(session, session.getVersion());
      savedSnapshots.current.set(session, JSON.stringify(session.toSnapshot()));
    }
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
    // session is read again, since its last owner may have saved after the
    // first read, and what this window holds it goes on to write.
    initial.sessions = initial.sessions.map(session => {
      if (session !== initial.selectedSession && !session.isRemote()) return session;
      if (claimSession(session.getId()) !== null) return session;
      const fresh = loadSessionSnapshotWithRevision(session.getId(), undefined, launchDirectory);
      if (!fresh || fresh.revision === saved.revisions.get(session.getId())) return session;
      const rebuilt = Session.fromSnapshot(fresh.snapshot);
      savedVersions.current.set(rebuilt, rebuilt.getVersion());
      savedSnapshots.current.set(rebuilt, JSON.stringify(rebuilt.toSnapshot()));
      diskRevisions.current.record(session.getId(), fresh.revision);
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
  const [ownership, setOwnership] = useState(readOwnership);
  const refreshOwnership = (next: Ownership = readOwnership()) => {
    setOwnership(previous => sameOwnership(previous, next) ? previous : next);
  };
  const ownedElsewhere = useMemo(() => new Set(ownership.elsewhere.keys()), [ownership.elsewhere]);
  const [storageNotice, setStorageNotice] = useState(initialNotices.current.join('\n'));
  // A refusal, or news of another window, is said once and goes.
  const flashNotice = (text: string) => {
    setStorageNotice(text);
    const timer = setTimeout(() => setStorageNotice(current => current === text ? '' : current), NOTICE_MS);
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
  // on in its file, and this window must not serve it too.
  const ownSessions = useMemo(
    () => processSessions.filter(session => session.isEmpty() || ownership.held.has(session.getId())),
    [processSessions, ownership.held],
  );
  useEffect(() => keepAwake(ownSessions), [ownSessions]);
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
    refreshOwnership();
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

  // Saves the session if it changed since it was last saved. Only the window
  // that owns a session writes it, so a copy this window merely shows can never
  // replace what the owner saved.
  const persist = (session: Session, checkFinal = false) => {
    if (retiredSessions.current.has(session) || removedIds.current.has(session.getId()) || session.isEmpty()
      || !holdsSession(session.getId())
      || (!checkFinal && savedVersions.current.get(session) === session.getVersion())) return;
    const snapshot = session.toSnapshot();
    const serialized = JSON.stringify(snapshot);
    // A stream mutates its entry before the throttled change notification.
    // Check the actual final contents without rewriting unchanged sessions.
    if (checkFinal && savedSnapshots.current.get(session) === serialized) return;
    if (diskRevisions.current.knows(session.getId()) && loadSessionRevision(session.getId()) === null) {
      removedIds.current.add(session.getId());
      setStorageNotice(`${session.getName()} was removed by another window. The copy in memory will not recreate it.`);
      return;
    }
    const revision = saveSessionSnapshot(snapshot);
    if (revision) {
      savedVersions.current.set(session, session.getVersion());
      savedSnapshots.current.set(session, serialized);
      diskRevisions.current.record(session.getId(), revision);
    } else setStorageNotice(`Could not save ${session.getName()}. Your conversation is still in memory.`);
  };

  // Lets go of a session once it is off screen and nothing is going on in it.
  // Its last state is saved first: from the moment it is released another
  // window may take it, and this one no longer writes it.
  const releaseIfIdle = (session: Session) => {
    if (session === currentWorkspace.current.selectedSession || selecting.current.has(session.getId())
      || retiredSessions.current.has(session) || session.isOccupied() || !holdsSession(session.getId())) return;
    persist(session, true);
    releaseSession(session.getId());
    refreshOwnership();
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
  function replaceSession(old: Session, snapshot: SessionSnapshot, revision: string): Promise<Session> {
    const existing = replacements.current.get(old);
    if (existing) return existing;
    retiredSessions.current.add(old);
    const replacement = old.dispose().then(() => {
      const session = Session.fromSnapshot(snapshot);
      // A copy on screen follows its owner's saves, and the reader's own place
      // in it (the agent tab, the scroll position) must survive each one.
      if (old === currentWorkspace.current.selectedSession) {
        const agent = old.getSelectedParticipant();
        if (session.getParticipants().some(participant => participant.name === agent)) session.selectParticipant(agent);
        keepView(old, session);
      }
      savedVersions.current.set(session, session.getVersion());
      savedSnapshots.current.set(session, JSON.stringify(session.toSnapshot()));
      diskRevisions.current.record(snapshot.id, revision);
      return session;
    });
    replacements.current.set(old, replacement);
    return replacement;
  }

  // Another window may add, change or delete a conversation. A session this
  // window owns keeps its own state, since nothing else writes its file. Any
  // other, the one on screen included, is a copy of its file and follows it.
  // The look at the directory reads no session: only a file whose revision is
  // not the one this window last saved or read is loaded.
  useEffect(() => {
    let refreshing = false;
    let disposed = false;
    const timer = setInterval(async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const shown = currentWorkspace.current.selectedSession;
        const owned = new Set(heldSessions());
        // A session on screen that its owner has let go of is taken over here.
        const takenOver = shown !== null && !owned.has(shown.getId()) && claimSession(shown.getId()) === null;
        const revisions = loadSessionRevisions();
        // One that its owner deleted has nothing left to own.
        if (takenOver && !revisions.has(shown.getId())) forgetSession(shown.getId());
        const owners = foreignOwners();
        const notices: string[] = [];
        const previous = currentWorkspace.current;
        const byId = new Map(previous.sessions.map(session => [session.getId(), session]));
        const restored = new Map<Session, Session>();
        const added: Session[] = [];
        const unreadable = new Set<string>();
        for (const [id, revision] of revisions) {
          if (removedIds.current.has(id)) continue;
          const old = byId.get(id);
          if (old && (owned.has(id) || old.isActive() || !diskRevisions.current.changedElsewhere(id, revision))) continue;
          const loaded = loadSessionSnapshotWithRevision(id, undefined, launchDirectory, notices, owners.has(id));
          if (!loaded) {
            unreadable.add(id);
            continue;
          }
          if (old) restored.set(old, await replaceSession(old, loaded.snapshot, loaded.revision));
          else {
            const session = Session.fromSnapshot(loaded.snapshot);
            savedVersions.current.set(session, session.getVersion());
            savedSnapshots.current.set(session, JSON.stringify(session.toSnapshot()));
            diskRevisions.current.record(id, loaded.revision);
            added.push(session);
          }
        }
        if (notices.length) setStorageNotice(notices.join('\n'));
        // A session whose file is gone, or cannot be read, is dropped unless
        // this window owns it, in which case its own save decides what to do.
        const dropped = new Set(previous.sessions.filter(old => (!revisions.has(old.getId()) || unreadable.has(old.getId()))
          && !owned.has(old.getId()) && !old.isOccupied() && !old.isEmpty()));
        if (disposed) return;
        setWorkspace(current => {
          let changed = false;
          const removed = new Set<Session>();
          const next = current.sessions.flatMap(old => {
            const replacement = restored.get(old);
            if (replacement) { changed = true; return [replacement]; }
            if (dropped.has(old) && !holdsSession(old.getId()) && !old.isOccupied()) {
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
        refreshOwnership({ held: new Set(heldSessions()), elsewhere: owners });
      } catch (error) {
        if (!disposed) setStorageNotice(`Could not refresh sessions: ${errorMessage(error)}`);
      } finally {
        refreshing = false;
      }
    }, 1500);
    return () => { disposed = true; clearInterval(timer); };
  }, [launchDirectory]);

  useEffect(() => {
    if (!startup?.prompt || promptStarted.current || resumeQuery !== null) return;
    promptStarted.current = true;
    if (selectedSession && !ownership.held.has(selectedSession.getId())) {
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
        const loaded = loadSessionSnapshotWithRevision(id, undefined, launchDirectory, notices, owner !== null);
        if (notices.length) setStorageNotice(notices.join('\n'));
        if (!loaded && !session.isEmpty()) {
          removedIds.current.add(id);
          forgetSession(id);
          refreshOwnership();
          setStorageNotice(`${session.getName()} is no longer available on disk.`);
          setWorkspace(current => ({ ...current, sessions: current.sessions.filter(item => item !== session) }));
          return;
        }
        if (loaded && diskRevisions.current.changedElsewhere(id, loaded.revision)) {
          selected = await replaceSession(session, loaded.snapshot, loaded.revision);
        }
      }
      refreshOwnership();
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
    refreshOwnership();
    setWorkspace(current => startSession(current, session, launchDirectory));
  }

  function openSession(snapshot: SessionSnapshot) {
    const session = Session.fromSnapshot(snapshot);
    claimSession(session.getId());
    refreshOwnership();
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
    refreshOwnership();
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
        readOnly={selectedSession !== null && !ownership.held.has(selectedSession.getId())}
      />
      </Box>
      </Box>
    </Box>
	);
}
