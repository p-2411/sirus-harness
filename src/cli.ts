#!/usr/bin/env bun

import { realpathSync, statSync } from 'fs';
import path from 'path';
import packageManifest from '../package.json';
import { errorMessage } from './abort';
import { parsePermissionMode } from './agent_runtime/permissions/policy';
import type { SavedSession } from './persistence/sessions';
import type { Session } from './agent_runtime/session';
import type { PermissionMode } from './agent_runtime/types';

export const USAGE = `Usage: sirus [directory] [prompt] [options]

Open a fresh draft in the current directory, or an existing directory supplied first.
Other positional text is a prompt and starts a new conversation.

  doctor                  Check runtimes, login, storage and git

  -c, --continue           Continue the latest conversation in this directory
  -r, --resume [query]     Open the session picker, or match a session name or id
  -p, --print              Run one prompt, print its reply and exit (also reads stdin)
      --model <model>      Set the default participant's model
      --permission-mode <ask|auto|bypass>
                           Set the session's permission mode
  -v, --version            Print the installed version
  -h, --help               Show this help

Use -- before a prompt beginning with a dash. Print mode declines requests that
need interactive approval or answers. Use --resume <query> with --print.`;

export interface CliOptions {
  directory: string | null;
  help: boolean;
  version: boolean;
  continueSession: boolean;
  resume: string | null;
  prompt: string | null;
  print: boolean;
  model: string | null;
  permissionMode: PermissionMode | null;
}

export function parseCliArguments(args: readonly string[], currentDirectory: string = process.cwd()): CliOptions {
  const options: CliOptions = {
    directory: null, help: false, version: false, continueSession: false,
    resume: null, prompt: null, print: false, model: null, permissionMode: null,
  };
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--') {
      positional.push(...args.slice(index + 1));
      break;
    }
    const equals = argument.startsWith('--') ? argument.indexOf('=') : -1;
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    const value = (): string => {
      const next = inline ?? args[++index];
      if (!next || next.startsWith('-')) throw new Error(`${flag} requires a value.`);
      return next;
    };
    if (inline !== undefined && !['--model', '--permission-mode', '--resume'].includes(flag)) {
      throw new Error(`Unknown option: ${argument}`);
    }
    switch (flag) {
      case '-h': case '--help': options.help = true; break;
      case '-v': case '--version': options.version = true; break;
      case '-c': case '--continue': options.continueSession = true; break;
      case '-p': case '--print': options.print = true; break;
      case '-r': case '--resume':
        options.resume = inline ?? (args[index + 1] && !args[index + 1].startsWith('-') ? args[++index] : '');
        break;
      case '--model': options.model = value(); break;
      case '--permission-mode': {
        const mode = value();
        options.permissionMode = parsePermissionMode(mode);
        if (!options.permissionMode) throw new Error(`Unknown permission mode: ${mode}. Use ask, auto or bypass.`);
        break;
      }
      default:
        if (argument.startsWith('-')) throw new Error(`Unknown option: ${argument}`);
        positional.push(argument);
    }
  }
  if (options.help || options.version) return options;
  if (options.continueSession && options.resume !== null) throw new Error('Use either --continue or --resume.');
  if (options.print && options.resume === '') throw new Error('--print requires a name or id after --resume.');

  let directory = currentDirectory;
  if (positional[0]) {
    const candidate = path.resolve(currentDirectory, positional[0]);
    try {
      if (statSync(candidate).isDirectory()) {
        directory = candidate;
        positional.shift();
      }
    } catch {}
  }
  options.directory = realpathSync(directory);
  options.prompt = positional.length ? positional.join(' ') : null;
  return options;
}

export function resumeMatches<T>(sessions: readonly T[], query: string, key: (session: T) => { id: string; name: string }): T[] {
  const wanted = query.toLocaleLowerCase();
  const keyed = sessions.map(session => {
    const { id, name } = key(session);
    return { session, id: id.toLocaleLowerCase(), name: name.toLocaleLowerCase() };
  });
  const exactId = keyed.find(item => item.id === wanted);
  if (exactId) return [exactId.session];
  const exactNames = keyed.filter(item => item.name === wanted);
  const matches = exactNames.length ? exactNames : keyed.filter(item => item.id.startsWith(wanted) || item.name.includes(wanted));
  return matches.map(item => item.session);
}

export function resolveResumeSelection(
  sessions: readonly SavedSession[],
  options: Pick<CliOptions, 'directory' | 'continueSession' | 'resume'>,
): SavedSession | null {
  if (options.continueSession) {
    const latest = sessions.filter(session => session.getDirectory() === options.directory && !session.getProblem())
      .sort((a, b) => b.getLastActivity() - a.getLastActivity())[0];
    return latest ?? null;
  }
  if (!options.resume) return null;
  const matches = resumeMatches(sessions, options.resume, session => ({ id: session.getId(), name: session.getName() }));
  if (matches.length === 0) throw new Error(`No session matches "${options.resume}".`);
  if (matches.length > 1) throw new Error(`Several sessions match "${options.resume}". Use a session id or --resume to pick one.`);
  return matches[0];
}

function settled(session: Session): Promise<void> {
  const done = () => !session.isAgentsActive() && session.getQueuedMessageCount() === 0;
  if (done()) return Promise.resolve();
  return new Promise(resolve => {
    const stop = session.subscribe(() => {
      if (!done()) return;
      stop();
      resolve();
    });
  });
}

export async function runPrint(
  options: CliOptions,
  prompt: string,
  write: (text: string) => void = text => { process.stdout.write(text); },
): Promise<void> {
  if (!prompt.trim()) throw new Error('--print requires a prompt argument or piped input.');
  const [
    { Session, startingNotice }, persistence, owners, { openSettings, loadSessionDefaults }, permissions, questions, { textOf },
    { startingModelOf }, { discoverModels }, { submit },
  ] = await Promise.all([
    import('./agent_runtime/session'), import('./persistence/sessions'), import('./persistence/sessionOwners'),
    import('./persistence/settings'), import('./agent_runtime/permissions/approvals'),
    import('./agent_runtime/permissions/questions'), import('./agent_runtime/types'),
    import('./agent_runtime/providers'), import('./agent_runtime/providers/discovery'),
    import('./input'),
  ]);
  const saved = persistence.loadSavedSessions(undefined, options.directory!).sessions;
  const cannotOpen = (session: SavedSession) =>
    `${session.getName()} can't be opened. ${session.getProblem()!.reason} (${session.getProblem()!.file})`;
  const chosen = resolveResumeSelection(saved, options);
  if (chosen?.getProblem()) throw new Error(cannotOpen(chosen));
  let unkeptSaid = false;
  const stopWatchingClaims = owners.watchClaimsKept(kept => {
    if (kept || unkeptSaid) return;
    unkeptSaid = true;
    process.stderr.write(`sirus: ${owners.claimsNotKeptNotice()}\n`);
  });
  const taken = chosen && persistence.takeSession(chosen.getId(), undefined, options.directory!);
  if (chosen && taken && !('loaded' in taken)) {
    stopWatchingClaims();
    if ('failed' in taken) {
      throw new Error(taken.failed === 'gone' ? persistence.deletedElsewhere(chosen.getName())
        : cannotOpen(persistence.SavedSession.damaged(taken.damaged)));
    }
    throw new Error(taken.owner === 'unreadable'
      ? `${owners.ownerUnknown(chosen.getName())}. Try again, or resume another session.`
      : `${owners.openElsewhere(chosen.getName())}. Close it there, or resume another session.`);
  }
  const snapshot = taken && 'loaded' in taken ? taken.loaded.snapshot : null;
  const defaults = loadSessionDefaults();
  if (!snapshot && !options.model && !startingModelOf()) await discoverModels(options.directory!);
  const start: { model?: string; notice?: string } = options.model ? { model: options.model } : startingNotice(openSettings().get('sirusModel'));
  if (!snapshot && start.notice) process.stderr.write(`sirus: ${start.notice}\n`);
  const session = snapshot ? Session.fromSnapshot(snapshot) : new Session({
    directory: options.directory!, ...start,
    autoNamePending: true,
    namePrompt: async text => text.replace(/\s+/g, ' ').trim().slice(0, 80) || null,
    ...(defaults.permissionMode ? { permissionMode: defaults.permissionMode } : {}),
    ...(defaults.thinkingLevel ? { thinkingLevel: defaults.thinkingLevel } : {}),
  });
  if (!snapshot) owners.claimSession(session.getId());
  if (options.model) session.changeParticipantModel(session.toSnapshot().defaultModel.name, options.model);
  if (options.permissionMode) session.setPermissionMode(options.permissionMode);
  const lastSeq = session.getMessages().at(-1)?.seq ?? -1;
  const unsubscribe = session.subscribe(() => {
    if (!session.isEmpty()) persistence.saveSessionSnapshot(session.toSnapshot());
  });
  const interrupt = () => { process.exitCode = 130; session.cancel(); };
  const terminate = () => { process.exitCode = 143; session.cancel(); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const stopPermissions = permissions.subscribePermissions(() => {
    for (const request of permissions.pendingApprovals(session.getId())) permissions.resolveApproval(request.id, 'deny');
  });
  let picker: string | null = null;
  let confirmation: string | null = null;
  const stopQuestions = questions.subscribeQuestions(() => {
    for (const request of questions.pendingQuestions(session.getId())) {
      if (request.prompt?.kind === 'menu') picker ??= request.prompt.command;
      if (request.prompt?.kind === 'confirm') confirmation ??= request.prompt.text.split('\n')[0];
      questions.resolveQuestion(request.id, { action: 'decline' });
    }
  });
  const participant = session.getParticipants()[0].name;
  const said: string[] = [];
  let failure: string | null = null;
  let heard = session.getSaid(participant)?.id ?? 0;
  const stopSaid = session.subscribe(() => {
    const latest = session.getSaid(participant);
    if (!latest || latest.id === heard) return;
    heard = latest.id;
    if (latest.feedback.kind === 'error') failure ??= latest.feedback.text;
    else said.push(latest.feedback.text);
  });
  try {
    const submission = submit(session, participant, { text: prompt });
    await submission.sent;
    await submission.turn;
    await settled(session);
    if (picker) throw new Error(`${picker} asks for a choice, which --print cannot show. Name it after the command.`);
    if (confirmation) throw new Error(`--print cannot ask you to confirm "${confirmation}". Run it in a Sirus window.`);
    if (failure) throw new Error(failure);
    if (said.length) write(`${said.join('\n')}\n`);
    const reply = session.getMessages().filter(message => message.seq > lastSeq && message.role === 'assistant' && !message.hidden)
      .map(textOf).filter(Boolean).join('\n\n');
    if (reply) write(`${reply}\n`);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    stopSaid();
    unsubscribe();
    stopPermissions();
    stopQuestions();
    await session.dispose();
    if (!session.isEmpty()) {
      const written = persistence.saveSessionSnapshot(session.toSnapshot());
      if ('refused' in written) process.stderr.write(`sirus: Could not save ${session.getName()}: ${persistence.describeRefusal(written.refused)}.\n`);
      persistence.saveSessionMetadata([...saved.filter(item => !item.getProblem()).map(item => item.getId()), session.getId()], session.getId());
    }
    if (session.isEmpty()) owners.forgetSession(session.getId());
    else owners.releaseSession(session.getId());
    stopWatchingClaims();
  }
}

export async function runCli(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (args[0] === 'doctor') {
    if (args.length !== 1) throw new Error('Usage: sirus doctor');
    const { runDoctor, formatDoctor } = await import('./doctor');
    const checks = await runDoctor();
    process.stdout.write(`${formatDoctor(checks)}\n`);
    if (checks.some(check => check.status === 'error')) process.exitCode = 1;
    return;
  }
  const options = parseCliArguments(args);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (options.version) {
    process.stdout.write(`${packageManifest.version}\n`);
    return;
  }
  if (options.model) {
    const { requireRunnableModel } = await import('./agent_runtime/providers');
    requireRunnableModel(options.model);
  }
  process.chdir(options.directory!);
  if (options.print) {
    const input = options.prompt ?? (!process.stdin.isTTY ? await Bun.stdin.text() : '');
    try {
      await runPrint(options, input);
    } finally {
      const [{ disposeAllRuntimes }, { stopSirusMcpServer }, { closeAllMemoryStores }] = await Promise.all([
        import('./agent_runtime/runtime/runtime'), import('./agent_runtime/tools/server'), import('./memory/store'),
      ]);
      disposeAllRuntimes();
      stopSirusMcpServer();
      closeAllMemoryStores();
    }
    return;
  }
  const { startFrontend } = await import('./frontend/index');
  startFrontend(options);
}

if (import.meta.main) {
  runCli().catch(error => {
    process.stderr.write(`sirus: ${errorMessage(error)}\n`);
    if (!process.exitCode) process.exitCode = 1;
  });
}
