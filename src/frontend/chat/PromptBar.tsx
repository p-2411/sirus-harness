import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput, usePaste } from 'ink';
import { theme } from '../styles/theme';
import { moveSelection, SelectMenu } from './SelectMenu';
import { Overlay } from './Overlay';
import { ApprovalPrompt, approvalChoices } from './ApprovalPrompt';
import { QuestionCard } from './QuestionCard';
import {
  applyInputEdit,
  backspaceAtEnd,
  inputEditForKey,
  isForeignInput,
  isTerminalReport,
  isTypedText,
  type InputEdit,
  type InputState,
} from './editor';
import { EntryInput, InputFeedback, QueuedRow } from './InputRows';
import { StatusRow, type StatusRowProps } from './StatusRow';
import { WorkerStrip } from './WorkerStrip';
import type { ParticipantColors } from '../MentionText';
import type { Feedback } from '../../commands/feedback';
import type { CommandMenuEntry, CommandMenuItem } from '../../commands/types';
import type { ApprovalDecision, ApprovalRequest } from '../../agent_runtime/permissions/approvals';
import type { QuestionAnswer, QuestionRequest } from '../../agent_runtime/permissions/questions';
import type { SubagentRun } from '../../agent_runtime/tools/subagents';

export type PromptMode =
  | {
    type: 'approval';
    request: ApprovalRequest;
    waiting: number;
    onDecide: (decision: ApprovalDecision, feedback?: string) => void;
  }
  | {
    type: 'question';
    request: QuestionRequest;
    waiting: number;
    onAnswer: (answer: QuestionAnswer) => void;
  }
  | {
    type: 'menu';
    items: readonly CommandMenuEntry[];
    onSelect: (item: CommandMenuItem) => void;
    onCancel: () => void;
  }
  | {
    type: 'entry';
    prompt: string;
    masked: boolean;
    onSubmit: (value: string) => void;
    onCancel: () => void;
  };

function initialSelection(mode: PromptMode): number {
  if (mode.type !== 'menu') return 0;
  const index = mode.items.filter((entry): entry is CommandMenuItem => entry.type === 'item').findIndex(item => item.current);
  return Math.max(0, index);
}

export function PromptBar({ mode, feedback, participantColors, queuedMessages, workers, status, agentArrows = false }: {
  mode: PromptMode;
  feedback: Feedback | null;
  participantColors?: ParticipantColors;
  queuedMessages: readonly string[];
  workers: readonly SubagentRun[];
  status: StatusRowProps;
  agentArrows?: boolean;
}) {
  const [selected, setSelected] = useState(() => initialSelection(mode));
  const [entry, setEntry] = useState('');
  const [approvalFeedback, setApprovalFeedback] = useState<InputState | null>(null);
  const decided = useRef(false);
  const promptIdentity = mode.type === 'approval' || mode.type === 'question' ? mode.request.id : mode;
  useEffect(() => {
    setSelected(initialSelection(mode));
    setEntry('');
    setApprovalFeedback(null);
    decided.current = false;
  }, [promptIdentity]);

  const editFeedback = (edit: InputEdit) => setApprovalFeedback(current => current && applyInputEdit(current, edit));

  usePaste(text => {
    if (mode.type === 'entry') setEntry(current => current + text.trim());
    else if (mode.type === 'approval' && approvalFeedback) editFeedback({ type: 'insert', text: text.replace(/\r\n?|\n/g, ' ') });
  });

  useInput((enteredInput, key) => {
    if (isTerminalReport(enteredInput, key)) return;
    if (key.ctrl && enteredInput === 'c') return;
    if (isForeignInput(enteredInput, key)) return;
    if (agentArrows && !key.ctrl && !key.meta && !key.shift && (key.leftArrow || key.rightArrow)) return;
    if (mode.type === 'question') return;

    if (mode.type === 'approval') {
      if (decided.current) return;
      const decide = (decision: ApprovalDecision, feedback?: string) => {
        decided.current = true;
        mode.onDecide(decision, feedback);
      };
      if (key.escape) { decide('deny'); return; }
      if (approvalFeedback) {
        if (key.return) decide('deny', approvalFeedback.text.trim() || undefined);
        else if (inputEditForKey(enteredInput, key)) editFeedback(inputEditForKey(enteredInput, key)!);
        else if (!key.ctrl && !key.meta && !key.tab && !key.upArrow && !key.downArrow && !key.pageUp && !key.pageDown) {
          editFeedback({ type: 'insert', text: enteredInput.replace(/[\u0000-\u001f\u007f-\u009f]/g, '') });
        }
        return;
      }
      if (key.ctrl || key.meta) return;
      const choices = approvalChoices(mode.request);
      const choose = (choice: typeof choices[number]) => {
        if (choice.feedback) setApprovalFeedback({ text: '', cursor: 0 });
        else decide(choice.decision);
      };
      if (key.tab) setApprovalFeedback({ text: '', cursor: 0 });
      else if (key.upArrow) setSelected(current => moveSelection(current, -1, choices.length));
      else if (key.downArrow) setSelected(current => moveSelection(current, 1, choices.length));
      else if (key.return && choices[selected]) choose(choices[selected]);
      else {
        const choice = choices.find(candidate => candidate.key === enteredInput);
        if (choice) choose(choice);
      }
      return;
    }
    if (mode.type === 'menu') {
      const items = mode.items.filter((entry): entry is CommandMenuItem => entry.type === 'item');
      if (key.escape) mode.onCancel();
      else if (key.upArrow) setSelected(current => moveSelection(current, -1, items.length));
      else if (key.downArrow) setSelected(current => moveSelection(current, 1, items.length));
      else if (key.return && items[selected]) mode.onSelect(items[selected]);
      return;
    }
    // Most terminals send DEL for backspace, which Ink reports as key.delete.
    const isBackspace = key.backspace || key.delete;
    if (key.escape) mode.onCancel();
    else if (key.return) {
      const value = entry.trim();
      if (value) mode.onSubmit(value);
    } else if (key.ctrl && enteredInput === 'u') setEntry('');
    else if (isBackspace) setEntry(backspaceAtEnd);
    else if (isTypedText(key)) setEntry(current => current + enteredInput);
  });

  if (mode.type === 'approval' || mode.type === 'question') {
    return (
      <>
        <InputFeedback feedback={feedback} participantColors={participantColors} />
        <QueuedRow messages={queuedMessages} participantColors={participantColors} />
        {mode.type === 'approval'
          ? <ApprovalPrompt request={mode.request} waiting={mode.waiting} selected={selected} feedback={approvalFeedback ?? undefined} />
          : <QuestionCard key={mode.request.id} request={mode.request} waiting={mode.waiting} onAnswer={mode.onAnswer} agentArrows={agentArrows} />}
        <WorkerStrip workers={workers} />
        <StatusRow {...status} />
      </>
    );
  }

  return (
    <>
      {mode.type === 'menu' && <Overlay><SelectMenu items={mode.items} selected={selected} /></Overlay>}
      <InputFeedback feedback={feedback} participantColors={participantColors} />
      <QueuedRow messages={queuedMessages} participantColors={participantColors} />
      <Box
        borderStyle="round"
        borderColor={theme.accent}
        paddingX={1}
        marginX={1}
        flexShrink={0}
        flexDirection="column"
      >
        <Box justifyContent="space-between">
          {mode.type === 'entry'
            ? <EntryInput prompt={mode.prompt} value={entry} masked={mode.masked} />
            : mode.items.some(item => item.type === 'item') ? (
              <Box>
                <Text color={theme.accentSoft}>›{' '}</Text>
                <Text color={theme.textSubtle}>↑↓ choose · enter to select</Text>
              </Box>
            ) : null}
          <Text color={theme.textSubtle}>{mode.type === 'menu' ? 'esc closes' : 'esc cancels'}</Text>
        </Box>
      </Box>
      <WorkerStrip workers={workers} />
      <StatusRow {...status} />
    </>
  );
}
