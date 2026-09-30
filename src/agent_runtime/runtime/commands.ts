import path from 'path';
import type { AvailableCommand } from '@agentclientprotocol/sdk';
import { dataDirectory } from '../../dataDirectory';
import { cachedJsonFile } from '../../persistence/atomicJson';
import { VENDOR_INFO, VENDORS, type Vendor } from '../providers/catalog';

// Slash commands are the vendors' own. Each runtime reports what its harness
// offers in `available_commands_update` — Claude Code's built-ins, the user's
// and the project's skills and commands, the enabled plugins'; Codex's
// built-ins and its skills — and the `/` menu lists that after Sirus's own
// commands, tagged with the vendor. A command the user picks goes to the
// participant as prompt text, the way the vendor's own terminal would send
// it; one Sirus has a command of the same name for is reached with the
// vendor's prefix, `/claude:agents` or `/codex:status`.
//
// A command that only reports (`/context`, `/mcp`) needs no model, and run in
// the conversation it would become a turn, a checkpoint and part of the
// record every later prompt carries. Those run on a throwaway fork of the
// participant's runtime instead (`SessionAgent.runAside`), and what they
// print is shown and kept nowhere.
//
// A runtime reports its list only once its session is open, so the last list
// seen for a vendor in a directory is kept, on disk too: the menu has
// something to offer before the first turn of the day.

export interface NativeCommand {
  // What the user types after the slash.
  name: string;
  description: string;
  // What the command takes after its name, when the vendor says.
  argumentHint?: string;
  // What the participant is sent in place of `/name`: the command itself, or
  // for a Codex skill its `$name` mention.
  invocation: string;
  // Whose command it is. Filled in as a list is read; never stored.
  vendor?: Vendor;
}

// Listed by a vendor, but not for the user of this client: Claude's
// internal session commands, and the ones that would change behind Sirus's
// back what Sirus keeps: `/effort` the level behind `/thinking`, `/model` the
// participant's model, `/login` and `/logout` its credentials.
const HIDDEN = new Set([
  'effort', 'heapdump', 'workflow-launch-exec', 'design-consent', 'design-revoke', 'model', 'login', 'logout',
]);

// The vendors' commands that only report and need no model, run aside when
// they take no arguments. `/mcp reconnect`, `/config key=value` and the like
// act on the session, so with arguments these go to it as a turn.
const REPORTING: Record<Vendor, ReadonlySet<string>> = {
  claude: new Set(['context', 'mcp', 'status', 'usage', 'cost', 'config', 'skill-doctor', 'list-agents', 'doctor', 'release-notes', 'stats']),
  gpt: new Set(['status', 'mcp', 'skills']),
};

export function isReportingCommand(vendor: Vendor, name: string, args: string): boolean {
  return REPORTING[vendor].has(name) && args.trim() === '';
}

const VENDOR_PREFIXES = new Map(VENDORS.map(vendor => [VENDOR_INFO[vendor].command, vendor]));

// `/claude:agents` → the vendor and the command's own name; null for a name
// with no vendor prefix. Claude's plugin commands carry colons of their own
// (`vercel:deploy`), so only a vendor's command word counts as a prefix.
export function vendorPrefixed(name: string): { vendor: Vendor; name: string } | null {
  const colon = name.indexOf(':');
  if (colon <= 0) return null;
  const vendor = VENDOR_PREFIXES.get(name.slice(0, colon).toLocaleLowerCase());
  return vendor && colon < name.length - 1 ? { vendor, name: name.slice(colon + 1) } : null;
}

// A vendor's command as the menu offers it; null for one the user cannot
// usefully run here. Codex lists its skills as `$name`, which is also how a
// prompt mentions one.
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

// How many directories' lists are kept, most recently reported first.
const KEPT_LISTS = 24;
const FILE_VERSION = 1;

interface StoredLists {
  version: typeof FILE_VERSION;
  // By vendor and directory, most recent first.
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

// Keeps what a runtime in the directory just reported.
export function rememberNativeCommands(vendor: Vendor, directory: string, commands: readonly NativeCommand[]): void {
  const resolved = path.resolve(directory);
  listsFile.update(current => {
    const lists = current.lists.filter(list => !(list.vendor === vendor && list.directory === resolved));
    lists.unshift({ vendor, directory: resolved, commands: [...commands] });
    return { version: FILE_VERSION, lists: lists.slice(0, KEPT_LISTS) };
  });
}

// The commands a participant of the vendor, running in the directory, last
// said it offers; empty before any runtime there has reported.
export function nativeCommands(vendor: Vendor, directory: string): NativeCommand[] {
  const resolved = path.resolve(directory);
  const list = listsFile.read().lists.find(candidate => candidate.vendor === vendor && candidate.directory === resolved);
  return (list?.commands ?? []).filter(command => !HIDDEN.has(command.name)).map(command => ({ ...command, vendor }));
}


// What a participant is sent for a prompt that opens with a `/command`: for
// one of the vendor's, the vendor's own words (a Codex skill reads `$name`,
// and a vendor prefix is dropped), and any other prompt as it is.
export function nativePrompt(text: string, vendor: Vendor, directory: string): string {
  const match = /^\/(\S+)/.exec(text);
  if (!match) return text;
  const prefixed = vendorPrefixed(match[1]);
  const name = prefixed?.vendor === vendor ? prefixed.name : match[1];
  const command = nativeCommands(vendor, directory).find(candidate => candidate.name === name);
  return command ? command.invocation + text.slice(match[0].length) : text;
}
