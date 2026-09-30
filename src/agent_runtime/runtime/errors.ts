import { RequestError } from '@agentclientprotocol/sdk';
import { VENDOR_INFO, type Vendor } from '../providers/catalog';
import { runnableModelsOf } from '../providers';
import { ALLOWANCE_SPENT_PREFIXES } from '../providers/anthropic/claude-account';
import { DEFAULT_PARTICIPANT } from '../types';
import { errorMessage } from '../../abort';

// Transport failures can be retried once. Vendor refusals must keep their
// meaning even when the adapter wraps them in JSON-RPC's Internal error.
export class AdapterLostError extends Error {}

// A turn asked for a model no vendor lists or profiles. Its message says what
// to do, and no vendor's refusal wording fits: no vendor was asked.
export class UnavailableModelError extends Error {}

// The model declined to answer: the turn ended with the refusal stop reason.
export class RefusalError extends Error {}

// What a turn's failure means to Sirus: a limit or a login the user can act
// on, an adapter that stopped and is worth one more try, or anything else,
// whose message says what went wrong in the words of whoever knew.
type FailureCategory = 'rate_limited' | 'allowance_spent' | 'login' | 'crash';

// A request an adapter failed, in the adapter's terms: what the vendor said,
// without JSON-RPC's standard prefix and empty when it said nothing, and the
// category the adapter gave the failure, null when it sent none. `acp.ts`
// makes one of every error an adapter answers with. Outside a turn (a steer,
// a mode change, a fork) the message is shown as it is, so an error with no
// words of its own keeps the standard name there; a turn's failure reads
// `said` and puts Sirus's own words where the vendor gave none.
export class VendorError extends Error {
  constructor(readonly said: string, readonly category: FailureCategory | 'other' | null, cause: RequestError) {
    super(said || cause.message, { cause });
  }
}

// What a failed request actually said. Both adapters answer a refusal that
// came from the vendor — a rate limit, a spent allowance, an expired login —
// with the JSON-RPC "Internal error" and the real sentence in the error's
// data: `details` from claude-agent-acp, `message` from codex-acp. Without it
// the user is told only "Internal error".
export function detailOf(error: unknown): string {
  if (!(error instanceof RequestError) || !error.data || typeof error.data !== 'object') return '';
  const data = error.data as { details?: unknown; message?: unknown };
  for (const value of [data.details, data.message]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

// The JSON-RPC errors whose message the SDK starts with a fixed name, and
// the adapter's words, if any, after it.
const STANDARD_MESSAGES = [RequestError.internalError(), RequestError.authRequired(), RequestError.invalidParams(),
  RequestError.invalidRequest(), RequestError.requestCancelled()].map(error => error.message);

function ownWords(error: RequestError): string {
  const detail = detailOf(error);
  if (detail) return detail;
  const standard = STANDARD_MESSAGES.find(name => error.message === name || error.message.startsWith(`${name}: `));
  return standard ? error.message.slice(standard.length + 2).trim() : error.message;
}

// claude-agent-acp's `errorKind`: the Claude SDK's category for an API error,
// or the adapter's own. Only a lost login, a limit and a lost worker change
// what Sirus does; the rest mean what the vendor's sentence says.
const CLAUDE_CATEGORIES: Record<string, FailureCategory> = {
  authentication_failed: 'login',
  oauth_org_not_allowed: 'login',
  rate_limit: 'rate_limited',
  billing_error: 'allowance_spent',
  transport_lost: 'crash',
  worker_shutdown: 'crash',
};

// codex-acp's `codexErrorInfo`: a name, or an object keyed by one that may
// carry the HTTP status.
const CODEX_CATEGORIES: Record<string, FailureCategory> = {
  unauthorized: 'login',
  rateLimitExceeded: 'rate_limited',
  usageLimitExceeded: 'allowance_spent',
};
const HTTP_CATEGORIES: Record<number, FailureCategory> = { 401: 'login', 429: 'rate_limited' };

// codex-acp's code for a request that failed because its Codex app server
// exited under it.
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

// A failed request as Sirus keeps it, with the adapter's error as its cause.
export function vendorError(error: RequestError): VendorError {
  const said = ownWords(error);
  return new VendorError(said, categoryOf(error, said), error);
}

// Only for an error that came with no category, from an adapter that sends
// none or from somewhere else: what its words suggest.
function guessedCategory(evidence: string): FailureCategory | null {
  if (/rate.?limit|usage.?limit|quota|allowance|insufficient_quota|credit balance|limit reached|limit exceeded|too many requests|\b429\b/i.test(evidence)) {
    return /quota|allowance|credit balance|usage.?limit/i.test(evidence) ? 'allowance_spent' : 'rate_limited';
  }
  if (/unauthori[sz]ed|authentication|auth_required|invalid.?api.?key|invalid.?token|expired|\b401\b|not logged in|sign in|log in/i.test(evidence)) {
    return 'login';
  }
  // claude-agent-acp says the Claude CLI under it exited, and later that the
  // session it ran is gone, in these words and with no category.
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

// What the user is told when a turn fails. The adapter's category decides
// when it sent one; the words decide only when it did not. A failure that is
// no limit, login or crash is told in its own words: the vendor's sentence,
// or Sirus's own when Sirus failed the turn or the vendor said nothing.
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
    // A model the other vendor listed, which is all `/model` takes; none
    // until that vendor is signed in and has said.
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
  // What the adapter said of the crash, such as Codex's exit code and the
  // last of what it printed, is often the only clue to why; Sirus's own
  // account of a lost adapter is not the vendor's to show. It goes before
  // Sirus's advice, which is the last word: the vendor's own advice, such as
  // Claude's to start a new session, is written for its own client.
  if (category === 'crash') {
    const said = error instanceof VendorError && detail ? `\n${detail}\n` : ' ';
    return { kind: 'crash', message: `${name} adapter stopped unexpectedly.${said}Please try again.` };
  }
  return { kind: 'failed', message: detail || `${name} could not complete this request. Try again.` };
}
