import { spawnSync } from 'node:child_process';

export interface LineRange {
  start: number;
  end: number;
}

export type AddedLines = 'all' | LineRange[];

export interface AddedLineRanges {
  byFile: Map<string, AddedLines>;
  diffFailure?: string;
}

const FILE_HEADER_PREFIX = '+++ b/';
const HUNK_HEADER_PREFIX = '@@ ';
const MAX_FAILURE_DETAIL_CHARS = 300;

const ADDED_RANGE_PATTERN = /\+(\d+)(?:,(\d+))?/;

const parseHunkRange = (header: string): LineRange | undefined => {
  const match = ADDED_RANGE_PATTERN.exec(header.split(' ')[2] ?? '');
  if (!match) return undefined;
  const start = Number.parseInt(match[1], 10);
  const count = Number.parseInt(match[2] ?? '1', 10);
  return count > 0 ? { start, end: start + count - 1 } : undefined;
};

const collectRanges = (diff: string): Map<string, LineRange[]> => {
  const ranges = new Map<string, LineRange[]>();
  let current: LineRange[] | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith(FILE_HEADER_PREFIX)) {
      current = [];
      ranges.set(line.slice(FILE_HEADER_PREFIX.length).replace(/\t$/, ''), current);
    } else if (line.startsWith(HUNK_HEADER_PREFIX) && current) {
      const range = parseHunkRange(line);
      if (range) current.push(range);
    }
  }
  return ranges;
};

const describeGitFailure = (status: number | null, stderr: string, error?: Error): string =>
  `git diff exit=${status ?? 'none'} ${(error?.message ?? stderr).trim().slice(0, MAX_FAILURE_DETAIL_CHARS)}`.trim();

export const readAddedLineRanges = (params: { repoDir: string; files: string[] }): AddedLineRanges => {
  const diff = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '-U0', 'HEAD', '--', ...params.files], {
    cwd: params.repoDir, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024,
  });
  if (diff.error || diff.status !== 0) {
    return {
      byFile: new Map(params.files.map(file => [file, 'all'])),
      diffFailure: describeGitFailure(diff.status, diff.stderr ?? '', diff.error),
    };
  }
  const ranges = collectRanges(diff.stdout ?? '');
  return { byFile: new Map(params.files.map(file => [file, ranges.get(file) ?? 'all'])) };
};

export const intersectsAddedLines = (lines: AddedLines, range: LineRange): boolean =>
  lines === 'all' || lines.some(added => added.start <= range.end && range.start <= added.end);

const countCountedLines = (range: LineRange, isCounted: (lineNumber: number) => boolean): number => {
  let total = 0;
  for (let lineNumber = range.start; lineNumber <= range.end; lineNumber += 1) {
    if (isCounted(lineNumber)) total += 1;
  }
  return total;
};

const overlapOf = (first: LineRange, second: LineRange): LineRange => ({
  start: Math.max(first.start, second.start),
  end: Math.min(first.end, second.end),
});

export const countAddedLinesInRange = (
  lines: AddedLines, range: LineRange, isCounted: (lineNumber: number) => boolean = () => true,
): number => {
  const addedRanges = lines === 'all' ? [range] : lines.map(added => overlapOf(added, range));
  return addedRanges.reduce((total, added) => total + countCountedLines(added, isCounted), 0);
};
