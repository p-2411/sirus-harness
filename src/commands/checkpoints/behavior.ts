import { defaultDirectoryActivity, type RewindResult } from '../../agent_runtime/session/checkpointLog';
import type { Checkpoint } from '../../checkpoints';
import { checkpointFailure, checkpointsEnabled } from '../../checkpoints';
import type { Feedback } from '../feedback';
import type { CommandCapabilities, CommandContext, CommandMenuEntry, CommandSession } from '../types';

// What a rewind puts back: the directory, the chat, or both.
export type RewindScope = 'all' | 'files' | 'chat';

const REWIND_SCOPES: readonly RewindScope[] = ['all', 'files', 'chat'];

const SCOPE_LABELS: Record<RewindScope, string> = {
  all: 'Restore files and chat',
  files: 'Restore files only',
  chat: 'Restore chat only',
};

const SCOPE_DESCRIPTIONS: Record<RewindScope, string> = {
  all: 'preview agent file changes and fork before this turn',
  files: 'preview agent file changes and keep the conversation',
  chat: 'fork before this turn and put its prompt in the input',
};

const LISTED_FILES = 5;

function parseRewindScope(value: unknown): RewindScope | null {
  return value === 'all' || value === 'files' || value === 'chat' ? value : null;
}

function noCheckpoints(session: CommandSession): Error {
  const failure = checkpointFailure(session.getDirectory());
  if (failure) return new Error(`No checkpoints: the last capture failed. ${failure}`);
  if (!checkpointsEnabled()) return new Error('Checkpoints are not enabled in this process.');
  return new Error('No checkpoints yet: one is taken before each turn.');
}

function requireCheckpoints(session: CommandSession): Checkpoint[] {
  const checkpoints = session.getCheckpoints();
  if (checkpoints.length === 0) throw noCheckpoints(session);
  return checkpoints;
}

// 1-based, oldest first: the number a user types after /rewind.
function checkpointNumber(session: CommandSession, value: string | undefined): Checkpoint {
  const checkpoints = requireCheckpoints(session);
  const number = Number(value);
  if (!/^\d+$/.test(value ?? '') || number < 1 || number > checkpoints.length) {
    throw new Error(`Usage: /rewind [1-${checkpoints.length}] [all|files|chat]`);
  }
  return checkpoints[number - 1];
}

function formatCheckpointAge(createdAt: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - createdAt) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function scopeItems(heading: string, command: (scope: RewindScope) => string): CommandMenuEntry[] {
  return [
    { type: 'heading', key: 'target', label: heading },
    ...REWIND_SCOPES.map(scope => ({
      type: 'item' as const,
      key: scope,
      label: SCOPE_LABELS[scope],
      description: SCOPE_DESCRIPTIONS[scope],
      command: command(scope),
    })),
  ];
}

// /rewind alone lists the checkpoints, newest first; /rewind <n> asks what
// to restore; /rewind <n> <scope> runs, and so does /rewind <scope>, for the
// last turn. Without a checkpoint there is no menu, and the command explains
// why.
export function rewindMenuItems(args: readonly string[], session: CommandSession): CommandMenuEntry[] | null {
  const checkpoints = session.getCheckpoints();
  if (checkpoints.length === 0 || args.length > 1 || parseRewindScope(args[0])) return null;
  if (args.length === 0) {
    return [
      { type: 'heading', key: 'checkpoints', label: 'Rewind to before…' },
      ...checkpoints.map((checkpoint, index) => ({
        type: 'item' as const,
        key: checkpoint.id,
        label: `${index + 1}. ${checkpoint.summary || '(no text)'}`,
        description: formatCheckpointAge(checkpoint.createdAt),
        command: `/rewind ${index + 1}`,
      })).reverse(),
    ];
  }
  const target = checkpointNumber(session, args[0]);
  return scopeItems(`Rewind to before "${target.summary}"`, scope => `/rewind ${args[0]} ${scope}`);
}

function listFiles(files: readonly string[]): string {
  const shown = files.slice(0, LISTED_FILES).join(', ');
  return files.length > LISTED_FILES ? `${shown} and ${files.length - LISTED_FILES} more` : shown;
}

function describeRewind(result: RewindResult): Feedback {
  const parts: string[] = [];
  if (result.files) {
    const { restored, removed } = result.files;
    if (restored.length === 0 && removed.length === 0) parts.push('no files had changed');
    if (restored.length > 0) parts.push(`restored ${listFiles(restored)}`);
    if (removed.length > 0) parts.push(`removed ${listFiles(removed)}`);
    if (result.files.conflicts.length > 0) parts.push(`left conflicts untouched: ${result.files.conflicts.join(', ')}`);
  }
  if (result.droppedMessages > 0) {
    parts.push(`continued in a fork; original conversation preserved`);
  }
  return {
    kind: 'success',
    text: `Rewound to before "${result.checkpoint.summary}": ${parts.join('; ')}.`,
  };
}

// What a rewind asks of its caller: the user's confirmation, and a window to
// open the fork in when the chat is rewound.
type RewindCapabilities = Pick<CommandContext, 'confirm'> & CommandCapabilities;

async function rewindTo(checkpoint: Checkpoint, scope: RewindScope, session: CommandSession, capabilities: RewindCapabilities): Promise<Feedback> {
  const files = scope !== 'chat';
  const chat = scope !== 'files';
  if (files && defaultDirectoryActivity.subagentCount(session.getDirectory()) > 0) {
    throw new Error('Workers are still working in this directory. Wait for them or cancel them with /agents, then rewind.');
  }
  if (chat && !capabilities.openSession) {
    throw new Error('Rewinding the chat opens a new session, which only a Sirus window can do.');
  }
  const preview = await session.previewRewind(checkpoint.id, { files, chat });
  const lines = [`Rewind to before "${checkpoint.summary}"?`];
  if (preview.files) {
    for (const file of preview.files.restored) lines.push(`Restore: ${file}`);
    for (const file of preview.files.removed) lines.push(`Remove agent-created file: ${file}`);
    for (const file of preview.files.conflicts) lines.push(`Keep conflict: ${file}`);
    if (!preview.files.restored.length && !preview.files.removed.length) lines.push('No proven agent file changes to restore.');
  }
  if (chat) lines.push('Continue in a new conversation with the prompt ready to edit. The original stays available.');
  if (!await capabilities.confirm(lines.join('\n'))) return { kind: 'info', text: 'Rewind cancelled.' };
  const result = await session.rewind(checkpoint.id, {
    files, chat,
    ...(preview.files ? { approvedFiles: [...preview.files.restored, ...preview.files.removed] } : {}),
  });
  // Conflicts excluded from the approved set still belong in the result.
  if (result.files && preview.files) {
    result.files.conflicts = [...new Set([...preview.files.conflicts, ...result.files.conflicts])];
  }
  if (result.fork) capabilities.openSession!(result.fork);
  return describeRewind(result);
}

// A number names a checkpoint, and without one it is the last turn's.
export function rewindCommand(args: readonly string[], session: CommandSession, capabilities: RewindCapabilities): Promise<Feedback> {
  const numbered = args.length > 0 && !parseRewindScope(args[0]);
  const rest = numbered ? args.slice(1) : args;
  const scope = parseRewindScope(rest[0] ?? 'all');
  if (!scope || rest.length > 1) throw new Error('Usage: /rewind [n] [all|files|chat]');
  const target = numbered ? checkpointNumber(session, args[0]) : requireCheckpoints(session).at(-1)!;
  return rewindTo(target, scope, session, capabilities);
}
