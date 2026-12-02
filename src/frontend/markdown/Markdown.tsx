import { useMemo } from 'react';
import { Box } from 'ink';
import type { ParticipantColors } from '../MentionText';
import { renderBlock } from './blockRenderers';
import { lexMarkdown } from './parser';
import { terminalText } from '../terminal/text';

interface MarkdownProps {
  children: string;
  participantColors?: ParticipantColors;
}

export function Markdown({ children, participantColors }: MarkdownProps) {
  const tokens = useMemo(() => lexMarkdown(terminalText(children)), [children]);
  const context = { compact: false, participantColors };

  return (
    <Box flexDirection="column">
      {tokens.map((token, index) => renderBlock(token, `block-${index}`, context))}
    </Box>
  );
}
