import type { AsideOutput } from '../agent_runtime/agent';
import type { McpServerState } from '../agent_runtime/runtime/runtime';
import type { PermissionMode } from '../agent_runtime/types';
import type { Source } from '../agent_runtime/providers/sources';
import type { Participant } from '../agent_runtime/agent';
import type { Checkpoint } from '../checkpoints';
import type { RewindOptions, RewindResult, RewindPreview } from '../agent_runtime/session/checkpointLog';
import type { SessionSnapshot } from '../agent_runtime/session';
import type { SubagentRun } from '../agent_runtime/tools/subagents';
import type { TaskScope } from '../agent_runtime/session/messageQueue';
import type { ThinkingLevel, Message, TurnUsage } from '../agent_runtime/types';
import type { ContextUsage } from '../agent_runtime/usage';
import type { Feedback } from './feedback';

export type CommandResult = void | Feedback | Promise<void | Feedback>;

export interface CommandMenuHeading {
  type: 'heading';
  key: string;
  label: string;
}

export interface CommandMenuItem {
  type: 'item';
  key: string;
  label: string;
  description?: string;
  command: string;
  current?: boolean;
  secret?: { prompt: string };
  input?: { prompt: string };
}

export interface CommandMenuInfo {
  type: 'info';
  key: string;
  label: string;
}

export type CommandMenuEntry = CommandMenuHeading | CommandMenuItem | CommandMenuInfo;
export type CommandMenuResult = CommandMenuEntry[] | Promise<CommandMenuEntry[]> | null;

export interface CommandSession {
  changeParticipantModel(participantName: string, newModel: string): void;
  followStartingModel(): void;
  followSessionDefaults(setting: 'permissionMode' | 'thinkingLevel'): void;
  getMessages(): Message[];
  getModel(): string;
  fork(): SessionSnapshot;
  previewRewind(checkpointId: string, options: RewindOptions): Promise<RewindPreview>;
  compact(signal?: AbortSignal, participantName?: string, instructions?: string): Promise<void>;
  getCheckpoints(): Checkpoint[];
  getContextUsage(participantName?: string): ContextUsage | null;
  getTurnUsage(participantName: string): TurnUsage | null;
  getCredential(participantName: string): Source | null;
  getMcpServers(participantName: string): McpServerState[] | null;
  getOfferedThinkingLevels(participantName?: string): ThinkingLevel[] | null;
  getModelThinkingDefault(participantName?: string): string | undefined;
  runCommandAside(participantName: string, text: string, signal: AbortSignal): Promise<AsideOutput>;
  getId(): string;
  getParticipants(): Participant[];
  getDirectory(): string;
  getName(): string;
  getPermissionMode(): PermissionMode;
  getThinkingLevel(participantName?: string): ThinkingLevel | undefined;
  isEmpty(): boolean;
  isRemote(): boolean;
  setRemote(remote: boolean): void;
  rewind(checkpointId: string, options: RewindOptions): Promise<RewindResult>;
  setName(name: string): void;
  setPermissionMode(mode: PermissionMode): void;
  setThinkingLevel(level: ThinkingLevel | undefined, participantName?: string): void;
  getSubagentModel(): string | null;
  setSubagentModel(model: string | null): void;
  getWorkers(): SubagentRun[];
  cancelWorker(id: string): Promise<void>;
  messageWorker(id: string, text: string): Promise<void>;
  dismissWorker(id: string): void;
}

export interface CommandContext {
  session: CommandSession;
  participant?: string;
  signal: AbortSignal;
  notify(text: string): void;
  confirm(text: string): Promise<boolean>;
}

export interface QuitsApp {
  exit(): void;
}

export type CommandCapabilities = Partial<QuitsApp & {
  newSession(): void;
  openSession(snapshot: SessionSnapshot): void;
  resumeSession(query?: string): void;
  deleteSession(): void;
}>;

export interface CommandSpec {
  name: string;
  args?: string;
  description: string;
  run: (args: readonly string[], context: CommandContext & CommandCapabilities) => CommandResult;
  menu?: (args: readonly string[], session: CommandSession, signal?: AbortSignal, participant?: string) => CommandMenuResult;
  takes?: (words: readonly string[], session: CommandSession) => number | undefined;
  standalone?: true;
  waitsFor?: Exclude<TaskScope, 'agent'>;
}

export function takesOne(parses: (word: string) => unknown): NonNullable<CommandSpec['takes']> {
  return words => words.length === 0 ? 0 : parses(words[0]) ? 1 : undefined;
}

export function commandUsage(spec: Pick<CommandSpec, 'name' | 'args'>): string {
  return `/${spec.name}${spec.args ? ` ${spec.args}` : ''}`;
}
