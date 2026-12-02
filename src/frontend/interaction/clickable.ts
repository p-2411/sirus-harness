import { useEffect, useRef, useState, type RefObject } from 'react';
import { measureElement, type DOMElement } from 'ink';
import type { Cell } from './selection';

type ElementRef = RefObject<DOMElement | null>;

interface Target {
  onClick: () => void;
  setHovered: (hovered: boolean) => void;
  hovered: boolean;
}

const targets = new Map<ElementRef, Target>();
let pressed: ElementRef | null = null;

function hitArea(ref: ElementRef, cell: Cell): number | null {
  if (!ref.current) return null;
  const { x, y, width, height } = measureElement(ref.current);
  let left = x, right = x + width, top = y, bottom = y + height;
  for (let parent = ref.current.parentNode; parent; parent = parent.parentNode) {
    if (parent.style.display === 'none') return null;
    const clipsX = parent.style.overflowX === 'hidden';
    const clipsY = parent.style.overflowY === 'hidden';
    if (!clipsX && !clipsY) continue;
    const bounds = measureElement(parent);
    if (clipsX) { left = Math.max(left, bounds.x); right = Math.min(right, bounds.x + bounds.width); }
    if (clipsY) { top = Math.max(top, bounds.y); bottom = Math.min(bottom, bounds.y + bounds.height); }
  }
  const inside = cell.col >= left && cell.col < right && cell.line >= top && cell.line < bottom;
  return inside ? (right - left) * (bottom - top) : null;
}

function hit(ref: ElementRef, cell: Cell): boolean {
  return hitArea(ref, cell) !== null;
}

function targetAt(cell: Cell): ElementRef | null {
  let best: { ref: ElementRef; area: number } | null = null;
  for (const ref of targets.keys()) {
    const area = hitArea(ref, cell);
    if (area !== null && (!best || area < best.area)) best = { ref, area };
  }
  return best?.ref ?? null;
}

export function moveAt(cell: Cell) {
  for (const [ref, target] of targets) {
    const hovered = hit(ref, cell);
    if (hovered !== target.hovered) {
      target.hovered = hovered;
      target.setHovered(hovered);
    }
  }
}

export function pressAt(cell: Cell): boolean {
  pressed = targetAt(cell);
  return pressed !== null;
}

export function isPressingTarget(): boolean {
  return pressed !== null;
}

export function releaseAt(cell: Cell): boolean {
  const ref = pressed;
  pressed = null;
  if (!ref) return false;
  if (hit(ref, cell)) targets.get(ref)?.onClick();
  return true;
}

export function useClickable(ref: ElementRef, onClick: () => void): boolean {
  const [hovered, setHovered] = useState(false);
  const hoveredRef = useRef(false);
  useEffect(() => {
    targets.set(ref, {
      onClick,
      hovered: hoveredRef.current,
      setHovered: value => {
        hoveredRef.current = value;
        setHovered(value);
      },
    });
    return () => {
      targets.delete(ref);
      if (pressed === ref) pressed = null;
    };
  }, [ref, onClick]);
  return hovered;
}
