import { compactCommand, mcpCommand, permissionsCommand, permissionsMenuItems, renameSession, statusCommand } from './behavior';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMemoryAccessEnabled } from '../../agent_runtime/memory-access';
import { parsePermissionMode } from '../../agent_runtime/permissions/policy';
import { textOf } from '../../agent_runtime/types';
import { generateSessionName } from '../../agent_runtime/session/naming';
import { keyOf } from '../../agent_runtime/session/roster';
import { notificationMode } from '../../frontend/terminal/notifications';
import { takesOne, type CommandSpec } from '../types';

// /clear and /new are one command under two names.
const newSessionCommand = (name: string): CommandSpec => ({
  name,
  description: 'start a new session, keeping this conversation',
  standalone: true,
  run: (_args, context) => {
    if (!context.newSession) throw new Error(`/${name} is not available here.`);
    context.newSession();
  },
});

export const clearCommand = newSessionCommand('clear');

export const compactCommandSpec: CommandSpec = {
  name: 'compact',
  args: '[@agent] [instructions]',
  description: 'ask an agent to compact its context now, saying what to keep',
  run: (args, context) => compactCommand(args, context.session, context.signal, context.participant),
};

export const statusCommandSpec: CommandSpec = {
  name: 'status',
  description: 'the session, and each agent\'s model, context, tokens and login',
  run: (args, context) => {
    if (args.length > 0) throw new Error('Usage: /status');
    return statusCommand(context.session, { memory: isMemoryAccessEnabled(), notifications: notificationMode() });
  },
};

export const mcpCommandSpec: CommandSpec = {
  name: 'mcp',
  description: 'each agent\'s MCP servers and whether they connected',
  run: (args, context) => {
    if (args.length > 0) throw new Error('Usage: /mcp. To manage a server, use /claude:mcp or /codex:mcp.');
    return mcpCommand(context.session, context.signal, context.notify);
  },
};

export const renameCommand: CommandSpec = {
  name: 'rename',
  args: '[name]',
  description: 'rename this session',
  run: (args, context) => {
    if (args.length) return renameSession(args.join(' '), context.session);
    return (async () => {
      const content = context.session.getMessages().filter(message => !message.hidden)
        .map(message => `${message.role}: ${textOf(message)}`).join('\n').slice(0, 12000);
      if (!content.trim()) throw new Error('Send a message first, or use /rename <name>.');
      const name = await generateSessionName(content, context.session.getDirectory(), context.session.getModel(), context.signal);
      const fallback = context.session.getMessages().find(message => message.role === 'user');
      return renameSession(name ?? textOf(fallback ?? { content: [] }).replace(/\s+/g, ' ').slice(0, 40), context.session);
    })();
  },
};

export const exitCommand: CommandSpec = {
  name: 'exit',
  description: 'quit sirus',
  standalone: true,
  // Only a caller that owns the app can quit it.
  run: (args, context) => {
    if (args.length > 0) throw new Error('Usage: /exit');
    if (!context.exit) throw new Error('/exit is not available here.');
    context.exit();
  },
};

export const quitCommand: CommandSpec = {
  ...exitCommand,
  name: 'quit',
  run: (args, context) => {
    if (args.length > 0) throw new Error('Usage: /quit');
    return exitCommand.run(args, context);
  },
};

export const permissionsCommandSpec: CommandSpec = {
  name: 'permissions',
  args: '[ask|auto|bypass]',
  description: 'show or set how tool calls are approved',
  run: (args, context) => permissionsCommand(args[0], context.session),
  takes: takesOne(parsePermissionMode),
  menu: args => args.length === 0 ? permissionsMenuItems() : null,
};

export const newCommand = newSessionCommand('new');

export const resumeCommand: CommandSpec = {
  name: 'resume', args: '[query]', description: 'search and resume a saved session', standalone: true,
  run: (args, context) => {
    if (!context.resumeSession) throw new Error('/resume is not available here.');
    context.resumeSession(args.join(' '));
  },
};

export const deleteCommand: CommandSpec = {
  name: 'delete', description: 'delete this session after confirmation', standalone: true,
  run: async (_args, context) => {
    if (!context.deleteSession || !context.confirm) throw new Error('/delete is not available here.');
    if (await context.confirm(`Delete “${context.session.getName()}”? This cannot be undone.`)) context.deleteSession();
  },
};

export const forkCommand: CommandSpec = {
  name: 'fork', description: 'continue a copy of this conversation', standalone: true,
  run: (_args, context) => {
    if (!context.openSession) throw new Error('/fork is not available here.');
    context.openSession(context.session.fork());
  },
};

export const exportCommand: CommandSpec = {
  name: 'export', args: '[path]', description: 'save this conversation as Markdown',
  run: (args, context) => {
    const session = context.session;
    const path = resolve(session.getDirectory(), (context.argumentText ?? args.join(' ')) || `sirus-${Date.now()}.md`);
    const messages = session.getMessages().filter(message => !message.hidden);
    const body = messages.map(message => `## ${message.role === 'user' ? 'You' : message.participant ?? 'Assistant'}\n\n${textOf(message)}`).join('\n\n');
    writeFileSync(path, `# ${session.getName()}\n\n${body}\n`, { flag: 'wx', mode: 0o600 });
    return { kind: 'success', text: `Exported to ${path}.` };
  },
};

// The last reply of the agent whose tab /copy is typed on, the default
// agent's when no tab is named.
export const copyCommand: CommandSpec = {
  name: 'copy', description: 'copy the last reply to the clipboard',
  run: (_args, context) => {
    if (!context.copy) throw new Error('/copy is not available here.');
    const [first] = context.session.getParticipants();
    const tab = keyOf(context.participant ?? first.name);
    const reply = context.session.getMessages().slice().reverse().find(message => message.role === 'assistant'
      && keyOf(message.participant ?? first.name) === tab && !message.hidden && textOf(message).trim());
    if (!reply) throw new Error('There is no reply to copy yet.');
    context.copy(textOf(reply));
    return { kind: 'success', text: 'Copied the last reply.' };
  },
};
