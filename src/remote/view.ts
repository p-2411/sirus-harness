import { homedir } from 'node:os';
import { marked } from 'marked';
import type { Session } from '../agent_runtime/session';
import type { SavedSession } from '../persistence/sessions';
import { DEFAULT_PARTICIPANT, type Message, type ToolCallBlock } from '../agent_runtime/types';
import { describeRequester, pendingApprovals, type Requester } from '../agent_runtime/permissions/approvals';
import { needsUser, pendingQuestions, requestsNeedingUser } from '../agent_runtime/permissions/questions';
import { PERMISSION_MODE_NAMES } from '../agent_runtime/permissions/policy';
import { VENDOR_INFO, vendorOf } from '../agent_runtime/providers/catalog';
import { statusPhrase } from '../frontend/chat/Chat';
import { visibleContent } from '../frontend/chat/ChatMessage';
import { historyParts } from '../frontend/chat/history';
import { approvalDetail } from '../frontend/chat/ApprovalPrompt';
import { contextGauge, shownThinkingLevel } from '../frontend/chat/StatusRow';
import { editPreview, failureDetail, lookedAt, outputText, planText, stopLabel, toolLine, type DiffLine } from '../frontend/chat/toolCalls';

export interface Block {
  kind: 'paragraph' | 'heading' | 'code' | 'quote' | 'list' | 'rule';
  text?: string;
  level?: number;
  language?: string;
  items?: string[];
  ordered?: boolean;
}

export interface Row {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'notice' | 'compaction';
  author: string;
  to?: string[];
  blocks?: Block[];
  tool?: { title: string; kind: string; state: 'running' | 'done' | 'failed' | 'declined' | 'cancelled'; detail: Block[] };
  time?: number;
}

export interface ViewFrame {
  type: 'view';
  sessionId: string;
  participant: string;
  reset: boolean;
  header: {
    participants: { name: string; model?: string; vendor?: string; working: boolean; needsYou: boolean }[];
    status: { participant: string; thought: string; startedAt: number | null } | null;
    queued: number;
    permissionMode: string;
    modeNotice: string | null;
    context: ReturnType<typeof contextGauge> | null;
    thinking: string | null;
  };
  rows: Row[];
  removed: string[];
  requests: Record<string, unknown>[];
}

const ROW_LIMIT = 200;
const DETAIL_LINES = 12;

const lexed = new Map<string, Block[]>();
const LEXED_LIMIT = 1000;

export function markdownBlocks(text: string): Block[] {
  const cached = lexed.get(text);
  if (cached) return cached;
  const blocks = marked.lexer(text).flatMap((token): Block[] => {
    switch (token.type) {
      case 'space': case 'def': return [];
      case 'heading': return [{ kind: 'heading', text: token.text, level: token.depth }];
      case 'code': return [{ kind: 'code', text: token.text, ...(token.lang ? { language: token.lang } : {}) }];
      case 'blockquote': return [{ kind: 'quote', text: token.text.trim() }];
      case 'list': return [{ kind: 'list', items: token.items.map((item: { text: string }) => item.text), ordered: token.ordered }];
      case 'hr': return [{ kind: 'rule' }];
      case 'table': return [{ kind: 'code', text: token.raw.trim() }];
      case 'paragraph': return [{ kind: 'paragraph', text: token.text }];
      default: return token.raw.trim() ? [{ kind: 'paragraph', text: token.raw.trim() }] : [];
    }
  });
  if (lexed.size >= LEXED_LIMIT) lexed.clear();
  lexed.set(text, blocks);
  return blocks;
}

function typedBlocks(text: string): Block[] {
  return text ? [{ kind: 'paragraph', text: text.replace(/[!-/:-@[-`{-~]/g, '\\$&') }] : [];
}

function codeBlock(lines: readonly string[]): Block[] {
  return lines.length ? [{ kind: 'code', text: lines.join('\n') }] : [];
}

function diffLines(lines: readonly DiffLine[]): string[] {
  return lines.map(line => line.sign === ' ' ? line.text : `${line.sign} ${line.text}`);
}

function toolState(call: ToolCallBlock): NonNullable<Row['tool']>['state'] {
  return stopLabel(call) ?? (call.status === 'completed' ? 'done' : 'running');
}

function toolDetail(call: ToolCallBlock, directory: string): Block[] {
  if (call.status === 'failed' && !call.outcome) return codeBlock(diffLines(failureDetail(call)));
  const diff = editPreview(call, DETAIL_LINES, directory);
  if (diff.length) return codeBlock(diffLines(diff));
  const plan = planText(call);
  if (plan) return codeBlock(plan.split('\n'));
  if (call.kind !== 'execute') return codeBlock(lookedAt(call, directory));
  const output = outputText(call).trimEnd();
  return codeBlock(output ? output.split('\n').slice(-DETAIL_LINES) : []);
}

function rowsOf(message: Message, key: string, directory: string): Row[] {
  const author = message.role === 'user' ? 'you' : message.participant ?? DEFAULT_PARTICIPANT;
  const time = message.startedAt ?? message.finishedAt;
  const common = { author, ...(message.role === 'user' ? { to: message.to ?? [] } : {}), ...(time !== undefined ? { time } : {}) };
  const rows: Row[] = [];
  let prose: { kind: Row['kind']; text: string[] } | null = null;
  const flush = () => {
    if (prose) {
      const text = prose.text.join('\n\n');
      rows.push({ id: `${key}:${rows.length}`, kind: prose.kind, ...common, blocks: prose.kind === 'user' ? typedBlocks(text) : markdownBlocks(text) });
    }
    prose = null;
  };
  const add = (kind: Row['kind'], text: string) => {
    if (prose?.kind !== kind) flush();
    prose ??= { kind, text: [] };
    prose.text.push(text);
  };
  for (const block of visibleContent(message.content)) {
    if (block.type === 'text' && !block.filePath) add(message.role, block.text);
    else if (block.type === 'notice') add('notice', [block.title, block.description].filter(Boolean).join('\n\n'));
    else if (block.type === 'compaction') add('compaction', block.summary?.trim() || 'Conversation compacted.');
    else if (block.type === 'tool_call') {
      flush();
      rows.push({ id: `${key}:${rows.length}`, kind: 'tool', ...common, tool: {
        title: toolLine(block, undefined, directory), kind: block.kind, state: toolState(block), detail: toolDetail(block, directory),
      } });
    }
  }
  flush();
  return rows;
}

export function requestOwner(session: Session, requester: Requester): string | undefined {
  return 'participant' in requester ? requester.participant
    : session.getWorkers().find(worker => worker.id === requester.subagent)?.owner;
}

function requestsOf(session: Session): Record<string, unknown>[] {
  const approvals = pendingApprovals(session.getId()).map(request => ({
    id: request.id, kind: 'approval', requester: describeRequester(request.requester),
    title: toolLine(request.toolCall, undefined, session.getDirectory()),
    detail: codeBlock(approvalDetail(request.toolCall)),
    options: request.options.map(option => ({ id: option.optionId, label: option.name, kind: option.kind })),
  }));
  const questions = pendingQuestions(session.getId()).map(request => ({
    id: request.id, kind: 'question', requester: describeRequester(request.requester),
    message: request.message, fields: request.fields,
  }));
  return [...approvals, ...questions];
}

function needsYou(session: Session, participant: string): boolean {
  return requestsNeedingUser(session.getId())
    .some(request => requestOwner(session, request.requester) === participant);
}

function statusOf(session: Session, participant: string, messages: readonly Message[]): ViewFrame['header']['status'] {
  if (!session.isParticipantWorking(participant)) return null;
  const waiting = (requests: readonly { requester: Requester }[]) =>
    requests.some(request => requestOwner(session, request.requester) === participant);
  const thought = statusPhrase({
    awaitingApproval: waiting(pendingApprovals(session.getId())),
    awaitingAnswer: waiting(pendingQuestions(session.getId()).filter(needsUser)),
    compacting: session.isCompacting(participant),
    running: session.getTask(participant),
    messages, reply: session.getActiveReply(participant), directory: session.getDirectory(),
  });
  return { participant, thought, startedAt: session.getTurnStartedAt(participant) };
}

export function viewOf(session: Session, participant: string): ViewFrame {
  const messages = session.getMessages(participant).filter(message => !message.hidden);
  const directory = session.getDirectory();
  const contextUsage = session.getContextUsage(participant);
  return {
    type: 'view', sessionId: session.getId(), participant, reset: false,
    header: {
      participants: session.getParticipants().map(agent => {
        const vendor = vendorOf(agent.model);
        return {
          name: agent.name, ...(agent.model ? { model: agent.model } : {}), ...(vendor ? { vendor: VENDOR_INFO[vendor].displayName } : {}),
          working: session.isParticipantWorking(agent.name) || session.hasWorkingWorkers(agent.name), needsYou: needsYou(session, agent.name),
        };
      }),
      status: statusOf(session, participant, messages),
      queued: session.getQueuedMessageCount(),
      permissionMode: PERMISSION_MODE_NAMES[session.getPermissionMode()],
      modeNotice: session.getModeNotice(participant),
      context: contextUsage ? contextGauge(contextUsage) : null,
      thinking: shownThinkingLevel(session, participant) ?? null,
    },
    rows: historyParts(messages).flatMap(part => rowsOf(part.message, part.key, directory)).slice(-ROW_LIMIT),
    removed: [],
    requests: requestsOf(session),
  };
}

function homeRelative(directory: string): string {
  const home = homedir();
  return directory === home || directory.startsWith(`${home}/`) ? `~${directory.slice(home.length)}` : directory;
}

export function sessionEntry(session: Session) {
  return {
    id: session.getId(), name: session.getName(),
    directory: homeRelative(session.getDirectory()),
    status: session.getStatus(),
    working: session.isActive(),
    needsYou: requestsNeedingUser(session.getId()).length > 0,
    lastActivity: session.getLastActivity(),
    assistantVersion: session.getAssistantVersion(),
  };
}

export function listedEntry(session: SavedSession): ReturnType<typeof sessionEntry> {
  return {
    id: session.getId(), name: session.getName(),
    directory: homeRelative(session.getDirectory()),
    status: 'idle', working: false, needsYou: false,
    lastActivity: session.getLastActivity(),
    assistantVersion: 0,
  };
}
