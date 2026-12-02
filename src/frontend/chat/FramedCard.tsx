import type { ReactNode } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../styles/theme';
import { terminalText } from '../terminal/text';

export interface TitlePart {
  text: string;
  color?: string;
  bold?: boolean;
}

export function titleText(parts: readonly TitlePart[]): string {
  return parts.map(part => part.text).join('');
}

function Rule({ color }: { color: string }) {
  return (
    <Box flexGrow={1} flexShrink={1} flexBasis={0} minWidth={1} height={1} overflow="hidden">
      <Text color={color}>{'─'.repeat(400)}</Text>
    </Box>
  );
}

export function FramedCard({ tone, title, right, footer, children }: {
  tone: string;
  title: readonly TitlePart[];
  right?: string;
  footer: string;
  children: ReactNode;
}) {
  return (
    <Box flexDirection="column" marginX={1} flexShrink={0}>
      <Box height={1}>
        <Text color={tone}>╭─ </Text>
        <Box flexShrink={1}>
          <Text wrap="truncate-end">
            {title.map((part, index) => (
              <Text key={index} color={part.color ?? theme.text} bold={part.bold}>{terminalText(part.text)}</Text>
            ))}
          </Text>
        </Box>
        <Text> </Text>
        <Rule color={tone} />
        {right && <Text color={theme.textSubtle}> {terminalText(right)}</Text>}
        <Text color={tone}> ─╮</Text>
      </Box>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderTop={false}
        borderBottom={false}
        borderColor={tone}
        paddingX={1}
        paddingY={1}
      >
        {children}
      </Box>
      <Box height={1}>
        <Text color={tone}>╰─ </Text>
        <Box flexShrink={1}>
          <Text color={theme.textSubtle} wrap="truncate-end">{terminalText(footer)}</Text>
        </Box>
        <Text> </Text>
        <Rule color={tone} />
        <Text color={tone}>╯</Text>
      </Box>
    </Box>
  );
}
