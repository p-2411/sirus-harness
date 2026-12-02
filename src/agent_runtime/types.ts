import crypto from 'crypto';
import type { Vendor } from './providers/catalog';

export interface NativeSession {
  vendor: Vendor;
  sessionId: string;
  directory: string;
  sourceId: string | null;
  profileHome: string;
  systemPromptHash?: string;
}

export interface TextBlock {
  type: 'text';
  text: string;
  filePath?: string;
}

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export type ImageMediaType = typeof IMAGE_MEDIA_TYPES[number];

export interface ImageBlock {
  type: 'image';
  path: string;
  mediaType: ImageMediaType;
  bytes: number;
}

export interface ThoughtBlock {
  type: 'thought';
  text: string;
  startedAt?: number;
  endedAt?: number;
}

export interface CompactionBlock {
  type: 'compaction';
  summary?: string;
}

export interface NoticeBlock {
  type: 'notice';
  severity: string;
  title: string;
  description?: string;
}

export const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] as const;

export type ToolKind = typeof TOOL_KINDS[number];

export const TOOL_CALL_STATUSES = ['pending', 'in_progress', 'completed', 'failed'] as const;

export type ToolCallStatus = typeof TOOL_CALL_STATUSES[number];

export interface ToolCallDiff {
  type: 'diff';
  path: string;
  oldText: string | null;
  newText: string;
  line?: number;
}

export interface ToolCallText {
  type: 'text';
  text: string;
}

export type ToolCallContent = ToolCallDiff | ToolCallText;

export interface ToolCallLocation {
  path: string;
  line?: number;
}

export interface ToolCallBlock {
  type: 'tool_call';
  id: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  locations: ToolCallLocation[];
  content: ToolCallContent[];
  input?: unknown;
  output?: unknown;
  outcome?: ToolCallOutcome;
}

export const TOOL_CALL_OUTCOMES = ['declined', 'cancelled'] as const;

export type ToolCallOutcome = typeof TOOL_CALL_OUTCOMES[number];

export type MessageBlock = TextBlock | ImageBlock | ThoughtBlock | CompactionBlock | NoticeBlock | ToolCallBlock;

export const PLAN_ENTRY_STATUSES = ['pending', 'in_progress', 'completed'] as const;

export interface PlanEntry {
  content: string;
  status: typeof PLAN_ENTRY_STATUSES[number];
}

const PLAN_CALL_PREFIX = 'sirus-plan-';
const PLAN_MARKS: Record<PlanEntry['status'], string> = { pending: '[ ]', in_progress: '[~]', completed: '[x]' };

export function planCall(entries: readonly PlanEntry[], id: string = `${PLAN_CALL_PREFIX}${crypto.randomUUID()}`): ToolCallBlock {
  return {
    type: 'tool_call',
    id,
    title: 'Plan',
    kind: 'think',
    status: 'completed',
    locations: [],
    content: [{ type: 'text', text: entries.map(entry => `${PLAN_MARKS[entry.status]} ${entry.content}`).join('\n') }],
    input: { entries },
  };
}

export function isPlanCall(call: ToolCallBlock): boolean {
  return call.id.startsWith(PLAN_CALL_PREFIX);
}

export function planEntriesOf(call: ToolCallBlock): PlanEntry[] {
  if (!isPlanCall(call)) return [];
  const input = call.input as { entries?: unknown } | undefined;
  if (!Array.isArray(input?.entries)) return [];
  return input.entries.filter((entry): entry is PlanEntry => typeof entry === 'object' && entry !== null
    && typeof (entry as PlanEntry).content === 'string'
    && PLAN_ENTRY_STATUSES.includes((entry as PlanEntry).status));
}

export function failOpenToolCalls(content: MessageBlock[], outcome?: 'cancelled'): boolean {
  let changed = false;
  for (const [index, block] of content.entries()) {
    if (block.type !== 'tool_call' || block.status === 'completed' || block.status === 'failed') continue;
    content[index] = { ...block, status: 'failed', ...(outcome && !block.outcome ? { outcome } : {}) };
    changed = true;
  }
  return changed;
}

export interface TurnUsage {
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  costUsd?: number;
}

export interface Message {
  seq: number;
  role: 'user' | 'assistant';
  content: MessageBlock[];
  participant?: string;
  to?: string[];
  model?: string;
  hidden?: true;
  injectedAt?: { seq: number; block: number; offset: number };
  creationModels?: { start: number; end: number }[];
  shownIn?: string;
  startedAt?: number;
  finishedAt?: number;
  usage?: TurnUsage;
}

export const THINKING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ThinkingLevel = typeof THINKING_LEVELS[number];

export const THINKING_LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
  low: 'fastest, with lighter reasoning',
  medium: 'balanced speed and reasoning depth',
  high: 'deep reasoning for complex work',
  xhigh: 'extended reasoning for difficult, long-running work',
  max: 'maximum reasoning depth and token use',
};

export function parseThinkingLevel(value: unknown): ThinkingLevel | null {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
    ? value as ThinkingLevel
    : null;
}

export const PERMISSION_MODES = ['ask', 'auto', 'bypass'] as const;

export type PermissionMode = typeof PERMISSION_MODES[number];

export const WORKER_CONTEXTS = ['fresh', 'owner'] as const;

export type WorkerContext = typeof WORKER_CONTEXTS[number];

export const WORKER_ISOLATIONS = ['none', 'worktree'] as const;

export type WorkerIsolation = typeof WORKER_ISOLATIONS[number];

export const SUBAGENT_STATUSES = ['working', 'done', 'failed', 'cancelled', 'interrupted'] as const;

export type SubagentStatus = typeof SUBAGENT_STATUSES[number];

export const LIMIT_PERIODS = ['5-hour', '7-day'] as const;

export type LimitPeriod = typeof LIMIT_PERIODS[number];

export const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

export const DEFAULT_PARTICIPANT = 'sirus';

export function offeredThinkingLevels(efforts: readonly string[] | undefined): ThinkingLevel[] | null {
  return efforts ? THINKING_LEVELS.filter(level => efforts.includes(level)) : null;
}

export function fitThinkingLevel(level: ThinkingLevel, offered: readonly ThinkingLevel[]): ThinkingLevel | null {
  const lower = THINKING_LEVELS.slice(0, THINKING_LEVELS.indexOf(level) + 1).reverse();
  return lower.find(candidate => offered.includes(candidate))
    ?? THINKING_LEVELS.find(candidate => offered.includes(candidate))
    ?? null;
}

export function textOf(message: Pick<Message, 'content'>): string {
  return message.content
    .filter((block): block is TextBlock => block.type === 'text')
    .map(block => block.text)
    .join('\n');
}

export function withoutCreationModels<T extends Pick<Message, 'content' | 'creationModels'>>(message: T): T {
  const spans = [...(message.creationModels ?? [])].sort((left, right) => right.start - left.start);
  if (spans.length === 0) return message;
  const content = [...message.content];
  let start = 0;
  for (const [index, block] of content.entries()) {
    if (block.type !== 'text') continue;
    const end = start + block.text.length;
    let text = block.text;
    for (const span of spans) {
      if (span.start >= start && span.end <= end) text = text.slice(0, span.start - start) + text.slice(span.end - start);
    }
    if (text !== block.text) content[index] = { ...block, text };
    start = end + 1;
  }
  return { ...message, content };
}
