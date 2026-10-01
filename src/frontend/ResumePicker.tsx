import { useRef, useState } from 'react';
import { Box, Text, useInput, useStdout, type DOMElement } from 'ink';
import { cannotOpen, formatRelativeTime, matchesSession, sessionsByRecency, useListedSessions, type SessionListing } from './Sidebar';
import { useClickable } from './interaction/clickable';
import { isTerminalReport } from './chat/editor';
import { theme } from './styles/theme';
import type { Claimant } from '../persistence/sessionOwners';
import { terminalText } from './terminal/text';

function ResumeRow<T extends SessionListing>({ session, selected, onSelect, ownedElsewhere }: {
  session: T; selected: boolean; onSelect: (session: T) => void; ownedElsewhere: boolean;
}) {
  const ref = useRef<DOMElement>(null);
  const hovered = useClickable(ref, () => onSelect(session));
  return <Box ref={ref} flexDirection="column" flexShrink={0}>
    <Text color={selected || hovered ? theme.highlight : theme.text} bold={selected} wrap="truncate-end">
      {selected ? '› ' : '  '}{terminalText(session.getName())} · {formatRelativeTime(session.getLastActivity())}{cannotOpen(session) ? ' · can\'t be opened' : ownedElsewhere ? ' · open in another window' : ''}
    </Text>
    <Text color={theme.textSubtle} wrap="truncate-middle">  {terminalText(session.getDirectory())}</Text>
  </Box>;
}

export default function ResumePicker<T extends SessionListing>({ sessions, directory, initialQuery = '', onSelect, onClose, ownedElsewhere }: {
  sessions: readonly T[];
  directory: string;
  initialQuery?: string;
  onSelect: (session: T) => void;
  onClose: () => void;
  // The sessions another Sirus window owns, which open read-only here.
  ownedElsewhere?: ReadonlySet<Claimant>;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [allProjects, setAllProjects] = useState(false);
  const [selected, setSelected] = useState(0);
  const { stdout } = useStdout();
  useListedSessions(sessions);
  const matches = sessionsByRecency(sessions, directory).filter(session =>
    (allProjects || session.getDirectory() === directory) && matchesSession(session, query));
  const index = Math.min(selected, Math.max(0, matches.length - 1));
  const visibleRows = Math.max(1, Math.floor(((stdout.rows ?? 24) - 9) / 2));
  const offset = Math.max(0, index - visibleRows + 1);
  const toggle = () => { setAllProjects(previous => !previous); setSelected(0); };
  const toggleRef = useRef<DOMElement>(null);
  const toggleHovered = useClickable(toggleRef, toggle);

  useInput((input, key) => {
    if (isTerminalReport(input, key)) return;
    if (key.escape) { onClose(); return; }
    if (key.tab) { toggle(); return; }
    if (key.ctrl && input === 'u') { setQuery(''); setSelected(0); return; }
    if (key.ctrl || key.meta) return;
    if (key.upArrow || key.downArrow) {
      if (matches.length) setSelected((index + (key.upArrow ? -1 : 1) + matches.length) % matches.length);
    } else if (key.return) {
      if (matches[index]) onSelect(matches[index]);
    } else if (key.backspace || key.delete) { setQuery(previous => [...previous].slice(0, -1).join('')); setSelected(0); }
    else if (!key.leftArrow && !key.rightArrow && !key.pageUp && !key.pageDown && !key.home && !key.end) {
      setQuery(previous => previous + input);
      setSelected(0);
    }
  });

  return <Box flexGrow={1} minWidth={0} flexDirection="column" padding={1}>
    <Text bold color={theme.accent}>Resume session</Text>
    <Box ref={toggleRef} marginTop={1}>
      <Text color={toggleHovered ? theme.highlight : theme.textMuted} wrap="truncate-middle">
        {allProjects ? 'All projects' : `This project: ${terminalText(directory)}`} · tab to toggle
      </Text>
    </Box>
    <Box marginBottom={1}><Text color={theme.text}>Search name, id or directory: {terminalText(query)}▌</Text></Box>
    {matches.length === 0 ? <Text color={theme.textMuted}>No matching sessions. Try another search or show all projects.</Text> :
      matches.slice(offset, offset + visibleRows).map((session, row) => <ResumeRow
        key={session.getId()} session={session} selected={offset + row === index} onSelect={onSelect}
        ownedElsewhere={ownedElsewhere?.has(session.getId()) ?? false} />)}
    <Box marginTop={1}><Text color={theme.textMuted}>↑↓ select · enter resume · esc cancel{matches.length ? ` · ${index + 1}/${matches.length}` : ''}</Text></Box>
  </Box>;
}
