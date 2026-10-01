import { useEffect, useRef } from 'react';
import type { Session } from '../agent_runtime/session';
import type { TurnOutcome } from '../agent_runtime/agent';
import { keyOf } from '../agent_runtime/session/roster';
import { DEFAULT_PARTICIPANT, textOf, type SubagentStatus } from '../agent_runtime/types';
import { pendingApprovals, subscribePermissions } from '../agent_runtime/permissions/approvals';
import { needsUser, pendingQuestions, subscribeQuestions } from '../agent_runtime/permissions/questions';
import { listAllSubagents, subscribeSubagents } from '../agent_runtime/tools/subagents';
import { workerName } from '../agent_runtime/tools/subagents/report';
import { approvalAction } from './chat/ApprovalPrompt';
import { describeRequester } from '../agent_runtime/permissions/approvals';
import { titleText } from './chat/FramedCard';
import { questionTitle } from './chat/QuestionCard';
import { questionText } from './chat/QuestionCard';
import { notify } from './terminal/notifications';
import { truncate } from './terminal/text';
import { pushRemote } from '../remote/push';

const BODY_LENGTH = 120;

function firstLine(text: string): string {
  const line = text.split('\n').map(part => part.trim()).find(Boolean) ?? '';
  return truncate(line, BODY_LENGTH);
}

// The closing words of an agent's turn: the last thing it said since what
// woke it, or that the turn failed.
export function turnSummary(session: Session, participant: string, outcome: TurnOutcome = 'answered'): string {
  if (outcome === 'failed') return `@${participant}'s turn failed.`;
  const messages = session.getMessages(participant);
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    // What woke the turn, a prompt or a peer's message, is where it began.
    if (message.role === 'user' || keyOf(message.participant ?? DEFAULT_PARTICIPANT) !== keyOf(participant)) break;
    // A hidden entry is nobody's closing words: it was never on screen.
    if (message.hidden) continue;
    const line = firstLine(textOf(message));
    if (line) return `@${participant}: ${line}`;
  }
  return `@${participant} finished.`;
}

// Each agent is announced when its turn ends and nothing else starts for it,
// whatever its peers are still doing; a turn the user stopped is not.
// Keep subscriptions separate from React so each event source owns its cleanup.
export function subscribeSessionNotifications(sessions: readonly Session[], send = notify): () => void {
  const unsubscribes = sessions.map(session => {
    // How many of each agent's turns had ended when it was last seen done.
    const announced = new Map<string, number>();
    const look = (announce: boolean) => {
      for (const { name } of session.getParticipants()) {
        const ended = session.getTurnsEnded(name);
        const seen = announced.get(name) ?? 0;
        if (seen === ended.count || session.isParticipantWorking(name)) continue;
        announced.set(name, ended.count);
        if (!announce || ended.outcome === 'cancelled') continue;
        const title = `Sirus · ${session.getName()}`;
        const body = turnSummary(session, name, ended.outcome);
        send(title, body);
        pushRemote(session, title, body, { kind: 'finished' });
      }
    };
    look(false);
    return session.subscribe(() => look(true));
  });
  return () => {
    for (const stop of unsubscribes) stop();
  };
}

export function subscribeApprovalNotifications(getSessions: () => readonly Session[], send = notify): () => void {
  let seen = new Set(pendingApprovals().map(request => request.id));
  return subscribePermissions(() => {
    const current = pendingApprovals();
    for (const request of current) {
      if (seen.has(request.id)) continue;
      const session = getSessions().find(candidate => candidate.getId() === request.sessionId);
      const title = `Sirus · ${session?.getName() ?? 'approval needed'}`;
      const body = `${describeRequester(request.requester)} wants to ${firstLine(approvalAction(request.toolCall))}`;
      send(title, body);
      if (session) pushRemote(session, title, body, { kind: 'approval', request });
    }
    seen = new Set(current.map(request => request.id));
  });
}

// A question waits on the user like an approval does, and so does a
// command's that queued work asks once its turn comes (see `needsUser`).
export function subscribeQuestionNotifications(getSessions: () => readonly Session[], send = notify): () => void {
  let seen = new Set(pendingQuestions().map(request => request.id));
  return subscribeQuestions(() => {
    const current = pendingQuestions();
    for (const request of current) {
      if (seen.has(request.id) || !needsUser(request)) continue;
      const session = getSessions().find(candidate => candidate.getId() === request.sessionId);
      const title = `Sirus · ${session?.getName() ?? 'question'}`;
      // A command's prompt says what it asks in its message, as its card does.
      const asked = request.prompt ? request.message : questionText(request, request.fields[0]).question;
      const body = `${titleText(questionTitle(request))}: ${firstLine(asked)}`;
      send(title, body);
      if (session) pushRemote(session, title, body, { kind: 'question', request });
    }
    seen = new Set(current.map(request => request.id));
  });
}

// A worker finishes in the background, so nothing on screen is waiting for
// it: say so, and where its report landed. Runs that are already over when
// the subscription starts — the interrupted records a restart brings back —
// are recorded as seen, so reopening the app never announces last session's
// work. A worker the user cancelled needs no announcement either.
export function subscribeWorkerNotifications(
  getSessions: () => readonly Session[],
  send = notify,
): () => void {
  const statuses = new Map<string, SubagentStatus>();
  for (const run of listAllSubagents()) statuses.set(run.id, run.status);
  return subscribeSubagents(() => {
    for (const run of listAllSubagents()) {
      const previous = statuses.get(run.id);
      statuses.set(run.id, run.status);
      if (previous !== 'working' || run.status === 'working' || run.status === 'cancelled') continue;
      // While its owner is still working the owner's own finish will say so.
      const session = getSessions().find(candidate => candidate.getId() === run.sessionId);
      if (session?.getParticipants().some(participant => participant.name === run.owner) && session.isParticipantWorking(run.owner)) continue;
      const closing = firstLine(run.finalMessage ?? run.error ?? '');
      send(
        `Sirus · ${session?.getName() ?? 'worker'}`,
        `Worker ${workerName(run)} ${run.status}; its report went to @${run.owner}${closing ? `: ${closing}` : '.'}`,
      );
    }
  });
}

// Watches every session, the approval and question queues, and the workers, and raises a
// desktop notification when something finishes or needs the user. Whether a
// notification actually shows is the notification module's call. A session
// with /rc on also pushes the turn's end, approvals and questions to the phone.
export function useNotifications(sessions: readonly Session[]) {
  const latestSessions = useRef(sessions);
  latestSessions.current = sessions;

  useEffect(() => subscribeSessionNotifications(sessions), [sessions]);
  useEffect(() => subscribeApprovalNotifications(() => latestSessions.current), []);
  useEffect(() => subscribeQuestionNotifications(() => latestSessions.current), []);
  useEffect(() => subscribeWorkerNotifications(() => latestSessions.current), []);
}
