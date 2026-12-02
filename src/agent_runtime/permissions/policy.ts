import { PERMISSION_MODES, type PermissionMode } from '../types';
import type { Requester } from './approvals';

export const PERMISSION_MODE_NAMES: Record<PermissionMode, string> = {
  ask: 'ask for approval',
  auto: 'auto approve',
  bypass: 'bypass permissions',
};

export const ASK_MODE_DESCRIPTION = 'Claude asks before writes. Codex asks before leaving the workspace; edits inside it are not asked.';

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'auto';

export function parsePermissionMode(value: unknown): PermissionMode | null {
  return PERMISSION_MODES.includes(value as PermissionMode) ? value as PermissionMode : null;
}

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  return PERMISSION_MODES[(PERMISSION_MODES.indexOf(mode) + 1) % PERMISSION_MODES.length];
}

export interface PermissionContext {
  sessionId: string;
  requester: Requester;
}
