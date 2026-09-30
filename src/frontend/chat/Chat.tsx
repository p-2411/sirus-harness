import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  DEFAULT_PARTICIPANT,
  isPlanCall,
  planEntriesOf,
  type ImageBlock,
  type Message,
  type MessageBlock,
  type PlanEntry,
  type ToolCallBlock,
} from '../../agent_runtime/types';
import { Session, type SessionSnapshot } from '../../agent_runtime/session';
import { readClipboard, removeStoredImage } from '../../images';
import { Box, Text, measureElement, renderToString, useApp, useBoxMetrics, useInput, useStdout, type DOMElement } from 'ink';
import { theme } from '../styles/theme';
import { singleLine, terminalText } from '../terminal/text';
import { HORSE } from '../branding/horse';
import { ChatHistory, formatElapsed, PlanChecklist, thoughtHeading, visibleContent } from './ChatMessage';
import { finished, runningToolLine } from './toolCalls';
import { useClickable } from '../interaction/clickable';
import { Spinner } from './Spinner';
import { InputBar, createInputDraftState, type InputDraftState, type InputMode } from './InputBar';
import { ReadOnlyBar } from './ReadOnlyBar';
import { AgentTabs, type AgentActivity } from './AgentTabs';
import { AgentHistory, type HistoryPosition } from './AgentHistory';
import { historyParts } from './history';
import { InputFeedback } from './InputRows';
import { submit, type WindowCapabilities } from '../../input';

import { parseMouseWheel } from '../interaction/mouse';
import { SIDEBAR_WIDTH } from '../Sidebar';
import { useSelectionRegion } from '../interaction/useTextSelection';
import type { Feedback } from '../../commands/feedback';
import { participantColorMap, type ParticipantColors } from '../MentionText';
import { errorMessage } from '../../abort';
import { appendPromptHistory } from '../../persistence/promptHistory';
import {
  describeRequester,
  getPermissionsVersion,
  pendingApprovals,
  resolveApproval,
  subscribePermissions,
  type Requester,
} from '../../agent_runtime/permissions/approvals';
import {
  getQuestionsVersion,
  pendingQuestions,
  resolveQuestion,
  subscribeQuestions,
} from '../../agent_runtime/permissions/questions';
import { signedInVendors } from '../../agent_runtime/providers';
import { onProviderChange } from '../../agent_runtime/providers/sources';
import { nextPermissionMode } from '../../agent_runtime/permissions/policy';
import { getSubagentsVersion, subscribeSubagents } from '../../agent_runtime/tools/subagents';
import { shownThinkingLevel } from './StatusRow';

export function ChatHeader({ session, activity = new Map(), width = 100, onSelect }: {
  session: Session;
  activity?: ReadonlyMap<string, AgentActivity>;
  width?: number;
  onSelect?: (name: string) => void;
}) {
  const participants = session.getParticipants();
  const desired = 2 + participants.reduce((sum, participant) => sum + Math.min(24, participant.name.length + 2), 0) + participants.length - 1;
  const remote = session.isRemote();
  const tabWidth = Math.max(12, Math.min(desired, width - (remote ? 8 : 4), Math.floor(width * 0.6)));
  return (
    <Box paddingLeft={3} paddingRight={1} justifyContent="space-between" alignItems="center" flexShrink={0} height={1}>
      <Box flexGrow={1} flexShrink={1} minWidth={0}>
        <Box flexShrink={1} minWidth={0}>
          <Text wrap="truncate-middle">
            <Text color={theme.textMuted}>{terminalText(session.getName()).toUpperCase()}</Text>
            <Text color={theme.textSubtle} dimColor> {session.getDirectory()}</Text>
          </Text>
        </Box>
        {remote && <Box flexShrink={0} marginLeft={1}><Text color={theme.success}>rc</Text></Box>}
      </Box>
      <AgentTabs participants={participants} selected={session.getSelectedParticipant()}
        activity={activity} colors={participantColorMap(participants)} width={tabWidth} onSelect={onSelect} />
    </Box>
  );
}

interface AgentView {
  history: HistoryPosition;
  draft: InputDraftState;
  attachments: ImageBlock[];
  feedback: Feedback | null;
  reset: number;
  seen: string;
  // The number of the last thing said in the agent's conversation that this
  // tab has shown (`Session.getSaid`).
  said: number;
}
const SUCCESS_FEEDBACK_MS = 2500;
const agentViews = new WeakMap<Session, Map<string, AgentView>>();
// A session built again from its file, as a read-only view is when its owner
// saves or when the window takes it over, keeps where each agent's history
// was scrolled to and the rest of what the reader had open.
export function keepView(from: Session, to: Session): void {
  const views = agentViews.get(from);
  if (views) agentViews.set(to, views);
}
function viewsFor(session: Session): Map<string, AgentView> {
  let views = agentViews.get(session);
  if (!views) { views = new Map(); agentViews.set(session, views); }
  for (const participant of session.getParticipants()) {
    if (!views.has(participant.name)) views.set(participant.name, {
      history: { offset: 0, height: 0 }, draft: createInputDraftState(), attachments: [], feedback: null, reset: 0,
      seen: activityStamp(session.getMessages(participant.name)), said: session.getSaid(participant.name)?.id ?? 0,
    });
  }
  return views;
}
function activityStamp(messages: readonly Message[]): string {
  const last = [...messages].reverse().find(message => message.role === 'assistant' && !message.hidden);
  return last ? `${last.seq}:${last.content.length}:${last.content.reduce((length, block) =>
    length + (block.type === 'text' || block.type === 'thought' ? block.text.length : block.type === 'tool_call' ? block.status.length : 0), 0)}` : '';
}

// The user's earlier prompts, oldest first, without immediate repeats, for
// the input bar's ↑/↓ recall.
export function promptHistory(messages: readonly Message[]): string[] {
  const prompts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = message.content
      .filter(block => block.type === 'text')
      .filter(block => !block.filePath)
      .map(block => block.text)
      .join('\n')
      .trim();
    if (text && prompts[prompts.length - 1] !== text) prompts.push(text);
  }
  return prompts;
}

// The latest plan replaces the previous one, including when it clears the
// list. Reading the record also makes restored sessions and rewinds agree.
export function currentPlans(
  messages: readonly Message[],
  participants: readonly { name: string }[],
): { participant: string; entries: PlanEntry[] }[] {
  const latest = new Map<string, PlanEntry[]>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const name = (message.participant ?? DEFAULT_PARTICIPANT).toLocaleLowerCase();
    if (latest.has(name)) continue;
    for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex--) {
      const block = message.content[blockIndex];
      if (block.type !== 'tool_call' || !isPlanCall(block)) continue;
      latest.set(name, planEntriesOf(block));
      break;
    }
  }
  return participants.flatMap(({ name }) => {
    const entries = latest.get(name.toLocaleLowerCase());
    // Unfinished tasks stay between turns; finishing the list hides it now.
    return entries?.some(entry => entry.status !== 'completed') ? [{ participant: name, entries }] : [];
  });
}

// Room for a tool title in the status line before it is cut.
const PHASE_TITLE_LENGTH = 40;

// The reply the turn is writing, as the session holds it, once any of it
// follows the user's latest words: a prompt steered into the reply stands
// below what it had already written until the reply goes on.
function turnMessage(messages: readonly Message[], reply: Message | null): Message | undefined {
  if (!reply) return undefined;
  const steered = messages.filter(message => message.injectedAt?.seq === reply.seq);
  return historyParts([reply, ...steered]).at(-1)?.message.role === 'assistant' ? reply : undefined;
}

function turnThought(last: Message | undefined): string | null {
  if (last?.role !== 'assistant') return null;
  const tail = last.content.at(-1);
  if (tail?.type !== 'thought' || !tail.text.trim()) return null;
  if (last.content.some(block => block.type === 'tool_call' && block.status !== 'completed' && block.status !== 'failed')) return null;
  return tail.text;
}

// What an agent is up to, read off the reply its turn is writing: the tool
// call the turn is waiting on, text arriving, or nothing visible yet. A call
// is named the way its row names it.
export function turnPhase(messages: readonly Message[], reply: Message | null, directory?: string): string {
  const last = turnMessage(messages, reply);
  if (!last) return 'thinking';
  const content = visibleContent(last.content);
  const running = [...content]
    .reverse()
    .find((block): block is ToolCallBlock => block.type === 'tool_call' && !finished(block));
  if (running) return runningToolLine(running, PHASE_TITLE_LENGTH, directory);
  const thought = turnThought(last);
  if (thought) {
    const { title, body } = thoughtHeading(terminalText(thought));
    return title ?? singleLine(body);
  }
  const tail = content[content.length - 1];
  if (tail?.type === 'text' && tail.text && last.content.at(-1)?.type !== 'thought') return 'writing';
  return 'thinking';
}

// What the status line says an agent is doing, the terminal's and the
// phone's alike: waiting on the user, folding its context, running a command,
// or what its turn is up to.
export function statusPhrase({ awaitingApproval, awaitingAnswer, compacting, running, messages, reply, directory }: {
  awaitingApproval: boolean;
  awaitingAnswer: boolean;
  compacting: boolean;
  running: string | null;
  messages: readonly Message[];
  reply: Message | null;
  directory?: string;
}): string {
  return awaitingApproval ? 'waiting for your approval'
    : awaitingAnswer ? 'waiting for your answer'
    : compacting ? 'compacting context'
    : running ? `running ${running}`
    : turnPhase(messages, reply, directory);
}

// A turn whose runtime has said nothing for this long says so, since a
// vendor that has stalled looks the same as one that is thinking.
const QUIET_NOTICE_MS = 60_000;

// The line at the foot of the history while a turn runs: what the agents are
// doing, or that they are waiting on the user, and for how long.
export function TurnStatus({ messages, reply, directory, awaitingApproval, awaitingAnswer, compacting, running = null, startedAt, quietFor }: {
  messages: readonly Message[];
  // The reply the turn is writing, as the session holds it.
  reply: Message | null;
  // The session's directory: paths inside it are named relative to it.
  directory?: string;
  awaitingApproval: boolean;
  awaitingAnswer: boolean;
  compacting: boolean;
  // A command the session is running for the agent, as typed.
  running?: string | null;
  // When the agent's turn began; null in the moment before it starts.
  startedAt: number | null;
  // Read on every tick: how long the runtimes have been silent.
  quietFor: () => number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const waitingOnUser = awaitingApproval || awaitingAnswer;
  const last = turnMessage(messages, reply);
  const thought = waitingOnUser || compacting ? null : turnThought(last);
  const thoughtKey = thought && last ? `${last.seq}:${last.content.length}` : null;
  const [expandedThought, setExpandedThought] = useState<string | null>(null);
  const expanded = thoughtKey !== null && expandedThought === thoughtKey;
  const toggleThought = useCallback(() => setExpandedThought(expanded ? null : thoughtKey), [expanded, thoughtKey]);
  const phaseRef = useRef<DOMElement>(null);
  useClickable(phaseRef, toggleThought);
  const phase = statusPhrase({ awaitingApproval, awaitingAnswer, compacting, running, messages, reply, directory });
  const quiet = waitingOnUser || compacting ? 0 : quietFor();
  return (
    <Box flexDirection="column" paddingX={3} marginBottom={1}>
      <Box>
        <Box flexShrink={0}><Spinner /></Box>
        <Box ref={phaseRef} flexShrink={1} minWidth={0}>
          <Text color={waitingOnUser ? theme.pending : theme.textSubtle} wrap="truncate-end">  {phase}</Text>
        </Box>
        {startedAt !== null && (
          <Box flexShrink={0}>
            <Text color={theme.textSubtle} dimColor> · {formatElapsed(now - startedAt)}</Text>
          </Box>
        )}
      </Box>
      {expanded && thought && (
        <Box paddingLeft={3}><Text color={theme.textSubtle}>{thoughtHeading(terminalText(thought)).body}</Text></Box>
      )}
      {quiet >= QUIET_NOTICE_MS && (
        <Text color={theme.pending} wrap="truncate-end">  no output for {formatElapsed(quiet)} · esc to cancel</Text>
      )}
    </Box>
  );
}

// Long command output borrows the history area, leaving the editor available.
// Its scroll position is independent from the conversation underneath it.
function CommandFeedbackPanel({ feedback, participantColors, sidebarWidth, paused }: {
  feedback: Feedback;
  participantColors: ParticipantColors;
  sidebarWidth: number;
  paused: boolean;
}) {
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const { height: viewportHeight } = useBoxMetrics(viewportRef);
  const { height: contentHeight } = useBoxMetrics(contentRef);
  const [offset, setOffset] = useState(0);
  const maxScroll = Math.max(0, contentHeight - viewportHeight);
  const pageSize = Math.max(1, viewportHeight - 2);
  const visibleOffset = Math.min(offset, maxScroll);
  const text = useCallback(() => {
    const width = contentRef.current ? measureElement(contentRef.current).width : 0;
    if (width <= 0) return [];
    return renderToString(
      <InputFeedback feedback={feedback} participantColors={participantColors} />,
      { columns: width },
    ).split('\n');
  }, [feedback, participantColors]);
  useSelectionRegion(viewportRef, { follows: contentRef, text });

  useInput((input, key) => {
    if (paused) return;
    const wheel = parseMouseWheel(input);
    if (wheel && wheel.column > sidebarWidth) {
      setOffset(Math.max(0, Math.min(maxScroll, visibleOffset + (wheel.direction === 'up' ? -3 : 3))));
    } else if (key.pageUp) {
      setOffset(Math.max(0, visibleOffset - pageSize));
    } else if (key.pageDown) {
      setOffset(Math.min(maxScroll, visibleOffset + pageSize));
    } else if (key.ctrl && key.home) {
      setOffset(0);
    } else if (key.ctrl && key.end) {
      setOffset(maxScroll);
    }
  });

  return (
    <Box flexDirection="column" flexGrow={1} minHeight={0}>
      <Box ref={viewportRef} position="relative" flexGrow={1} minHeight={0} overflow="hidden">
        <Box ref={contentRef} position="absolute" top={-visibleOffset} width="100%" flexDirection="column" flexShrink={0}>
          <InputFeedback feedback={feedback} participantColors={participantColors} />
        </Box>
      </Box>
      <Box paddingX={3} height={1} flexShrink={0}>
        <Text color={theme.textSubtle}>pgup / pgdn · ctrl+home / end · esc closes</Text>
      </Box>
    </Box>
  );
}

export default function Chat({ currSession, onStartSession, sidebarWidth = SIDEBAR_WIDTH, onNewSession, onOpenSession, onResumeSession, onDeleteSession, active = true, readOnly = false, initialPrompt, onInitialPromptTaken }: {
  currSession: Session;
  // A prompt to send once, as if typed here: the one given on the command
  // line. The owner forgets it when it is taken.
  initialPrompt?: string;
  onInitialPromptTaken?: () => void;
  active?: boolean;
  // Another Sirus window owns the session: it is shown as that window saves
  // it, and there is nothing to type into.
  readOnly?: boolean;
  onNewSession?: () => void;
  onOpenSession?: (snapshot: SessionSnapshot) => void;
  onResumeSession?: (query?: string) => void;
  onDeleteSession?: () => void;
  sidebarWidth?: number;
  onStartSession?: (session: Session) => void;
}) {
  // Subscribe to the session: any mutation (append, setModel) bumps its
  // version and re-renders, so model and messages are read fresh below.
  useSyncExternalStore(
    (cb) => currSession.subscribe(cb),
    () => currSession.getVersion(),
  );
  useSyncExternalStore(subscribeSubagents, getSubagentsVersion);
  // A hidden entry belongs to the runtimes alone: a worker's report is in its
  // owner's record, but the user reads it under the SpawnAgent row that
  // started the worker, not as a message of its own.
  const selected = currSession.getSelectedParticipant();
  const views = viewsFor(currSession);
  const view = views.get(selected)!;
  const messages = currSession.getConversation(selected).filter(message => !message.hidden);
  const [, refreshView] = useState(0);
  const repaintView = () => refreshView(version => version + 1);
  // Unread marks follow each agent's own record, not the replies of others
  // its conversation shows.
  useEffect(() => { view.seen = activityStamp(currSession.getMessages(selected)); }, [selected, currSession.getVersion()]);
  const participants = currSession.getParticipants();
  const participantColors = participantColorMap(participants);

  const [hasCredentials, setHasCredentials] = useState(() => signedInVendors().length > 0);
  useEffect(() => onProviderChange(() => setHasCredentials(signedInVendors().length > 0)), []);
  const [showTasks, setShowTasks] = useState(true);
  const plans = currentPlans(messages, participants.filter(participant => participant.name === selected));
  const [imageIsLoading, setImageIsLoading] = useState(false);
  const isWorking = currSession.isParticipantWorking(selected);
  const feedback = view.feedback;
  const feedbackTimers = useRef(new Map<AgentView, ReturnType<typeof setTimeout>>());
  const setFeedback = (feedback: Feedback | null) => {
    const previous = feedbackTimers.current.get(view);
    if (previous) clearTimeout(previous);
    feedbackTimers.current.delete(view);
    view.feedback = feedback;
    if (feedback?.kind === 'success' && !feedback.panel && !feedback.markdown && !feedback.text.includes('\n')) {
      const timedView = view;
      feedbackTimers.current.set(timedView, setTimeout(() => {
        feedbackTimers.current.delete(timedView);
        if (timedView.feedback === feedback) {
          timedView.feedback = null;
          repaintView();
        }
      }, SUCCESS_FEEDBACK_MS));
    }
    repaintView();
  };
  // A notice shows on the tab of the agent it concerns, a worker's on its
  // owner's, as their approvals do.
  const belongsToSelected = (requester: Requester) =>
    'participant' in requester ? requester.participant === selected
      : currSession.getWorkers().find(worker => worker.id === requester.subagent)?.owner === selected;
  const notice = currSession.getNotice();
  useEffect(() => {
    const concerned = notice?.agents.find(belongsToSelected);
    if (!notice || !concerned) return;
    const { severity, title, description } = notice.notice;
    setFeedback({
      kind: severity === 'error' || severity === 'warning' ? severity : 'info',
      text: `${describeRequester(concerned)}: ${singleLine([title, description].filter(Boolean).join(' · '))}`,
    });
  }, [notice, selected]);
  const [inputOverlay, setInputOverlay] = useState(false);
  // Draft attachments remain with their agent when the selected tab changes.
  const attachments = view.attachments;
  const replaceAttachments = (images: ImageBlock[]) => { view.attachments = images; repaintView(); };
  const attachImage = (image: ImageBlock) => replaceAttachments([...view.attachments, image]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const timer of feedbackTimers.current.values()) clearTimeout(timer);
      feedbackTimers.current.clear();
      for (const [name, saved] of views) {
        for (const image of saved.attachments) removeStoredImage(image);
        if (saved.attachments.length) {
          const text = [...currSession.getInputContent(name)].filter(character => !saved.draft.images.paths.has(character)).join('');
          currSession.setInputContent(text, name);
        }
        saved.attachments = [];
        saved.draft.images.paths.clear();
        saved.draft.images.seen = null;
      }
    };
  }, []);
  const pasteClipboard = () => {
    if (imageIsLoading) return;
    setImageIsLoading(true);
    return readClipboard()
      .then(content => {
        if (typeof content === 'string') return mounted.current ? content : undefined;
        if (!mounted.current) {
          removeStoredImage(content);
          return;
        }
        attachImage(content);
      })
      .catch((caught: unknown) => {
        if (mounted.current) setFeedback({ kind: 'error', text: caught instanceof Error ? caught.message : 'Could not read the clipboard.' });
      })
      .finally(() => { if (mounted.current) setImageIsLoading(false); });
  };
  const removeAttachment = (image: ImageBlock) => {
    removeStoredImage(image);
    replaceAttachments(view.attachments.filter(item => item.path !== image.path));
  };
  const history = promptHistory(messages);
  // Only the selected agent and its workers can take over this input. Other
  // agents advertise their pending requests in the header.
  useSyncExternalStore(subscribePermissions, getPermissionsVersion);
  // A question an agent asks waits behind the approvals.
  useSyncExternalStore(subscribeQuestions, getQuestionsVersion);
  const allApprovals = pendingApprovals(currSession.getId());
  const allQuestions = pendingQuestions(currSession.getId());
  const approvals = allApprovals.filter(request => belongsToSelected(request.requester));
  const questions = allQuestions.filter(request => belongsToSelected(request.requester));
  const activity = new Map<string, AgentActivity>(participants.map(participant => {
    const needsAttention = [...allApprovals, ...allQuestions].some(({ requester }) =>
      'participant' in requester ? requester.participant === participant.name
        : currSession.getWorkers().find(worker => worker.id === requester.subagent)?.owner === participant.name);
    const working = currSession.isParticipantWorking(participant.name) || currSession.hasWorkingWorkers(participant.name);
    return [participant.name, needsAttention ? 'attention' : working ? 'working'
      : participant.name !== selected && views.get(participant.name)!.seen !== activityStamp(currSession.getMessages(participant.name)) ? 'unread' : 'idle'];
  }));
  const selectAgent = (name: string) => {
    if (inputOverlay) return;
    currSession.selectParticipant(name);
  };
  const moveAgent = (direction: -1 | 1) => {
    const index = participants.findIndex(participant => participant.name === selected);
    selectAgent(participants[Math.max(0, Math.min(participants.length - 1, index + direction))].name);
  };
  // A question one of Sirus's commands asks, whoever typed the command, is
  // drawn as that command's menu, entry or confirmation, the same one for as
  // long as the question waits.
  const question = approvals.length === 0 ? questions[0] : undefined;
  const commandMode = useMemo((): InputMode | null => {
    const prompt = question?.prompt;
    if (!question || !prompt) return null;
    const accept = (content: Record<string, string>) => { resolveQuestion(question.id, { action: 'accept', content }); };
    const decline = () => { resolveQuestion(question.id, { action: 'decline' }); };
    if (prompt.kind === 'entry') {
      return { type: 'entry', prompt: prompt.text, masked: prompt.secret, onSubmit: value => accept({ value }), onCancel: decline };
    }
    return {
      type: 'menu',
      items: prompt.kind === 'menu' ? prompt.entries : [
        { type: 'item', key: 'cancel', label: 'Cancel', command: '' },
        { type: 'item', key: 'confirm', label: 'Confirm', command: '' },
      ],
      onSelect: item => accept({ choice: item.key }),
      onCancel: decline,
    };
  }, [question?.id, question?.prompt]);
  const confirming = question?.prompt?.kind === 'confirm' ? question.prompt.text : null;
  const panelFeedback: Feedback | null = confirming ? { kind: 'warning', text: confirming, panel: true } : feedback?.panel ? feedback : null;
  const effectiveInputMode: InputMode = approvals.length > 0
      ? {
        type: 'approval',
        request: approvals[0],
        waiting: approvals.length - 1 + questions.length,
        onDecide: (decision, guidance) => {
          const request = approvals[0];
          resolveApproval(request.id, decision);
          if (!guidance) return;
          void Promise.resolve().then(async () => {
            if ('subagent' in request.requester) await currSession.messageWorker(request.requester.subagent, guidance);
            else await currSession.sendMessage({ role: 'user', to: [request.requester.participant], content: [{ type: 'text', text: guidance }] });
          }).catch((caught: unknown) => {
            setFeedback({ kind: 'error', text: caught instanceof Error ? caught.message : 'Could not deliver feedback.' });
          });
        },
      }
      : commandMode ?? (question
        ? {
          type: 'question',
          request: question,
          waiting: questions.length - 1,
          onAnswer: answer => { resolveQuestion(question.id, answer); },
        }
        : { type: 'text' });
  // shift+tab is /permissions <next mode>, sent down the same path as typing it
  const cyclePermissionMode = () => {
    send(`/permissions ${nextPermissionMode(currSession.getPermissionMode())}`);
  };
  const followLatest = () => { view.reset++; repaintView(); };
  const { stdout } = useStdout();
  const { exit } = useApp();

  useInput((input, key) => {
    if (!inputOverlay && key.ctrl && input === 't' && plans.length > 0) setShowTasks(shown => !shown);
  }, { isActive: active });

  // What Sirus says in a conversation, such as what a command came to,
  // shows on that agent's tab once, whoever typed the command.
  const said = currSession.getSaid(selected);
  useEffect(() => {
    if (!said || view.said === said.id) return;
    view.said = said.id;
    setFeedback(said.feedback);
  }, [said?.id, selected]);

  // What only this window can do for a command.
  const windowCapabilities: WindowCapabilities = {
    exit: () => { currSession.setInputContent(''); exit(); },
    newSession: onNewSession,
    openSession: onOpenSession,
    resumeSession: onResumeSession,
    deleteSession: onDeleteSession,
  };

  // A line typed here goes to the session as a line from any device does
  // (`submit`); `now` is Ctrl+Enter. What the session keeps of it goes back in
  // the input. A prompt refused before it entered the conversation goes back
  // too, or, where something is in the input by then, one ↑ away, as a draft
  // Esc clears is; its images stay attached, so it can be corrected. The user
  // follows a prompt they sent into the conversation it opens by addressing
  // (see messageForParticipant) once it is accepted or queued.
  const send = (text: string, images: readonly ImageBlock[] = [], content?: MessageBlock[], recipient = selected, now = false): boolean => {
    setFeedback(null);
    const typed = currSession.getInputContent(recipient);
    const submission = submit(currSession, recipient, { text, images, content }, { window: windowCapabilities, now });
    if (submission.kept !== undefined) {
      if (submission.kept !== text) currSession.setInputContent(submission.kept, recipient);
      return false;
    }
    // A prompt that started a turn brings the history to its end.
    if (submission.turn) followLatest();
    // A startup draft becomes a real sidebar session once the session has
    // taken its first entry.
    if (!currSession.isEmpty()) onStartSession?.(currSession);
    const paths = new Set(images.map(image => image.path));
    submission.sent.then(() => {
      if (paths.size > 0) replaceAttachments(view.attachments.filter(image => !paths.has(image.path)));
      if (submission.shownIn && currSession.getParticipants().some(participant => participant.name === submission.shownIn)) {
        currSession.selectParticipant(submission.shownIn);
      }
    }, (caught: unknown) => {
      if (!currSession.getInputContent(recipient)) currSession.setInputContent(typed, recipient);
      else if (typed && recipient === selected) view.draft.cleared.push({ text: typed, after: history.length });
      if (mounted.current) setFeedback({ kind: 'error', text: caught instanceof Error ? caught.message : 'Something went wrong.' });
    });
    return true;
  };

  // Esc and ctrl+c stop the agent on screen, and whatever the session runs
  // for it. Its peers keep working; an agent that is idle has nothing to
  // stop, whoever else is busy.
  const interrupt = (): boolean => currSession.cancelParticipant(selected);
  const escape = () => {
    setFeedback(null);
    if (panelFeedback) return;
    interrupt();
  };

  const sendNow = (text = '', images: readonly ImageBlock[] = [], content?: MessageBlock[]) => {
    if (currSession.getStatus() !== 'working' && currSession.getQueuedMessageCount() === 0) {
      if (text || images.length) send(text, images, content);
      return;
    }
    if (text || images.length) send(text, images, content, selected, true);
    else void currSession.deliverQueuedMessages();
  };

  // The command line's prompt goes the way a typed one does: it is the draft
  // in the input when it is sent, and stays there unless sending takes it, so
  // a command in it that fails leaves it to be corrected, and a turn that is
  // refused puts it back. A draft the session was saved with is the user's
  // own and outlives the prompt: it is back in the input once the prompt is
  // taken, and while the prompt waits there it is one ↑ away, as a draft
  // Esc clears is; the session file keeps the prompt in its place, so the
  // prompt history keeps the draft. Being in the input, it also keeps a
  // refused turn from putting the prompt back over it: the prompt is then
  // one ↑ away instead.
  useEffect(() => {
    if (!initialPrompt || !active) return;
    onInitialPromptTaken?.();
    const saved = currSession.getInputContent(selected);
    currSession.setInputContent(initialPrompt, selected);
    if (send(initialPrompt)) currSession.setInputContent(saved, selected);
    else if (saved) {
      view.draft.cleared.push({ text: saved, after: history.length });
      try { appendPromptHistory(currSession.getDirectory(), saved); }
      catch (error) { setFeedback({ kind: 'warning', text: `Could not save prompt history: ${errorMessage(error)}` }); }
    }
  }, [initialPrompt, active]);

  const historyContent = (
    <>
      {messages.length === 0 && !isWorking && (
        <Box flexDirection="column" alignItems="center">
          {
            // art lines stay left-aligned inside their own box so the
            // center alignment of the parent can't shear the drawing
            <Box flexDirection="column" marginBottom={1} position="static">
              {HORSE.map((line, i) => (
                <Text key={i} color={theme.highlight}>{line}</Text>
              ))}
            </Box>
          }
          <Text color={theme.textMuted}>What shall we build?</Text>
          {!hasCredentials && <Text color={theme.textSubtle}>Use /login to sign in to Claude or Codex, or add an API key.</Text>}
        </Box>
      )}
      <ChatHistory
        messages={messages}
        participants={participants}
        sessionId={currSession.getId()}
        directory={currSession.getDirectory()}
        participantColors={participantColors}
        isMessageLive={message => currSession.isMessageLive(message)}
      />
      {isWorking && (
        <TurnStatus
          messages={currSession.getMessages(selected).filter(message => !message.hidden)}
          reply={currSession.getActiveReply(selected)}
          directory={currSession.getDirectory()}
          awaitingApproval={approvals.length > 0}
          awaitingAnswer={questions.length > 0}
          compacting={currSession.isCompacting(selected)}
          running={currSession.getTask(selected)}
          startedAt={currSession.getTurnStartedAt(selected)}
          quietFor={() => currSession.getTurnQuietFor(selected)}
        />
      )}
    </>
  );

  return (
    <Box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0} height="100%" minHeight={0}>
      <ChatHeader session={currSession} activity={activity}
        width={(stdout.columns ?? 80) - sidebarWidth} onSelect={active ? selectAgent : undefined} />
      {/* marginLeft -1 lets the rule start in the sidebar border's cell with a
          ├ junction, so the two lines meet instead of leaving a half-cell gap */}
      <Box marginLeft={-1} flexShrink={0}>
        <Text color={theme.border} wrap="truncate">{'├' + '─'.repeat(Math.max(0, (stdout.columns ?? 80) - sidebarWidth))}</Text>
      </Box>
      {/* The absolutely positioned history moves only inside this clipped
          viewport, so scrolling cannot overwrite the header or divider. */}
      {panelFeedback && (
        <CommandFeedbackPanel
          key={panelFeedback.text}
          feedback={panelFeedback}
          participantColors={participantColors}
          sidebarWidth={sidebarWidth}
          paused={inputOverlay}
        />
      )}
      <AgentHistory key={`history:${selected}`} position={view.history} active={active && !inputOverlay}
        hidden={Boolean(panelFeedback)} sidebarWidth={sidebarWidth} empty={messages.length === 0 && !isWorking} reset={view.reset}>
        {historyContent}
      </AgentHistory>
      {showTasks && plans.length > 0 && (
        <Box paddingX={3} marginBottom={1} flexDirection="column" flexShrink={0}>
          {plans.map(plan => (
            <Box key={plan.participant} flexDirection="column">
              {plans.length > 1 && <Text color={participantColors.get(plan.participant.toLocaleLowerCase())}>@{plan.participant}</Text>}
              <PlanChecklist entries={plan.entries} />
            </Box>
          ))}
        </Box>
      )}
      {active && readOnly && <ReadOnlyBar
        feedback={feedback}
        participantColors={participantColors}
        onSelectAgent={participants.length > 1 ? moveAgent : undefined}
        onExit={() => exit()}
        onExitHint={() => {
          // It puts away what a command asks here, as Esc does.
          if (question?.prompt) resolveQuestion(question.id, { action: 'decline' });
          setFeedback({ kind: 'info', text: 'ctrl+c again to exit' });
        }}
      />}
      {active && !readOnly && <InputBar
        key={`input:${selected}`}
        recipient={selected}
        draftState={view.draft}
        onSelectAgent={participants.length > 1 ? moveAgent : undefined}
        send={send}
        inputContent={currSession.getInputContent(selected)}
        setInputContent={inputContent => currSession.setInputContent(inputContent, selected)}
        disabled={isWorking}
        feedback={panelFeedback ? null : feedback}
        participants={participants}
        workers={currSession.getWorkers().filter(worker => worker.owner === selected)}
        directory={currSession.getDirectory()}
        mode={effectiveInputMode}
        permissionMode={currSession.getPermissionMode()}
        modeNotice={currSession.getModeNotice(selected)}
        onCyclePermissionMode={cyclePermissionMode}
        onEscape={escape}
        onRewind={() => send('/rewind')}
        onInterrupt={interrupt}
        onExit={() => exit()}
        onExitHint={() => {
          // It puts away what a command asks here, as Esc does.
          if (question?.prompt) resolveQuestion(question.id, { action: 'decline' });
          setFeedback({ kind: 'info', text: 'ctrl+c again to exit' });
        }}
        attachments={attachments}
        onPasteClipboard={pasteClipboard}
        onAttachImage={attachImage}
        onOverlayChange={setInputOverlay}
        onRemoveAttachment={removeAttachment}
        model={participants.find(participant => participant.name === selected)!.model}
        thinkingLevel={shownThinkingLevel(currSession, selected)}
        history={history}
        queuedMessages={currSession.getQueuedMessages().filter(message => !message.to?.length || message.to.includes(selected))}
        onSendNow={sendNow}
        onTakeQueued={ids => currSession.takeQueuedMessages(ids)}
        contextUsage={currSession.getContextUsage(selected)}
        nativeCommands={() => currSession.getNativeCommands()}
        tasksVisible={plans.length > 0 ? showTasks : undefined}
      />}
    </Box>
  );
}
