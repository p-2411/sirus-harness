import type { Session, TaskControl } from './agent_runtime/session';
import type { TaskScope } from './agent_runtime/session/messageQueue';
import { keyOf } from './agent_runtime/session/roster';
import { askQuestion, type QuestionField } from './agent_runtime/permissions/questions';
import { textOf, type ImageBlock, type MessageBlock } from './agent_runtime/types';
import {
  commandMenu,
  commandScope,
  executeCommand,
  isImmediateCommand,
  parseCommandLine,
  promptContent,
  splitPrompt,
  vendorCommandFor,
  type CommandCapabilities,
  type CommandMenuEntry,
  type CommandMenuItem,
  type CommandMenuResult,
  type CommandResult,
  type PromptCommand,
} from './commands/registry';
import { isThinkingArgument } from './commands/agents/behavior';
import type { Feedback } from './commands/feedback';
import { errorMessage, isAbortError, TurnCancelledError } from './abort';

// Input to a session: a line typed into one agent's conversation, from the
// terminal, the phone or `sirus -p`, all through `submit`. The session reads
// it, runs its commands as work of its own, and routes, steers or queues
// what is left for the agents, so a line does the same whichever device it
// was typed on, and goes on whether or not that device stays. What a command
// needs of the user it asks as a question of the session, which any device
// showing the session can answer; what it comes to, it says in the agent's
// conversation (`Session.say`) for every device to show. The devices draw
// the session and answer what it asks; none of this is theirs.

// A line typed into an agent's conversation, with the images and pasted
// blocks the terminal's draft can hold.
export interface Typed {
  text: string;
  images?: readonly ImageBlock[];
  content?: MessageBlock[];
}

// What only a Sirus window can do for a command: open, resume or delete a
// session, or quit. The phone and `sirus -p` have none of it, and a command
// that needs it says so.
export type WindowCapabilities = Omit<CommandCapabilities, 'confirm'>;

export interface Submission {
  // What of the line goes back into the input when not all of it was taken:
  // all of it when a command in it failed at once, what it has for the agents
  // when a command in it opened its picker first.
  kept?: string;
  // The conversation its prompt opens by addressing (`messageForParticipant`),
  // which the input it was typed in may follow.
  shownIn?: string;
  // Settles once the prompt is accepted or queued, and rejects, with why,
  // when it is refused before it enters the conversation.
  sent: Promise<void>;
  // The turn the prompt started, when it started one at once: `sirus -p`
  // waits for it and says how it failed.
  turn?: Promise<unknown>;
}

// The one way input reaches a session. A line's commands run first, in the
// order written (see `splitPrompt`), and what is left of it then goes to the
// agents; when any command has to wait for what it waits for
// (`CommandSpec.waitsFor`), the whole line waits in the queue, each command
// an item of its own so none is read again with another's words, and the
// session runs them in order once they can. A command that fails at once
// keeps the line in the input; one that opens its picker keeps what the line
// has for the agents there until the choice is made. `now`, Ctrl+Enter, puts
// the line in the queue and delivers the queue at once, which steers text
// into turns and stops whatever else holds what the line waits for, a
// running command as much as a turn; with nothing running and nothing
// queued, the line goes as Enter sends it.
export function submit(session: Session, participant: string, typed: Typed, options: { window?: WindowCapabilities; now?: boolean } = {}): Submission {
  const { text, images = [], content } = typed;
  const window = options.window ?? {};
  const draft = splitDraft(session, text, participant, content);
  const hasPrompt = Boolean(draft.prompt || images.length);
  const taken: Submission = { sent: Promise.resolve() };
  // What the line has for the agents waits behind its commands.
  const queueRest = (): Submission => {
    const shownIn = hasPrompt ? queuePrompt(session, participant, draft.prompt, images, draft.promptBlocks) : undefined;
    return { ...taken, ...(shownIn ? { shownIn } : {}) };
  };
  if (options.now && !session.canRun('session', participant)) {
    // Sent now, a command waits only for what it stops, in front of whoever
    // sent it, unless something queued before it goes first.
    const behind = draft.commands.map(command => {
      const { scope, agent } = waitsFor(session, participant, command);
      return session.isQueuedFor(scope, agent);
    });
    draft.commands.forEach((command, index) => queueCommand(session, participant, command, window, behind[index]));
    const queued = queueRest();
    void session.deliverQueuedMessages();
    return queued;
  }
  const started = startCommands(session, participant, draft.commands, window);
  if (started === 'failed') return { ...taken, ...(hasPrompt ? { kept: text } : {}) };
  if (started === 'menu') return { ...taken, ...(hasPrompt ? { kept: draft.prompt } : {}) };
  if (started === 'queued') return queueRest();
  return hasPrompt ? submitPrompt(session, participant, draft.prompt, images, draft.promptBlocks) : taken;
}

// One of Sirus's commands as the session runs it: its name, its arguments
// as typed, and the line it is shown as, which a secret given as its last
// argument (see `pick`) is never part of.
type Command = Pick<PromptCommand, 'name' | 'text'> & { args: readonly string[] };

// A draft read into Sirus's own commands, wherever they are written, and
// what is left of it for the agents (see splitPrompt).
interface SplitDraft {
  commands: PromptCommand[];
  prompt: string;
  promptBlocks?: MessageBlock[];
}

function splitDraft(session: Session, text: string, participant: string, content?: MessageBlock[]): SplitDraft {
  const typed = content ? content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') : text;
  const parts = splitPrompt(typed, session.getNativeCommands(participant), session);
  const prompt = parts.cuts.length > 0 ? parts.prompt : text;
  const promptBlocks = content && parts.cuts.length > 0 ? promptContent(content, parts) : content;
  return { commands: parts.commands, prompt, promptBlocks };
}

// Agent-specific pickers bake their destination into the resulting command,
// as does a model, with or without a level, named alone.
function commandArgs(command: string, args: readonly string[], participant: string): readonly string[] {
  const unnamed = args.length === 1 || (command === 'model' && args.length === 2 && isThinkingArgument(args[1]));
  return ['model', 'thinking', 'effort', 'fast'].includes(command)
    && (args.length === 0 || (unnamed && !args[0].startsWith('@') && args[0] !== 'subagent'))
    ? [`@${participant}`, ...args] : args;
}

// The agent a command is for: the one its first argument names, as
// `/compact @peer` does, else the one whose conversation it was typed in.
function commandTarget(session: Session, participant: string, args: readonly string[]): string {
  const named = args[0]?.startsWith('@') ? keyOf(args[0].slice(1)) : null;
  return session.getParticipants().find(agent => keyOf(agent.name) === named)?.name ?? participant;
}

// A command's picker, built once and handed on: its menu, and what stops
// the menu loading once the picker is put away. Null when the command has
// none for these arguments.
interface Picker {
  menu: NonNullable<CommandMenuResult>;
  loading: AbortController;
}

function pickerOf(session: Session, participant: string, name: string, args: readonly string[]): Picker | null {
  const loading = new AbortController();
  const menu = commandMenu(name, args, session, loading.signal, participant);
  return menu ? { menu, loading } : null;
}

// Whether a command can start now: it runs, it waits for what it waits for,
// or its picker opens, whatever the agents are doing, since a picker only
// reads them; what is chosen in it waits its turn. The picker, built to
// tell, is handed on to open. A command whose picker cannot be built runs,
// to fail as it starts and say why.
function startsNow(session: Session, participant: string, command: Command): 'runs' | 'waits' | Picker {
  const { scope, agent } = waitsFor(session, participant, command);
  if (session.canRun(scope, agent)) return 'runs';
  try {
    return pickerOf(session, participant, command.name, commandArgs(command.name, command.args, participant)) ?? 'waits';
  } catch {
    return 'runs';
  }
}

// How starting a line's commands went, as far as it went at once: they ran;
// one failed, or opened its picker, and none after it started; or what
// could not start yet is queued.
type CommandsStart = 'ran' | 'failed' | 'menu' | 'queued';

// Starts a line's commands, typed or chosen in a picker, in order, once all
// of them can start now; else every one waits in the queue. What follows a
// command still running waits its turn there too.
function startCommands(session: Session, participant: string, commands: readonly Command[], window: WindowCapabilities): CommandsStart {
  const starts = commands.map(command => startsNow(session, participant, command));
  // A picker built to tell, and not opened, stops loading.
  const unused = (from: number) => {
    for (const start of starts.slice(from)) if (typeof start === 'object') start.loading.abort(new TurnCancelledError());
  };
  if (starts.includes('waits')) {
    unused(0);
    for (const command of commands) queueCommand(session, participant, command, window);
    return 'queued';
  }
  for (const [index, command] of commands.entries()) {
    const start = starts[index];
    const outcome = startCommand(session, participant, command, window, false, typeof start === 'object' ? start : undefined);
    if (outcome === 'ran') continue;
    unused(index + 1);
    if (outcome !== 'running') return outcome;
    for (const rest of commands.slice(index + 1)) queueCommand(session, participant, rest, window);
    return 'queued';
  }
  return 'ran';
}

// What a command waits for (`CommandSpec.waitsFor`), and the agent it is for.
function waitsFor(session: Session, participant: string, command: Command): { scope: TaskScope; agent: string } {
  const args = commandArgs(command.name, command.args, participant);
  return { scope: commandScope(command.name), agent: commandTarget(session, participant, args) };
}

// What it asks when its turn comes is deferred when it waited for that
// turn: the user may have gone elsewhere since they typed it.
function queueCommand(session: Session, participant: string, command: Command, window: WindowCapabilities, deferred = true): void {
  const { scope, agent } = waitsFor(session, participant, command);
  session.queueTask(command.text, agent, scope, () => { startCommand(session, participant, command, window, deferred); });
}

// How starting a command went, as far as it went at once: it ran, it failed,
// it opened its picker, or it is still running.
type CommandStart = 'ran' | 'failed' | 'menu' | 'running';

// Starts one of Sirus's commands as the session's work: its picker when it
// has one for these arguments (the one `startsNow` built, when it did), else
// the command. What it says goes to the conversation it was typed in.
// `deferred` when it starts later than it was typed, so that what it asks
// marks it as needing the user (see `needsUser`).
function startCommand(session: Session, participant: string, command: Command, window: WindowCapabilities, deferred: boolean,
  built?: Picker): CommandStart {
  const { name, text } = command;
  const args = commandArgs(name, command.args, participant);
  const say = (feedback: Feedback) => session.say(participant, feedback);
  const fail = (error: unknown) => say({ kind: 'error', text: error instanceof Error ? error.message : 'Something went wrong.' });
  // Args may carry a secret (see `pick`): never let it reach a menu label.
  let picker: Picker | null;
  try {
    picker = built ?? pickerOf(session, participant, name, args);
  } catch (error) {
    fail(error);
    return 'failed';
  }
  if (picker) {
    const { menu, loading } = picker;
    // A picker only reads the session, so it holds nothing; a menu still
    // loading stops loading once the picker is put away.
    session.runTask(participant, text, 'nothing', task => pick(session, participant, name, menu, window, task, deferred)
      .finally(() => loading.abort(new TurnCancelledError())));
    return 'menu';
  }
  let started: CommandStart = 'ran';
  session.runTask(commandTarget(session, participant, args), text, commandScope(name), task => {
    let result: CommandResult;
    try {
      result = executeCommand(name, args, {
        ...window,
        session,
        participant,
        signal: task.signal,
        notify: progress => say({ kind: 'info', text: progress }),
        confirm: question => task.waitOnUser(confirm(session, participant, question, task.signal, deferred)),
      });
    } catch (error) {
      started = 'failed';
      fail(error);
      return;
    }
    if (!(result instanceof Promise)) {
      if (result) say(result);
      return;
    }
    started = 'running';
    return result.then(outcome => { if (outcome) say(outcome); }, error => { if (!isAbortError(error)) fail(error); });
  });
  return started;
}

// A command's picker, asked of the user; what is chosen runs as if typed,
// waiting its turn as anything typed does. An item that still needs a value
// asks for it and hands it over as the command's last argument, so a key or
// a message containing spaces survives whole and a secret never becomes
// part of what the command is shown as. What follows the choice answers it,
// so only the picker itself is deferred.
async function pick(session: Session, participant: string, name: string, menu: CommandMenuEntry[] | Promise<CommandMenuEntry[]>,
  window: WindowCapabilities, task: TaskControl, deferred: boolean): Promise<void> {
  const item = await task.waitOnUser(choose(session, participant, `/${name}`, menu, task.signal, deferred));
  if (!item) return;
  const asked = item.secret ?? item.input;
  if (!asked) {
    submit(session, participant, { text: item.command }, { window });
    return;
  }
  const value = await task.waitOnUser(enter(session, participant, asked.prompt, item.secret !== undefined, task.signal));
  if (value === null) return;
  const { name: command, args } = parseCommandLine(item.command);
  startCommands(session, participant, [{ name: command, args: [...args, value], text: item.command }], window);
}

// The picker as a question: the terminal draws it as the command's menu, the
// phone as a choice among its items, under the command's name, since a
// heading names only the section it opens. A menu still loading is asked at
// once and filled in when it has loaded. Null when it was put away.
async function choose(session: Session, participant: string, command: string, menu: CommandMenuEntry[] | Promise<CommandMenuEntry[]>,
  signal: AbortSignal, deferred: boolean): Promise<CommandMenuItem | null> {
  const choice = (entries: readonly CommandMenuEntry[]): QuestionField => ({
    kind: 'choice', key: 'choice', required: true, multiple: false, title: command,
    options: entries.flatMap(entry => entry.type === 'item' ? [{
      value: entry.key, label: entry.current ? `${entry.label} (current)` : entry.label,
      ...(entry.description ? { description: entry.description } : {}),
    }] : []),
  });
  let entries: readonly CommandMenuEntry[] = menu instanceof Promise ? [{ type: 'info', key: 'loading', label: 'Loading…' }] : menu;
  const asked = askQuestion({
    sessionId: session.getId(), requester: { participant }, message: command,
    fields: [choice(entries)], prompt: { kind: 'menu', command, entries }, ...(deferred ? { deferred } : {}),
  }, signal);
  if (menu instanceof Promise) {
    const loaded = (next: readonly CommandMenuEntry[]) => {
      entries = next;
      asked.update({ fields: [choice(next)], prompt: { kind: 'menu', command, entries: next } });
    };
    menu.then(loaded, (error: unknown) => loaded([{ type: 'info', key: 'error', label: error instanceof Error ? error.message : 'Could not load menu.' }]));
  }
  const answer = await asked.answer;
  if (answer?.action !== 'accept') return null;
  return entries.find((entry): entry is CommandMenuItem => entry.type === 'item' && entry.key === answer.content.choice) ?? null;
}

// The one value an item needs, typed by the user; null when put away.
async function enter(session: Session, participant: string, prompt: string, secret: boolean, signal: AbortSignal): Promise<string | null> {
  const answer = await askQuestion({
    sessionId: session.getId(), requester: { participant }, message: prompt,
    fields: [{ kind: 'text', key: 'value', title: prompt, required: true, secret }],
    prompt: { kind: 'entry', text: prompt, secret },
  }, signal).answer;
  const value = answer?.action === 'accept' ? answer.content.value : undefined;
  return typeof value === 'string' && value ? value : null;
}

// A command's confirmation, asked of the user. Its one field is titled with
// what it confirms, since a device reading the question by its fields shows
// a question-like title before the message.
async function confirm(session: Session, participant: string, text: string, signal: AbortSignal, deferred: boolean): Promise<boolean> {
  const answer = await askQuestion({
    sessionId: session.getId(), requester: { participant }, message: text,
    fields: [{ kind: 'choice', key: 'choice', title: text, required: true, multiple: false,
      options: [{ value: 'cancel', label: 'Cancel' }, { value: 'confirm', label: 'Confirm' }] }],
    prompt: { kind: 'confirm', text }, ...(deferred ? { deferred } : {}),
  }, signal).answer;
  return answer?.action === 'accept' && answer.content.choice === 'confirm';
}

// Text with no command of Sirus's left in it, on its way to the agents. An
// agent's own command goes to the agent on that command's vendor: the one it
// was typed to when it is, else another. Anything else that starts with a
// slash, or a name nobody knows, goes out as a message and the agent's
// harness makes of it what it will. A vendor command that only reports runs
// aside at once, whatever the agents are doing, and is kept nowhere. A
// message for an agent that is busy, or has something queued already,
// waits: its text for the next tool boundary, anything else for the turn to
// end, and for what was queued before it (`Session.canRun`).
function submitPrompt(session: Session, participant: string, text: string, images: readonly ImageBlock[], content?: MessageBlock[]): Submission {
  const vendorCommand = vendorCommandFor(text, session.getNativeCommands(participant));
  const vendorTarget = vendorCommand?.vendor ? session.participantOn(vendorCommand.vendor, participant) : null;
  if (vendorCommand?.reporting && vendorTarget) {
    runAside(session, participant, vendorTarget, vendorCommand.command.invocation);
    return { sent: Promise.resolve() };
  }
  const addressed = vendorTarget && vendorTarget !== participant ? [vendorTarget] : undefined;
  const message = session.messageForParticipant({ role: 'user', ...(addressed ? { to: addressed } : {}),
    content: content ?? [...images, { type: 'text', text }] }, participant);
  const shownIn = message.shownIn ? { shownIn: message.shownIn } : {};
  const busy = session.recipientsOf(textOf(message), message.to).some(name => !session.canRun('agent', name));
  if (busy && !isImmediateCommand(text)) {
    queuePrompt(session, participant, text, images, content);
    return { ...shownIn, sent: Promise.resolve() };
  }
  // A refusal comes before the entry is added, synchronously, so it is the
  // rejection already waiting when the turn is looked at; a turn that fails
  // later says so in the conversation.
  const turn = session.sendMessage(message);
  turn.catch(() => {});
  return { ...shownIn, sent: Promise.race([turn, Promise.resolve()]).then(() => {}), turn };
}

// Input that has to wait goes into the session's queue, addressed as it
// would have been sent; what comes back is the conversation it opens by
// addressing, if it does.
function queuePrompt(session: Session, participant: string, text: string, images: readonly ImageBlock[], content?: MessageBlock[]): string | undefined {
  const message = session.messageForParticipant({ role: 'user', content: content ?? [{ type: 'text', text }] }, participant);
  session.queueMessage(text, images, content, message.to);
  return message.shownIn;
}

// A vendor command that only reports, run on a throwaway fork of the agent's
// runtime: what it printed is said in the conversation it was typed in.
function runAside(session: Session, participant: string, target: string, invocation: string): void {
  session.runTask(target, invocation, 'nothing', async task => {
    try {
      const output = await session.runCommandAside(target, invocation, task.signal);
      session.say(participant, { kind: 'info', showIcon: false, panel: true, markdown: true,
        text: output.text || `@${target} printed nothing for ${invocation}.` });
    } catch (error) {
      if (!isAbortError(error)) session.say(participant, { kind: 'error', text: errorMessage(error) });
    }
  });
}
