import path from 'path';
import type { AvailableCommand } from '@agentclientprotocol/sdk';
import { dataDirectory } from '../../dataDirectory';
import { cachedJsonFile } from '../../persistence/atomicJson';
import { VENDOR_INFO, VENDORS, type Vendor } from '../providers/catalog';

export interface NativeCommand {
  name: string;
  description: string;
  argumentHint?: string;
  invocation: string;
  vendor?: Vendor;
}

const HIDDEN = new Set([
  'effort', 'heapdump', 'workflow-launch-exec', 'design-consent', 'design-revoke', 'model', 'login', 'logout',
]);

const REPORTING: Record<Vendor, ReadonlySet<string>> = {
  claude: new Set(['context', 'mcp', 'status', 'usage', 'cost', 'config', 'skill-doctor', 'list-agents', 'doctor', 'release-notes', 'stats']),
  gpt: new Set(['status', 'mcp', 'skills']),
};

export function isReportingCommand(vendor: Vendor, name: string, args: string): boolean {
  return REPORTING[vendor].has(name) && args.trim() === '';
}

const VENDOR_PREFIXES = new Map(VENDORS.map(vendor => [VENDOR_INFO[vendor].command, vendor]));

export function vendorPrefixed(name: string): { vendor: Vendor; name: string } | null {
  const colon = name.indexOf(':');
  if (colon <= 0) return null;
  const vendor = VENDOR_PREFIXES.get(name.slice(0, colon).toLocaleLowerCase());
  return vendor && colon < name.length - 1 ? { vendor, name: name.slice(colon + 1) } : null;
}

export function nativeCommandFrom(command: AvailableCommand): NativeCommand | null {
  const skill = command.name.startsWith('$');
  const name = skill ? command.name.slice(1) : command.name;
  if (!name || name.startsWith('_') || HIDDEN.has(name)) return null;
  const hint = command.input?.hint;
  return {
    name,
    description: command.description,
    ...(hint ? { argumentHint: hint } : {}),
    invocation: skill ? command.name : `/${name}`,
  };
}

const KEPT_LISTS = 24;
const FILE_VERSION = 1;

interface StoredLists {
  version: typeof FILE_VERSION;
  lists: { vendor: Vendor; directory: string; commands: NativeCommand[] }[];
}

function isWellFormedCommand(value: unknown): value is NativeCommand {
  if (typeof value !== 'object' || value === null) return false;
  const command = value as Record<string, unknown>;
  return typeof command.name === 'string' && typeof command.description === 'string'
    && typeof command.invocation === 'string'
    && (command.argumentHint === undefined || typeof command.argumentHint === 'string');
}

const listsFile = cachedJsonFile<StoredLists>('native-commands.json', stored => {
  const read = stored as Partial<StoredLists> | null;
  const lists = read?.version === FILE_VERSION && Array.isArray(read.lists) ? read.lists : [];
  return {
    version: FILE_VERSION,
    lists: lists.filter(list => VENDORS.includes(list.vendor)
      && typeof list.directory === 'string'
      && Array.isArray(list.commands) && list.commands.every(isWellFormedCommand)),
  };
});

export function rememberNativeCommands(vendor: Vendor, directory: string, commands: readonly NativeCommand[]): void {
  const resolved = path.resolve(directory);
  listsFile.update(current => {
    const lists = current.lists.filter(list => !(list.vendor === vendor && list.directory === resolved));
    lists.unshift({ vendor, directory: resolved, commands: [...commands] });
    return { version: FILE_VERSION, lists: lists.slice(0, KEPT_LISTS) };
  });
}

export function nativeCommands(vendor: Vendor, directory: string): NativeCommand[] {
  const resolved = path.resolve(directory);
  const list = listsFile.read().lists.find(candidate => candidate.vendor === vendor && candidate.directory === resolved);
  return (list?.commands ?? []).filter(command => !HIDDEN.has(command.name)).map(command => ({ ...command, vendor }));
}

export function nativePrompt(text: string, vendor: Vendor, directory: string): string {
  const match = /^\/(\S+)/.exec(text);
  if (!match) return text;
  const prefixed = vendorPrefixed(match[1]);
  const name = prefixed?.vendor === vendor ? prefixed.name : match[1];
  const command = nativeCommands(vendor, directory).find(candidate => candidate.name === name);
  return command ? command.invocation + text.slice(match[0].length) : text;
}
