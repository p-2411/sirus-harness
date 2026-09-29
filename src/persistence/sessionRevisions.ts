// What a window last saved or read of each session's file, by session id, so
// it can tell a change another window made from one it made itself. Both sides
// of that comparison are revisions of the file: the one `saveSessionSnapshot`
// returns for a write, and the one `loadSessionSnapshots` and
// `loadSessionRevision` report for a read. A snapshot is never compared with
// its own saved copy, because reading a file normalises it and the two
// serialise differently even when nothing changed.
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
  // or read, which only another window's write can cause. A file the window
  // has never seen counts as changed.
  changedElsewhere(id: string, revision: string): boolean {
    return this.seen.get(id) !== revision;
  }
}
