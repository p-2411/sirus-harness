import crypto from 'crypto';
import type { ImageBlock, MessageBlock } from '../types';

export interface QueuedMessage {
  readonly id: string;
  readonly text: string;
  readonly images?: readonly ImageBlock[];
  readonly content?: readonly MessageBlock[];
  readonly to?: readonly string[];
}

// A line that opens with `/name`: a command to whoever reads it, Sirus or the
// agent's vendor, which a turn under way cannot take in. A path such as
// /usr/bin is a message.
export function isCommandLine(text: string): boolean {
  return /^\/[^/\s]+(?:\s|$)/.test(text);
}

// Messages typed while the agents work, oldest first.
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

  push(text: string, images?: readonly ImageBlock[], content?: readonly MessageBlock[], to?: readonly string[]): void {
    this.items.push({ id: crypto.randomUUID(), text, ...(images?.length ? { images } : {}),
      ...(content ? { content } : {}), ...(to ? { to } : {}) });
  }

  shift(): QueuedMessage | undefined {
    return this.items.shift();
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
