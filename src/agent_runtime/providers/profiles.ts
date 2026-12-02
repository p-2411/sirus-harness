import crypto from 'crypto';
import path from 'path';
import os from 'os';
import { mkdirSync } from 'fs';
import { dataDirectory } from '../../dataDirectory';
import { PROFILE_NAME_PATTERN } from '../types';
import { VENDOR_INFO, type Vendor } from './catalog';
import type { Source } from './sources';

export function sourceProfileHome(vendor: Vendor, source: Source | null): string {
  const info = VENDOR_INFO[vendor];
  if (source?.kind === 'subscription' && source.profile !== 'default') {
    if (!PROFILE_NAME_PATTERN.test(source.profile)) throw new Error('Invalid subscription profile');
    return path.resolve(dataDirectory(), 'subscriptions', vendor, source.profile);
  }
  if (source?.kind === 'api' && info.apiKeyLogin) {
    return path.resolve(dataDirectory(), 'api', vendor, apiKeyFingerprint(source.key));
  }
  return path.resolve(process.env[info.profileDirEnv] || path.join(os.homedir(), vendor === 'gpt' ? '.codex' : '.claude'));
}

export function subscriptionEnvironment(vendor: Vendor, profile = 'default'): NodeJS.ProcessEnv {
  const env = scrubbedEnvironment(vendor);
  if (profile !== 'default') {
    if (!PROFILE_NAME_PATTERN.test(profile)) throw new Error('Invalid subscription profile');
    useProfileDirectory(env, vendor, 'subscriptions', profile);
  }
  return env;
}

export function sourceEnvironment(vendor: Vendor, source: Source): NodeJS.ProcessEnv {
  if (source.kind === 'subscription') return subscriptionEnvironment(vendor, source.profile);
  const info = VENDOR_INFO[vendor];
  const env = scrubbedEnvironment(vendor);
  env[info.credentialEnv] = source.key;
  if (info.apiKeyLogin) {
    useProfileDirectory(env, vendor, 'api', apiKeyFingerprint(source.key));
  }
  return env;
}

function apiKeyFingerprint(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function scrubbedEnvironment(vendor: Vendor): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of VENDOR_INFO[vendor].scrubEnv) delete env[key];
  return env;
}

function useProfileDirectory(env: NodeJS.ProcessEnv, vendor: Vendor, kind: 'subscriptions' | 'api', name: string): void {
  const directory = path.resolve(dataDirectory(), kind, vendor, name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  env[VENDOR_INFO[vendor].profileDirEnv] = directory;
}
