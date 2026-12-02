import { doctorCommandSpec } from './doctor/commands';
import { agentsCommandSpec, modelCommand, thinkingCommandSpec } from './agents/commands';
import {
  loginCommandSpec,
  logoutCommandSpec,
  usageCommandSpec,
} from './authentication/commands';
import { helpCommand } from './help/commands';
import { memoryCommandSpec } from './memory/commands';
import { newCommand, resumeCommand, deleteCommand, forkCommand, clearCommand, compactCommandSpec, exitCommand, quitCommand, mcpCommandSpec, permissionsCommandSpec, renameCommand, statusCommandSpec } from './session/commands';
import { updateCommandSpec, versionCommandSpec } from './update/commands';
import { rewindCommandSpec } from './checkpoints/commands';
import { notifyCommandSpec } from './notifications/commands';
import { rcCommandSpec } from './remote/commands';
import { isCommandLine, type TaskScope } from '../agent_runtime/session/messageQueue';
import { commandUsage } from './types';
import { VENDOR_INFO, type Vendor } from '../agent_runtime/providers/catalog';
import { isReportingCommand, vendorPrefixed, type NativeCommand } from '../agent_runtime/runtime/commands';
import type { MessageBlock } from '../agent_runtime/types';
import { rootTextRanges } from '../mentions';
import type {
  CommandCapabilities,
  CommandContext,
  CommandMenuResult,
  CommandResult,
  CommandSession,
  CommandSpec,
} from './types';

export type {
  CommandCapabilities,
  CommandContext,
  CommandMenuEntry,
  CommandMenuItem,
  CommandMenuResult,
  CommandResult,
  CommandSession,
  CommandSpec,
} from './types';

export const commandRegistry: readonly CommandSpec[] = [
  modelCommand,
  clearCommand,
  compactCommandSpec,
  thinkingCommandSpec,
  statusCommandSpec,
  agentsCommandSpec,
  mcpCommandSpec,
  loginCommandSpec,
  logoutCommandSpec,
  usageCommandSpec,
  updateCommandSpec,
  versionCommandSpec,
  doctorCommandSpec,
  memoryCommandSpec,
  permissionsCommandSpec,
  rewindCommandSpec,
  notifyCommandSpec,
  rcCommandSpec,
  renameCommand,
  newCommand,
  resumeCommand,
  deleteCommand,
  forkCommand,

  helpCommand(() => commandRegistry),
  exitCommand,
  quitCommand,
];

export function parseCommandLine(text: string): { name: string; args: string[] } {
  const words = text.trim().split(/\s+/);
  return { name: words[0].slice(1), args: words.slice(1).filter(Boolean) };
}

export interface PromptCommand {
  name: string;
  args: string[];
  text: string;
  start: number;
  end: number;
}

export interface PromptParts {
  commands: PromptCommand[];
  prompt: string;
  cuts: { start: number; end: number }[];
  lead: string;
}

const COMMAND_WORD = /(?<!\S)\/([^\s/]+)(?=\s|$)/g;

export function splitPrompt(
  text: string,
  nativeCommands: readonly NativeCommand[],
  session: CommandSession,
): PromptParts {
  const ranges = rootTextRanges(text);
  const inProse = (index: number) => ranges.some(range => index >= range.start && index < range.end);
  const commands: PromptCommand[] = [];
  let vendor: { start: number; end: number } | undefined;
  let vendorSeen = false;
  let scanned = 0;
  for (const match of text.matchAll(COMMAND_WORD)) {
    const start = match.index;
    const leading = text.slice(0, start).trim() === '';
    if (start < scanned || (!leading && !inProse(start))) continue;
    const spec = commandRegistry.find(candidate => candidate.name === match[1]);
    if (!spec) {
      if (!vendorSeen && vendorCommandFor(match[0], nativeCommands)) {
        vendorSeen = true;
        if (!leading) vendor = { start, end: start + match[0].length };
      }
      continue;
    }
    if (spec.standalone && !leading) continue;
    const nameEnd = start + match[0].length;
    const line = text.slice(nameEnd).split('\n')[0];
    const words = [...line.matchAll(/\S+/g)].map(word => ({ text: word[0], end: nameEnd + word.index + word[0].length }));
    const taken = spec.takes ? spec.takes(words.map(word => word.text), session) : spec.args ? undefined : 0;
    const end = taken === undefined ? text.trimEnd().length : taken === 0 ? nameEnd : words[taken - 1].end;
    const { args } = parseCommandLine(text.slice(start, end));
    commands.push({ name: spec.name, args, text: text.slice(start, end), start, end });
    scanned = end;
  }
  const cuts = [...commands, ...(vendor ? [vendor] : [])]
    .map(({ start, end }) => ({ start, end }))
    .sort((left, right) => left.start - right.start);
  const parts = { commands, prompt: '', cuts, lead: vendor ? text.slice(vendor.start, vendor.end) : '' };
  const [block] = promptContent([{ type: 'text', text }], parts);
  return { ...parts, prompt: block?.type === 'text' ? block.text : '' };
}

export function promptContent(content: readonly MessageBlock[], parts: Pick<PromptParts, 'cuts' | 'lead'>): MessageBlock[] {
  let offset = 0;
  const blocks = content.flatMap((block): MessageBlock[] => {
    if (block.type !== 'text') return [block];
    const start = offset;
    offset += block.text.length;
    let text = '';
    let from = 0;
    for (const cut of parts.cuts) {
      if (cut.end <= start || cut.start >= offset) continue;
      text += block.text.slice(from, Math.max(cut.start - start, from));
      from = Math.max(cut.end - start, from);
      if (text === '' || /\s$/.test(text)) while (block.text[from] === ' ' || block.text[from] === '\t') from++;
    }
    text += block.text.slice(from);
    return text ? [{ ...block, text }] : [];
  });
  const texts = blocks.flatMap((block, index) => block.type === 'text' ? [index] : []);
  const trimText = (index: number | undefined, trim: (text: string) => string) => {
    const block = index === undefined ? undefined : blocks[index];
    if (block?.type === 'text') blocks[index!] = { ...block, text: trim(block.text) };
  };
  trimText(texts[0], text => text.trimStart());
  trimText(texts.at(-1), text => text.trimEnd());
  const trimmed = blocks.filter(block => block.type !== 'text' || block.text);
  if (!parts.lead) return trimmed;
  const head = trimmed[0];
  return head?.type === 'text'
    ? [{ ...head, text: `${parts.lead} ${head.text}` }, ...trimmed.slice(1)]
    : [{ type: 'text', text: parts.lead }, ...trimmed];
}

export interface CommandMatch {
  name: string;
  args?: string;
  description: string;
  vendor?: string;
}

export function vendorCommandNames(commands: readonly NativeCommand[]): { name: string; command: NativeCommand }[] {
  const taken = new Set(commandRegistry.map(spec => spec.name));
  return commands.flatMap(command => {
    if (!taken.has(command.name)) {
      taken.add(command.name);
      return [{ name: command.name, command }];
    }
    return command.vendor ? [{ name: `${VENDOR_INFO[command.vendor].command}:${command.name}`, command }] : [];
  });
}

export function vendorCommandFor(text: string, commands: readonly NativeCommand[]): {
  command: NativeCommand;
  vendor?: Vendor;
  args: string;
  reporting: boolean;
} | null {
  const match = /^\/(\S+)/.exec(text);
  if (!match) return null;
  const args = text.slice(match[0].length).trim();
  const prefixed = vendorPrefixed(match[1]);
  const command = prefixed
    ? commands.find(candidate => candidate.vendor === prefixed.vendor && candidate.name === prefixed.name)
    : vendorCommandNames(commands).find(entry => entry.name === match[1])?.command;
  if (!command) return null;
  return {
    command,
    ...(command.vendor ? { vendor: command.vendor } : {}),
    args,
    reporting: command.vendor !== undefined && isReportingCommand(command.vendor, command.name, args),
  };
}

export function isNativeCommand(text: string, commands: readonly NativeCommand[]): boolean {
  return vendorCommandFor(text, commands) !== null;
}

export function isSirusCommand(text: string, nativeCommands: readonly NativeCommand[]): boolean {
  return isCommandLine(text) && !isNativeCommand(text, nativeCommands);
}

const IMMEDIATE_VENDOR_COMMANDS = new Set(['effort', 'fast']);

export function commandScope(name: string): TaskScope {
  const spec = commandRegistry.find(candidate => candidate.name === name);
  return spec ? spec.waitsFor ?? 'agent' : IMMEDIATE_VENDOR_COMMANDS.has(name) ? 'nothing' : 'agent';
}

export function isImmediateCommand(text: string): boolean {
  const name = /^\/(\S+)/.exec(text)?.[1];
  return name !== undefined && commandScope(name) === 'nothing';
}

export function commandTokenAt(input: string, cursor: number = input.length): { start: number; end: number; typed: string } | null {
  if (/\S/.test(input[cursor] ?? ' ')) return null;
  const match = /(?<!\S)\/([^\s/]*)$/.exec(input.slice(0, cursor));
  return match ? { start: match.index, end: cursor, typed: match[1] } : null;
}

export function matchCommands(input: string, commands: readonly NativeCommand[] = [], cursor: number = input.length): CommandMatch[] {
  const token = commandTokenAt(input, cursor);
  if (!token) return [];
  const typed = token.typed;
  const offered = token.start === 0 ? commandRegistry : commandRegistry.filter(spec => !spec.standalone);
  return [
    ...offered.filter(spec => spec.name.startsWith(typed)),
    ...vendorCommandNames(commands)
      .filter(({ name, command }) => name.startsWith(typed) || command.name.startsWith(typed))
      .map(({ name, command }) => ({
        name,
        ...(command.argumentHint ? { args: command.argumentHint } : {}),
        description: command.description,
        ...(command.vendor ? { vendor: VENDOR_INFO[command.vendor].command } : {}),
      })),
  ];
}

export function commandMenu(
  command: string,
  args: readonly string[],
  session: CommandSession,
  signal?: AbortSignal,
  participant?: string,
): CommandMenuResult {
  const spec = commandRegistry.find(spec => spec.name === command);
  return spec?.menu ? spec.menu(args, session, signal, participant) : null;
}

export function executeCommand(
  command: string,
  args: readonly string[],
  context: CommandContext & CommandCapabilities,
): CommandResult {
  const spec = commandRegistry.find(spec => spec.name === command);
  if (!spec) throw new Error(`Unknown command: /${command}`);
  if (!spec.args && args.length > 0) throw new Error(`Usage: ${commandUsage(spec)}`);
  return spec.run(args, context);
}
