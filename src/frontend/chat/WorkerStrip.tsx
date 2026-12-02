import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../styles/theme';
import { toolLine } from './toolCalls';
import { subagentColors } from './ChatMessage';
import { singleLine } from '../terminal/text';
import { workerAge } from '../../commands/agents/behavior';
import {
  getSubagentsVersion,
  subscribeSubagents,
  type SubagentRun,
} from '../../agent_runtime/tools/subagents';
import type { SubagentStatus, ToolCallBlock } from '../../agent_runtime/types';

const TOOL_TITLE_LENGTH = 32;

const FINISHED_LINGER_MS = 1000;

export function stripWorkers(
  workers: readonly SubagentRun[],
  now: number = Date.now(),
): SubagentRun[] {
  return workers
    .filter(run => !run.dismissed
      && (run.status === 'working' || now - (run.finishedAt ?? 0) < FINISHED_LINGER_MS))
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

export interface WorkerSelection {
  runs: readonly SubagentRun[];
  index: number;
}

function workerActivity(run: SubagentRun): string {
  if (run.status !== 'working') return run.status;
  const call = [...run.content]
    .reverse()
    .find((block): block is ToolCallBlock => block.type === 'tool_call');
  return call ? toolLine(call, TOOL_TITLE_LENGTH) : 'starting';
}

function WorkerLine({ run, now, selected, position }: {
  run: SubagentRun;
  now: number;
  selected: boolean;
  position: string | null;
}) {
  const finished = run.status !== 'working';
  return (
    <Text wrap="truncate-end" dimColor={finished}>
      <Text color={theme.accent}>{selected ? '› ' : '  '}</Text>
      {position && <Text color={theme.textSubtle}>{position} </Text>}
      <Text color={subagentColors[run.status]}>●</Text>
      <Text color={theme.textMuted}> {singleLine(run.name ?? run.id)}</Text>
      <Text color={theme.textSubtle}> · {singleLine(run.model)}{run.thinkingLevel ? ` ${run.thinkingLevel}` : ''}</Text>
      <Text color={theme.textSubtle}> · {workerAge(run, now)}</Text>
      <Text color={theme.textSubtle}> · {singleLine(workerActivity(run))}</Text>
      {run.description && <Text color={theme.textSubtle}> · {singleLine(run.description)}</Text>}
      {run.branch && <Text color={theme.textSubtle}> · {singleLine(run.branch)}</Text>}
    </Text>
  );
}

export function WorkerStrip({ workers, selection }: {
  workers: readonly SubagentRun[];
  selection?: WorkerSelection | null;
}) {
  useSyncExternalStore(subscribeSubagents, getSubagentsVersion);
  const [now, setNow] = useState(() => Date.now());
  const shown = selection ? selection.runs : stripWorkers(workers, now);
  const index = selection ? Math.min(selection.index, shown.length - 1) : 0;

  const working = workers.some(run => !run.dismissed && run.status === 'working');
  const departures = workers
    .filter(run => !run.dismissed && run.status !== 'working' && run.finishedAt !== null)
    .map(run => (run.finishedAt ?? 0) + FINISHED_LINGER_MS)
    .filter(at => at > now);
  const nextDeparture = departures.length > 0 ? Math.min(...departures) : null;
  useEffect(() => {
    if (!working && nextDeparture === null) return;
    const delay = nextDeparture === null
      ? 1000
      : Math.max(0, Math.min(1000, nextDeparture - Date.now()));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [working, nextDeparture, now]);

  const run = shown[index];
  if (!run) return null;
  return (
    <Box paddingX={3} flexDirection="column" flexShrink={0}>
      <WorkerLine
        run={run}
        now={now}
        selected={Boolean(selection)}
        position={shown.length > 1 ? `${index + 1}/${shown.length}` : null}
      />
    </Box>
  );
}
