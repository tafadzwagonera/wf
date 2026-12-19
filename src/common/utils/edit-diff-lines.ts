import stringWidth from 'string-width';
import { COLOR_ENABLED, colors, diffBackgrounds } from '../presentation/theme';
import { highlightLines } from './syntax-highlight';

export const DIFF_LINE_CAP = 20;

const CONTEXT_LINE_COUNT = 3;

const TAB_WIDTH_IN_SPACES = 4;

const DEFAULT_TERMINAL_COLUMNS = 80;

const NUL_CHARACTER = '\0';

const toLines = (text: string): string[] => {
  const lines = text.split(/\r?\n/);
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines;
};

const countCommonPrefix = (oldLines: string[], newLines: string[]): number => {
  const limit = Math.min(oldLines.length, newLines.length);
  let count = 0;
  while (count < limit && oldLines[count] === newLines[count]) count++;
  return count;
};

const countCommonSuffix = (oldLines: string[], newLines: string[], limit: number): number => {
  let count = 0;
  while (count < limit && oldLines.at(-1 - count) === newLines.at(-1 - count)) count++;
  return count;
};

export type EditDiffText = {
  oldText: string;
  newText: string;
  startLine?: number;
  filePath?: string;
  fileText?: string;
};

type RowKind = 'context' | 'removed' | 'added';

type DiffRow = { kind: RowKind; number?: number; code: string };

const markers: Record<RowKind, string> = { context: ' ', removed: '-', added: '+' };

export const findLineNumber = (content: string, snippet: string): number | undefined => {
  const index = snippet === '' ? -1 : content.indexOf(snippet);
  return index === -1 ? undefined : content.slice(0, index).split('\n').length;
};

const expandTabs = (line: string): string => line.replaceAll('\t', ' '.repeat(TAB_WIDTH_IN_SPACES));

const trimCommonLines = (oldText: string, newText: string) => {
  const oldLines = toLines(oldText);
  const newLines = toLines(newText);
  const prefix = countCommonPrefix(oldLines, newLines);
  const suffix = countCommonSuffix(oldLines, newLines, Math.min(oldLines.length, newLines.length) - prefix);
  return {
    prefix,
    removedLines: oldLines.slice(prefix, oldLines.length - suffix),
    addedLines: newLines.slice(prefix, newLines.length - suffix),
  };
};

const collectContext = (
  { fileText, firstLine, removedCount }: { fileText?: string; firstLine?: number; removedCount: number },
): { before: string[]; after: string[] } => {
  if (fileText === undefined || firstLine === undefined) return { before: [], after: [] };
  const fileLines = toLines(fileText);
  const changeStart = firstLine - 1;
  return {
    before: fileLines.slice(Math.max(0, changeStart - CONTEXT_LINE_COUNT), changeStart),
    after: fileLines.slice(changeStart + removedCount, changeStart + removedCount + CONTEXT_LINE_COUNT),
  };
};

const toRows = (kind: RowKind, lines: string[], firstNumber?: number): DiffRow[] =>
  lines.map((code, index) => ({
    kind,
    number: firstNumber === undefined ? undefined : firstNumber + index,
    code: expandTabs(code),
  }));

type RowBuildInput = {
  removedLines: string[];
  addedLines: string[];
  firstLine?: number;
  context: { before: string[]; after: string[] };
};

const buildRows = (
  { removedLines, addedLines, firstLine, context }: RowBuildInput,
): DiffRow[] => {
  const firstAfter = firstLine === undefined ? undefined : firstLine + addedLines.length;
  const firstBefore = firstLine === undefined ? undefined : firstLine - context.before.length;
  return [
    ...toRows('context', context.before, firstBefore),
    ...toRows('removed', removedLines, firstLine),
    ...toRows('added', addedLines, firstLine),
    ...toRows('context', context.after, firstAfter),
  ];
};

const limitChangedRows = (rows: DiffRow[], maxLines: number): { rows: DiffRow[]; hiddenCount: number } => {
  const changedCount = rows.filter(row => row.kind !== 'context').length;
  if (changedCount <= maxLines) return { rows, hiddenCount: 0 };
  const lastKept = rows.findIndex(row => row.kind !== 'context') + maxLines;
  return { rows: rows.slice(0, lastKept), hiddenCount: changedCount - maxLines };
};

const prefixOf = (row: DiffRow, width: number): string => {
  const gutter = row.number === undefined ? '' : `${String(row.number).padStart(width)} `;
  return `${gutter}${markers[row.kind]} `;
};

const paintRow = (row: DiffRow, prefix: string, code: string): string => {
  if (row.kind === 'context' || !COLOR_ENABLED) return `${prefix}${code}`;
  const columns = process.stdout.columns ?? DEFAULT_TERMINAL_COLUMNS;
  const padding = ' '.repeat(Math.max(0, columns - stringWidth(prefix) - stringWidth(row.code)));
  const paint = row.kind === 'added' ? diffBackgrounds.added : diffBackgrounds.removed;
  return paint(`${prefix}${code}${padding}`);
};

const codeOf = (row: DiffRow): string => row.code;

const highlightRows = (rows: DiffRow[], filePath?: string): string[] => {
  const firstChanged = rows.findIndex(row => row.kind !== 'context');
  if (firstChanged === -1) return highlightLines(rows.map(codeOf), filePath);
  const beforeContext = rows.slice(0, firstChanged).map(codeOf);
  const removedCode = rows.filter(row => row.kind === 'removed').map(codeOf);
  const oldFileCode = highlightLines([...beforeContext, ...removedCode], filePath);
  const newFileCode = highlightLines(rows.filter(row => row.kind !== 'removed').map(codeOf), filePath);
  const removedQueue = oldFileCode.slice(firstChanged);
  const newFileQueue = [...newFileCode];
  return rows.map(row => (row.kind === 'removed' ? removedQueue : newFileQueue).shift() ?? row.code);
};

const renderRows = (rows: DiffRow[], filePath?: string): string[] => {
  const width = String(Math.max(0, ...rows.map(row => row.number ?? 0))).length;
  const highlighted = highlightRows(rows, filePath);
  return rows.map((row, index) => paintRow(row, prefixOf(row, width), highlighted[index]));
};

export const formatEditDiffLines = (
  { oldText, newText, maxLines, startLine, filePath, fileText }: EditDiffText & { maxLines: number },
): string[] => {
  if (oldText.includes(NUL_CHARACTER) || newText.includes(NUL_CHARACTER)) return [];
  const { prefix, removedLines, addedLines } = trimCommonLines(oldText, newText);
  if (removedLines.length + addedLines.length === 0) return [];
  const firstLine = startLine === undefined ? undefined : startLine + prefix;
  const context = collectContext({ fileText, firstLine, removedCount: removedLines.length });
  const allRows = buildRows({ removedLines, addedLines, firstLine, context });
  const { rows, hiddenCount } = limitChangedRows(allRows, maxLines);
  const rendered = renderRows(rows, filePath);
  if (hiddenCount === 0) return rendered;
  return [...rendered, colors.gray(colors.dim(`… ${hiddenCount} more lines`))];
};
