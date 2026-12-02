import crypto from 'crypto';
import type {
  PermissionOption,
  PermissionOptionKind,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { PERMISSION_CANCELLED, type PermissionRequest } from '../runtime/runtime';
import { findSubagent } from '../tools/subagents';
import { workerLabel } from '../tools/subagents/report';
import type { ToolCallBlock } from '../types';
import type { PermissionContext } from './policy';

export type Requester = { participant: string } | { subagent: string };

export function describeRequester(requester: Requester): string {
  if ('participant' in requester) return `@${requester.participant}`;
  const run = findSubagent(requester.subagent);
  if (!run) return `subagent ${requester.subagent}`;
  return run.name ? workerLabel(run) : `subagent ${workerLabel(run)}`;
}

export type ApprovalDecision = 'allow' | 'allow-session' | 'deny' | { optionId: string };

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  requester: Requester;
  toolCall: ToolCallBlock;
  options: PermissionOption[];
}

export interface UserRequestQueue<Request extends { id: string; sessionId: string }, Answer> {
  subscribe(listener: () => void): () => void;
  version(): number;
  pending(sessionId?: string): Request[];
  resolve(id: string, answer: Answer): boolean;
  update(request: Request): void;
  ask<Reply>(request: Request, signal: AbortSignal | undefined, reply: (answer: Answer) => Reply, cancelled: Reply): Promise<Reply>;
}

export function userRequestQueue<Request extends { id: string; sessionId: string }, Answer>(): UserRequestQueue<Request, Answer> {
  const waiting: { request: Request; settle: (answer: Answer) => void }[] = [];
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version++;
    for (const listener of listeners) listener();
  };
  const take = (found: (request: Request) => boolean) => {
    const index = waiting.findIndex(entry => found(entry.request));
    return index === -1 ? undefined : waiting.splice(index, 1)[0];
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
    pending: sessionId => waiting
      .map(entry => entry.request)
      .filter(request => sessionId === undefined || request.sessionId === sessionId),
    resolve(id, answer) {
      const entry = take(request => request.id === id);
      if (!entry) return false;
      changed();
      entry.settle(answer);
      return true;
    },
    update(request) {
      const entry = waiting.find(candidate => candidate.request.id === request.id);
      if (!entry) return;
      entry.request = request;
      changed();
    },
    ask(request, signal, reply, cancelled) {
      if (signal?.aborted) return Promise.resolve(cancelled);
      return new Promise(resolve => {
        const onAbort = () => {
          take(waitingRequest => waitingRequest.id === request.id);
          changed();
          resolve(cancelled);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiting.push({
          request,
          settle: answer => {
            signal?.removeEventListener('abort', onAbort);
            resolve(reply(answer));
          },
        });
        changed();
      });
    },
  };
}

const approvals = userRequestQueue<ApprovalRequest, ApprovalDecision>();

export const subscribePermissions = approvals.subscribe;
export const getPermissionsVersion = approvals.version;
export const pendingApprovals = approvals.pending;

export function isAwaitingApproval(callId: string, sessionId?: string): boolean {
  return approvals.pending(sessionId).some(request => request.toolCall.id === callId);
}

export function resolveApproval(id: string, decision: ApprovalDecision): boolean {
  const request = approvals.pending().find(candidate => candidate.id === id);
  if (!request) return false;
  return approvals.resolve(id, decision);
}

const OPTION_KINDS: Record<Exclude<ApprovalDecision, object>, readonly PermissionOptionKind[]> = {
  allow: ['allow_once', 'allow_always'],
  'allow-session': ['allow_always', 'allow_once'],
  deny: ['reject_once'],
};

function chosenOption(decision: ApprovalDecision, options: readonly PermissionOption[]): PermissionOption | undefined {
  if (typeof decision === 'object') return options.find(option => option.optionId === decision.optionId);
  for (const kind of OPTION_KINDS[decision]) {
    const option = options.find(candidate => candidate.kind === kind);
    if (option) return option;
  }
  return decision === 'deny' ? undefined : options[0];
}

export function requestPermission(
  context: PermissionContext,
  request: PermissionRequest,
  signal?: AbortSignal,
): Promise<RequestPermissionResponse> {
  const approval: ApprovalRequest = {
    id: crypto.randomUUID(),
    sessionId: context.sessionId,
    requester: context.requester,
    toolCall: request.toolCall,
    options: request.options,
  };
  return approvals.ask(approval, signal, decision => {
    const option = chosenOption(decision, approval.options);
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : PERMISSION_CANCELLED;
  }, PERMISSION_CANCELLED);
}
