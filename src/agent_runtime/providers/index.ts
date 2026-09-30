import { dataDirectory } from '../../dataDirectory';
import { openSettings } from '../../persistence/settings';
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

// What to tell the user when no vendor is signed in, so that there is no model
// to choose or to start a session on.
export const NO_VENDOR_SIGNED_IN = 'No vendor is signed in yet. Use /login to sign in to Claude or Codex, or add an API key.';

// Why the vendor's model list could not be had the last time this process
// asked for it (`discovery.ts`), in words for the user; kept per data
// directory, as discovery's own retries are. A list that arrives makes it moot.
const listingFailures = new Map<string, string>();

function listingKey(vendor: Vendor): string {
  return JSON.stringify([dataDirectory(), vendor]);
}

export function rememberListingFailure(vendor: Vendor, reason: string | null): void {
  if (reason === null) listingFailures.delete(listingKey(vendor));
  else listingFailures.set(listingKey(vendor), reason);
}

// What to tell the user of a session that has no model to run: no vendor is
// signed in, or those that are have not listed their models yet, and why
// not where asking for a list has failed.
export function noModelMessage(): string {
  const vendors = signedInVendors();
  if (vendors.length === 0) return NO_VENDOR_SIGNED_IN;
  const waiting = vendors.filter(vendor => !listingFailures.has(listingKey(vendor)));
  const names = waiting.map(vendor => VENDOR_INFO[vendor].displayName).join(' and ');
  return [
    ...waiting.length > 0 ? [`${names} ${waiting.length === 1 ? 'has' : 'have'} not listed ${waiting.length === 1 ? 'its' : 'their'} models yet.`] : [],
    ...vendors.filter(vendor => !waiting.includes(vendor)).map(vendor =>
      `${VENDOR_INFO[vendor].displayName} could not list its models. ${listingFailures.get(listingKey(vendor))!.replace(/[.\s]*$/, '.')}`),
    'Try again in a moment.',
  ].join(' ');
}

// What to tell the user of a prompt for an agent that cannot run for want of
// a sign-in: it has no model, or its model's vendor is not signed in.
// Undefined for any other model, a scripted one or one nothing lists
// included: whether that runs is for its turn to find out, since a vendor
// may yet list it.
export function signInRefusal(model: string): string | undefined {
  if (!model) return noModelMessage();
  const served = servedModel(model);
  const vendor = served === undefined || served in boundRuntimes ? undefined : vendorOf(served);
  return vendor && !isSignedIn(vendor) ? notSignedInMessage(vendor) : undefined;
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

// Whether a model nothing lists or profiles has gone, rather than not been
// listed yet: some vendor has listed its models, and every vendor the user is
// signed in to has, and none has it. Until a signed-in vendor has said what it
// offers, a model no list names may be one of its own.
export function isGoneModel(model: string): boolean {
  return servedModel(model) === undefined && modelIds().length > 0
    && signedInVendors().every(vendor => modelsOf(vendor).length > 0);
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
  const checked = checkRunnable(model);
  if ('refusal' in checked) throw new Error(checked.refusal);
  return checked.model;
}

// The same, as the spelling to hold, or undefined where that refuses.
export function runnableModel(model: string): string | undefined {
  const checked = checkRunnable(model);
  return 'model' in checked ? checked.model : undefined;
}

function checkRunnable(model: string): { model: string } | { refusal: string } {
  const served = servedModel(model);
  if (served === undefined) {
    return { refusal: `Unknown model "${model}". Try: ${[...runnableModelIds(), ...Object.keys(boundRuntimes)].join(', ')}` };
  }
  const vendor = served in boundRuntimes ? undefined : vendorOf(served);
  if (vendor && !isSignedIn(vendor)) return { refusal: notSignedInMessage(vendor) };
  return { model: served };
}

// The model a new session starts on: the saved default while the user can
// run it, else the first model a vendor they are signed in to lists, in the
// vendors' order and each vendor's own, which puts the model it recommends
// first. There is no model Sirus falls back on by itself, so with no vendor
// signed in there is none (the empty string), and the session asks for a
// sign-in when prompted.
export function startingModelOf(saved: string | null = openSettings().get('sirusModel')): string {
  return (saved === null ? undefined : runnableModel(saved)) ?? runnableModelIds()[0] ?? '';
}
