import { dataDirectory } from '../../dataDirectory';
import { isAbortError } from '../../abort';
import { allProviders, rememberListingFailure } from './index';
import { modelsAskedAt, modelsListedAt, modelsOf, rememberAskingForModels, rememberListedModels, VENDOR_INFO, type Vendor } from './catalog';
import { sourceEnvironment } from './profiles';
import { maskKeys } from './sources';
import { turnFailure } from '../runtime/errors';
import { createRuntime, runsVendor } from '../runtime/runtime';
import { DEFAULT_PARTICIPANT } from '../types';

const retry = new Map<string, { failures: number; after: number }>();
const inFlight = new Set<string>();
const MAX_RETRY_DELAY_MS = 60_000;

const LIST_REFRESH_MS = 24 * 60 * 60 * 1000;

function listIsCurrent(vendor: Vendor): boolean {
  const at = Math.max(modelsListedAt(vendor) ?? 0, modelsAskedAt(vendor) ?? 0);
  return modelsOf(vendor).length > 0 && Date.now() - at < LIST_REFRESH_MS;
}

export async function discoverModels(directory: string): Promise<boolean> {
  const results = await Promise.all(allProviders().map(async provider => {
    const vendor = provider.vendor.id;
    if (listIsCurrent(vendor) || runsVendor(vendor)) return false;
    const sources = provider.sources.list();
    const refreshing = modelsOf(vendor).length > 0;
    if (refreshing && sources.length > 0) rememberAskingForModels(vendor);
    for (const source of sources) {
      const key = JSON.stringify([dataDirectory(), vendor, source]);
      if (inFlight.has(key) || (!refreshing && (retry.get(key)?.after ?? 0) > Date.now())) continue;
      inFlight.add(key);
      let discovered = false;
      let failure = `${VENDOR_INFO[vendor].displayName} answered without listing any models.`;
      let runtime;
      const signal = AbortSignal.timeout(15_000);
      try {
        try {
          runtime = await createRuntime({
            vendor, model: '', thinkingLevel: 'low', directory,
            signal,
            systemPrompt: '', env: sourceEnvironment(vendor, source),
            mcpServer: null, bare: true, discoverModelsOnly: true,
            permissionMode: 'ask',
            onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
            onUpdate: update => {
              if (update.type === 'models' && update.models.length > 0) {
                rememberListedModels(vendor, update.models);
                discovered = true;
              }
            },
          });
        } catch (error) {
          if (isAbortError(error) && !signal.aborted) return false;
          failure = maskKeys(turnFailure(error, vendor, DEFAULT_PARTICIPANT).message, [source]);
        } finally {
          runtime?.dispose();
        }
        if (discovered) {
          retry.delete(key);
          rememberListingFailure(vendor, null);
          return true;
        }
        rememberListingFailure(vendor, failure);
        if (!refreshing) {
          const failures = (retry.get(key)?.failures ?? 0) + 1;
          retry.set(key, { failures, after: Date.now() + Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** Math.min(failures - 1, 6)) });
        }
      } finally {
        inFlight.delete(key);
      }
    }
    return false;
  }));
  return results.some(Boolean);
}
