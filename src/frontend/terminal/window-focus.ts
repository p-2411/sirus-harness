// DECSET 1004 focus reporting sends CSI I/O; Ink strips the leading ESC.

export const ENABLE_FOCUS_REPORTING = '\x1b[?1004h';
export const DISABLE_FOCUS_REPORTING = '\x1b[?1004l';

export type FocusEvent = 'in' | 'out';

let focused: boolean | null = null;

export function parseFocusEvent(input: string): FocusEvent | null {
  const body = input.startsWith('\x1b') ? input.slice(1) : input;
  if (body === '[I') return 'in';
  if (body === '[O') return 'out';
  return null;
}

export function isFocusInput(input: string): boolean {
  return parseFocusEvent(input) !== null;
}

export function recordFocusEvent(event: FocusEvent): void {
  focused = event === 'in';
}

export function terminalFocused(): boolean | null {
  return focused;
}

export function resetFocusState(): void {
  focused = null;
}
