import { useMemo, useRef } from 'react';

const EXIT_CONFIRM_MS = 1000;

export function useExitConfirmation() {
  const lastPress = useRef(0);
  return useMemo(() => ({
    confirms: () => Date.now() - lastPress.current < EXIT_CONFIRM_MS,
    arm: () => { lastPress.current = Date.now(); },
    disarm: () => { lastPress.current = 0; },
  }), []);
}
