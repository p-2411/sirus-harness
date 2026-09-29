import { useMemo, useRef } from 'react';

// A second Ctrl+C this soon after the first quits.
const EXIT_CONFIRM_MS = 1000;

// The count behind "ctrl+c again to exit", shared by every input that quits on
// it: `arm` on the first press, `confirms` on the next, `disarm` on anything
// else typed in between.
export function useExitConfirmation() {
  const lastPress = useRef(0);
  return useMemo(() => ({
    confirms: () => Date.now() - lastPress.current < EXIT_CONFIRM_MS,
    arm: () => { lastPress.current = Date.now(); },
    disarm: () => { lastPress.current = 0; },
  }), []);
}
