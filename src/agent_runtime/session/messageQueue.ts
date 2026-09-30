import crypto from 'crypto';
import type { ImageBlock, MessageBlock } from '../types';

// What a piece of work the session does for the user (`Session.runTask`)
// waits for before it starts, and holds while it runs: the agent it is for,
// every agent, for work that acts on the whole session, or nothing, for work
// that only reads or sets what a turn under way does not mind; queued, it
// still keeps its place in that agent's queue.
export type TaskScope = 'agent' | 'session' | 'nothing';

export interface QueuedMessage {
  readonly id: string;
  readonly text: string;
  readonly images?: readonly ImageBlock[];
  readonly content?: readonly MessageBlock[];
  // The agents it goes to; for a task, the one agent it is for.
  readonly to?: readonly string[];
  // Work rather than a message: a command, started when its turn comes.
  readonly task?: { readonly scope: TaskScope; start(): void };
}

// A line that opens with `/name`: a command to whoever reads it, Sirus or the
// agent's vendor, which a turn under way cannot take in. A path such as
// /usr/bin is a message.
export function isCommandLine(text: string): boolean {
  return /^\/[^/\s]+(?:\s|$)/.test(text);
}

// What the user typed for agents that are busy, and the commands waiting on
// them, oldest first.
export class MessageQueue {
  private items: QueuedMessage[] = [];

  get length(): number {
    return this.items.length;
  }

  all(): readonly QueuedMessage[] {
    return this.items;
  }

  has(message: QueuedMessage): boolean {
    return this.items.some(item => item.id === message.id);
  }

  push(text: string, images?: readonly ImageBlock[], content?: readonly MessageBlock[], to?: readonly string[], task?: QueuedMessage['task']): void {
    this.items.push({ id: crypto.randomUUID(), text, ...(images?.length ? { images } : {}),
      ...(content ? { content } : {}), ...(to ? { to } : {}), ...(task ? { task } : {}) });
  }

  prepend(message: QueuedMessage): void {
    const index = this.items.findIndex(item => item.id === message.id);
    if (index < 0) this.items.unshift(message);
    else this.items[index] = { ...message,
      to: [...new Set([...(this.items[index].to ?? []), ...(message.to ?? [])])] };
  }

  // The input bar takes these back into its draft; the rest keep their order.
  take(ids: readonly string[]): QueuedMessage[] {
    const taken = this.items.filter(message => ids.includes(message.id));
    this.items = this.items.filter(message => !taken.includes(message));
    return taken;
  }
}
