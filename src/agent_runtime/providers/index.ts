import { dataDirectory } from '../../dataDirectory';
import { openSettings } from '../../persistence/settings';
import { boundRuntimes } from '../runtime/runtime';
import { VENDOR_INFO, VENDORS, modelIds, modelsOf, resolveModel, vendorOf, type Vendor } from './catalog';
import { createProvider, type Provider } from './provider';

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

export function isSignedIn(vendor: Vendor): boolean {
  return providers[vendor].sources.list().length > 0;
}

export function signedInVendors(): Vendor[] {
  return VENDORS.filter(isSignedIn);
}

export function notSignedInMessage(vendor: Vendor): string {
  const { displayName, command } = VENDOR_INFO[vendor];
  return `${displayName} is not signed in. Use /login ${command} to sign in, or add an API key.`;
}

export const NO_VENDOR_SIGNED_IN = 'No vendor is signed in yet. Use /login to sign in to Claude or Codex, or add an API key.';

const listingFailures = new Map<string, string>();

function listingKey(vendor: Vendor): string {
  return JSON.stringify([dataDirectory(), vendor]);
}

export function rememberListingFailure(vendor: Vendor, reason: string | null): void {
  if (reason === null) listingFailures.delete(listingKey(vendor));
  else listingFailures.set(listingKey(vendor), reason);
}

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

export function signInRefusal(model: string): string | undefined {
  if (!model) return noModelMessage();
  const served = servedModel(model);
  const vendor = served === undefined || served in boundRuntimes ? undefined : vendorOf(served);
  return vendor && !isSignedIn(vendor) ? notSignedInMessage(vendor) : undefined;
}

export function servedModel(model: string): string | undefined {
  return model in boundRuntimes ? model : resolveModel(model);
}

export function servesModel(model: string): boolean {
  return servedModel(model) !== undefined;
}

export function isGoneModel(model: string): boolean {
  return servedModel(model) === undefined && modelIds().length > 0
    && signedInVendors().every(vendor => modelsOf(vendor).length > 0);
}

export function servableModelIds(): string[] {
  return [...modelIds(), ...Object.keys(boundRuntimes)];
}

export function runnableModelsOf(vendor: Vendor): string[] {
  return isSignedIn(vendor) ? modelsOf(vendor) : [];
}

export function runnableModelIds(): string[] {
  return VENDORS.flatMap(runnableModelsOf);
}

export function requireRunnableModel(model: string): string {
  const checked = checkRunnable(model);
  if ('refusal' in checked) throw new Error(checked.refusal);
  return checked.model;
}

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

export function startingModelOf(saved: string | null = openSettings().get('sirusModel')): string {
  return (saved === null ? undefined : runnableModel(saved)) ?? runnableModelIds()[0] ?? '';
}
