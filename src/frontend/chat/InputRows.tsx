import { Box, Text } from 'ink';
import { theme } from '../styles/theme';
import { singleLine, terminalText } from '../terminal/text';
import { MentionText, type ParticipantColors } from '../MentionText';
import { Markdown } from '../markdown/Markdown';
import { characterCount } from './editor';
import type { Feedback } from '../../commands/feedback';

const FEEDBACK_ICONS: Partial<Record<Feedback['kind'], string>> = {
  success: '✓',
  warning: '!',
  error: '!',
};

export function InputFeedback({ feedback, participantColors }: {
  feedback: Feedback | null;
  participantColors?: ParticipantColors;
}) {
  if (!feedback) return null;
  const iconColor = feedback.kind === 'success'
    ? theme.success
    : feedback.kind === 'error' ? theme.danger
      : feedback.kind === 'warning' ? theme.pending : theme.accentSoft;
  const icon = feedback.showIcon === false ? undefined : FEEDBACK_ICONS[feedback.kind];
  if (feedback.markdown) {
    return (
      <Box paddingX={3} flexShrink={0} flexDirection="column">
        <Markdown participantColors={participantColors}>{feedback.text}</Markdown>
      </Box>
    );
  }
  return (
    <Box paddingX={3} flexShrink={0}>
      {icon && <Text color={iconColor}>{icon}</Text>}
      <Text color={feedback.kind === 'error' ? theme.danger : feedback.kind === 'warning' ? theme.pending : theme.textMuted}>
        {icon ? ' ' : ''}<MentionText colors={participantColors}>{terminalText(feedback.text)}</MentionText>
      </Text>
    </Box>
  );
}

export function QueuedRow({ messages, participantColors }: {
  messages: readonly string[];
  participantColors?: ParticipantColors;
}) {
  if (messages.length === 0) return null;
  return (
    <Box paddingX={3} flexDirection="column" flexShrink={0}>
      {messages.map((message, index) => (
        <Box key={index} justifyContent="space-between">
          <Text color={theme.textMuted} wrap="truncate-end">
            <Text color={theme.textSubtle}>⋮ </Text>
            <MentionText colors={participantColors}>{singleLine(message)}</MentionText>
          </Text>
        </Box>
      ))}
    </Box>
  );
}

function EntryText({ value, masked }: { value: string; masked: boolean }) {
  return <Text color={theme.text}>{masked ? '•'.repeat(characterCount(value)) : value}</Text>;
}

export function EntryInput({ prompt, value, masked }: {
  prompt: string;
  value: string;
  masked: boolean;
}) {
  return (
    <Box>
      <Text color={theme.accentSoft}>›{' '}</Text>
      <Text color={theme.textMuted}>{prompt}:{' '}</Text>
      <EntryText value={value} masked={masked} />
      <Text color={theme.accentSoft}>▌</Text>
    </Box>
  );
}
