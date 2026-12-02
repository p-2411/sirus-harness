import { requireRunnableModel, servesModel, servableModelIds } from '../providers';
import { modelNamed } from '../providers/catalog';
import { SessionAgent, type Participant, type RuntimeHost } from '../agent';
import { parseThinkingLevel, textOf, type Message, type PermissionMode, type ThinkingLevel } from '../types';
import { rootTextRanges, type RootTextRange } from '../../mentions';
import { loadSessionDefaults } from '../../persistence/settings';
import type { SubagentRun } from '../tools/subagents';
import type { ChangeFeed } from './changeFeed';
import type { Transcript } from './transcript';

export interface Mention {
  name: string;
  span: { start: number; end: number };
  introduces: boolean;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  modelSpan?: { start: number; end: number };
}

export interface RosterOptions {
  sessionId: string;
  model: string | null;
  defaultParticipant: string;
  participants: readonly Participant[];
  host: RuntimeHost;
  begun: () => boolean;
  thinkingLevel?: ThinkingLevel;
}

const NAME_CHARS = 'A-Za-z0-9_-';
export const NAME_PATTERN_SOURCE = `[A-Za-z][${NAME_CHARS}]*`;
const NAME_PATTERN = new RegExp(`^${NAME_PATTERN_SOURCE}$`);
export const mentionPattern = new RegExp(`(?<![\\w@])@(${NAME_PATTERN_SOURCE})(?![A-Za-z0-9_\\/-])`, 'g');

const RESERVED_NAMES = new Set(['subagent']);

interface MentionMatch {
  name: string;
  start: number;
  range: RootTextRange;
  localEnd: number;
}

function* scanMentions(text: string): Generator<MentionMatch> {
  for (const range of rootTextRanges(text)) {
    for (const match of range.text.matchAll(mentionPattern)) {
      const index = match.index ?? 0;
      yield { name: match[1], start: range.start + index, range, localEnd: index + match[0].length };
    }
  }
}

function configurationAfter({ range, localEnd }: MentionMatch): Pick<Mention, 'model' | 'thinkingLevel' | 'modelSpan'> | undefined {
  const word = /^[ \t]+([^\s,;]+)/;
  const after = range.text.slice(localEnd);
  const modelMatch = word.exec(after);
  const model = modelMatch ? modelNamed(modelMatch[1], servableModelIds()) : undefined;
  if (!modelMatch || !model) return undefined;
  const levelMatch = word.exec(after.slice(modelMatch[0].length));
  const thinkingLevel = parseThinkingLevel(levelMatch?.[1]);
  const start = range.start + localEnd;
  const end = start + modelMatch[0].length + (thinkingLevel && levelMatch ? levelMatch[0].length : 0);
  return { model, ...(thinkingLevel ? { thinkingLevel } : {}), modelSpan: { start, end } };
}

export function keyOf(name: string): string {
  return name.toLocaleLowerCase();
}

function bareName(name: string): string {
  return name.replace(/^@/, '');
}

function requireParticipantName(name: string): void {
  if (!NAME_PATTERN.test(name) || RESERVED_NAMES.has(keyOf(name))) {
    throw new Error(`Invalid participant name: @${name}`);
  }
}

export class ParticipantRoster {
  private readonly sessionId: string;
  private readonly defaultName: string;
  private readonly host: RuntimeHost;
  private readonly begun: () => boolean;
  private readonly agents: SessionAgent[];
  private readonly defaultAgent: SessionAgent;

  constructor(private readonly changes: ChangeFeed, options: RosterOptions) {
    this.sessionId = options.sessionId;
    this.defaultName = options.defaultParticipant;
    this.host = options.host;
    this.begun = options.begun;
    const restored = options.participants.map(participant => this.createAgent(participant));
    this.defaultAgent = restored.find(agent => keyOf(agent.name) === keyOf(this.defaultName))
      ?? this.createAgent({ name: this.defaultName, model: options.model, ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}) });
    this.agents = restored.length > 0 ? restored : [this.defaultAgent];
    if (!this.agents.includes(this.defaultAgent)) this.agents.unshift(this.defaultAgent);
  }

  get default(): SessionAgent {
    return this.defaultAgent;
  }

  all(): readonly SessionAgent[] {
    return this.agents;
  }

  *transcripts(): Iterable<Transcript> {
    for (const agent of this.agents) yield agent.transcript;
  }

  toParticipants(): Participant[] {
    return this.agents.map(agent => agent.toParticipant());
  }

  add(name: string, model: string, level: ThinkingLevel | undefined = loadSessionDefaults().thinkingLevel ?? undefined): void {
    const normalizedName = bareName(name);
    requireParticipantName(normalizedName);
    if (this.find(normalizedName)) {
      throw new Error(`Participant @${normalizedName} already exists`);
    }
    const served = requireRunnableModel(model);
    this.agents.push(this.createAgent({ name: normalizedName, model: served, ...(level ? { thinkingLevel: level } : {}) }));
    this.changes.notify();
  }

  changeModel(participantName: string, newModel: string): void {
    const served = requireRunnableModel(newModel);
    this.require(participantName).setModel(served);
    this.changes.notify();
  }

  thinkingLevel(participantName: string = this.defaultAgent.name): ThinkingLevel | undefined {
    return this.require(participantName).thinkingLevel;
  }

  setThinkingLevel(level: ThinkingLevel | undefined, participantName: string = this.defaultAgent.name): void {
    const participant = this.require(participantName);
    if (participant.thinkingLevel === level) return;
    participant.thinkingLevel = level;
    this.changes.notify();
  }

  setPermissionMode(mode: PermissionMode): void {
    for (const agent of this.agents) agent.setPermissionMode(mode);
    for (const run of this.workers()) {
      if (run.status === 'working') run.worker?.setPermissionMode(mode);
    }
  }

  readMentions(text: string): Mention[] {
    const mentions: Mention[] = [];
    const seen = new Set<string>();
    for (const match of scanMentions(text)) {
      const key = keyOf(match.name);
      if (seen.has(key)) continue;
      const existing = this.find(match.name);
      const configuration = configurationAfter(match);
      if (!existing && !configuration) continue;
      seen.add(key);
      mentions.push({
        name: existing?.name ?? match.name,
        span: { start: match.start, end: match.range.start + match.localEnd },
        introduces: !existing,
        ...configuration,
      });
    }
    return mentions;
  }

  resolveMentions(mentions: readonly Mention[]): SessionAgent[] {
    if (mentions.length === 0) return [this.defaultAgent];
    for (const mention of mentions) {
      const existing = this.find(mention.name);
      if (!existing) {
        requireParticipantName(mention.name);
        if (!mention.model) throw new Error(`Model not specified for new participant @${mention.name}`);
      } else if (mention.model && existing.busy) {
        throw new Error(`Wait for @${existing.name} to finish before switching its model.`);
      }
      if (mention.model) requireRunnableModel(mention.model);
    }
    for (const mention of mentions) {
      const existing = this.find(mention.name);
      if (!existing) this.add(mention.name, mention.model!, mention.thinkingLevel);
      else if (mention.model) {
        this.changeModel(existing.name, mention.model);
        if (mention.thinkingLevel) this.setThinkingLevel(mention.thinkingLevel, existing.name);
      }
    }
    return mentions.map(mention => this.find(mention.name)!);
  }

  routeAgentMessage(message: Message, speaker: SessionAgent): { recipients: SessionAgent[]; introduced: Mention[] } {
    const mentions = this.readMentions(textOf(message))
      .filter(mention => keyOf(mention.name) !== keyOf(speaker.name))
      .map(mention => mention.introduces ? mention : { name: mention.name, span: mention.span, introduces: false });
    return {
      recipients: mentions.length > 0 ? this.resolveMentions(mentions) : [],
      introduced: mentions.filter(mention => mention.introduces),
    };
  }

  activeSubagentCount(): number {
    return this.agents.reduce((count, agent) => count + agent.spawningSubagents
      + agent.listSubagents().filter(run => run.status === 'working').length, 0);
  }

  hasWorkingSubagents(): boolean {
    return this.activeSubagentCount() > 0;
  }

  async spawnsSettled(): Promise<void> {
    await Promise.all(this.agents.map(agent => agent.spawnsSettled()));
  }

  cancel(): boolean {
    let cancelled = false;
    for (const agent of this.agents) {
      if (agent.cancel()) cancelled = true;
    }
    return cancelled;
  }

  workers(): SubagentRun[] {
    return this.agents
      .flatMap(agent => agent.listSubagents())
      .sort((left, right) => left.startedAt - right.startedAt);
  }

  resetRuntimes(): void {
    for (const agent of this.agents) agent.resetRuntime();
  }

  find(name: string): SessionAgent | undefined {
    const key = keyOf(bareName(name));
    return this.agents.find(agent => keyOf(agent.name) === key);
  }

  require(name: string): SessionAgent {
    const participant = this.find(name);
    if (!participant) throw new Error(`Participant ${name} not found`);
    return participant;
  }

  private createAgent(participant: Omit<Participant, 'model'> & { model: string | null }): SessionAgent {
    const isDefault = keyOf(participant.name) === keyOf(this.defaultName);
    return new SessionAgent({
      ...participant,
      host: this.host,
      ...(isDefault ? { begun: this.begun } : {}),
      runtimeId: isDefault
        ? this.sessionId
        : `${this.sessionId}/participants/${encodeURIComponent(keyOf(participant.name))}`,
    });
  }
}
