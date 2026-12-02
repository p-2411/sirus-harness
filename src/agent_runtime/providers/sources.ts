import { randomUUID } from 'crypto';
import { openSettings, type StoredProviderSource, type StoredProviderSources } from '../../persistence/settings';
import { clearSubscriptionLimitCache } from '../../persistence/subscriptionLimits';
import { PROFILE_NAME_PATTERN } from '../types';
import { vendorOf, type VendorInfo } from './catalog';

export interface ApiSource { id: string; kind: 'api'; key: string; fromEnv?: true }
export interface SubscriptionSource { id: string; kind: 'subscription'; profile: string; label?: string }
export type Source = ApiSource | SubscriptionSource;

export interface SourceStore {
  list: () => Source[];
  addApiKey: (key: string) => ApiSource;
  addSubscription: (profile: string, label?: string) => SubscriptionSource;
  remove: (id: string) => boolean;
  promote: (id: string) => void;
  onChange: (listener: () => void) => () => void;
}

export function maskApiKey(key: string): string {
  const tail = key.length > 8 ? key.slice(-4) : '';
  const prefix = /^(sk-[a-z]+-|sk-)/i.exec(key)?.[1] ?? '';
  return `${key.length > 8 ? prefix : ''}…${tail}`;
}

export function maskKeys(text: string, sources: readonly (Source | null)[]): string {
  return sources.reduce((masked, source) => source?.kind === 'api'
    ? masked.replaceAll(source.key, maskApiKey(source.key))
    : masked, text);
}

const listeners = new Set<() => void>();

export function onProviderChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyProviderChange(): void {
  for (const listener of listeners) listener();
}

function toSource(stored: StoredProviderSource): Source {
  return stored.type === 'api'
    ? { id: stored.id, kind: 'api', key: stored.key }
    : { id: stored.id, kind: 'subscription', profile: stored.profile, ...(stored.label ? { label: stored.label } : {}) };
}

function toStored(source: Source): StoredProviderSource {
  return source.kind === 'api'
    ? { id: source.id, type: 'api', key: source.key }
    : { id: source.id, type: 'subscription', profile: source.profile, ...(source.label ? { label: source.label } : {}) };
}

export function createSourceStore(vendor: VendorInfo): SourceStore {
  const own = new Set<() => void>();

  const stored = (): Source[] => {
    const settings = openSettings();
    const saved = settings.get('providerSources')[vendor.id];
    if (saved) return saved.map(toSource);
    const legacy: Source[] = [];
    if (settings.get('subscriptions')[vendor.id]) legacy.push({ id: 'default', kind: 'subscription', profile: 'default' });
    const key = settings.get('apiKeys')[vendor.id];
    if (key) legacy.push({ id: 'legacy-api', kind: 'api', key });
    return legacy;
  };

  const withEnvironmentKey = (sources: readonly Source[]): Source[] => {
    const key = process.env[vendor.apiKeyEnv]?.trim();
    return key && !sources.some(source => source.kind === 'api' && source.key === key)
      ? [...sources, { id: 'env', kind: 'api', key, fromEnv: true }]
      : [...sources];
  };

  const list = (): Source[] => withEnvironmentKey(stored());

  const persist = (next: readonly Source[]): void => {
    const settings = openSettings();
    const providerSources: StoredProviderSources = {
      ...settings.get('providerSources'),
      [vendor.id]: next.map(toStored),
    };
    const apiKeys = settings.get('apiKeys');
    for (const migrated of Object.keys(providerSources) as (keyof StoredProviderSources)[]) {
      if (providerSources[migrated]) delete apiKeys[migrated];
    }
    const saved = settings.get('sirusModel');
    const forget = withEnvironmentKey(next).length === 0 && saved !== null && vendorOf(saved) === vendor.id;
    if (!settings.set({ providerSources, apiKeys, ...(forget ? { sirusModel: null } : {}) })) {
      throw new Error('Could not save provider sources');
    }
    for (const listener of own) listener();
    notifyProviderChange();
  };

  return {
    list,
    onChange: listener => {
      own.add(listener);
      return () => { own.delete(listener); };
    },
    addApiKey: key => {
      const trimmed = key.trim();
      if (!trimmed) throw new Error('The API key is empty.');
      const current = stored();
      const existing = current.find(source => source.kind === 'api' && source.key === trimmed);
      const source = (existing ?? { id: randomUUID(), kind: 'api', key: trimmed }) as ApiSource;
      persist([source, ...current.filter(item => item !== existing)]);
      return source;
    },
    addSubscription: (profile, label) => {
      if (!PROFILE_NAME_PATTERN.test(profile)) throw new Error('Invalid subscription profile');
      const current = stored();
      const existing = current.find(source => source.kind === 'subscription' && source.profile === profile);
      const source: SubscriptionSource = {
        id: existing?.id ?? profile, kind: 'subscription', profile, ...(label ? { label } : {}),
      };
      persist([source, ...current.filter(item => item !== existing)]);
      clearSubscriptionLimitCache(vendor.id, profile);
      return source;
    },
    remove: id => {
      const current = stored();
      const removed = current.find(source => source.id === id);
      if (!removed) return false;
      persist(current.filter(source => source.id !== id));
      if (removed.kind === 'subscription') clearSubscriptionLimitCache(vendor.id, removed.profile);
      return true;
    },
    promote: id => {
      const current = stored();
      const target = current.find(source => source.id === id);
      if (!target) return;
      persist([target, ...current.filter(source => source !== target)]);
    },
  };
}
