import crypto from 'crypto';
import type { CreateElicitationRequest, CreateElicitationResponse } from '@agentclientprotocol/sdk';
import { QUESTION_CANCELLED, QUESTION_DECLINED } from '../runtime/runtime';
import type { PermissionContext } from './policy';
import { pendingApprovals, userRequestQueue, type ApprovalRequest, type Requester } from './approvals';
import type { CommandMenuEntry } from '../../commands/types';

// Questions an agent puts to the user: Claude's AskUserQuestion, Codex's
// request_user_input, and forms an MCP server raises through either. Both
// adapters send them as ACP form elicitations, a flat JSON Schema of
// primitive fields, and take the answers back as the form's content. One
// process-wide queue, like the approvals', so the UI subscribes once.
//
// Both adapters pair a question with a free-text field for an answer of the
// user's own, marked in its `_meta`. The card offers that as "Other" under
// the question's options rather than asking it as a field of its own.

export interface QuestionOption {
  value: string;
  label: string;
  description?: string;
}

export type QuestionField =
  | {
    kind: 'choice';
    key: string;
    title: string;
    description?: string;
    options: QuestionOption[];
    multiple: boolean;
    required: boolean;
    minimum?: number;
    maximum?: number;
    // The field an answer of the user's own goes in, and for Codex the
    // option that says the answer is in it.
    other?: { key: string; value?: string };
  }
  | { kind: 'text'; key: string; title: string; description?: string; required: boolean; secret: boolean }
  | { kind: 'number'; key: string; title: string; description?: string; required: boolean; integer: boolean; minimum?: number; maximum?: number }
  | { kind: 'boolean'; key: string; title: string; description?: string; required: boolean };

export interface QuestionRequest {
  id: string;
  sessionId: string;
  requester: Requester;
  message: string;
  fields: QuestionField[];
  // Set on a question one of Sirus's commands asks (`askQuestion`): the
  // terminal draws it as that command's menu, entry or confirmation, and
  // anything else, the phone included, as the question its fields make.
  prompt?: CommandPrompt;
  // Set on a command's prompt asked by work that waited in the queue: it
  // comes when the work's turn comes, not in answer to what the user just
  // did, so they may be anywhere (see `needsUser`).
  deferred?: true;
}

// What a command of Sirus's asks the user: to pick from its menu, to type the
// one value an item needs (a secret is echoed as dots), or to confirm.
export type CommandPrompt =
  | { kind: 'menu'; command: string; entries: readonly CommandMenuEntry[] }
  | { kind: 'entry'; text: string; secret: boolean }
  | { kind: 'confirm'; text: string };

export type QuestionAnswer =
  | { action: 'accept'; content: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' };

const questions = userRequestQueue<QuestionRequest, QuestionAnswer>();

export const subscribeQuestions = questions.subscribe;
export const getQuestionsVersion = questions.version;
export const pendingQuestions = questions.pending;
export const resolveQuestion = questions.resolve;

// Whether a question waits on a user who may not be looking at it. A
// command's prompt asked at once answers what the user just did, as a picker
// they opened, so it is already in front of them; an agent's question, or a
// command's that queued work asks later (`deferred`), comes whenever it comes.
export function needsUser(request: QuestionRequest): boolean {
  return !request.prompt || Boolean(request.deferred);
}

// What is waiting on the user who may not be looking: every approval, and
// every question that needs them. This alone marks an agent or a session as
// needing the user, on every device, and is what notifies.
export function requestsNeedingUser(sessionId?: string): (ApprovalRequest | QuestionRequest)[] {
  return [...pendingApprovals(sessionId), ...questions.pending(sessionId).filter(needsUser)];
}

// A question Sirus puts to the user for one of its commands, whichever device
// answers it: the answer, null once the signal ends it, and a way to change
// the question while it waits, as a menu that was loading has loaded.
export function askQuestion(request: Omit<QuestionRequest, 'id'>, signal: AbortSignal): {
  answer: Promise<QuestionAnswer | null>;
  update(change: Partial<Pick<QuestionRequest, 'fields' | 'prompt'>>): void;
} {
  let asked: QuestionRequest = { ...request, id: crypto.randomUUID() };
  return {
    answer: questions.ask<QuestionAnswer | null>(asked, signal, answer => answer, null),
    update(change) {
      asked = { ...asked, ...change };
      questions.update(asked);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

// The question a free-text field adds an answer to, when it is one. The one
// place the marker is read, because each adapter has its own: claude-agent-acp
// sends `jetbrains.air.customAnswer` to a client that declares the AIR
// extension, as Sirus does for background tasks, and no marker to any other;
// codex-acp sends `codex.role: "user_note"`. A field marked some other way is
// asked as a question of its own, and its answer reaches the vendor all the
// same.
function otherFieldOf(schema: Record<string, unknown>): string | undefined {
  const meta = isRecord(schema._meta) ? schema._meta : {};
  const air = isRecord(meta.jetbrains) && isRecord(meta.jetbrains.air) ? meta.jetbrains.air : {};
  const claude = air.customAnswer;
  if (isRecord(claude) && claude.isCustomAnswer === true && typeof claude.questionId === 'string') return claude.questionId;
  const codex = meta.codex;
  if (isRecord(codex) && codex.role === 'user_note' && typeof codex.questionId === 'string') return codex.questionId;
  return undefined;
}

// Codex adds this option to a question that takes an answer of the user's
// own, and reads the answer from the note field when it is chosen.
const CODEX_OTHER_OPTION = 'None of the above';

function optionsOf(list: unknown, plain: unknown): QuestionOption[] {
  if (Array.isArray(list)) {
    return list.filter(isRecord).flatMap(option => typeof option.const === 'string'
      ? [{ value: option.const, label: text(option.title) ?? option.const, ...(text(option.description) ? { description: option.description as string } : {}) }]
      : []);
  }
  return Array.isArray(plain) ? plain.filter((value): value is string => typeof value === 'string').map(value => ({ value, label: value })) : [];
}

// The form as the card asks it: one field after another, in the schema's
// order, with each question's free-text field folded into it. Null for a
// form the card cannot ask.
export function questionFields(request: CreateElicitationRequest): QuestionField[] | null {
  if (request.mode !== 'form' || !('requestedSchema' in request) || !isRecord(request.requestedSchema)) return null;
  const properties = isRecord(request.requestedSchema.properties) ? request.requestedSchema.properties : {};
  const required = new Set(Array.isArray(request.requestedSchema.required) ? request.requestedSchema.required : []);
  const others = new Map<string, string>();
  for (const [key, schema] of Object.entries(properties)) {
    const question = isRecord(schema) ? otherFieldOf(schema) : undefined;
    if (question && question in properties) others.set(question, key);
  }
  const folded = new Set(others.values());
  const fields: QuestionField[] = [];
  for (const [key, schema] of Object.entries(properties)) {
    if (folded.has(key) || !isRecord(schema)) continue;
    const title = text(schema.title) ?? text(schema.description) ?? key;
    const description = text(schema.title) ? text(schema.description) : undefined;
    const base = { key, title, ...(description ? { description } : {}) };
    const isRequired = required.has(key);
    if (schema.type === 'string' && (Array.isArray(schema.oneOf) || Array.isArray(schema.enum))) {
      let options = optionsOf(schema.oneOf, schema.enum);
      const otherKey = others.get(key);
      const codexOther = otherKey ? options.find(option => option.value === CODEX_OTHER_OPTION) : undefined;
      if (codexOther) options = options.filter(option => option !== codexOther);
      fields.push({
        kind: 'choice', ...base, options, multiple: false, required: isRequired,
        ...(otherKey ? { other: { key: otherKey, ...(codexOther ? { value: codexOther.value } : {}) } } : {}),
      });
    } else if (schema.type === 'array' && isRecord(schema.items)) {
      const otherKey = others.get(key);
      fields.push({
        kind: 'choice', ...base, options: optionsOf(schema.items.anyOf, schema.items.enum), multiple: true, required: isRequired,
        ...(typeof schema.minItems === 'number' ? { minimum: schema.minItems } : {}),
        ...(typeof schema.maxItems === 'number' ? { maximum: schema.maxItems } : {}),
        ...(otherKey ? { other: { key: otherKey } } : {}),
      });
    } else if (schema.type === 'string') {
      const meta = isRecord(schema._meta) && isRecord(schema._meta.codex) ? schema._meta.codex : {};
      fields.push({ kind: 'text', ...base, required: isRequired, secret: meta.isSecret === true });
    } else if (schema.type === 'number' || schema.type === 'integer') {
      fields.push({
        kind: 'number', ...base, required: isRequired, integer: schema.type === 'integer',
        ...(typeof schema.minimum === 'number' ? { minimum: schema.minimum } : {}),
        ...(typeof schema.maximum === 'number' ? { maximum: schema.maximum } : {}),
      });
    } else if (schema.type === 'boolean') {
      fields.push({ kind: 'boolean', ...base, required: isRequired });
    } else {
      return null;
    }
  }
  return fields.length > 0 ? fields : null;
}

// Puts one question in front of the user and answers it with what they
// gave. A subagent's is declined at once: nobody is watching it, and its
// contract tells it so. A cancelled turn withdraws the card and cancels.
export function requestAnswers(
  context: PermissionContext,
  request: CreateElicitationRequest,
  signal?: AbortSignal,
): Promise<CreateElicitationResponse> {
  if (signal?.aborted) return Promise.resolve(QUESTION_CANCELLED);
  const fields = questionFields(request);
  if (!fields || 'subagent' in context.requester) return Promise.resolve(QUESTION_DECLINED);
  const question: QuestionRequest = {
    id: crypto.randomUUID(),
    sessionId: context.sessionId,
    requester: context.requester,
    message: request.message,
    fields,
  };
  return questions.ask(
    question,
    signal,
    (answer): CreateElicitationResponse => answer.action === 'accept'
      ? { action: 'accept', content: answer.content }
      : QUESTION_DECLINED,
    QUESTION_CANCELLED,
  );
}
