import { isAbortError, TurnCancelledError } from '../../abort';
import type { SessionAgent, TurnInput } from '../agent';
import { vendorOf } from '../providers/catalog';
import { nativePrompt } from '../runtime/commands';
import { DEFAULT_PARTICIPANT, textOf, withoutCreationModels, type ImageBlock, type Message } from '../types';
import { keyOf, type Mention, type ParticipantRoster } from './roster';
import type { Timeline } from './timeline';

export interface Invocation {
  participant: SessionAgent;
  entries: Message[];
  introduced?: readonly Mention[];
  cancelCount: number;
}

export function withIntroductions(text: string, introduced: readonly Mention[], reader: string): string {
  const others = introduced.filter(mention => keyOf(mention.name) !== keyOf(reader));
  if (others.length === 0 || text.startsWith('/')) return text;
  const names = others.map(mention => `@${mention.name} (${mention.model})`).join(' and ');
  const note = others.length === 1
    ? `This message adds ${names} to the session as a new participant, and it receives this message too.`
    : `This message adds ${names} to the session as new participants, and they receive this message too.`;
  return `${note}\n\n${text}`;
}

export interface TurnRunnerOptions {
  timeline: Timeline;
  roster: ParticipantRoster;
  onPause(held: readonly SessionAgent[]): void;
}

function promptFor(invocation: Invocation): TurnInput {
  const [first] = invocation.entries;
  if (first?.role === 'user' && invocation.entries.length === 1) {
    const { participant } = invocation;
    const vendor = vendorOf(participant.model);
    const text = textOf(withoutCreationModels(first));
    return {
      text: withIntroductions(vendor ? nativePrompt(text, vendor, participant.directory) : text, invocation.introduced ?? [], participant.name),
      images: first.content.filter((block): block is ImageBlock => block.type === 'image'),
    };
  }
  return {
    text: withIntroductions(invocation.entries
      .map(entry => `${entry.role === 'user' ? 'The user' : `@${entry.participant ?? DEFAULT_PARTICIPANT}`} wrote:\n${textOf(withoutCreationModels(entry))}`)
      .join('\n\n'), invocation.introduced ?? [], invocation.participant.name),
    images: invocation.entries.flatMap(entry => entry.role === 'user'
      ? entry.content.filter((block): block is ImageBlock => block.type === 'image') : []),
  };
}

export class TurnRunner {
  private rounds = 0;
  private generation = 0;
  private paused: Invocation[] = [];
  private readonly running = new Map<SessionAgent, Promise<void>>();

  constructor(private readonly options: TurnRunnerOptions) {}

  userMessage(): Invocation[] {
    this.rounds = 0;
    return this.paused.splice(0).filter(({ participant, cancelCount }) => participant.cancelCount === cancelCount);
  }

  cancel(): void {
    this.generation++;
    this.paused = [];
    this.rounds = 0;
  }

  private async respond(invocation: Invocation, options: Parameters<SessionAgent['respond']>[1], generation: number): Promise<void> {
    const previous = this.running.get(invocation.participant);
    const current = (async () => {
      if (previous) await previous.catch(() => {});
      if (generation !== this.generation || invocation.participant.cancelCount !== invocation.cancelCount) {
        throw new TurnCancelledError();
      }
      await invocation.participant.respond(promptFor(invocation), options);
    })();
    this.running.set(invocation.participant, current);
    try {
      await current;
    } finally {
      if (this.running.get(invocation.participant) === current) this.running.delete(invocation.participant);
    }
  }

  async run(initial: readonly Invocation[], signal?: AbortSignal): Promise<void> {
    const { timeline, roster } = this.options;
    const generation = this.generation;
    const combined = new Map<SessionAgent, Invocation>();
    for (const invocation of initial) {
      const existing = combined.get(invocation.participant);
      if (existing) {
        existing.entries.push(...invocation.entries);
        existing.introduced = [...(existing.introduced ?? []), ...(invocation.introduced ?? [])];
      } else combined.set(invocation.participant, { ...invocation, entries: [...invocation.entries] });
    }
    let pending = [...combined.values()];
    let firstFailure: unknown;
    let hasFailure = false;
    let cutShort: unknown;

    while (pending.length > 0) {
      if (generation !== this.generation) throw new TurnCancelledError();
      if (this.rounds >= 8) {
        this.paused.push(...pending);
        this.options.onPause(pending.map(invocation => invocation.participant));
        break;
      }
      this.rounds++;
      const round = timeline.openRound(pending.map(({ participant }) => ({
        name: participant.name,
        model: participant.model,
        transcript: participant.transcript,
      })));

      const settled = await Promise.allSettled(pending.map(async (invocation, index) => {
        const entry = round.entries[index];
        try {
          await this.respond(invocation, {
            entry,
            carried: invocation.entries,
            onUpdate: () => round.update(index),
            ...(signal ? { signal } : {}),
          }, generation);
          round.settle(index);
          return entry;
        } catch (error) {
          round.discardIfEmpty(index);
          throw error;
        } finally {
          round.flush();
        }
      }));

      const stopped = settled.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected' && isAbortError(result.reason),
      );
      if (stopped.length > 0 && (generation !== this.generation || signal?.aborted)) throw stopped[0].reason;
      if (stopped.length === settled.length) cutShort = stopped[0].reason;

      const next = new Map<string, Invocation>();
      for (let index = 0; index < settled.length; index++) {
        const result = settled[index];
        const source = pending[index].participant;
        if (result.status === 'rejected') {
          if (isAbortError(result.reason)) continue;
          if (!hasFailure) {
            hasFailure = true;
            firstFailure = result.reason;
          }
          continue;
        }
        try {
          const { recipients, introduced } = roster.routeAgentMessage(result.value, source);
          const creationModels = introduced.flatMap(mention => mention.modelSpan ? [mention.modelSpan] : []);
          if (creationModels.length > 0) result.value.creationModels = creationModels;
          timeline.deliver(result.value, recipients.map(participant => ({ name: participant.name, transcript: participant.transcript })));
          for (const participant of recipients) {
            const key = keyOf(participant.name);
            const invocation = next.get(key);
            if (invocation) {
              invocation.entries.push(result.value);
              invocation.introduced = [...(invocation.introduced ?? []), ...introduced];
            } else next.set(key, { participant, entries: [result.value], introduced, cancelCount: participant.cancelCount });
          }
        } catch (error) {
          if (!hasFailure) { firstFailure = error; hasFailure = true; }
        }
      }
      pending = [...next.values()];
    }

    if (hasFailure) throw firstFailure;
    if (cutShort) throw cutShort;
  }
}
