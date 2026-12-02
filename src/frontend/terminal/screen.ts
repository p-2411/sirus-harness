import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';

let frame: string[] = [];
let plainCache: (string | undefined)[] = [];
const listeners = new Set<() => void>();
let writingOverlay = false;

// Strip Ink's cursor/erase escapes around frames while preserving SGR ('m') colors.
const LEADING_CONTROL = /^(?:\x1b\[[0-9;?]*[A-HJKhl])+/;
const TRAILING_CONTROL = /(?:\x1b\[[0-9;?]*[A-HJKhl])+$/;

function extractFrame(chunk: string): string[] | null {
  const body = chunk.replace(LEADING_CONTROL, '').replace(TRAILING_CONTROL, '');
  if (!body.includes('\n')) return null;
  return body.split('\n');
}

export function installFrameCapture() {
  const stdout = process.stdout;
  const original = stdout.write.bind(stdout) as (...args: unknown[]) => boolean;
  (stdout as unknown as { write: (...args: unknown[]) => boolean }).write = (...args: unknown[]) => {
    const result = original(...args);
    const chunk = args[0];
    if (!writingOverlay && typeof chunk === 'string') {
      const lines = extractFrame(chunk);
      if (lines) {
        frame = lines;
        plainCache = [];
        for (const listener of listeners) listener();
      }
    }
    return result;
  };
}

export function onFrame(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function writeOverlay(data: string) {
  writingOverlay = true;
  try {
    process.stdout.write(data);
  } finally {
    writingOverlay = false;
  }
}

export function frameLines(): readonly string[] {
  return frame;
}

function rowOffset(): number {
  const rows = process.stdout.rows ?? frame.length;
  return frame.length - rows;
}

export function rowToLine(row: number): number {
  return row - 1 + rowOffset();
}

export function lineToRow(line: number): number {
  return line + 1 - rowOffset();
}

export function lineText(line: number): string {
  const cached = plainCache[line];
  if (cached !== undefined) return cached;
  const plain = stripAnsi(frame[line] ?? '');
  plainCache[line] = plain;
  return plain;
}

export function lineWidth(line: number): number {
  return stringWidth(lineText(line));
}

const segmenter = new Intl.Segmenter();

export function sliceColumns(plain: string, from: number, to: number): string {
  let column = 0;
  let out = '';
  for (const { segment } of segmenter.segment(plain)) {
    if (column >= to) break;
    if (column >= from) out += segment;
    column += stringWidth(segment);
  }
  return out;
}
