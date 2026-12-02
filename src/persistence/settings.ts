import { existsSync } from 'fs';
import path from 'path';
import { z } from 'zod';
import { PERMISSION_MODES, THINKING_LEVELS, type PermissionMode, type ThinkingLevel } from '../agent_runtime/types';
import { dataDirectory } from '../dataDirectory';
import { PROFILE_NAME_PATTERN } from '../agent_runtime/types';
import { readJsonFile, setAside, writeJson } from './atomicJson';

const providerSourceSchema = z.discriminatedUnion('type', [
  z.object({ id: z.string().min(1), type: z.literal('api'), key: z.string().min(1) }),
  z.object({ id: z.string().min(1), type: z.literal('subscription'), profile: z.string().regex(PROFILE_NAME_PATTERN), label: z.string().optional() }),
]);
export type StoredProviderSource = z.infer<typeof providerSourceSchema>;
export type StoredProviderSources = Partial<Record<'claude' | 'gpt', StoredProviderSource[]>>;

export const NOTIFICATION_PREFERENCES = ['off', 'background', 'always'] as const;

export type NotificationPreference = typeof NOTIFICATION_PREFERENCES[number];

export interface SubscriptionPreferences {
  claude: boolean;
  gpt: boolean;
}

export const APNS_ENVIRONMENTS = ['sandbox', 'production'] as const;

export interface RemoteSettings {
  apns?: { keyPath: string; keyId: string; teamId: string; bundleId: string };
  devices?: { token: string; environment: typeof APNS_ENVIRONMENTS[number]; firstSeen: number }[];
  firstConnection?: number;
}

export interface StoredApiKeys {
  claude?: string;
  gpt?: string;
}

const settingsFileSchema = z.object({
  version: z.literal(1),
  subscriptions: z.object({
    claude: z.boolean(),
    gpt: z.boolean(),
  }).passthrough(),
  providerSources: z.object({
    claude: z.array(providerSourceSchema).optional(),
    gpt: z.array(providerSourceSchema).optional(),
  }).passthrough().optional(),
  memory: z.object({
    enabled: z.boolean(),
  }).optional(),
  apiKeys: z.object({
    claude: z.string().min(1).optional(),
    gpt: z.string().min(1).optional(),
  }).passthrough().optional(),
  sirusModel: z.string().min(1).optional(),
  notifications: z.enum(NOTIFICATION_PREFERENCES).optional(),
  permissionMode: z.enum(PERMISSION_MODES).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  remote: z.object({
    apns: z.object({ keyPath: z.string(), keyId: z.string(), teamId: z.string(), bundleId: z.string() }).optional(),
    devices: z.array(z.object({ token: z.string(), environment: z.enum(APNS_ENVIRONMENTS), firstSeen: z.number() })).optional(),
    firstConnection: z.number().optional(),
  }).passthrough().optional(),
}).passthrough();

type SettingsFile = Partial<z.infer<typeof settingsFileSchema>>;

type SectionName = keyof typeof settingsFileSchema.shape;

export interface SettingsShape {
  subscriptions: SubscriptionPreferences;
  providerSources: StoredProviderSources;
  memoryEnabled: boolean;
  apiKeys: StoredApiKeys;
  sirusModel: string | null;
  notifications: NotificationPreference;
  permissionMode: PermissionMode | null;
  thinkingLevel: ThinkingLevel | null;
  remote: RemoteSettings;
}

const DEFAULTS: SettingsShape = {
  subscriptions: { claude: false, gpt: false },
  providerSources: {},
  memoryEnabled: true,
  apiKeys: {},
  sirusModel: null,
  notifications: 'background',
  permissionMode: null,
  thinkingLevel: null,
  remote: {},
};

interface Codec<K extends keyof SettingsShape> {
  section: SectionName;
  read: (file: SettingsFile) => SettingsShape[K] | undefined;
  write: (file: Record<string, unknown>, value: SettingsShape[K]) => void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CODECS: { [K in keyof SettingsShape]: Codec<K> } = {
  subscriptions: {
    section: 'subscriptions',
    read: file => file.subscriptions,
    write: (file, value) => { file.subscriptions = value; },
  },
  providerSources: {
    section: 'providerSources',
    read: file => file.providerSources,
    write: (file, value) => { file.providerSources = value; },
  },
  memoryEnabled: {
    section: 'memory',
    read: file => file.memory?.enabled,
    write: (file, value) => { file.memory = { enabled: value }; },
  },
  apiKeys: {
    section: 'apiKeys',
    read: file => file.apiKeys,
    write: (file, value) => { file.apiKeys = value; },
  },
  sirusModel: {
    section: 'sirusModel',
    read: file => file.sirusModel,
    write: (file, value) => { if (value === null) delete file.sirusModel; else file.sirusModel = value; },
  },
  notifications: {
    section: 'notifications',
    read: file => file.notifications,
    write: (file, value) => { file.notifications = value; },
  },
  permissionMode: {
    section: 'permissionMode',
    read: file => file.permissionMode,
    write: (file, value) => { if (value === null) delete file.permissionMode; else file.permissionMode = value; },
  },
  thinkingLevel: {
    section: 'thinkingLevel',
    read: file => file.thinkingLevel,
    write: (file, value) => { if (value === null) delete file.thinkingLevel; else file.thinkingLevel = value; },
  },
  remote: {
    section: 'remote',
    read: file => file.remote,
    write: (file, value) => { if (Object.keys(value).length) file.remote = value; else delete file.remote; },
  },
};

const SETTING_KEYS = Object.keys(DEFAULTS) as (keyof SettingsShape)[];

export interface Settings {
  get<K extends keyof SettingsShape>(key: K): SettingsShape[K];
  set(changes: Partial<SettingsShape>): boolean;
}

function settingsPath(directory: string): string {
  return path.join(directory, 'settings.json');
}

interface StoredSettings {
  raw: Record<string, unknown>;
  sections: SettingsFile;
  unreadable: boolean;
  unread: boolean;
}

function readSettingsFile(directory: string): StoredSettings {
  const filePath = settingsPath(directory);
  const read = readJsonFile(filePath);
  if (!read.ok && read.why === 'unreadable') return { raw: {}, sections: {}, unreadable: false, unread: true };
  const raw = read.ok ? read.value : null;
  if (!isObject(raw) || raw.version !== 1) {
    return { raw: {}, sections: {}, unreadable: existsSync(filePath), unread: false };
  }
  const sections: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(settingsFileSchema.shape)) {
    if (!(name in raw)) continue;
    const parsed = schema.safeParse(raw[name]);
    if (parsed.success) sections[name] = parsed.data;
  }
  return { raw, sections: sections as SettingsFile, unreadable: false, unread: false };
}

function valueOf<K extends keyof SettingsShape>(file: SettingsFile, key: K): SettingsShape[K] {
  const stored = CODECS[key].read(file);
  return stored === undefined ? structuredClone(DEFAULTS[key]) : stored;
}

function carryOver<K extends keyof SettingsShape>(
  file: Record<string, unknown>,
  current: SettingsFile,
  changes: Partial<SettingsShape>,
  key: K,
): void {
  CODECS[key].write(file, key in changes ? changes[key] as SettingsShape[K] : valueOf(current, key));
}

export function openSettings(directory: string = dataDirectory()): Settings {
  return {
    get: key => valueOf(readSettingsFile(directory).sections, key),
    set(changes) {
      const { raw, sections, unreadable, unread } = readSettingsFile(directory);
      if (unread) return false;
      if (unreadable && !setAside(settingsPath(directory))) return false;
      const changed = new Set((Object.keys(changes) as (keyof SettingsShape)[]).map(key => CODECS[key].section));
      const next: Record<string, unknown> = { ...raw, version: 1 };
      for (const key of SETTING_KEYS) {
        const { section } = CODECS[key];
        if (section in raw && !(section in sections) && !changed.has(section)) continue;
        carryOver(next, sections, changes, key);
      }
      return writeJson(settingsPath(directory), next);
    },
  };
}

export function loadSessionDefaults(directory?: string) {
  const settings = openSettings(directory);
  return { permissionMode: settings.get('permissionMode'), thinkingLevel: settings.get('thinkingLevel') };
}
