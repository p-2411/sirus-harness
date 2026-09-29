import type { Session } from '../agent_runtime/session';
import { UNREADABLE } from './atomicJson';
import { claimSession } from './sessionOwners';
import { loadSessionRevision, saveSessionSnapshot, type SaveRefusal } from './sessions';

// What saving a session the window holds came to. After `removed` (its file
// was deleted outside the window), `taken` (another window has claimed it) or
// `changed` (its file was written outside the window) the window saves it no
// more. `refused` is what may pass: the save is made again at the session's
// next change.
export type SaveOutcome = 'unchanged' | 'saved' | 'removed' | 'taken' | 'changed' | { refused: SaveRefusal };

// What a window last saved of each session it holds, and what it last saved
// or read of each one's file, and the one way it saves them. A session is
// written only when it changed, and never over a file something else wrote:
// both sides of that comparison are revisions of the file, the one
// `saveSessionSnapshot` returns for a write and the one the loaders report for
// a read. A snapshot is never compared with its own saved copy, because
// reading a file normalises it and the two serialise differently even when
// nothing changed.
export class SessionSaves {
  // The version and the serialized snapshot last saved or read, by session.
  private readonly saved = new WeakMap<Session, { version: number; serialized: string }>();
  // The revision of each session's file as the window last saved or read it.
  private readonly revisions = new Map<string, string>();

  // A session the window now holds, built from its file read at `revision`.
  hold(session: Session, revision: string): void {
    this.saved.set(session, { version: session.getVersion(), serialized: JSON.stringify(session.toSnapshot()) });
    this.revisions.set(session.getId(), revision);
  }

  // Whether the window has saved or read this session's file, so that a file
  // missing now was deleted by someone else, not just never written.
  knows(id: string): boolean {
    return this.revisions.has(id);
  }

  // Saves the session if it changed since it was last saved; `final` looks at
  // its contents even where its version says nothing changed, since a stream
  // mutates its entry before the throttled change notification. Only the
  // owner writes, and it makes sure it still is before each save: it claims
  // the session again, which is how a window finds out that another has taken
  // it (see `claimSession`) and how a session begun here is claimed in the
  // first place, once it has something to save. The file must be at the
  // revision the window read or last saved, so that nothing written outside it
  // is replaced.
  save(session: Session, final = false): SaveOutcome {
    if (session.isEmpty()) return 'unchanged';
    const last = this.saved.get(session);
    if (!final && last?.version === session.getVersion()) return 'unchanged';
    const snapshot = session.toSnapshot();
    const current = { version: session.getVersion(), serialized: JSON.stringify(snapshot) };
    if (last?.serialized === current.serialized) {
      this.saved.set(session, current);
      return 'unchanged';
    }
    const id = session.getId();
    // The disk says whether the file is gone, every time: a look that could
    // not tell must not leave the session unsaved for good, nor be taken for
    // the file being gone.
    const before = loadSessionRevision(id);
    if (before === UNREADABLE) return { refused: 'file unreadable' };
    if (this.knows(id) && before === null) return 'removed';
    const owner = claimSession(id);
    if (owner === 'unreadable') return { refused: 'owners unreadable' };
    if (owner) return 'taken';
    const onDisk = loadSessionRevision(id);
    if (onDisk === UNREADABLE) return { refused: 'file unreadable' };
    // A file the window has never read or written counts as changed.
    if (onDisk !== null && this.revisions.get(id) !== onDisk) return 'changed';
    const written = saveSessionSnapshot(snapshot);
    if ('refused' in written) {
      return written.refused === 'owned elsewhere' ? 'taken' : written.refused === 'deleted' ? 'removed' : written;
    }
    this.saved.set(session, current);
    this.revisions.set(id, written.revision);
    return 'saved';
  }
}
