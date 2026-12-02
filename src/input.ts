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
import { errorMessage, TurnCancelledError } from './abort';

export interface Typed {
  text: string;
  images?: readonly ImageBlock[];
  content?: MessageBlock[];
}

export type WindowCapabilities = CommandCapabilities;

export interface Submission {
  kept?: string;
  shownIn?: string;
  sent: Promise<void>;
  turn?: Promise<unknown>;
}

export function submit(session: Session, participant: string, typed: Typed, options: { window?: WindowCapabilities; now?: boolean } = {}): Submission {
  const { text, images = [], content } = typed;
  const window = options.window ?? {};
  const draft = splitDraft(session, text, participant, content);
  const hasPrompt = Boolean(draft.prompt || images.length);
  const taken: Submission = { sent: Promise.resolve() };
  const queueRest = (): Submission => {
    const shownIn = hasPrompt ? queuePrompt(session, participant, draft.prompt, images, draft.promptBlocks) : undefined;
    return { ...taken, ...(shownIn ? { shownIn } : {}) };
  };
  if (options.now && (session.getQueuedMessageCount() > 0 || !session.canRun('session', participant))) {
    for (const command of draft.commands) queueCommand(session, participant, command, window, true);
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

type Command = Pick<PromptCommand, 'name' | 'text'> & { args: readonly string[] };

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

function commandArgs(command: string, args: readonly string[], participant: string): readonly string[] {
  const unnamed = args.length === 1 || (command === 'model' && args.length === 2 && isThinkingArgument(args[1]));
  return ['model', 'thinking', 'effort', 'fast'].includes(command)
    && (args.length === 0 || (unnamed && !args[0].startsWith('@') && args[0] !== 'subagent'))
    ? [`@${participant}`, ...args] : args;
}

function commandTarget(session: Session, participant: string, args: readonly string[]): string {
  const named = args[0]?.startsWith('@') ? keyOf(args[0].slice(1)) : null;
  return session.getParticipants().find(agent => keyOf(agent.name) === named)?.name ?? participant;
}

function runsNow(session: Session, participant: string, command: Command): boolean {
  const { scope, agent } = waitsFor(session, participant, command);
  if (session.canRun(scope, agent)) return true;
  try {
    return commandMenu(command.name, commandArgs(command.name, command.args, participant), session, undefined, participant) !== null;
  } catch {
    return true;
  }
}

type CommandsStart = 'ran' | 'failed' | 'menu' | 'queued';

function startCommands(session: Session, participant: string, commands: readonly Command[], window: WindowCapabilities): CommandsStart {
  if (commands.some(command => !runsNow(session, participant, command))) {
    for (const command of commands) queueCommand(session, participant, command, window);
    return 'queued';
  }
  for (const [index, command] of commands.entries()) {
    const outcome = startCommand(session, participant, command, window, false);
    if (outcome === 'ran') continue;
    if (outcome !== 'running') return outcome;
    for (const rest of commands.slice(index + 1)) queueCommand(session, participant, rest, window);
    return 'queued';
  }
  return 'ran';
}

function waitsFor(session: Session, participant: string, command: Command): { scope: TaskScope; agent: string } {
  const args = commandArgs(command.name, command.args, participant);
  return { scope: commandScope(command.name), agent: commandTarget(session, participant, args) };
}

function queueCommand(session: Session, participant: string, command: Command, window: WindowCapabilities, now = false): void {
  const { scope, agent } = waitsFor(session, participant, command);
  const deferred = !now || session.isQueuedFor(scope, agent);
  session.queueTask(command.text, agent, scope, () => { startCommand(session, participant, command, window, deferred); });
}

type CommandStart = 'ran' | 'failed' | 'menu' | 'running';

function startCommand(session: Session, participant: string, command: Command, window: WindowCapabilities, deferred: boolean): CommandStart {
  const { name, text } = command;
  const args = commandArgs(name, command.args, participant);
  const say = (feedback: Feedback) => session.say(participant, feedback);
  const loading = new AbortController();
  let menu: CommandMenuResult;
  try {
    menu = commandMenu(name, args, session, loading.signal, participant);
  } catch (error) {
    say({ kind: 'error', text: errorMessage(error) });
    return 'failed';
  }
  if (menu) {
    const entries = menu;
    session.runTask(participant, text, 'nothing', task => pick(session, participant, name, entries, window, task, deferred)
      .finally(() => loading.abort(new TurnCancelledError())));
    return 'menu';
  }
  let started: CommandStart = 'failed';
  session.runTask(commandTarget(session, participant, args), text, commandScope(name), task => {
    const result: CommandResult = executeCommand(name, args, {
      ...window,
      session,
      participant,
      signal: task.signal,
      notify: progress => say({ kind: 'info', text: progress }),
      confirm: question => task.waitOnUser(confirm(session, participant, question, task.signal, deferred)),
    });
    if (!(result instanceof Promise)) {
      started = 'ran';
      if (result) say(result);
      return;
    }
    started = 'running';
    return result.then(outcome => { if (outcome) say(outcome); });
  }, participant);
  return started;
}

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

async function enter(session: Session, participant: string, prompt: string, secret: boolean, signal: AbortSignal): Promise<string | null> {
  const answer = await askQuestion({
    sessionId: session.getId(), requester: { participant }, message: prompt,
    fields: [{ kind: 'text', key: 'value', title: prompt, required: true, secret }],
    prompt: { kind: 'entry', text: prompt, secret },
  }, signal).answer;
  const value = answer?.action === 'accept' ? answer.content.value : undefined;
  return typeof value === 'string' && value ? value : null;
}

async function confirm(session: Session, participant: string, text: string, signal: AbortSignal, deferred: boolean): Promise<boolean> {
  const answer = await askQuestion({
    sessionId: session.getId(), requester: { participant }, message: text,
    fields: [{ kind: 'choice', key: 'choice', title: text, required: true, multiple: false,
      options: [{ value: 'cancel', label: 'Cancel' }, { value: 'confirm', label: 'Confirm' }] }],
    prompt: { kind: 'confirm', text }, ...(deferred ? { deferred } : {}),
  }, signal).answer;
  return answer?.action === 'accept' && answer.content.choice === 'confirm';
}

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
  const turn = session.sendMessage(message);
  turn.catch(() => {});
  return { ...shownIn, sent: Promise.race([turn, Promise.resolve()]).then(() => {}), turn };
}

function queuePrompt(session: Session, participant: string, text: string, images: readonly ImageBlock[], content?: MessageBlock[]): string | undefined {
  const message = session.messageForParticipant({ role: 'user', content: content ?? [{ type: 'text', text }] }, participant);
  session.queueMessage(text, images, content, message.to);
  return message.shownIn;
}

function runAside(session: Session, participant: string, target: string, invocation: string): void {
  session.runTask(target, invocation, 'nothing', async task => {
    const output = await session.runCommandAside(target, invocation, task.signal);
    session.say(participant, { kind: 'info', showIcon: false, panel: true, markdown: true,
      text: output.text || `@${target} printed nothing for ${invocation}.` });
  }, participant);
}
