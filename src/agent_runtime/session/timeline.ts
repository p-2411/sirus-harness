import type { Message } from '../types';
import type { ChangeFeed } from './changeFeed';
import { mergeTimeline, type Transcript } from './transcript';

export type Draft = Omit<Message, 'seq'>;

export interface RoundHandle {
  readonly entries: readonly Message[];
  update(index: number): void;
  settle(index: number): void;
  discardIfEmpty(index: number): void;
  flush(): void;
}

export interface TimelineOptions {
  updatedAt: number;
  conversationStartedAt: number;
  lastResponseFinishedAt: number | null;
}

export class Timeline {
  private seq = 0;
  private activityAt: number;
  private startedAt: number;
  private finishedAt: number | null;
  private cache: { version: number; entries: Message[] } | null = null;

  constructor(
    private readonly transcripts: () => Iterable<Transcript>,
    private readonly changes: ChangeFeed,
    options: TimelineOptions,
  ) {
    this.activityAt = options.updatedAt;
    this.startedAt = options.conversationStartedAt;
    this.finishedAt = options.lastResponseFinishedAt;
  }

  entries(): Message[] {
    if (this.cache?.version !== this.changes.version) {
      this.cache = { version: this.changes.version, entries: mergeTimeline(this.transcripts()) };
    }
    return this.cache.entries;
  }

  isEmpty(): boolean {
    for (const transcript of this.transcripts()) {
      if (!transcript.isEmpty()) return false;
    }
    return true;
  }

  get lastActivity(): number {
    return this.activityAt;
  }

  get conversationStartedAt(): number {
    return this.startedAt;
  }

  get lastResponseFinishedAt(): number | null {
    return this.finishedAt;
  }

  nextSeq(): number {
    return this.seq++;
  }

  restoreSeq(entries: readonly Message[]): void {
    this.seq = entries.reduce((highest, entry) => Math.max(highest, entry.seq + 1), 0);
  }

  startConversationIfNeeded(now: number): void {
    const finishedAt = this.finishedAt ?? this.activityAt;
    if (this.isEmpty() || now - finishedAt > 5 * 60_000) {
      this.startedAt = now;
    }
  }

  add(draft: Draft, to: readonly Transcript[], mayStartConversation: boolean = true): Message {
    const now = Date.now();
    if (draft.role === 'user' && mayStartConversation) this.startConversationIfNeeded(now);
    if (draft.role === 'assistant') this.finishedAt = now;
    const entry: Message = { ...draft, seq: this.nextSeq() };
    for (const transcript of to) transcript.append(entry);
    this.activityAt = now;
    this.changes.notify();
    return entry;
  }

  deliver(entry: Message, to: readonly { name: string; transcript: Transcript }[]): void {
    const names = [...(entry.to ?? [])];
    for (const recipient of to) {
      if (recipient.transcript.has(entry)) continue;
      recipient.transcript.append(entry);
      if (!names.includes(recipient.name)) names.push(recipient.name);
    }
    if (names.length > 0) entry.to = names;
    this.changes.notify();
  }

  touch(): void {
    this.activityAt = Date.now();
  }

  markResponseFinished(): void {
    this.finishedAt = Date.now();
  }

  truncateFrom(seq: number): number {
    const before = this.entries().length;
    for (const transcript of this.transcripts()) transcript.truncateFrom(seq);
    this.seq = seq;
    this.activityAt = Date.now();
    this.changes.notify();
    return before - this.entries().length;
  }

  openRound(speakers: readonly { name: string; model: string; transcript: Transcript }[]): RoundHandle {
    const entries: Message[] = speakers.map(speaker => ({
      seq: -1,
      role: 'assistant' as const,
      participant: speaker.name,
      model: speaker.model,
      content: [],
    }));
    const published = new Set<number>();
    let changed = false;
    const publish = (index: number) => {
      if (published.has(index)) return;
      published.add(index);
      entries[index].seq = this.nextSeq();
      speakers[index].transcript.append(entries[index]);
      this.finishedAt = Date.now();
      this.changes.notifyAssistantActivity();
    };
    return {
      entries,
      update: index => {
        publish(index);
        this.changes.notifyStreaming();
      },
      settle: index => {
        publish(index);
        this.finishedAt = Date.now();
        changed = true;
      },
      discardIfEmpty: index => {
        if (!published.has(index)) return;
        if (entries[index].content.length === 0) speakers[index].transcript.remove(entries[index]);
        changed = true;
      },
      flush: () => {
        if (!changed) return;
        changed = false;
        this.changes.notifyAssistantActivity();
      },
    };
  }
}
