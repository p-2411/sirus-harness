// What a window last saved or read of the file of each session it holds, by
// session id, so it can tell a change made outside it from one it made itself.
// Both sides of that comparison are revisions of the file: the one
// `saveSessionSnapshot` returns for a write, and the one the loaders report for
// a read. A snapshot is never compared with its own saved copy, because reading
// a file normalises it and the two serialise differently even when nothing
// changed.
export class SessionRevisions {
  private readonly seen = new Map<string, string>();

  // The window saved the file at this revision, or read it at that one.
  record(id: string, revision: string): void {
    this.seen.set(id, revision);
  }

  // Whether the window has saved or read this session's file, so that a file
  // missing now was deleted by someone else, not just never written.
  knows(id: string): boolean {
    return this.seen.has(id);
  }

  // Whether the file is at a revision other than the one the window last saved
  // or read. Only the window that owns a session writes it, so for a session
  // this window holds that means a write that bypassed its claim. A file the
  // window has never seen counts as changed.
  changedElsewhere(id: string, revision: string): boolean {
    return this.seen.get(id) !== revision;
  }
}
