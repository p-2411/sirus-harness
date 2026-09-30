import {
  query,
  USAGE_LIMIT_ERROR_PREFIXES,
  type Query,
  type SDKControlGetUsageResponse,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { abortable, throwIfAborted } from '../../../abort';
import { SIRUS_CLIENT_ID } from '../../../version';
import { subscriptionEnvironment } from '../profiles';
import { resolveClaudeCode } from './claude-code';

// How much of a Claude subscription is left. Conversations run over ACP,
// which carries no allowance figures, so this is the one file that still
// imports the Agent SDK: its usage control request, sent on a query that
// never receives a prompt and is closed as soon as it has answered, and the
// words that say a subscription's allowance is used up.
// `@anthropic-ai/claude-agent-sdk` stays a pinned dependency for this file
// and for the Claude Code binary its platform package ships, which
// `./claude-code.ts` falls back to.

// How Claude Code begins the message for a subscription whose allowance is
// used up. claude-agent-acp files it under `rate_limit` like a passing rate
// limit, so these words are what tell the two apart (see `errors.ts`).
export const ALLOWANCE_SPENT_PREFIXES: readonly string[] = USAGE_LIMIT_ERROR_PREFIXES;

type ClaudeUsageQuery = Pick<Query, 'close' | 'initializationResult'> & Partial<Pick<
  Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'
>>;

interface ClaudeUsageDependencies {
  createQuery: (options: Parameters<typeof query>[0]) => ClaudeUsageQuery;
  timeoutMs?: number;
  environment?: () => NodeJS.ProcessEnv;
}

// Dependency injection keeps tests isolated from the SDK's process launcher.
export function createClaudeSubscriptionUsageReader({
  createQuery,
  timeoutMs = 15_000,
  environment = () => subscriptionEnvironment('claude'),
}: ClaudeUsageDependencies): (signal?: AbortSignal) => Promise<SDKControlGetUsageResponse> {
  return async signal => {
    throwIfAborted(signal);
    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('Claude usage request timed out')), timeoutMs);
    let current: ClaudeUsageQuery | undefined;
    let finishInput: (() => void) | undefined;
    try {
      // An empty *finished* stream closes CLI stdin. Hold this stream open
      // until the control request finishes, without ever yielding a prompt.
      const finished = new Promise<void>(resolve => { finishInput = resolve; });
      async function* emptyInput(): AsyncGenerator<SDKUserMessage> { await finished; }
      current = createQuery({
        prompt: emptyInput(),
        options: {
          abortController: controller,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: [],
          settings: { disableAllHooks: true },
          persistSession: false,
          env: { ...environment(), CLAUDE_AGENT_SDK_CLIENT_APP: SIRUS_CLIENT_ID },
        },
      });
      const readUsage = current.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof readUsage !== 'function') {
        throw new Error('This Claude SDK version does not support subscription usage');
      }
      await abortable(current.initializationResult(), controller.signal);
      throwIfAborted(controller.signal);
      return await abortable(readUsage.call(current), controller.signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      finishInput?.();
      current?.close();
    }
  };
}

export async function readClaudeSubscriptionUsage(signal?: AbortSignal, profile = 'default'): Promise<SDKControlGetUsageResponse> {
  // The SDK starts its own copy of Claude Code unless told which to run.
  const { path: pathToClaudeCodeExecutable } = await resolveClaudeCode();
  return createClaudeSubscriptionUsageReader({
    createQuery: ({ prompt, options }) => query({ prompt, options: { ...options, pathToClaudeCodeExecutable } }),
    environment: () => subscriptionEnvironment('claude', profile),
  })(signal);
}
