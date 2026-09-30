import { rewindCommand, rewindMenuItems } from './behavior';
import type { CommandSpec } from '../types';

export const rewindCommandSpec: CommandSpec = {
  name: 'rewind',
  args: '[n] [all|files|chat]',
  description: 'preview agent file changes and fork before the last turn or an earlier one',
  standalone: true,
  waitsFor: 'session',
  run: (args, context) => rewindCommand(args, context.session, context),
  menu: rewindMenuItems,
};
