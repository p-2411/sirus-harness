import { boundRuntimes } from '../runtime/runtime';
import { VENDOR_INFO, VENDORS, modelIds, modelsOf, resolveModel, vendorOf, type Vendor } from './catalog';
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

// Whether the user is signed in to the vendor: whether it has a credential,
// which every model of the vendor needs to run.
export function isSignedIn(vendor: Vendor): boolean {
  return providers[vendor].sources.list().length > 0;
}

export function signedInVendors(): Vendor[] {
  return VENDORS.filter(isSignedIn);
}

// What to tell the user of a model of a vendor they are not signed in to,
// whether they chose it just now or an agent already on it takes its turn.
export function notSignedInMessage(vendor: Vendor): string {
  const { displayName, command } = VENDOR_INFO[vendor];
  return `${displayName} is not signed in. Use /login ${command} to sign in, or add an API key.`;
}

// The model Sirus knows for an id, in the spelling it is served under: one
// the catalog resolves, or one the test suite bound a scripted runtime to.
// Undefined when nothing lists or profiles it. Signing out does not make a
// model unknown: an agent already on it keeps it, and is told at its turn to
// sign in rather than that the model has gone.
export function servedModel(model: string): string | undefined {
  return model in boundRuntimes ? model : resolveModel(model);
}

export function servesModel(model: string): boolean {
  return servedModel(model) !== undefined;
}

// The ids a model name written in prose can mean, signed in or not, so that
// `@reviewer gpt-6-sol` reads as a model and is refused for the sign-in it
// needs rather than taken for no model at all.
export function servableModelIds(): string[] {
  return [...modelIds(), ...Object.keys(boundRuntimes)];
}

// The vendor's listed models the user can run now: none while they are not
// signed in to it.
export function runnableModelsOf(vendor: Vendor): string[] {
  return isSignedIn(vendor) ? modelsOf(vendor) : [];
}

// The one rule for which models can be chosen to run: the vendor's listed
// ids, of vendors the user is signed in to. The /model menu, a typed name and
// SpawnAgent's list of models all offer these.
export function runnableModelIds(): string[] {
  return VENDORS.flatMap(runnableModelsOf);
}

// Refuses a model chosen to run that this process cannot run now: one nothing
// knows, naming those it can, or one of a vendor the user is not signed in
// to. What it returns is the spelling to hold, so a model taken from outside
// enters under the one the vendor lists.
export function requireRunnableModel(model: string): string {
  const served = servedModel(model);
  if (served === undefined) {
    throw new Error(`Unknown model "${model}". Try: ${[...runnableModelIds(), ...Object.keys(boundRuntimes)].join(', ')}`);
  }
  const vendor = served in boundRuntimes ? undefined : vendorOf(served);
  if (vendor && !isSignedIn(vendor)) throw new Error(notSignedInMessage(vendor));
  return served;
}
