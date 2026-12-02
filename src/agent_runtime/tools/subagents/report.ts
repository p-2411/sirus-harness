import path from 'path';
import type { MessageBlock, ToolCallBlock } from '../../types';
import { sirusToolCall } from '../calls';
import type { SubagentRun } from './index';

const PROGRESS_TAIL_CHARS = 2_000;
const RESULT_PREVIEW_CHARS = 120;
const COMMAND_PREVIEW_CHARS = 100;

export const INTERRUPTED_REASON = 'Sirus quit while it was working';

function elapsedSeconds(run: SubagentRun): number {
  return Math.floor(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000);
}

export function workerName(run: Pick<SubagentRun, 'id' | 'name'>): string {
  return run.name ?? run.id;
}

export function workerTitle(run: Pick<SubagentRun, 'id' | 'name'>): string {
  return run.name ? `${run.name} (${run.id})` : run.id;
}

export function workerLabel(run: Pick<SubagentRun, 'id' | 'name' | 'owner'>): string {
  return `${workerName(run)} (@${run.owner})`;
}

export function describeSubagents(subagents: readonly SubagentRun[]): Record<string, unknown>[] {
  return subagents.map(run => ({
    id: run.id,
    name: run.name,
    description: run.description,
    model: run.model,
    thinkingLevel: run.thinkingLevel,
    status: run.status,
    elapsedSeconds: elapsedSeconds(run),
    task: run.description || truncate(run.prompt, COMMAND_PREVIEW_CHARS),
    branch: run.branch,
    context: run.context,
  }));
}

export function describeRun(run: SubagentRun): Record<string, unknown> {
  const base = {
    id: run.id,
    name: run.name,
    description: run.description,
    model: run.model,
    thinkingLevel: run.thinkingLevel,
    status: run.status,
    elapsedSeconds: elapsedSeconds(run),
    ...(run.branch ? { branch: run.branch, worktree: run.directory } : {}),
  };
  if (run.status === 'working') {
    const transcript = renderTranscript(run.content);
    return {
      ...base,
      toolCalls: run.content.filter(block => block.type === 'tool_call').length,
      progress: transcript.length > PROGRESS_TAIL_CHARS
        ? `…${transcript.slice(-PROGRESS_TAIL_CHARS)}`
        : transcript,
      note: 'Still working. WaitAgent waits for completion; SendMessage sends instructions.',
    };
  }
  const failed = failedCalls(run.content);
  const ended = { finalMessage: run.finalMessage, changes: run.changes, ...(failed.length > 0 ? { failedCalls: failed } : {}) };
  if (run.status === 'failed') return { ...base, error: run.error, ...ended };
  if (run.status === 'cancelled' || run.status === 'interrupted') return { ...base, reason: run.error, ...ended };
  return { ...base, ...ended };
}

export function workerReport(run: SubagentRun): string {
  const sections = [
    `Subagent ${workerTitle(run)} ${run.status} after ${elapsedSeconds(run)}s on ${run.model}${run.thinkingLevel ? ` (${run.thinkingLevel})` : ''}.\nTask: ${truncate(run.prompt, COMMAND_PREVIEW_CHARS)}`,
  ];
  if (run.branch) {
    sections.push(`Its work is on branch ${run.branch}, in its own worktree at ${run.directory}, not in your working directory.\n`
      + 'Merge that branch or inspect the worktree yourself, or tell the user to; nothing else will.');
  }
  sections.push(run.changes.length > 0
    ? `Changes:\n${run.changes.map(change => `- ${change}`).join('\n')}`
    : 'Changes: none recorded.');
  const failed = failedCalls(run.content);
  if (failed.length > 0) sections.push(`Calls that did not go through:\n${failed.map(call => `- ${call}`).join('\n')}`);
  if (run.status === 'done') sections.push(`Final message:\n\n${run.finalMessage ?? '(none)'}`);
  else if (run.status === 'failed') sections.push(`It failed: ${run.error ?? 'unknown error'}`);
  else sections.push(`It stopped: ${run.error ?? INTERRUPTED_REASON}`);
  return sections.join('\n\n');
}

export function failedCalls(content: readonly MessageBlock[]): string[] {
  return content.flatMap(block => {
    if (block.type !== 'tool_call' || block.status !== 'failed') return [];
    const reason = block.content.flatMap(item => item.type === 'text' ? [item.text] : []).join(' ')
      .replace(/```[\w-]*|<\/?tool_use_error>/g, ' ');
    return [`${truncate(block.title, COMMAND_PREVIEW_CHARS)}${reason.trim() ? `: ${truncate(reason, RESULT_PREVIEW_CHARS)}` : ''}`];
  });
}

export function finalMessageOf(content: readonly MessageBlock[]): string {
  let lastToolIndex = -1;
  content.forEach((block, index) => {
    if (block.type === 'tool_call') lastToolIndex = index;
  });
  const textOf = (blocks: readonly MessageBlock[]) => blocks
    .filter((block): block is Extract<MessageBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim();
  return textOf(content.slice(lastToolIndex + 1))
    || textOf(content)
    || '(the subagent finished without a final message)';
}

function touchedPaths(call: ToolCallBlock): string[] {
  const paths = call.locations.map(location => location.path);
  if (paths.length > 0) return paths;
  return call.content.flatMap(block => block.type === 'diff' ? [block.path] : []);
}

export function summarizeChanges(content: readonly MessageBlock[], directory: string): string[] {
  const files = new Map<string, Set<string>>();
  const commands: string[] = [];
  const memories: string[] = [];
  const touch = (target: string, verb: string) => {
    const key = displayPath(target, directory);
    let verbs = files.get(key);
    if (!verbs) {
      verbs = new Set();
      files.set(key, verbs);
    }
    verbs.add(verb);
  };

  for (const block of content) {
    if (block.type !== 'tool_call' || block.status !== 'completed') continue;
    const own = sirusToolCall(block);
    if (own?.tool === 'SaveMemory' || own?.tool === 'DeleteMemory') {
      const verb = own.tool === 'SaveMemory' ? 'Saved' : 'Deleted';
      memories.push(`${verb} ${String(own.args.scope)} memory "${String(own.args.name)}"`);
      continue;
    }
    switch (block.kind) {
      case 'edit':
        for (const target of touchedPaths(block)) touch(target, 'Edited');
        break;
      case 'delete':
        for (const target of touchedPaths(block)) touch(target, 'Deleted');
        break;
      case 'move':
        for (const target of touchedPaths(block)) touch(target, 'Moved');
        break;
      case 'execute':
        commands.push(block.title);
        break;
    }
  }

  const summary: string[] = [];
  for (const [file, verbs] of files) summary.push(`${[...verbs].join(' and ')} ${file}`);
  for (const command of commands) summary.push(`Ran: ${truncate(command, COMMAND_PREVIEW_CHARS)}`);
  summary.push(...memories);
  return summary;
}

function displayPath(target: string, directory: string): string {
  const absolute = path.resolve(directory, target);
  const relative = path.relative(directory, absolute);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : absolute;
}

function truncate(text: string, limit: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > limit ? `${single.slice(0, limit - 1)}…` : single;
}

export function renderTranscript(content: readonly MessageBlock[]): string {
  const lines: string[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text) lines.push(block.text);
    } else if (block.type === 'image') {
      lines.push(`[image ${path.basename(block.path)}]`);
    } else if (block.type === 'tool_call') {
      const mark = block.status === 'completed' ? '✓' : block.status === 'failed' ? '✗' : '…';
      lines.push(`${mark} ${block.kind} ${truncate(block.title, RESULT_PREVIEW_CHARS)}`);
    }
  }
  return lines.join('\n');
}
