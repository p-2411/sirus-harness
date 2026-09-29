// What a window last saved or read of each session's file, by session id, so
// it can tell a change another window made from one it made itself. Both sides
// of that comparison are revisions of the file: the one `saveSessionSnapshot`
// returns for a write, and the one `loadSessionSnapshots` and
// `loadSessionRevision` report for a read. A snapshot is never compared with
// its own saved copy, because reading a file normalises it and the two
// serialise differently even when nothing changed.
//
// It also keeps how the copy was read. A session another window is running is
// read live, with the tool calls that window has open left going (see `live`
// in `sessions.ts`); one nobody runs has them ended. The same file read the two
// ways gives two different copies, so a copy is only what the file holds as
// long as it would still be read the way it was.
export class SessionRevisions {
  private readonly seen = new Map<string, { revision: string; live: boolean }>();

  // The window read the file at this revision, live or not.
  read(id: string, revision: string, live: boolean): void {
    this.seen.set(id, { revision, live });
  }

  // The window wrote its copy as this revision. The copy is still the one it
  // was read as: a copy read live that is saved keeps its open calls going.
  saved(id: string, revision: string): void {
    this.seen.set(id, { revision, live: this.seen.get(id)?.live ?? false });
  }

  // Whether the window has saved or read this session's file, so that a file
  // missing now was deleted by someone else, not just never written.
  knows(id: string): boolean {
    return this.seen.has(id);
  }

  // Whether the copy was read as another window's running session.
  readLive(id: string): boolean {
    return this.seen.get(id)?.live ?? false;
  }

  // Whether the file is at a revision other than the one the window last saved
  // or read, which only another window's write can cause. A file the window
  // has never seen counts as changed. A write goes ahead only where it has not,
  // since it would replace what that window saved.
  changedElsewhere(id: string, revision: string): boolean {
    return this.seen.get(id)?.revision !== revision;
  }

  // Whether the copy is what reading the file now would give: the file has not
  // changed since, and it would be read the same way, live or not. A copy that
  // is not is read again, and that is the one rule for every copy, whether the
  // window has just taken the session, is selecting it or is looking at it.
  isCurrent(id: string, revision: string, live: boolean): boolean {
    return !this.changedElsewhere(id, revision) && this.readLive(id) === live;
  }
}
