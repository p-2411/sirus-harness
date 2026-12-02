import { RequestError } from '@agentclientprotocol/sdk';
import { VENDOR_INFO, type Vendor } from '../providers/catalog';
import { runnableModelsOf } from '../providers';
import { ALLOWANCE_SPENT_PREFIXES } from '../providers/anthropic/claude-account';
import { DEFAULT_PARTICIPANT } from '../types';
import { errorMessage } from '../../abort';

export class AdapterLostError extends Error {}

export class UnavailableModelError extends Error {}

export class RefusalError extends Error {}

type FailureCategory = 'rate_limited' | 'allowance_spent' | 'login' | 'crash';

export class VendorError extends Error {
  constructor(readonly said: string, readonly category: FailureCategory | 'other' | null, cause: RequestError) {
    super(said || cause.message, { cause });
  }
}

export function detailOf(error: unknown): string {
  if (!(error instanceof RequestError) || !error.data || typeof error.data !== 'object') return '';
  const data = error.data as { details?: unknown; message?: unknown };
  for (const value of [data.details, data.message]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

const STANDARD_MESSAGES = [RequestError.internalError(), RequestError.authRequired(), RequestError.invalidParams(),
  RequestError.invalidRequest(), RequestError.requestCancelled()].map(error => error.message);

function ownWords(error: RequestError): string {
  const detail = detailOf(error);
  if (detail) return detail;
  const standard = STANDARD_MESSAGES.find(name => error.message === name || error.message.startsWith(`${name}: `));
  return standard ? error.message.slice(standard.length + 2).trim() : error.message;
}

const CLAUDE_CATEGORIES: Record<string, FailureCategory> = {
  authentication_failed: 'login',
  oauth_org_not_allowed: 'login',
  rate_limit: 'rate_limited',
  billing_error: 'allowance_spent',
  transport_lost: 'crash',
  worker_shutdown: 'crash',
};

const CODEX_CATEGORIES: Record<string, FailureCategory> = {
  unauthorized: 'login',
  rateLimitExceeded: 'rate_limited',
  usageLimitExceeded: 'allowance_spent',
};
const HTTP_CATEGORIES: Record<number, FailureCategory> = { 401: 'login', 429: 'rate_limited' };

const CODEX_PROCESS_EXITED = 1001;

function categoryOf(error: RequestError, said: string): FailureCategory | 'other' | null {
  if (error.code === RequestError.authRequired().code) return 'login';
  if (error.code === CODEX_PROCESS_EXITED) return 'crash';
  const data = error.data && typeof error.data === 'object' ? error.data as { errorKind?: unknown; codexErrorInfo?: unknown } : {};
  if (typeof data.errorKind === 'string') {
    const category = CLAUDE_CATEGORIES[data.errorKind] ?? 'other';
    return category === 'rate_limited' && ALLOWANCE_SPENT_PREFIXES.some(prefix => said.startsWith(prefix))
      ? 'allowance_spent' : category;
  }
  const info = data.codexErrorInfo;
  if (typeof info === 'string') return CODEX_CATEGORIES[info] ?? 'other';
  if (info && typeof info === 'object') {
    const status: unknown = Object.values(info).find(value => value && typeof value === 'object' && 'httpStatusCode' in value)?.httpStatusCode;
    return (typeof status === 'number' ? HTTP_CATEGORIES[status] : undefined) ?? 'other';
  }
  return null;
}

export function vendorError(error: RequestError): VendorError {
  const said = ownWords(error);
  return new VendorError(said, categoryOf(error, said), error);
}

function guessedCategory(evidence: string): FailureCategory | null {
  if (/rate.?limit|usage.?limit|quota|allowance|insufficient_quota|credit balance|limit reached|limit exceeded|too many requests|\b429\b/i.test(evidence)) {
    return /quota|allowance|credit balance|usage.?limit/i.test(evidence) ? 'allowance_spent' : 'rate_limited';
  }
  if (/unauthori[sz]ed|authentication|auth_required|invalid.?api.?key|invalid.?token|expired|\b401\b|not logged in|sign in|log in/i.test(evidence)) {
    return 'login';
  }
  if (/adapter (?:exited|closed|failed to start)|connection (?:closed|lost)|transport_lost|runtime did not answer a cancel|\bEPIPE\b|process exited unexpectedly|session has ended/i.test(evidence)) {
    return 'crash';
  }
  return null;
}

export interface TurnFailure {
  kind: 'limit' | 'login' | 'crash' | 'failed';
  message: string;
}

function resetDescription(value: unknown, depth = 0): string | undefined {
  if (!value || typeof value !== 'object' || depth > 5) return;
  for (const [key, nested] of Object.entries(value)) {
    if (/^(?:resets?At|reset_at|reset_time)$/i.test(key)) {
      const number = typeof nested === 'number' ? nested : Number(nested);
      const time = Number.isFinite(number) && number > 0
        ? number * (number < 1e12 ? 1000 : 1) : typeof nested === 'string' ? Date.parse(nested) : NaN;
      if (Number.isFinite(time) && time > Date.now() && time < 8.64e15) return `Resets at ${new Date(time).toLocaleString()}`;
    }
    if (/^retry_?after$/i.test(key) && Number(nested) > 0) return `Try again in ${Number(nested)} seconds`;
    const found = resetDescription(nested, depth + 1);
    if (found) return found;
  }
}

export function turnFailure(error: unknown, vendor: Vendor, participant: string, resetsAt?: number): TurnFailure {
  const detail = error instanceof VendorError ? error.said : errorMessage(error);
  const cause = error instanceof Error ? error.cause ?? error : error;
  const metadata = cause && typeof cause === 'object' ? (cause as { data?: unknown }).data : undefined;
  const name = VENDOR_INFO[vendor].displayName;
  if (error instanceof UnavailableModelError) return { kind: 'failed', message: error.message };
  if (error instanceof RefusalError) return { kind: 'failed', message: `${name} refused this request. Try again or revise the prompt.` };
  const category = error instanceof AdapterLostError ? 'crash'
    : error instanceof VendorError && error.category ? error.category
    : guessedCategory(`${detail} ${JSON.stringify(metadata ?? '')}`);
  if (category === 'rate_limited' || category === 'allowance_spent') {
    const reset = resetDescription(metadata)
      ?? /\b(?:resets?\b(?: at| on| in)?|try again (?:at|in|after)|retry[- ]after[: ]+)\s*[^\n|"}.]+/i.exec(detail)?.[0]
        .split(/\b(?:request|authorization|bearer|token|api.?key)\b/i)[0].trim().slice(0, 160)
      ?? resetDescription({ resetsAt });
    const other: Vendor = vendor === 'gpt' ? 'claude' : 'gpt';
    const model = runnableModelsOf(other)[0];
    const command = participant === DEFAULT_PARTICIPANT ? '/model' : `/model @${participant}`;
    const instead = model
      ? `To use ${VENDOR_INFO[other].displayName} instead, type ${command} ${model}.`
      : `To use ${VENDOR_INFO[other].displayName} instead, sign in with /login.`;
    const state = category === 'allowance_spent' ? 'allowance is exhausted' : 'is rate limiting this request';
    return { kind: 'limit', message: `${name} ${state}.${reset ? ` ${reset.replace(/[.\s]+$/, '')}.` : ''} ${instead}` };
  }
  if (category === 'login') return { kind: 'login', message: `${name} login expired or was rejected. Run /login to sign in again.` };
  if (category === 'crash') {
    const said = error instanceof VendorError && detail ? `\n${detail}\n` : ' ';
    return { kind: 'crash', message: `${name} adapter stopped unexpectedly.${said}Please try again.` };
  }
  return { kind: 'failed', message: detail || `${name} could not complete this request. Try again.` };
}
