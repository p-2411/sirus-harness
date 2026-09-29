import { useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import { theme } from './styles/theme';
import { terminalText } from './terminal/text';
import { useExitConfirmation } from './chat/exitConfirmation';
import { isTerminalReport } from './chat/editor';
import type { SessionFileProblem } from '../persistence/sessions';

// What shows where a conversation would, for a listed session whose file
// this build could not make a session of: which file, what went wrong, and
// what can be done about it. The file is left as it is, so there is nothing
// to type into; the sidebar still switches sessions and deletes this one, and
// Ctrl+C twice quits, as it does everywhere else.
export default function UnreadableSession({ name, problem, active }: {
  name: string;
  problem: SessionFileProblem;
  active: boolean;
}) {
  const { exit } = useApp();
  const exitConfirmation = useExitConfirmation();
  const [exitHint, setExitHint] = useState(false);
  useInput((input, key) => {
    if (isTerminalReport(input, key)) return;
    if (key.ctrl && input === 'c') {
      if (exitConfirmation.confirms()) exit();
      else {
        exitConfirmation.arm();
        setExitHint(true);
      }
      return;
    }
    exitConfirmation.disarm();
    setExitHint(false);
  }, { isActive: active });
  return (
    <Box flexDirection="column" flexGrow={1} paddingX={3} paddingY={1}>
      <Text color={theme.danger} bold>{terminalText(name)} can't be opened</Text>
      <Box flexDirection="column" marginTop={1}>
        <Text color={theme.textMuted}>Its file</Text>
        <Text>{terminalText(problem.file)}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text color={theme.textMuted}>What went wrong</Text>
        <Text>{terminalText(problem.reason)}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text color={theme.textMuted}>What you can do</Text>
        <Text>Fix the file, and Sirus opens the session once it can read it. Or delete it: remove the file, or delete the session from the sidebar (ctrl+f, then ctrl+d).</Text>
      </Box>
      {exitHint && <Box marginTop={1}><Text color={theme.textMuted}>ctrl+c again to exit</Text></Box>}
    </Box>
  );
}
