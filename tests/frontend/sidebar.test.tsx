import { describe, expect, test } from 'bun:test';
import { Box, render as renderApp, renderToString } from 'ink';
import { PassThrough } from 'node:stream';
import stripAnsi from 'strip-ansi';
import { bindScriptedRuntime, unbindRuntime } from '../support/runtime';
import { Session } from '../../src/agent_runtime/session';
import {
  SESSION_STATUS_APPEARANCE,
  formatRelativeTime,
  formatSidebarTime,
  sessionStatusAppearance,
  sessionsByRecency,
  SessionItem,
} from '../../src/frontend/Sidebar';
import Sidebar from '../../src/frontend/Sidebar';
import ResumePicker from '../../src/frontend/ResumePicker';
import { requestPermission } from '../../src/agent_runtime/permissions/approvals';
import { toolCallBlockFrom } from '../../src/agent_runtime/runtime/runtime';
import { requestAnswers } from '../../src/agent_runtime/permissions/questions';
import { theme } from '../../src/frontend/styles/theme';
import { moveAt, pressAt, releaseAt } from '../../src/frontend/interaction/clickable';
import { lineToRow } from '../../src/frontend/terminal/screen';

const noOp = () => {};
// A sidebar row holding nothing but the arrow that says more sessions are above or below.
const arrowRow = (frame: string, arrow = '↓') => frame.split('\n').some(line => new RegExp(`^\\s*${arrow}\\s*│`).test(line));

function mountSidebar(ownedElsewhere: ReadonlySet<string> = new Set()) {
  let sessions = Array.from({ length: 30 }, (_, index) => new Session({
    id: `scroll-${index}`, name: `Session ${String(index).padStart(2, '0')}`,
    timing: { conversationStartedAt: 30 - index, updatedAt: 30 - index },
  }));
  const allSessions = sessions;
  let selected = sessions[0]!;
  let height = 14;
  let collapsed = false;
  let added = 0;
  const deleted: Session[] = [];
  const refused: string[] = [];
  let focused = false;
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 30 });
  let frame = '';
  stdout.on('data', chunk => { if (chunk.toString().trim()) frame = stripAnsi(chunk.toString()); });
  const view = () => <Box height={height} width={40}>
    <Sidebar sessions={sessions} currSession={selected} selectSession={session => {
      selected = session;
      app.rerender(view());
    }} focusDraftSession={() => { added++; }} deleteSession={session => { deleted.push(session); sessions = sessions.filter(item => item !== session); app.rerender(view()); }}
      renameSession={(session, name) => session.setName(name)} onFocusChange={value => { focused = value; }} collapsed={collapsed}
      ownedElsewhere={ownedElsewhere} onRefuse={(session, action) => { refused.push(`${session.getName()} ${action}`); }} />
  </Box>;
  const app = renderApp(view(), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await app.waitUntilRenderFlush();
  };
  const type = async (input: string) => { stdin.write(input); if (input === '\x1b') await new Promise(resolve => setTimeout(resolve, 60)); await flush(); };
  return {
    flush, type,
    frame: () => frame,
    selected: () => selected,
    added: () => added,
    deleted: () => deleted,
    refused: () => refused,
    focused: () => focused,
    async manage() {
      const row = frame.split('\n').findIndex(line => line.includes('manage session'));
      expect(row).toBeGreaterThanOrEqual(0);
      pressAt({ col: 3, line: row }); releaseAt({ col: 3, line: row }); await flush();
    },
    async wheel(direction: 'up' | 'down', column = 3, line?: number) {
      const target = line ?? frame.split('\n').findIndex(row => row.includes('○'));
      await type(`\x1b[<${direction === 'up' ? 64 : 65};${column};${lineToRow(target)}M`);
    },
    async resize(next: number) { height = next; app.rerender(view()); await flush(); },
    async hover(marker: string) {
      const row = frame.split('\n').findIndex(line => line.includes(marker));
      moveAt({ col: 3, line: row }); await flush();
    },
    async click(marker: string, offset = 0) {
      const lines = frame.split('\n');
      const row = lines.findIndex(line => line.includes(marker));
      expect(row).toBeGreaterThanOrEqual(0);
      const col = lines[row]!.indexOf(marker) + offset;
      pressAt({ col, line: row }); releaseAt({ col, line: row }); await flush();
    },
    async collapse() { collapsed = true; app.rerender(view()); await flush(); },
    async keepFirst(count: number) {
      sessions = sessions.slice(0, count);
      if (!sessions.includes(selected)) selected = sessions[0]!;
      app.rerender(view());
      await flush();
    },
    async close() {
      app.unmount();
      await app.waitUntilExit();
      stdin.destroy();
      stdout.destroy();
      for (const session of allSessions) await session.dispose();
    },
  };
}

describe('sidebar scrolling', () => {
  test('manage mode alone exposes inline delete controls, including clickable yes and no', async () => {
    const app = mountSidebar();
    try {
      await app.flush();
      expect(app.frame()).toMatch(/manage session\s+ctrl\+f/);
      expect(app.frame()).not.toContain('search:');
      const firstSessionRow = app.frame().split('\n').findIndex(line => line.includes('Session 00'));
      await app.hover('Session 00');
      expect(app.frame()).not.toContain('×');
      await app.manage();
      expect(app.frame()).toContain('search: ▌__');
      expect(app.frame().split('\n')[firstSessionRow - 1]).toContain('search:');
      expect(app.frame().split('\n')[firstSessionRow]).toContain('Session 00');
      expect(app.frame()).not.toContain('manage session');
      await app.hover('Session 00');
      expect(app.frame()).toContain('×');
      expect(app.frame()).toContain('esc back');
      expect(app.frame()).not.toMatch(/\^d delete|\^r rename/);
      await app.click('×');
      expect(app.frame()).not.toContain('Session 00');
      expect(app.frame()).toContain('Delete session?');
      expect(app.frame()).toContain('y/n');
      await app.click('y/n', 2);
      expect(app.deleted()).toHaveLength(0);
      expect(app.frame()).not.toContain('y/n');
      expect(app.frame()).not.toContain('Delete session?');
      expect(app.frame()).toContain('Session 00');
      await app.click('×');
      await app.click('y/n');
      expect(app.deleted().map(session => session.getName())).toEqual(['Session 00']);
      expect(app.frame()).not.toContain('Session 00');
      await app.type('\x1b');
      expect(app.frame()).not.toContain('search:');
      expect(app.frame()).toContain('manage session');
      expect(app.frame().split('\n')[firstSessionRow]).toContain('Session 01');
      await app.hover('Session 01');
      expect(app.frame()).not.toContain('×');
    } finally { await app.close(); }
  });

  test('double-click renames in place, Enter confirms, and Escape cancels', async () => {
    const app = mountSidebar();
    try {
      await app.flush();
      await app.click('Session 00');
      await app.click('Session 00');
      expect(app.focused()).toBe(true);
      await app.type('Renamed');
      expect(app.frame()).toContain('Renamed');
      expect(app.frame()).not.toContain('Rename session');
      await app.type('\r');
      expect(app.selected().getName()).toBe('Renamed');
      await app.click('Renamed');
      await app.click('Renamed');
      await app.type('Discarded');
      await app.type('\x1b');
      expect(app.frame()).toContain('Renamed');
      expect(app.frame()).not.toContain('Discarded');
    } finally { await app.close(); }
  });

  test('wheel scrolling reaches the last session, keeps controls fixed, and clicks the visible row', async () => {
    const app = mountSidebar();
    try {
      await app.flush();
      const initial = app.frame();
      expect(initial).toContain('Session 00');
      expect(initial).not.toContain('Session 29');
      // The last row says more sessions are below, and a blank line keeps them off the controls.
      expect(arrowRow(initial)).toBe(true);
      expect(arrowRow(initial, '↑')).toBe(false);
      const footerLine = initial.split('\n').findIndex(line => line.includes('new session'));
      expect(initial.split('\n')[footerLine - 2]).toMatch(/^\s*│/);
      await app.wheel('down', 30); // Over chat, not the sidebar.
      await app.wheel('down', 3, 0); // Over the fixed header.
      expect(app.frame()).toBe(initial);
      await app.wheel('down');
      // Part way down, sessions are out of view on both sides.
      expect(arrowRow(app.frame(), '↑')).toBe(true);
      expect(arrowRow(app.frame())).toBe(true);
      for (let index = 0; index < 12; index++) await app.wheel('down');
      expect(app.frame()).toContain('Session 29');
      expect(app.frame()).not.toContain('Session 00');
      expect(arrowRow(app.frame(), '↑')).toBe(true);
      expect(app.frame().split('\n')[footerLine]).toContain('new session');
      expect(app.frame().split('\n')[0]).toContain('sirus');
      expect(arrowRow(app.frame())).toBe(false);
      const bottom = app.frame();
      await app.wheel('down');
      expect(app.frame()).toBe(bottom);
      const row = app.frame().split('\n').findIndex(line => line.includes('Session 29'));
      expect(pressAt({ col: 3, line: row })).toBe(true);
      expect(releaseAt({ col: 3, line: row })).toBe(true);
      await app.flush();
      expect(app.selected().getName()).toBe('Session 29');
      // Hidden rows must not intercept the fixed footer's click.
      pressAt({ col: 3, line: footerLine });
      releaseAt({ col: 3, line: footerLine });
      expect(app.added()).toBe(1);
      for (let index = 0; index < 12; index++) await app.wheel('up');
      expect(app.frame()).toContain('Session 00');
      expect(app.frame()).not.toContain('Session 29');
    } finally {
      await app.close();
    }
  });

  test('keyboard switching follows selection through wraparound, resize, and list removal', async () => {
    const app = mountSidebar();
    try {
      await app.flush();
      await app.type('\x1b[1;3A');
      expect(app.selected().getName()).toBe('Session 29');
      expect(app.frame()).toContain('Session 29');
      await app.resize(11);
      expect(app.frame()).toContain('Session 29');
      expect(app.frame()).toContain('new session');
      await app.type('\x1b[1;3B');
      expect(app.selected().getName()).toBe('Session 00');
      expect(app.frame()).toContain('Session 00');
      for (let index = 0; index < 12; index++) await app.type('\x1b[1;3B');
      expect(app.frame()).toContain('Session 12');
      await app.keepFirst(3);
      expect(app.frame()).toContain('Session 00');
      await app.resize(14);
      expect(app.frame()).toContain('Session 02');
      expect(arrowRow(app.frame())).toBe(false);
    } finally {
      await app.close();
    }
  });

  test('the collapsed sidebar can scroll and select sessions beyond the first page', async () => {
    const app = mountSidebar();
    try {
      await app.flush();
      await app.collapse();
      for (let index = 0; index < 12; index++) await app.wheel('down', 2);
      const rows = app.frame().split('\n').flatMap((line, index) => line.includes('○') ? [index] : []);
      expect(rows.length).toBeGreaterThan(0);
      pressAt({ col: 1, line: rows.at(-1)! });
      releaseAt({ col: 1, line: rows.at(-1)! });
      await app.flush();
      expect(app.selected().getName()).toBe('Session 29');
    } finally {
      await app.close();
    }
  });
});

function render(session: Session): string {
  return stripAnsi(renderToString(
    <SessionItem
      session={session}
      isSelected={false}
      onSelect={noOp}
      onDelete={noOp}
    />,
    { columns: 40 },
  ));
}

describe('sidebar header', () => {
  test('left-aligns the name and right-aligns the 12-hour clock with no subtitle', () => {
    const output = stripAnsi(renderToString(
      <Sidebar
        sessions={[]}
        currSession={null}
        selectSession={noOp}
        focusDraftSession={noOp}
        deleteSession={noOp}
        renameSession={noOp}
      />,
      { columns: 40 },
    ));
    const line = output.split('\n').find(candidate => candidate.includes('sirus'))!;
    const content = line.replace(/│$/, '');
    expect(output).not.toContain('agent workspace');
    expect(line).toMatch(/^ sirus/);
    expect(line).toMatch(/\d{1,2}:\d{2} (?:AM|PM)/);
    expect(content.trimEnd()).toMatch(/\d{1,2}:\d{2} (?:AM|PM)$/);
  });

  // The clock's place says what the update state asks of the user: to run
  // /update, or, once a newer version is installed, to restart into it. A
  // source checkout is updated with git, and keeps its clock.
  test.each([
    [{ kind: 'available', running: '1.0.0', installed: '1.0.0', latest: '1.2.13' }, '/update'],
    [{ kind: 'restart', running: '1.0.0', installed: '1.2.13', latest: '1.2.13' }, 'restart → 1.2.13'],
  ] as const)('shows %o as "%s" in the clock\'s place', (updateState, notice) => {
    const output = stripAnsi(renderToString(
      <Sidebar sessions={[]} currSession={null} selectSession={noOp} focusDraftSession={noOp}
        deleteSession={noOp} renameSession={noOp} updateState={updateState} />,
      { columns: 40 },
    ));
    const line = output.split('\n').find(candidate => candidate.includes('sirus'))!;
    expect(line).toBe(` sirus ${' '.repeat(23 - 'sirus'.length - notice.length - 1)}${notice} │`);
  });

  test.each([
    { kind: 'source', running: '1.0.0' },
    { kind: 'current', running: '1.2.13', installed: '1.2.13', latest: '1.2.13' },
  ] as const)('keeps the clock for %o', updateState => {
    const output = stripAnsi(renderToString(
      <Sidebar sessions={[]} currSession={null} selectSession={noOp} focusDraftSession={noOp}
        deleteSession={noOp} renameSession={noOp} updateState={updateState} />,
      { columns: 40 },
    ));
    expect(output).toMatch(/^ sirus +\d{1,2}:\d{2} (?:AM|PM) │/m);
  });

  test('formats midnight and afternoon with AM/PM', () => {
    expect(formatSidebarTime(new Date(2026, 0, 1, 0, 5))).toBe('12:05 AM');
    expect(formatSidebarTime(new Date(2026, 0, 1, 13, 7))).toBe('1:07 PM');
  });
});

describe('sidebar session metadata', () => {
  test('formats recent activity compactly', () => {
    const now = Date.UTC(2026, 8, 4, 12, 0, 0);
    expect(formatRelativeTime(now - 20_000, now)).toBe('now');
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5m');
    expect(formatRelativeTime(now - 3 * 60 * 60_000, now)).toBe('3h');
    expect(formatRelativeTime(now - 2 * 24 * 60 * 60_000, now)).toBe('2d');
    expect(formatRelativeTime(0, now)).toBe('');
  });

  test('sorts by latest activity without mutating the source list', () => {
    const older = Session.fromSnapshot({ ...new Session({ name: 'Older' }).toSnapshot(), updatedAt: 9_000, conversationStartedAt: 1_000 });
    const newer = Session.fromSnapshot({ ...new Session({ name: 'Newer' }).toSnapshot(), updatedAt: 2_000, conversationStartedAt: 2_000 });
    const source = [older, newer];
    expect(sessionsByRecency(source)).toEqual([older, newer]);
    expect(source).toEqual([older, newer]);
  });

  test('shows the session name and activity time on one line without its directory', () => {
    const session = new Session({ id: 'work', name: 'Work', directory: '/projects/sirus-harness', timing: { updatedAt: 1_000 } });
    const output = stripAnsi(renderToString(
      <SessionItem
        session={session}
        isSelected={false}
        onSelect={noOp}
        onDelete={noOp}
        now={61_000}
      />,
      { columns: 40 },
    ));
    expect(output).toContain('Work');
    expect(output).not.toContain('sirus-harness');
    expect(output).toContain('1m');
    expect(output.trim().split('\n')).toHaveLength(1);
  });

  test('shows a session name an agent chose as plain text', () => {
    const session = new Session({ id: 'named', timing: { updatedAt: 1_000 } });
    session.setName('Fix\x07 the \x1b]8;;https://elsewhere.example\x1b\\loader\x1b]8;;\x1b\\');
    const output = renderToString(
      <SessionItem session={session} isSelected={false} onSelect={noOp} onDelete={noOp} now={61_000} />,
      { columns: 40 },
    );
    expect(output).not.toMatch(/\x07|\x1b\]/);
    expect(stripAnsi(output)).toContain('Fix the loader');
  });

  test('sanitizes a rename draft without changing its stored value', () => {
    const session = new Session({ id: 'rename-control' });
    const text = 'Fix\x07 loader';
    const output = renderToString(<SessionItem session={session} isSelected onSelect={noOp} onDelete={noOp}
      rename={{ text, cursor: text.length, selected: true }} />, { columns: 40 });
    expect(output).not.toContain('\x07');
    expect(stripAnsi(output)).toContain('Fix loader');
    expect(text).toBe('Fix\x07 loader');
  });
});

describe('sidebar session status', () => {
  test('maps idle, working, and error to the requested symbols and colors', () => {
    expect(SESSION_STATUS_APPEARANCE).toEqual({
      idle: { symbol: '○', color: theme.textSubtle },
      unread: { symbol: '●', color: theme.textSubtle },
      working: { symbol: '⠋', color: theme.pending },
      attention: { symbol: '!', color: theme.pending },
      error: { symbol: '●', color: theme.danger },
      elsewhere: { symbol: '◐', color: theme.textMuted },
      unreadable: { symbol: '✕', color: theme.danger },
    });
  });

  test('marks a session whose file cannot be opened above anything else', () => {
    expect(sessionStatusAppearance('idle', true, true, true, true)).toBe(SESSION_STATUS_APPEARANCE.unreadable);
  });

  test('marks a session another window owns, unless it needs the user here', () => {
    expect(sessionStatusAppearance('idle', true, false, true)).toBe(SESSION_STATUS_APPEARANCE.elsewhere);
    expect(sessionStatusAppearance('idle', false, true, true)).toBe(SESSION_STATUS_APPEARANCE.attention);
    const session = new Session({ name: 'Shared' });
    const shown = stripAnsi(renderToString(<SessionItem session={session} isSelected={false} onSelect={noOp}
      onDelete={noOp} ownedElsewhere />, { columns: 26 }));
    expect(shown).toContain('◐ Shared');
  });

  test('uses filled grey only for unread idle sessions', () => {
    expect(sessionStatusAppearance('idle', true)).toEqual({
      symbol: '●',
      color: theme.textSubtle,
    });
    expect(sessionStatusAppearance('working', true)).toBe(SESSION_STATUS_APPEARANCE.working);
    expect(sessionStatusAppearance('error', true)).toBe(SESSION_STATUS_APPEARANCE.error);
  });

  test('shows an empty circle while idle', () => {
    expect(render(new Session({ name: 'Idle' }))).toContain('○ Idle');
  });

  test('shows a spinner while working and a filled circle after an error', async () => {
    const model = 'sidebar-status-model';
    let finish!: () => void;
    let started!: () => void;
    // Starting a runtime is asynchronous now, so wait for the turn itself.
    const running = new Promise<void>(resolve => { started = resolve; });
    bindScriptedRuntime(model, async () => {
      started();
      await new Promise<void>(resolve => { finish = resolve; });
      throw new Error('runtime failed');
    });
    const session = new Session({ id: 'status-id', name: 'Active', model });

    const turn = session.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Go' }] });
    await running;
    expect(render(session)).toContain('⠋ Active');

    finish();
    await expect(turn).rejects.toThrow('runtime failed');
    expect(render(session)).toContain('● Active');

    session.dispose();
    unbindRuntime(model);
  });
});


describe('sidebar management', () => {
  test.each(['search', 'rename', 'delete'])('Escape unwinds %s before returning to the conversation', async mode => {
    const app = mountSidebar();
    try {
      await app.flush();
      await app.manage();
      await app.type('Session 12');
      if (mode === 'rename') {
        await app.type('\x12');
        await app.type('Discarded rename');
        expect(app.frame()).toContain('Discarded rename');
      } else if (mode === 'delete') {
        await app.type('\x04');
        expect(app.frame()).toContain('Delete session?');
      }
      await app.type('\x1b');
      if (mode !== 'search') {
        expect(app.focused()).toBe(true);
        expect(app.frame()).toContain('search: Session 12▌');
        expect(app.frame()).toContain('Session 12');
        expect(app.frame()).not.toContain('Discarded rename');
        expect(app.frame()).not.toContain('Delete session?');
        await app.type('\x1b');
      }
      expect(app.selected().getName()).toBe('Session 00');
      expect(app.deleted()).toHaveLength(0);
      expect(app.focused()).toBe(false);
      expect(app.frame()).not.toContain('search:');
      expect(app.frame()).toContain('manage session');
      expect(app.frame()).not.toContain('Discarded rename');
      expect(app.frame()).not.toContain('Delete session?');
    } finally { await app.close(); }
  });

  test('does not type what the terminal reports into the search', async () => {
    const app = mountSidebar();
    try {
      await app.flush();
      await app.manage();
      // The kitty keyboard protocol's answer to Ink's query, as Ink can hand it on.
      await app.type('\x1b[?1u');
      await app.type('Session 12');
      expect(app.frame()).toContain('search: Session 12▌');
    } finally {
      await app.close();
    }
  });

  test('filters by typing, renames, and requires confirmation to delete', async () => {
    const app = mountSidebar();
    try {
      await app.flush();
      await app.manage();
      expect(app.focused()).toBe(true);
      await app.type('Session 12');
      expect(app.frame()).toContain('Session 12');
      expect(app.frame()).not.toContain('Session 00');
      await app.type('\x04');
      expect(app.frame()).toContain('y/n');
      expect(app.frame()).toContain('Delete session?');
      expect(app.deleted()).toHaveLength(0);
      await app.type('\r');
      expect(app.deleted()).toHaveLength(0);
      await app.type('\x12');
      await app.type('\x15');
      await app.type('Changed name');
      await app.type('\r');
      await app.type('\x15');
      await app.type('Changed name');
      expect(app.frame()).toContain('Changed name');
      await app.type('\x15');
      await app.type('Session 10');
      await app.type('\x04');
      await app.type('y');
      expect(app.deleted().map(session => session.getName())).toEqual(['Session 10']);
      await app.type('\x1b');
      expect(app.focused()).toBe(false);
    } finally { await app.close(); }
  });

  test('refuses to rename or delete a session another window owns, and renames and deletes the others', async () => {
    const app = mountSidebar(new Set(['scroll-12']));
    try {
      await app.flush();
      await app.manage();
      await app.type('Session 12');
      await app.type('\x12');
      // No editing begins on it: the search box is still what takes the keys.
      expect(app.refused()).toEqual(['Session 12 renamed']);
      expect(app.frame()).toContain('search: Session 12▌');
      await app.type('\x04');
      expect(app.refused()).toEqual(['Session 12 renamed', 'Session 12 deleted']);
      expect(app.frame()).not.toContain('Delete session?');
      expect(app.deleted()).toHaveLength(0);
      // Another session is not refused.
      await app.type('\x15');
      await app.type('Session 13');
      await app.type('\x12');
      await app.type('Fresh name');
      expect(app.frame()).toContain('Fresh name');
      expect(app.refused()).toHaveLength(2);
    } finally { await app.close(); }
  });

  test('groups the current project first and orders each project by activity', () => {
    const current = new Session({ directory: '/project', timing: { updatedAt: 20 } });
    const recentCurrent = new Session({ directory: '/project', timing: { updatedAt: 30 } });
    const other = new Session({ directory: '/other', timing: { updatedAt: 40 } });
    expect(sessionsByRecency([other, current, recentCurrent], '/project')).toEqual([recentCurrent, current, other]);
  });

  test('marks approvals and questions as needing the user', async () => {
    const session = new Session({ id: 'needs-user', name: 'Waiting' });
    const context = { sessionId: session.getId(), requester: { participant: 'sirus' } };
    const approvalController = new AbortController();
    const approval = requestPermission(context, {
      toolCall: toolCallBlockFrom({ toolCallId: 'call', title: 'Edit file', kind: 'edit', status: 'pending' }),
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    }, approvalController.signal);
    expect(render(session)).toContain('! Waiting');
    expect(render(session)).not.toContain('needs you');
    approvalController.abort();
    await approval;
    const questionController = new AbortController();
    const question = requestAnswers(context, {
      sessionId: session.getId(), mode: 'form', message: 'Which?', requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    }, questionController.signal);
    expect(render(session)).toContain('! Waiting');
    expect(render(session)).not.toContain('needs you');
    questionController.abort();
    await question;
    expect(render(session)).toContain('○ Waiting');
    await session.dispose();
  });
});

describe('resume picker', () => {
  test('defaults to this project and searches by name or id, with an all-project toggle', async () => {
    const local = new Session({ id: 'local-id', name: 'Local \x07history', directory: '/project' });
    const other = new Session({ id: 'remote-id', name: 'Other history', directory: '/other' });
    let selected: Session | undefined;
    let closed = false;
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = Object.assign(new PassThrough(), { columns: 90, rows: 24 });
    let frame = '';
    stdout.on('data', chunk => { if (chunk.toString().trim()) frame = stripAnsi(chunk.toString()); });
    const app = renderApp(<ResumePicker sessions={[local, other]} directory="/project"
      onSelect={session => { selected = session; }} onClose={() => { closed = true; }} />, {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await app.waitUntilRenderFlush(); };
    const type = async (input: string) => { stdin.write(input); if (input === '\x1b') await new Promise(resolve => setTimeout(resolve, 60)); await flush(); };
    try {
      await flush();
      expect(frame).toContain('Local history');
      expect(frame).not.toContain('\x07');
      expect(frame).not.toContain('Other history');
      await type('\t');
      expect(frame).toContain('Other history');
      await type('remote-id');
      expect(frame).not.toContain('Local history');
      await type('\r');
      expect(selected).toBe(other);
      await type('\x1b');
      expect(closed).toBe(true);
    } finally {
      app.unmount(); await app.waitUntilExit(); stdin.destroy(); stdout.destroy();
      await local.dispose(); await other.dispose();
    }
  });
});
