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
  // What is in effect now: marked in the menu, and where the menu opens.
  current?: boolean;
  // The item needs one more value the menu cannot offer as a choice. Both ask
  // for it in the input bar and append what was typed as the command's final
  // argument; a secret is echoed as dots, an input stays visible.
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

// The conversation as commands see it: the Session methods they call, and
// nothing else. Session satisfies this structurally, so the session code has
// no idea the commands exist.
export interface CommandSession {
  changeParticipantModel(participantName: string, newModel: string): void;
  // An empty session's default participant follows the saved default again.
  followStartingModel(): void;
  // An empty session follows the saved permission mode or thinking level again.
  followSessionDefaults(setting: 'permissionMode' | 'thinkingLevel'): void;
  getMessages(): Message[];
  getModel(): string;
  fork(): SessionSnapshot;
  previewRewind(checkpointId: string, options: RewindOptions): Promise<RewindPreview>;
  // Sends /compact, with any instructions, to a participant's runtime (the
  // selected one's unless named) as a turn. Rejects while that participant
  // is busy or compacting, or a rewind is under way.
  compact(signal?: AbortSignal, participantName?: string, instructions?: string): Promise<void>;
  getCheckpoints(): Checkpoint[];
  getContextUsage(participantName?: string): ContextUsage | null;
  // What a participant's turns have used, summed from their entries.
  getTurnUsage(participantName: string): TurnUsage | null;
  getCredential(participantName: string): Source | null;
  getMcpServers(participantName: string): McpServerState[] | null;
  getOfferedThinkingLevels(participantName?: string): ThinkingLevel[] | null;
  getModelThinkingDefault(participantName?: string): string | undefined;
  // A participant's reporting vendor command, run on a throwaway fork of its
  // runtime: no turn, no checkpoint, nothing kept.
  runCommandAside(participantName: string, text: string, signal: AbortSignal): Promise<AsideOutput>;
  getId(): string;
  getParticipants(): Participant[];
  getDirectory(): string;
  getName(): string;
  getPermissionMode(): PermissionMode;
  // Undefined: the participant runs at its model's default.
  getThinkingLevel(participantName?: string): ThinkingLevel | undefined;
  isEmpty(): boolean;
  // Whether /rc put the conversation on the phone.
  isRemote(): boolean;
  setRemote(remote: boolean): void;
  rewind(checkpointId: string, options: RewindOptions): Promise<RewindResult>;
  setName(name: string): void;
  setPermissionMode(mode: PermissionMode): void;
  setThinkingLevel(level: ThinkingLevel | undefined, participantName?: string): void;
  // The model spawned subagents run on; null means the spawning
  // participant's own.
  getSubagentModel(): string | null;
  setSubagentModel(model: string | null): void;
  // The session's workers, oldest first, and what the user can do to one,
  // by id: a name is resolved by whoever is typing it (`resolveSubagent`).
  getWorkers(): SubagentRun[];
  cancelWorker(id: string): Promise<void>;
  messageWorker(id: string, text: string): Promise<void>;
  dismissWorker(id: string): void;
}

// What every command gets: the conversation it runs in, a way to report
// progress while it is still going, the turn's cancellation, and a way to
// have the user confirm, asked as a question of the session that any device
// showing it can answer (`src/input.ts`).
export interface CommandContext {
  session: CommandSession;
  participant?: string;
  signal: AbortSignal;
  notify(text: string): void;
  confirm(text: string): Promise<boolean>;
}

// Quits the app, saving sessions as ctrl+c does.
export interface QuitsApp {
  exit(): void;
}

// Capabilities beyond the conversation are opt-in: a caller that cannot
// quit or open another session simply leaves them out, and the command
// that needs each says so.
export type CommandCapabilities = Partial<QuitsApp & {
  newSession(): void;
  openSession(snapshot: SessionSnapshot): void;
  resumeSession(query?: string): void;
  deleteSession(): void;
}>;

export interface CommandSpec {
  name: string;
  // The arguments it takes, as the menu and /help write them. A spec without
  // them takes none, and executeCommand turns any away with its usage.
  args?: string;
  description: string;
  // Returned feedback is shown after completion; notify shows interim info
  // while a long command such as browser login is still running.
  run: (args: readonly string[], context: CommandContext & CommandCapabilities) => CommandResult;
  // Picking a menu item sends its command text, plus any secret entered.
  // Null means the command should run directly. The session is the one the
  // command would run in, for menus that list its state. Async menus open
  // while loading; closing the menu aborts their signal. The participant is
  // whose tab it is opened on, for a menu that reads a name as that
  // participant's own.
  menu?: (args: readonly string[], session: CommandSession, signal?: AbortSignal, participant?: string) => CommandMenuResult;
  // How many of the words after its name, on its line, the command takes
  // when it is written in a prompt: `/model opus fix the parser` gives
  // /model one word and the agents the rest (see splitPrompt). Undefined
  // when the first word is none of its arguments; the command then takes
  // every word after it, as it does without a grammar when it has
  // arguments. A command without arguments takes none.
  takes?: (words: readonly string[], session: CommandSession) => number | undefined;
  // It leaves the session or the app, so a prompt written with it would be
  // stranded: it is a command only at the start of a prompt, and anywhere
  // else its name is prose.
  standalone?: true;
  // What it waits for before it runs. Unset, the agent it is for: the one its
  // first argument names with @, else the one whose conversation it was typed
  // in. `session`: every agent, for a command that acts on the whole session.
  // `nothing`: it runs whatever the agents are doing, since it only reads
  // them or sets what a turn under way does not mind.
  waitsFor?: Exclude<TaskScope, 'agent'>;
}

// The grammar of a command whose one argument is a word it can parse.
export function takesOne(parses: (word: string) => unknown): NonNullable<CommandSpec['takes']> {
  return words => words.length === 0 ? 0 : parses(words[0]) ? 1 : undefined;
}

// A command written out with the arguments it takes: `/rewind [n] [all|files|chat]`.
// The `/` menu, /help and every usage error that names the spec's own
// arguments use this one line, so they cannot drift apart.
export function commandUsage(spec: Pick<CommandSpec, 'name' | 'args'>): string {
  return `/${spec.name}${spec.args ? ` ${spec.args}` : ''}`;
}
