import chalk from 'chalk';
import { diffColors } from '../presentation/theme';

export const DIFF_LINE_CAP = 20;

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

export type EditDiffText = { oldText: string; newText: string; startLine?: number };

type LineRendering = { marker: string; paint: (text: string) => string; firstLine?: number; width: number };

export const findLineNumber = (content: string, snippet: string): number | undefined => {
  const index = snippet === '' ? -1 : content.indexOf(snippet);
  return index === -1 ? undefined : content.slice(0, index).split('\n').length;
};

const renderLines = (lines: string[], { marker, paint, firstLine, width }: LineRendering): string[] =>
  lines.map((line, index) => {
    const gutter = firstLine === undefined ? '' : `${String(firstLine + index).padStart(width)} `;
    return paint(`${gutter}${marker} ${line}`);
  });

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

export const formatEditDiffLines = (
  { oldText, newText, maxLines, startLine }: EditDiffText & { maxLines: number }
): string[] => {
  if (oldText.includes(NUL_CHARACTER) || newText.includes(NUL_CHARACTER)) return [];
  const { prefix, removedLines, addedLines } = trimCommonLines(oldText, newText);
  const firstLine = startLine === undefined ? undefined : startLine + prefix;
  const width = String((firstLine ?? 0) + Math.max(removedLines.length, addedLines.length) - 1).length;
  const removed = renderLines(removedLines, { marker: '-', paint: diffColors.removed, firstLine, width });
  const added = renderLines(addedLines, { marker: '+', paint: diffColors.added, firstLine, width });
  const changed = [...removed, ...added];
  if (changed.length <= maxLines) return changed;
  return [...changed.slice(0, maxLines), chalk.gray.dim(`… ${changed.length - maxLines} more lines`)];
};
