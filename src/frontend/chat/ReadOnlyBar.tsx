import { Box, Text, useInput } from 'ink';
import { theme } from '../styles/theme';
import { InputFeedback } from './InputRows';
import { useExitConfirmation } from './exitConfirmation';
import { isTerminalReport } from './editor';
import type { Feedback } from '../../commands/feedback';
import type { ParticipantColors } from '../MentionText';

// What takes the input bar's place on a session another Sirus window owns.
// The conversation can be read here as that window saves it, and nothing typed
// here could reach it: there is no draft, no command and no approval to answer.
// Reading and leaving still work, as they do above it: the arrows change the
// agent shown, which is this window's own place in it and is never saved, and
// Ctrl+C twice quits.
export function ReadOnlyBar({ feedback, participantColors, onSelectAgent, onExit, onExitHint }: {
  feedback: Feedback | null;
  participantColors: ParticipantColors;
  onSelectAgent?: (direction: -1 | 1) => void;
  onExit: () => void;
  onExitHint: () => void;
}) {
  const exitConfirmation = useExitConfirmation();
  useInput((input, key) => {
    if (isTerminalReport(input, key)) return;
    if (key.ctrl && input === 'c') {
      if (exitConfirmation.confirms()) onExit();
      else {
        exitConfirmation.arm();
        onExitHint();
      }
      return;
    }
    exitConfirmation.disarm();
    if (onSelectAgent && !key.ctrl && !key.meta && !key.shift && (key.leftArrow || key.rightArrow)) {
      onSelectAgent(key.leftArrow ? -1 : 1);
    }
  });
  return (
    <>
      <InputFeedback feedback={feedback} participantColors={participantColors} />
      <Box borderStyle="round" borderColor={theme.border} paddingX={1} marginX={1} flexShrink={0}>
        <Text color={theme.textMuted} wrap="truncate-end">
          Open in another Sirus window · read-only here until that window is closed
        </Text>
      </Box>
    </>
  );
}
