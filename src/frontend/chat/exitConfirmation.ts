import { useMemo, useRef } from 'react';
import type { Key } from 'ink';
import { isMouseInput } from '../interaction/mouse';
import { isFocusInput } from '../terminal/window-focus';
import { isKeyboardProtocolReport } from './editor';

// What the terminal sends the app that no one typed: a keyboard-protocol
// report, the release of a key, the mouse and the window gaining or losing
// focus. Every place that reads keys as typing skips them first.
export function isTerminalReport(input: string, key: Key): boolean {
  return isKeyboardProtocolReport(input) || key.eventType === 'release' || isMouseInput(input) || isFocusInput(input);
}

// A second Ctrl+C this soon after the first quits.
const EXIT_CONFIRM_MS = 1000;

// The count behind "ctrl+c again to exit", shared by every input that quits on
// it: `armed` on the first press, `confirms` on the next, `disarmed` by
// anything else typed in between.
export function useExitConfirmation() {
  const lastPress = useRef(0);
  return useMemo(() => ({
    confirms: () => Date.now() - lastPress.current < EXIT_CONFIRM_MS,
    arm: () => { lastPress.current = Date.now(); },
    disarm: () => { lastPress.current = 0; },
  }), []);
}
