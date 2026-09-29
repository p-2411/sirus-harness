import { boundRuntimes } from '../runtime/runtime';
import { VENDOR_INFO, VENDORS, modelIds, resolveModel, type Vendor } from './catalog';
import { createProvider, type Provider } from './provider';

// The two providers, and the handful of questions that span them. The
// catalog (`catalog.ts`), the credential list (`sources.ts`) and one
// vendor's composition (`provider.ts`) are imported directly by their
// consumers; only the registry lives here.

const providers: Record<Vendor, Provider> = {
  claude: createProvider({ vendor: VENDOR_INFO.claude }),
  gpt: createProvider({ vendor: VENDOR_INFO.gpt }),
};

export function providerFor(vendor: Vendor): Provider {
  return providers[vendor];
}

export function allProviders(): Provider[] {
  return VENDORS.map(vendor => providers[vendor]);
}

// The model this process runs for an id, in the spelling it is served under:
// one the catalog resolves, or one the test suite bound a scripted runtime
// to. Undefined when it cannot run it.
export function servedModel(model: string): string | undefined {
  return model in boundRuntimes ? model : resolveModel(model);
}

export function servesModel(model: string): boolean {
  return servedModel(model) !== undefined;
}

export function servableModelIds(): string[] {
  return [...modelIds(), ...Object.keys(boundRuntimes)];
}

// Refuses a model this process cannot run, naming the ones it can. What it
// returns is the spelling to hold, so a model taken from outside enters
// under the one the vendor lists.
export function requireKnownModel(model: string): string {
  const served = servedModel(model);
  if (served === undefined) {
    throw new Error(`Unknown model "${model}". Try: ${servableModelIds().join(', ')}`);
  }
  return served;
}
