import { Box, Text } from 'ink';
import type { CommandMenuEntry } from '../../commands/types';
import { theme } from '../styles/theme';
import { terminalText } from '../terminal/text';

export function moveSelection(selected: number, delta: number, length: number): number {
  if (length === 0) return 0;
  return (selected + delta + length) % length;
}

export function moveInWindow(
  position: { selected: number; offset: number },
  delta: number,
  length: number,
  visible: number,
): { selected: number; offset: number } {
  const selected = moveSelection(position.selected, delta, length);
  const offset = selected < position.offset ? selected
    : selected >= position.offset + visible ? selected - visible + 1
    : position.offset;
  return { selected, offset: Math.min(offset, Math.max(0, length - visible)) };
}

export function SelectMenu({
  items,
  selected,
}: {
  items: readonly CommandMenuEntry[];
  selected: number;
}) {
  if (items.length === 0) return null;
  const choices = items.filter(item => item.type === 'item');
  const column = Math.max(0, ...choices.map(item => item.label.length + (item.current ? 2 : 0))) + 2;
  let choiceIndex = -1;

  return (
    <Box flexDirection="column" paddingX={2} marginX={1} flexShrink={0} position="static">
      {items.map(item => {
        if (item.type === 'info') {
          return <Text key={item.key} color={theme.textMuted}>{terminalText(item.label)}</Text>;
        }
        if (item.type === 'heading') {
          return (
            <Box key={item.key} marginTop={choiceIndex >= 0 ? 1 : 0}>
              <Text color={theme.textMuted} bold>{item.label}</Text>
            </Box>
          );
        }
        choiceIndex++;
        const active = choiceIndex === selected;
        const label = item.current ? `${item.label} ✓` : item.label;
        return (
          <Box key={item.key}>
            <Box width={2} flexShrink={0}>
              <Text color={active ? theme.accent : theme.textSubtle}>{active ? '› ' : '  '}</Text>
            </Box>
            <Box flexShrink={0} {...(item.description ? { width: column } : {})}>
              <Text color={active ? theme.accent : theme.text}>{label}</Text>
            </Box>
            {item.description && <Text color={theme.textMuted} wrap="truncate-end">{item.description}</Text>}
          </Box>
        );
      })}
    </Box>
  );
}
