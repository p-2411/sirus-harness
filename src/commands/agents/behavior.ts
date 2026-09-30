import { openSettings, type SettingsShape } from '../../persistence/settings';
import { isSignedIn, NO_VENDOR_SIGNED_IN, notSignedInMessage, runnableModelIds, signedInVendors } from '../../agent_runtime/providers';
import { listedDescription, modelIds, modelInfo, modelNamed, modelsOf, vendorOf, VENDOR_INFO } from '../../agent_runtime/providers/catalog';
import { resolveSubagent, type SubagentRun } from '../../agent_runtime/tools/subagents';
import { renderTranscript, workerLabel, workerName, workerTitle } from '../../agent_runtime/tools/subagents/report';
import {
  DEFAULT_PARTICIPANT,
  THINKING_LEVEL_DESCRIPTIONS,
  THINKING_LEVELS,
  parseThinkingLevel,
  type ThinkingLevel,
} from '../../agent_runtime/types';
import { singleLine, truncate } from '../../frontend/terminal/text';
import type { Feedback } from '../feedback';
import type { CommandMenuEntry, CommandMenuItem, CommandSession } from '../types';

function modelFamily(model: string): string {
  return model
    .toLocaleLowerCase()
    .split('-')
    .filter(part => !/^\d+(?:\.\d+)*$/.test(part))
    .join('-');
}

function modelVersion(model: string): number[] {
  return model
    .split('-')
    .filter(part => /^\d+(?:\.\d+)*$/.test(part))
    .flatMap(part => part.split('.').map(Number));
}

function compareModelVersions(left: string, right: string): number {
  const leftVersion = modelVersion(left);
  const rightVersion = modelVersion(right);
  const length = Math.max(leftVersion.length, rightVersion.length);
  for (let index = 0; index < length; index++) {
    const difference = (leftVersion[index] ?? 0) - (rightVersion[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

// The models of `ids` a typed name can mean: the one it names, else every
// one it is part of.
function modelsMatching(reference: string, ids: readonly string[]): string[] {
  // Claude may list a family alias with a context qualifier, e.g. opus[1m].
  // Prefer that vendor alias over matching the same family's pinned versions.
  const named = modelNamed(reference, ids);
  if (named) return [named];
  const normalized = reference.toLocaleLowerCase();
  return ids.filter(model => model.toLocaleLowerCase().includes(normalized));
}

// A typed name is matched against the models the user can run: those the
// vendors they are signed in to list. A name that only another vendor's
// models match, in whole or in part, is refused for the sign-in it needs.
export function resolveModelReference(
  reference: string,
  availableModels: readonly string[] = runnableModelIds(),
): string {
  const matches = modelsMatching(reference, availableModels);
  if (matches.length === 0) {
    const vendors = new Set(modelsMatching(reference, modelIds()).map(vendorOf));
    const [vendor] = vendors;
    if (vendors.size === 1 && vendor && !isSignedIn(vendor)) throw new Error(notSignedInMessage(vendor));
    if (availableModels.length === 0) {
      throw new Error('No vendor models available yet. Use /login to connect a provider and let its model list load.');
    }
    throw new Error(`Unknown model "${reference}". Try: ${availableModels.join(', ')}`);
  }
  if (matches.length === 1) return matches[0];

  const families = new Set(matches.map(modelFamily));
  if (families.size === 1) {
    return matches.reduce((latest, model) =>
      compareModelVersions(model, latest) > 0 ? model : latest,
    );
  }

  throw new Error(`Ambiguous model "${reference}". Matches: ${matches.join(', ')}`);
}

function modelRestartWarning(participantName: string, model: string, session?: CommandSession): string | null {
  if (!session || session.isEmpty()) return null;
  const participant = session.getParticipants().find(candidate => candidate.name.toLocaleLowerCase() === participantName.toLocaleLowerCase());
  if (!participant || !vendorOf(participant.model) || vendorOf(participant.model) === vendorOf(model)) return null;
  return `Switching @${participant.name} to ${model} restarts its session; it keeps the conversation as text.`;
}

// The models are the vendors' own ids, as each listed them. The participant's
// model is marked and the menu opens on it; under its vendor it is offered
// even when the vendor does not list it (a model from before the vendor's
// list, such as a catalog id), so the menu shows where it stands. Only
// vendors the user is signed in to are offered, since a model of any other
// could not run.
export function modelMenuItems(args: readonly string[] = [], session?: CommandSession): CommandMenuEntry[] | null {
  if (args.length > 1 || (args.length === 1 && !args[0].startsWith('@'))) return null;
  const participant = args[0]?.replace(/^@/, '');
  const current = session?.getParticipants()
    .find(candidate => candidate.name.toLocaleLowerCase() === (participant ?? DEFAULT_PARTICIPANT).toLocaleLowerCase())?.model;
  const vendors = signedInVendors();
  if (vendors.length === 0) throw new Error(NO_VENDOR_SIGNED_IN);

  return vendors.flatMap(vendor => {
    // Until the vendor has listed its models there is nothing to choose from.
    const models = modelsOf(vendor);
    if (current && vendorOf(current) === vendor && models.length > 0 && !models.includes(current)) models.unshift(current);
    return [
      {
        type: 'heading' as const,
        key: `${vendor}-models`,
        label: modelsOf(vendor).length > 0
          ? VENDOR_INFO[vendor].displayName
          : `${VENDOR_INFO[vendor].displayName} — waiting for vendor models`,
      },
      ...models.map(model => {
        const describe = listedDescription(model) ?? modelInfo(model)?.profile.strengths.split(/(?<=\.)\s/)[0];
        const description = [modelRestartWarning(participant ?? DEFAULT_PARTICIPANT, model, session), describe].filter(Boolean).join(' ');
        return {
          type: 'item' as const,
          key: model,
          label: model,
          ...(description ? { description } : {}),
          command: participant ? `/model @${participant} ${model}` : `/model ${model}`,
          ...(model === current ? { current: true } : {}),
        };
      }),
    ];
  });
}

// What the user chooses before a conversation starts is what new sessions
// start with, this one included: the default agent's model and thinking
// level, and the permission mode. Once the conversation has begun, a choice
// is that conversation's alone. Null when the choice is no default; false
// when it is one but could not be saved.
export function keepAsDefault(
  session: CommandSession,
  changes: Partial<Pick<SettingsShape, 'sirusModel' | 'thinkingLevel' | 'permissionMode'>>,
): boolean | null {
  return session.isEmpty() ? openSettings().set(changes) : null;
}

function isDefaultParticipant(participantName: string): boolean {
  return participantName.toLocaleLowerCase() === DEFAULT_PARTICIPANT;
}

export function changeModel(
  participantName: string,
  model: string,
  session: CommandSession,
  notify?: (text: string) => void,
): Feedback {
  const resolvedModel = resolveModelReference(model);
  const normalizedParticipantName = participantName.replace(/^@/, '');
  const warning = modelRestartWarning(normalizedParticipantName, resolvedModel, session);
  if (warning) notify?.(warning);
  const levelBefore = session.getThinkingLevel(normalizedParticipantName);
  session.changeParticipantModel(participantName, resolvedModel);
  // An empty session whose default is chosen goes on following the default,
  // as a new session does, until its first message. It keeps the model as
  // its own if the default could not be saved.
  const kept = isDefaultParticipant(normalizedParticipantName) ? keepAsDefault(session, { sirusModel: resolvedModel }) : null;
  if (kept === false) {
    return {
      kind: 'error',
      text: `@${normalizedParticipantName} model set to ${resolvedModel}, but the default could not be saved.`,
    };
  }
  if (kept) session.followStartingModel();
  // A model without the level asked for runs at a lower one, and says so.
  const levelAfter = session.getThinkingLevel(normalizedParticipantName);
  const lowered = levelAfter !== levelBefore
    ? ` ${resolvedModel} does not offer ${levelBefore} thinking, so @${normalizedParticipantName} thinks at ${levelAfter}.`
    : '';
  return {
    kind: warning || lowered ? 'warning' : 'success',
    text: `${warning ?? `@${normalizedParticipantName} model set to ${resolvedModel}.`}${lowered}`,
  };
}

// A word `/model` or `/thinking` takes for a thinking level.
export function isThinkingArgument(word: string | undefined): boolean {
  return word === 'default' || parseThinkingLevel(word) !== null;
}

// Whether a word names a model the vendors list, signed in or not: a model of
// a vendor the user is not signed in to is still `/model`'s argument, and
// running the command says to sign in.
function isModelReference(word: string | undefined): boolean {
  if (word === undefined) return false;
  try {
    resolveModelReference(word, modelIds());
    return true;
  } catch {
    return false;
  }
}

// `/model`'s grammar in a prompt: whom it is for, the model, and a thinking
// level after it, `/model @codex gpt-5.5 high`; `/model subagent` and the
// model subagents run on.
export function modelArgumentCount(words: readonly string[], session: CommandSession): number | undefined {
  if (words.length === 0) return 0;
  if (words[0] === 'subagent') return words[1] === 'default' || isModelReference(words[1]) ? 2 : 1;
  const named = words[0].startsWith('@') || session.getParticipants()
    .some(participant => participant.name.toLocaleLowerCase() === words[0].toLocaleLowerCase()) ? 1 : 0;
  if (!isModelReference(words[named])) return undefined;
  return named + 1 + (isThinkingArgument(words[named + 1]) ? 1 : 0);
}

// `/thinking`'s: an @agent, a level, or both.
export function thinkingArgumentCount(words: readonly string[]): number | undefined {
  if (words.length === 0) return 0;
  const named = words[0].startsWith('@') ? 1 : 0;
  if (isThinkingArgument(words[named])) return named + 1;
  return named === 1 ? 1 : undefined;
}

// `/model subagent` reads or sets the model spawned subagents run on, a
// setting of the session. `default` clears it: then each spawn's model
// argument decides, else the agent definition's, else the spawning
// participant's own model.
export function subagentModelCommand(args: readonly string[], session: CommandSession): Feedback {
  const describe = (model: string | null) => `Subagents run on ${model ?? 'the caller’s choice, agent definition, or participant’s own model'}.`;
  if (args.length === 0) return { kind: 'info', text: describe(session.getSubagentModel()) };
  if (args.length > 1) throw new Error('Usage: /model subagent [<model>|default]');
  const model = args[0] === 'default' ? null : resolveModelReference(args[0]);
  session.setSubagentModel(model);
  return { kind: 'success', text: describe(model) };
}

// The levels a participant's model offers, as its runtime listed them; all
// of Sirus's while no runtime on the model has said. Throws for a model with
// none to choose from.
function thinkingLevelsFor(participantName: string, session: CommandSession): readonly ThinkingLevel[] {
  const offered = session.getOfferedThinkingLevels(participantName);
  if (offered?.length === 0) {
    const model = session.getParticipants().find(candidate => candidate.name.toLocaleLowerCase() === participantName.toLocaleLowerCase())?.model;
    throw new Error(`${model ?? `@${participantName}'s model`} has no thinking levels to choose from.`);
  }
  return offered ?? THINKING_LEVELS;
}

// A participant's depth as the commands name it: the level chosen for it, or
// its model's default, with what that is once a runtime on the model has shown it.
export function describeThinking(participantName: string, session: CommandSession): string {
  const level = session.getThinkingLevel(participantName);
  if (level) return level;
  const modelDefault = session.getModelThinkingDefault(participantName);
  return modelDefault ? `default (${modelDefault})` : 'default';
}

export function changeThinkingLevel(
  participantName: string = DEFAULT_PARTICIPANT,
  value: string,
  session: CommandSession,
): Feedback {
  const normalizedParticipantName = participantName.replace(/^@/, '');
  const level = value === 'default' ? undefined : parseThinkingLevel(value);
  if (level === null) throw new Error(`Unknown thinking level. Try: default, ${THINKING_LEVELS.join(', ')}`);
  if (level) {
    const offered = thinkingLevelsFor(normalizedParticipantName, session);
    if (!offered.includes(level)) {
      throw new Error(`@${normalizedParticipantName}'s model does not offer ${level} thinking. Try: ${offered.join(', ')}`);
    }
  }
  session.setThinkingLevel(level, normalizedParticipantName);
  const text = `@${normalizedParticipantName} thinking set to ${level ?? `its model's ${describeThinking(normalizedParticipantName, session)}`}`;
  // The default agent's level is the one new agents start at, as its model
  // is the one new sessions start on.
  const kept = isDefaultParticipant(normalizedParticipantName) ? keepAsDefault(session, { thinkingLevel: level ?? null }) : null;
  if (kept) session.followSessionDefaults('thinkingLevel');
  return kept === false
    ? { kind: 'error', text: `${text}, but the default could not be saved.` }
    : { kind: 'success', text: `${text}.` };
}

// The model's default first, then only the levels the participant's model
// offers, with the one it runs at marked.
export function thinkingMenuItems(args: readonly string[] = [], session?: CommandSession): CommandMenuItem[] | null {
  if (args.length > 1 || (args.length === 1 && (args[0] === 'default' || parseThinkingLevel(args[0]) || !args[0].startsWith('@')))) {
    return null;
  }
  const participant = args[0]?.replace(/^@/, '');
  // A name the session does not know yet fails when the command runs.
  const known = session?.getParticipants()
    .some(candidate => candidate.name.toLocaleLowerCase() === (participant ?? DEFAULT_PARTICIPANT).toLocaleLowerCase());
  const current = known ? session!.getThinkingLevel(participant ?? DEFAULT_PARTICIPANT) : undefined;
  const levels = known ? thinkingLevelsFor(participant ?? DEFAULT_PARTICIPANT, session!) : THINKING_LEVELS;
  const modelDefault = known ? session!.getModelThinkingDefault(participant ?? DEFAULT_PARTICIPANT) : undefined;
  const command = (value: string) => participant ? `/thinking @${participant} ${value}` : `/thinking ${value}`;
  return [
    {
      type: 'item', key: 'default', label: 'default',
      description: `whatever the model picks${modelDefault ? `, ${modelDefault}` : ''}`,
      command: command('default'),
      ...(known && !current ? { current: true } : {}),
    },
    ...levels.map((level: ThinkingLevel): CommandMenuItem => ({
      type: 'item',
      key: level,
      label: level,
      description: THINKING_LEVEL_DESCRIPTIONS[level],
      command: command(level),
      ...(level === current ? { current: true } : {}),
    })),
  ];
}

// Up to two arguments, the participant and the level; the spec turns away
// anything longer.
export function thinkingCommand(args: readonly string[], session: CommandSession): Feedback {
  if (args.length === 0) {
    return { kind: 'info', text: `@${DEFAULT_PARTICIPANT} thinking is ${describeThinking(DEFAULT_PARTICIPANT, session)}.` };
  }
  if (args.length === 1) {
    if (args[0] === 'default' || parseThinkingLevel(args[0])) return changeThinkingLevel(DEFAULT_PARTICIPANT, args[0], session);
    if (!args[0].startsWith('@')) {
      throw new Error(`Unknown thinking level. Try: default, ${THINKING_LEVELS.join(', ')}`);
    }
    const name = args[0].replace(/^@/, '');
    return { kind: 'info', text: `@${name} thinking is ${describeThinking(name, session)}.` };
  }
  if (args.length === 2) return changeThinkingLevel(args[0], args[1], session);
  throw new Error('Usage: /thinking [participant] [default|low|medium|high|xhigh|max]');
}

// ── Workers ────────────────────────────────────────────────────────────────
// A worker is a subagent the session runs in the background. `/agents` is
// where the user watches one, steers it, stops it, or clears its line.

// The compact age the worker strip and the `/agents` menu both show: 45s,
// 2m10s, 1h04m. It lives beside the menu so the two cannot drift apart.
function formatWorkerElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

export function workerAge(run: SubagentRun, now: number = Date.now()): string {
  return formatWorkerElapsed((run.finishedAt ?? now) - run.startedAt);
}

// Every worker `/agents` offers, in the order it lists them: the ones still
// working first, then the finished ones the user has not yet dismissed. The
// strip has an order of its own, since it shows one line at a time.
function visibleWorkers(workers: readonly SubagentRun[]): SubagentRun[] {
  const shown = workers.filter(run => !run.dismissed);
  return [
    ...shown.filter(run => run.status === 'working'),
    ...shown.filter(run => run.status !== 'working'),
  ];
}

const WORKER_ACTIONS = ['show', 'message', 'cancel', 'dismiss'] as const;

type WorkerAction = typeof WORKER_ACTIONS[number];

function isWorkerAction(value: string | undefined): value is WorkerAction {
  return WORKER_ACTIONS.includes(value as WorkerAction);
}

function taskPreview(prompt: string): string {
  return truncate(singleLine(prompt), 60);
}

// The worker a typed id or name means on the tab `participant` types it on.
// The list shows every agent's workers, so any of them can be named here; but
// a name is unique only per owner, so it means the tab's own worker of that
// name before any other's (see `resolveSubagent`). The menu path passes ids.
function findWorker(key: string, session: CommandSession, participant?: string): SubagentRun {
  const run = resolveSubagent(session.getWorkers(), key, participant);
  if (!run) throw new Error(`No worker "${key}" in this session. /agents lists them.`);
  return run;
}

// The title of one worker's own panel or menu, and of its line in the list
// panel: the name and id it is addressed by, and whose it is.
function workerHeading(run: SubagentRun): string {
  return `${workerTitle(run)} · @${run.owner}`;
}

function workerActions(run: SubagentRun): CommandMenuEntry[] {
  const entries: CommandMenuEntry[] = [
    { type: 'heading', key: run.id, label: `${workerHeading(run)} · ${run.status}` },
    {
      type: 'item',
      key: 'show',
      label: 'Show transcript',
      description: 'what it has said and done so far',
      command: `/agents show ${run.id}`,
    },
  ];
  entries.push({
    type: 'item', key: 'message', label: 'Send a message',
    description: run.status === 'working' ? 'steer it while it works' : 'resume its conversation',
    command: `/agents message ${run.id}`, input: { prompt: `Message for ${workerLabel(run)}` },
  });
  if (run.status === 'working') {
    entries.push({
      type: 'item',
      key: 'cancel',
      label: 'Cancel',
      description: 'stop it and keep what it has done',
      command: `/agents cancel ${run.id}`,
    });
  } else {
    entries.push({
      type: 'item',
      key: 'dismiss',
      label: 'Dismiss',
      description: 'clear its line from the strip',
      command: `/agents dismiss ${run.id}`,
    });
  }
  return entries;
}

// `/agents` lists the session's workers; `/agents <name>` offers what can be
// done to one. Anything with an action word already chosen simply runs.
export function agentsMenuItems(
  args: readonly string[],
  session: CommandSession,
  _signal?: AbortSignal,
  participant?: string,
): CommandMenuEntry[] | null {
  if (args.length === 0) {
    const workers = visibleWorkers(session.getWorkers());
    if (workers.length === 0) return null;
    return [
      { type: 'heading', key: 'workers', label: 'Workers' },
      ...workers.map(run => ({
        type: 'item' as const,
        key: run.id,
        label: `${workerLabel(run)} · ${run.model} · ${run.status} ${workerAge(run)}`,
        description: [taskPreview(run.description || run.prompt), ...(run.name ? [run.id] : [])].join(' · '),
        command: `/agents ${run.id}`,
      })),
    ];
  }
  if (args.length !== 1 || isWorkerAction(args[0])) return null;
  return workerActions(findWorker(args[0], session, participant));
}

// The worker's record as text, for the panel: what it was asked, what it is
// on, where its work is, and the conversation it has had.
function showWorker(run: SubagentRun): Feedback {
  const transcript = run.transcript.length > 0
    ? run.transcript.flatMap(entry => [
      entry.role === 'user' ? '› you' : `› ${workerName(run)}`,
      renderTranscript(entry.content),
      '',
    ])
    : [renderTranscript(run.content)];
  return {
    kind: 'info',
    showIcon: false,
    panel: true,
    text: [
      `${workerHeading(run)} · ${run.status} · ${workerAge(run)}`,
      `task: ${run.prompt.trim()}`,
      `model: ${run.model}${run.thinkingLevel ? ` · ${run.thinkingLevel}` : ''}`,
      `branch: ${run.branch ?? `none · works in ${run.directory}`}`,
      '',
      ...transcript,
    ].join('\n'),
  };
}

function describeWorkers(session: CommandSession): Feedback {
  const workers = visibleWorkers(session.getWorkers());
  if (workers.length === 0) return { kind: 'info', text: 'No workers in this session.' };
  return {
    kind: 'info',
    showIcon: false,
    panel: true,
    text: workers
      .map(run => `${workerHeading(run)} · ${run.model} · ${run.status} ${workerAge(run)} · ${taskPreview(run.description || run.prompt)}`)
      .join('\n'),
  };
}

export function agentsCommand(
  args: readonly string[],
  session: CommandSession,
  participant?: string,
): Feedback | Promise<Feedback> {
  const action = args[0];
  if (action === undefined) return describeWorkers(session);
  // A bare id is what the list menu sends; typed on its own it shows the run.
  if (!isWorkerAction(action)) {
    if (args.length > 1) throw new Error('Usage: /agents [show|message|cancel|dismiss] <name>');
    return showWorker(findWorker(action, session, participant));
  }
  const id = args[1];
  if (!id) throw new Error(`Usage: /agents ${action} <name>`);
  const run = findWorker(id, session, participant);
  switch (action) {
    case 'show':
      return showWorker(run);
    case 'message': {
      // Typed, the message is the rest of the line; chosen from the menu it
      // arrives as one final argument the input bar collected.
      const text = args.slice(2).join(' ').trim();
      if (!text) throw new Error(`Usage: /agents message ${workerName(run)} <message>`);
      return session.messageWorker(run.id, text).then(() => ({
        kind: 'success' as const,
        text: `Sent to ${workerLabel(run)}.`,
      }));
    }
    case 'cancel': {
      if (run.status !== 'working') return { kind: 'info', text: `${workerLabel(run)} is already ${run.status}.` };
      return session.cancelWorker(run.id).then(() => ({
        kind: 'success' as const,
        text: `Cancelled ${workerLabel(run)}.`,
      }));
    }
    case 'dismiss': {
      if (run.status === 'working') {
        throw new Error(`${workerLabel(run)} is still working. Cancel it first, or leave it to finish.`);
      }
      session.dismissWorker(run.id);
      return { kind: 'success', text: `Dismissed ${workerLabel(run)}.` };
    }
  }
}
