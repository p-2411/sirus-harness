import type { Session } from '../agent_runtime/session';
import { UNREADABLE } from './atomicJson';
import { claimSession } from './sessionOwners';
import { loadSessionRevision, saveSessionSnapshot, type SaveRefusal } from './sessions';

export type SaveOutcome = 'unchanged' | 'saved' | 'removed' | 'taken' | 'changed' | { refused: SaveRefusal };

export class SessionSaves {
  private readonly saved = new WeakMap<Session, { version: number; serialized: string }>();
  private readonly revisions = new Map<string, string>();

  hold(session: Session, revision: string): void {
    this.saved.set(session, { version: session.getVersion(), serialized: JSON.stringify(session.toSnapshot()) });
    this.revisions.set(session.getId(), revision);
  }

  knows(id: string): boolean {
    return this.revisions.has(id);
  }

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
    const before = loadSessionRevision(id);
    if (before === UNREADABLE) return { refused: 'file unreadable' };
    if (this.knows(id) && before === null) return 'removed';
    const owner = claimSession(id);
    if (owner === 'unreadable') return { refused: 'owners unreadable' };
    if (owner) return 'taken';
    const onDisk = loadSessionRevision(id);
    if (onDisk === UNREADABLE) return { refused: 'file unreadable' };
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
