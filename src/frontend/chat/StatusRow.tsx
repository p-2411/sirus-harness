import { Box, Text } from 'ink';
import { theme } from '../styles/theme';
import { singleLine } from '../terminal/text';
import { CONTEXT_LOW_PERCENT, contextPercent, formatTokens, type ContextUsage } from '../../agent_runtime/usage';
import { PERMISSION_MODE_NAMES } from '../../agent_runtime/permissions/policy';
import type { PermissionMode } from '../../agent_runtime/types';

const MODE_COLORS: Record<PermissionMode, string> = {
  ask: theme.textMuted,
  auto: theme.pending,
  bypass: theme.danger,
};

export interface StatusRowProps {
  permissionMode?: PermissionMode;
  modeNotice?: string | null;
  model?: string;
  thinkingLevel?: string;
  contextUsage?: ContextUsage | null;
  tasksVisible?: boolean;
}

export function contextGauge(usage: ContextUsage): { text: string; tone: 'subtle' | 'warning' | 'danger' } {
  const percent = contextPercent(usage);
  const low = percent !== null && percent >= CONTEXT_LOW_PERCENT;
  return {
    text: `ctx ${formatTokens(usage.tokens)}${low ? ` · ${100 - (percent ?? 0)}% left · /compact` : percent !== null ? ` (${percent}%)` : ''}`,
    tone: percent !== null && percent >= 95 ? 'danger' : low ? 'warning' : 'subtle',
  };
}

const GAUGE_COLORS = { subtle: theme.textSubtle, warning: theme.pending, danger: theme.danger } as const;

function ContextGauge({ usage }: { usage: ContextUsage }) {
  const { text, tone } = contextGauge(usage);
  return <Text color={GAUGE_COLORS[tone]} dimColor={tone === 'subtle'}>{text}</Text>;
}

export function shownThinkingLevel(session: {
  getOfferedThinkingLevels(name?: string): readonly string[] | null;
  getThinkingLevel(name?: string): string | undefined;
  getModelThinkingDefault(name?: string): string | undefined;
}, name: string): string | undefined {
  return session.getOfferedThinkingLevels(name)?.length === 0 ? undefined
    : session.getThinkingLevel(name) ?? session.getModelThinkingDefault(name);
}

export function StatusRow({
  permissionMode,
  modeNotice,
  model,
  thinkingLevel,
  contextUsage,
  tasksVisible,
}: StatusRowProps) {
  return (
    <Box paddingX={3} height={1} flexShrink={0} justifyContent="space-between">
      <Box>
        {permissionMode && (
          <Text color={MODE_COLORS[permissionMode]} wrap="truncate-end">
            {PERMISSION_MODE_NAMES[permissionMode]}
            {modeNotice && <Text color={theme.textSubtle} dimColor> · {singleLine(modeNotice)}</Text>}
            <Text color={theme.textSubtle}> · shift+tab</Text>
          </Text>
        )}
        {tasksVisible !== undefined && (
          <Text color={theme.textSubtle}>{permissionMode ? ' · ' : ''}ctrl+t to {tasksVisible ? 'hide' : 'show'} tasks</Text>
        )}
      </Box>
      <Box flexShrink={0} marginLeft={1}>
        {contextUsage && <ContextGauge usage={contextUsage} />}
        {contextUsage && model && <Text color={theme.textSubtle} dimColor> · </Text>}
        {model && (
          <Text color={theme.textSubtle} dimColor>
            {singleLine(model)}{thinkingLevel ? ` · ${singleLine(thinkingLevel)}` : ''}
          </Text>
        )}
      </Box>
    </Box>
  );
}
