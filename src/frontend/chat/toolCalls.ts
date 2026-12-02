import path from 'path';
import { singleLine } from '../terminal/text';
import { toolRegistry } from '../../agent_runtime/tools';
import { callArguments, mcpCallOf, sirusToolCall } from '../../agent_runtime/tools/calls';
import type { ToolCallBlock, ToolCallDiff, ToolKind } from '../../agent_runtime/types';

const TOOL_VERBS: Record<ToolKind, string> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  search: 'Search',
  execute: 'Run',
  think: '',
  fetch: 'Fetch',
  switch_mode: '',
  other: '',
};

const TITLE_VERB = /^(?:read|edit|editing|write|writing|run|search|searching|find|fetch|grep|list|view|open|load|delete|move|create|update|get|apply|preparing|web search)\b/i;

const UNNAMED_EDIT = /^(?:editing files|edit files|edit|preparing file…?)$/i;

const REVIEW_ID = 'guardian_assessment:';

type NamedCall = Pick<ToolCallBlock, 'kind' | 'title'> & Partial<Pick<ToolCallBlock, 'id' | 'input' | 'content' | 'locations'>>;

export interface CallLabel {
  verb: string;
  subject: string;
}

function relative(text: string, directory?: string): string {
  return directory ? text.split(`${directory}${path.sep}`).join('') : text;
}

export function planText(call: Pick<ToolCallBlock, 'kind' | 'input'>): string | null {
  const input = call.input;
  if (call.kind !== 'switch_mode' || input === null || typeof input !== 'object' || !('plan' in input)) return null;
  return typeof input.plan === 'string' && input.plan.trim() ? input.plan.trim() : null;
}

function firstLine(text: string): string {
  return text.split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
}

function reviewLabel(call: NamedCall): CallLabel {
  const report = (call.content ?? []).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
  const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(report)?.[1]?.trim() ?? '';
  const status = field('Status').toLowerCase() || 'in progress';
  return { verb: '', subject: `Auto-review ${status}${field('Action') ? `: ${field('Action')}` : ''}` };
}

export function isReview(call: Pick<ToolCallBlock, 'id'>): boolean {
  return call.id.startsWith(REVIEW_ID);
}

export function isRoutineReview(call: Pick<ToolCallBlock, 'id' | 'status'>): boolean {
  return isReview(call) && call.status !== 'failed';
}

function changedFiles(call: NamedCall, directory?: string): string {
  const paths = [...new Set([
    ...(call.content ?? []).flatMap(block => block.type === 'diff' ? [block.path] : []),
    ...(call.locations ?? []).map(location => location.path),
  ])].map(file => relative(file, directory));
  if (paths.length <= 1) return paths[0] ?? '';
  return `${paths[0]} and ${paths.length - 1} more file${paths.length === 2 ? '' : 's'}`;
}

export function callLabel(call: NamedCall, directory?: string): CallLabel {
  const title = relative(singleLine(call.title), directory);
  const mcp = mcpCallOf(title);
  if (mcp) {
    const sirus = sirusToolCall({ title, input: call.input });
    const own = sirus && toolRegistry.find(candidate => candidate.name === sirus.tool);
    if (own) return own.label(sirus.args);
    return { verb: '', subject: `${mcp.server} - ${mcp.tool} (MCP)` };
  }
  const plan = planText(call);
  if (plan !== null) return { verb: '', subject: `Plan: ${firstLine(plan)}` };
  if (call.id && isReview({ id: call.id })) return reviewLabel(call);
  const verb = TOOL_VERBS[call.kind];
  if (call.kind === 'edit' && UNNAMED_EDIT.test(title)) {
    const files = changedFiles(call, directory);
    if (files) return { verb, subject: files };
  }
  if (!verb || TITLE_VERB.test(title)) return { verb: '', subject: title };
  return { verb, subject: title };
}

export function toolLine(call: NamedCall, limit?: number, directory?: string): string {
  const { verb, subject } = callLabel(call, directory);
  const shown = limit !== undefined && subject.length > limit ? `${subject.slice(0, limit - 1)}…` : subject;
  return singleLine([verb, shown].filter(Boolean).join(' ')) || 'Tool call';
}

const ACTIVITY_VERBS: Record<string, string> = {
  apply: 'applying', cancel: 'cancelling', check: 'checking', create: 'creating',
  delete: 'deleting', edit: 'editing', fetch: 'fetching', find: 'finding',
  get: 'getting', grep: 'grepping', list: 'listing', load: 'loading',
  message: 'messaging', move: 'moving', open: 'opening', read: 'reading',
  run: 'running', save: 'saving', search: 'searching', start: 'starting',
  update: 'updating', view: 'viewing', wait: 'waiting', write: 'writing',
};

export function runningToolLine(call: NamedCall, limit?: number, directory?: string): string {
  const line = toolLine(call, limit, directory);
  if (/^Web search\b/i.test(line)) return `searching the web${line.slice('Web search'.length)}`;
  const first = /^([A-Za-z]+)\b/.exec(line)?.[1];
  const doing = first && ACTIVITY_VERBS[first.toLowerCase()];
  if (doing) return `${doing}${line.slice(first.length)}`;
  if (/^(?:editing|preparing|searching|writing)\b/i.test(line)) return line.replace(/^./, char => char.toLowerCase());
  return `running ${line}`;
}

export function lookedAt(call: Pick<ToolCallBlock, 'kind' | 'input'>, directory?: string): string[] {
  if (call.kind !== 'read' && call.kind !== 'search') return [];
  const args = callArguments(call.input);
  const text = (name: string) => typeof args[name] === 'string' ? (args[name] as string).trim() : '';
  const whole = (name: string) => Number.isInteger(args[name]) ? args[name] as number : undefined;
  const first = whole('offset') ?? 1;
  const limit = whole('limit');
  const range = limit ? `lines ${first}–${first + limit - 1}` : whole('offset') ? `from line ${first}` : '';
  return [
    text('file_path') && [relative(text('file_path'), directory), range].filter(Boolean).join(', '),
    text('pattern') && `pattern ${text('pattern')}`,
    text('path') && `in ${relative(text('path'), directory)}`,
    text('glob') && `files ${text('glob')}`,
  ].filter(Boolean);
}

export function argumentLines(call: Pick<ToolCallBlock, 'input'>): string[] {
  const input = call.input;
  if (input === undefined || input === null) return [];
  if (typeof input !== 'object' || Array.isArray(input)) {
    return (typeof input === 'string' ? input : JSON.stringify(input) ?? String(input)).split('\n');
  }
  return Object.entries(callArguments(input)).flatMap(([name, value]) => {
    if (value === undefined || value === '' || value === null) return [];
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
    return text.includes('\n') ? [`${name}:`, ...text.split('\n').map(line => `  ${line}`)] : [`${name}: ${text}`];
  });
}

export interface DiffLine {
  sign: '+' | '-' | ' ' | '…';
  text: string;
  line?: number;
}

const DIFF_CONTEXT = 3;

const MAX_EDIT_DISTANCE = 1000;

export const DIFF_PREVIEW_LINES = 20;

type LineEdit = '=' | '-' | '+';

function linesOf(text: string | null): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function shortestEdit(a: readonly string[], b: readonly string[]): LineEdit[] | null {
  const max = Math.min(a.length + b.length, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const frontier = new Int32Array(2 * max + 3);
  const rounds: Int32Array[] = [];
  const fromBelow = (current: Int32Array, d: number, k: number) =>
    k === -d || (k !== d && current[offset + k - 1]! < current[offset + k + 1]!);
  for (let d = 0; d <= max; d++) {
    rounds.push(frontier.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = fromBelow(frontier, d, k) ? frontier[offset + k + 1]! : frontier[offset + k - 1]! + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) { x++; y++; }
      frontier[offset + k] = x;
      if (x < a.length || y < b.length) continue;
      const edits: LineEdit[] = [];
      for (let round = d; round >= 0; round--) {
        const previous = rounds[round]!;
        const diagonal = x - y;
        const down = fromBelow(previous, round, diagonal);
        const fromX = previous[offset + (down ? diagonal + 1 : diagonal - 1)]!;
        const fromY = fromX - (down ? diagonal + 1 : diagonal - 1);
        while (x > fromX && y > fromY) { edits.push('='); x--; y--; }
        if (round > 0) edits.push(down ? '+' : '-');
        x = fromX;
        y = fromY;
      }
      return edits.reverse();
    }
  }
  return null;
}

function lineEdits(a: readonly string[], b: readonly string[]): LineEdit[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const middle = shortestEdit(a.slice(start, endA), b.slice(start, endB))
    ?? [...Array<LineEdit>(endA - start).fill('-'), ...Array<LineEdit>(endB - start).fill('+')];
  return [...Array<LineEdit>(start).fill('='), ...middle, ...Array<LineEdit>(a.length - endA).fill('=')];
}

const editCache = new WeakMap<ToolCallDiff, LineEdit[]>();

function editsOf(diff: ToolCallDiff): LineEdit[] {
  let edits = editCache.get(diff);
  if (!edits) {
    edits = lineEdits(linesOf(diff.oldText), linesOf(diff.newText));
    editCache.set(diff, edits);
  }
  return edits;
}

export function diffsOf(call: Pick<ToolCallBlock, 'content'>): ToolCallDiff[] {
  return call.content.filter((block): block is ToolCallDiff => block.type === 'diff');
}

export function editCounts(call: Pick<ToolCallBlock, 'content'>): { added: number; removed: number } | null {
  const diffs = diffsOf(call);
  if (diffs.length === 0) return null;
  let added = 0;
  let removed = 0;
  for (const edit of diffs.flatMap(editsOf)) {
    if (edit === '+') added++;
    else if (edit === '-') removed++;
  }
  return { added, removed };
}

function hunkLines(diff: ToolCallDiff, oldStart: number | undefined): DiffLine[] {
  const before = linesOf(diff.oldText);
  const after = linesOf(diff.newText);
  const edits = editsOf(diff);
  const near = edits.map(() => false);
  edits.forEach((edit, index) => {
    if (edit === '=') return;
    for (let at = Math.max(0, index - DIFF_CONTEXT); at <= Math.min(edits.length - 1, index + DIFF_CONTEXT); at++) near[at] = true;
  });
  const lines: DiffLine[] = [];
  let oldAt = 0;
  let newAt = 0;
  let skipped = false;
  const number = (start: number | undefined, at: number) => start === undefined ? {} : { line: start + at };
  edits.forEach((edit, index) => {
    if (near[index]) {
      if (skipped && lines.length > 0) lines.push({ sign: '…', text: '' });
      skipped = false;
      if (edit === '-') lines.push({ sign: '-', text: before[oldAt]!, ...number(oldStart, oldAt) });
      else lines.push({ sign: edit === '+' ? '+' : ' ', text: after[newAt]!, ...number(diff.line, newAt) });
    } else {
      skipped = true;
    }
    if (edit !== '+') oldAt++;
    if (edit !== '-') newAt++;
  });
  return lines;
}

export function editPreview(call: Pick<ToolCallBlock, 'content'>, limit?: number, directory?: string): DiffLine[] {
  const diffs = diffsOf(call);
  const files = new Set(diffs.map(diff => diff.path));
  const lines: DiffLine[] = [];
  const shift = new Map<string, number>();
  for (const diff of diffs) {
    const seen = shift.get(diff.path);
    if (files.size > 1 && seen === undefined) lines.push({ sign: '…', text: relative(diff.path, directory) });
    else if (seen !== undefined) lines.push({ sign: '…', text: '' });
    const offset = seen ?? 0;
    lines.push(...hunkLines(diff, diff.line === undefined ? undefined : diff.line - offset));
    shift.set(diff.path, offset + linesOf(diff.newText).length - linesOf(diff.oldText).length);
  }
  if (limit === undefined || lines.length <= limit) return lines;
  const hidden = lines.length - limit;
  return [...lines.slice(0, limit), { sign: '…', text: `${hidden} more line${hidden === 1 ? '' : 's'}` }];
}

export function outputText(call: Pick<ToolCallBlock, 'content' | 'output'>): string {
  const text = call.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
  if (text) return /^\s*(`{3,})[^`\n]*\n([\s\S]*?)\n?\1\s*$/.exec(text)?.[2] ?? text;
  const output = call.output;
  if (typeof output === 'string') return output;
  if (output === null || typeof output !== 'object') return '';
  const value = output as { formatted_output?: unknown; result?: unknown; error?: unknown };
  if (typeof value.formatted_output === 'string') return value.formatted_output;
  const error = value.error as { message?: unknown } | string | null | undefined;
  if (typeof error === 'string') return error;
  if (typeof error?.message === 'string') return error.message;
  const content = (value.result as { content?: unknown } | null | undefined)?.content;
  return Array.isArray(content)
    ? content.flatMap(item => typeof item?.text === 'string' ? [item.text as string] : []).join('\n')
    : '';
}

function exitCode(call: Pick<ToolCallBlock, 'output'>): number | null {
  const output = call.output as { exit_code?: unknown } | null | undefined;
  return typeof output?.exit_code === 'number' ? output.exit_code : null;
}

const FAILURE_TAIL_LINES = 8;

export function failureDetail(call: Pick<ToolCallBlock, 'content' | 'output'>): DiffLine[] {
  const text = outputText(call).trim()
    .replace(/^<tool_use_error>([\s\S]*?)<\/tool_use_error>$/, '$1').trim();
  const lines = text ? text.split('\n') : [];
  const tail = lines.slice(-FAILURE_TAIL_LINES);
  const code = exitCode(call);
  return [
    ...(code !== null && !/^exit code \d+/i.test(lines[0] ?? '') ? [{ sign: ' ' as const, text: `Exit code ${code}` }] : []),
    ...(lines.length > tail.length ? [{ sign: '…' as const, text: `${lines.length - tail.length} earlier lines` }] : []),
    ...tail.map(line => ({ sign: ' ' as const, text: line })),
  ];
}

type RunKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'tool';

const RUN_WORDS: Record<RunKind, { done: string; doing: string; one: string; many: string }> = {
  read: { done: 'read', doing: 'reading', one: 'file', many: 'files' },
  edit: { done: 'edited', doing: 'editing', one: 'file', many: 'files' },
  delete: { done: 'deleted', doing: 'deleting', one: 'file', many: 'files' },
  move: { done: 'moved', doing: 'moving', one: 'file', many: 'files' },
  search: { done: 'searched for', doing: 'searching for', one: 'pattern', many: 'patterns' },
  execute: { done: 'ran', doing: 'running', one: 'command', many: 'commands' },
  fetch: { done: 'fetched', doing: 'fetching', one: 'page', many: 'pages' },
  tool: { done: 'used', doing: 'using', one: 'tool', many: 'tools' },
};

function runKind(call: Pick<ToolCallBlock, 'kind' | 'title'>): RunKind {
  if (mcpCallOf(singleLine(call.title))) return 'tool';
  switch (call.kind) {
    case 'think': case 'switch_mode': case 'other': return 'tool';
    default: return call.kind;
  }
}

export function finished(call: Pick<ToolCallBlock, 'status'>): boolean {
  return call.status === 'completed' || call.status === 'failed';
}

export function stopLabel(call: Pick<ToolCallBlock, 'status' | 'outcome'>): 'declined' | 'cancelled' | 'failed' | null {
  if (call.outcome) return call.outcome;
  return call.status === 'failed' ? 'failed' : null;
}

export function groupSummary(calls: readonly ToolCallBlock[]): string {
  const kinds = new Map<RunKind, ToolCallBlock[]>();
  for (const call of calls) {
    const kind = runKind(call);
    kinds.set(kind, [...(kinds.get(kind) ?? []), call]);
  }
  const phrase = [...kinds].map(([kind, members]) => {
    const words = RUN_WORDS[kind];
    const verb = members.every(finished) ? words.done : words.doing;
    return `${verb} ${members.length} ${members.length === 1 ? words.one : words.many}`;
  }).join(', ');
  const stops = new Map<string, number>();
  for (const call of calls) {
    const stop = stopLabel(call);
    if (stop) stops.set(stop, (stops.get(stop) ?? 0) + 1);
  }
  const tail = [...stops].map(([label, count]) => `${count} ${label}`).join(', ');
  return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}${tail ? ` · ${tail}` : ''}`;
}
