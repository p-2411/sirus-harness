import { dataDirectory } from '../../dataDirectory';
import type { VendorInfo } from './catalog';
import { login as runLogin, subscriptionDetail as readSubscriptionDetail, type Notify } from './login';
import { createSourceStore, notifyProviderChange, type Source, type SourceStore } from './sources';

export interface Provider {
  readonly vendor: VendorInfo;
  readonly sources: SourceStore;
  activeSource(runtimeId?: string): Source | null;
  markActive(runtimeId: string, source: Source): void;
  clearActive(runtimeId: string): void;
  login(notify: Notify, signal?: AbortSignal): Promise<string>;
  subscriptionDetail(profile: string, signal?: AbortSignal): Promise<string>;
}

export function createProvider(options: { vendor: VendorInfo }): Provider {
  const { vendor } = options;
  const sources = createSourceStore(vendor);
  const active = new Map<string, { directory: string; sourceId: string }>();
  let lastRuntime: string | null = null;

  sources.onChange(() => {
    active.clear();
    lastRuntime = null;
  });

  const activeSource = (runtimeId?: string): Source | null => {
    const available = sources.list();
    const id = runtimeId ?? lastRuntime;
    const entry = id ? active.get(id) : undefined;
    const latest = entry && entry.directory === dataDirectory()
      ? available.find(source => source.id === entry.sourceId) : undefined;
    return latest ?? available[0] ?? null;
  };

  return {
    vendor,
    sources,
    activeSource,
    markActive: (runtimeId, source) => {
      const directory = dataDirectory();
      const previous = active.get(runtimeId);
      const changed = lastRuntime !== runtimeId
        || previous?.directory !== directory || previous.sourceId !== source.id;
      active.set(runtimeId, { directory, sourceId: source.id });
      lastRuntime = runtimeId;
      if (changed) notifyProviderChange();
    },
    clearActive: runtimeId => {
      if (!active.delete(runtimeId)) return;
      if (lastRuntime === runtimeId) lastRuntime = null;
      notifyProviderChange();
    },
    login: (notify, signal) => runLogin(vendor.id, sources, notify, signal),
    subscriptionDetail: (profile, signal) => readSubscriptionDetail(vendor.id, profile, signal),
  };
}
