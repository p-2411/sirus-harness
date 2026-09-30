import { updateSirus } from '../../updater';
import { SIRUS_VERSION } from '../../version';
import type { Feedback } from '../feedback';
import type { Notify } from '../../agent_runtime/providers/login';
import type { CommandSpec } from '../types';

async function updateCommand(notify: Notify, signal?: AbortSignal): Promise<Feedback> {
  const { updated, state } = await updateSirus(notify, signal);
  if (updated) return { kind: 'success', text: `Updated ${state.running} → ${state.latest}. Restart to use it.` };
  return state.kind === 'restart'
    ? { kind: 'info', text: `Sirus ${state.installed} is already installed. Restart to use it.` }
    : { kind: 'info', text: `Up to date (${state.running}).` };
}

export const updateCommandSpec: CommandSpec = {
  name: 'update',
  description: 'install the latest release',
  run: (_args, context) => updateCommand(context.notify, context.signal),
};

export const versionCommandSpec: CommandSpec = {
  name: 'version',
  description: 'show the installed version',
  run: () => ({ kind: 'info', text: `sirus ${SIRUS_VERSION}`, showIcon: false }),
};
