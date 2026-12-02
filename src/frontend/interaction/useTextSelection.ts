import { useEffect, type RefObject } from 'react';
import { useInput, useStdout, type DOMElement } from 'ink';
import { DISABLE_MOUSE_TRACKING, ENABLE_MOUSE_TRACKING, parseMouseEvent } from './mouse';
import { rowToLine } from '../terminal/screen';
import { isPressingTarget, moveAt, pressAt, releaseAt } from './clickable';
import {
  beginSelection, endSelection, extendSelection, registerSelectionRegion,
  type RegionOptions,
} from './selection';

export function useSelectionRegion(ref: RefObject<DOMElement | null>, options?: RegionOptions) {
  const follows = options?.follows;
  const text = options?.text;
  useEffect(() => registerSelectionRegion(ref, { follows, text }), [ref, follows, text]);
}

export function useTextSelection() {
  const { stdout } = useStdout();

  useEffect(() => {
    if (!stdout.isTTY) return;
    stdout.write(ENABLE_MOUSE_TRACKING);
    return () => {
      stdout.write(DISABLE_MOUSE_TRACKING);
    };
  }, [stdout]);

  useInput(input => {
    const event = parseMouseEvent(input);
    if (!event) return;
    if (event.kind === 'wheel') return;
    const cell = { line: rowToLine(event.row), col: event.column - 1 };
    if (event.kind === 'move') {
      moveAt(cell);
      return;
    }
    if (event.button !== 'left' || event.shift) return;

    if (event.kind === 'press') {
      if (!pressAt(cell)) beginSelection(cell);
    } else if (event.kind === 'drag') {
      if (!isPressingTarget()) extendSelection(cell);
    } else if (!releaseAt(cell)) {
      endSelection(cell);
    }
  });
}
