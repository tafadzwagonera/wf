import { spawnSync } from 'node:child_process';
import { countAddedLinesInRange, intersectsAddedLines, readAddedLineRanges } from './changed-line-ranges';

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  spawnSync: jest.fn(),
}));

const mockSpawnSync = spawnSync as jest.MockedFunction<typeof spawnSync>;

const createGitResult = (overrides: Record<string, unknown> = {}) =>
  ({ status: 0, stdout: '', stderr: '', ...overrides }) as unknown as ReturnType<typeof spawnSync>;

const createDiff = (file: string, ...hunks: string[]): string =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, ...hunks.map(hunk => `${hunk} context`)].join('\n');

describe('added line ranges', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('reading git diff', () => {
    it('maps hunks with and without a line count to inclusive ranges', () => {
      mockSpawnSync.mockReturnValue(createGitResult({ stdout: createDiff('a.ts', '@@ -3,0 +4,2 @@', '@@ -10 +12 @@') }));
      const { byFile, diffFailure } = readAddedLineRanges({ repoDir: '/repo', files: ['a.ts'] });
      expect(byFile.get('a.ts')).toEqual([{ start: 4, end: 5 }, { start: 12, end: 12 }]);
      expect(diffFailure).toBeUndefined();
    });

    it('adds no range for a pure deletion hunk', () => {
      mockSpawnSync.mockReturnValue(createGitResult({ stdout: createDiff('a.ts', '@@ -5,2 +4,0 @@') }));
      expect(readAddedLineRanges({ repoDir: '/repo', files: ['a.ts'] }).byFile.get('a.ts')).toEqual([]);
    });

    it('keeps ranges of each file apart', () => {
      const stdout = [createDiff('a.ts', '@@ -1 +1 @@'), createDiff('b.ts', '@@ -7,0 +8,3 @@')].join('\n');
      mockSpawnSync.mockReturnValue(createGitResult({ stdout }));
      const { byFile } = readAddedLineRanges({ repoDir: '/repo', files: ['a.ts', 'b.ts'] });
      expect(byFile.get('a.ts')).toEqual([{ start: 1, end: 1 }]);
      expect(byFile.get('b.ts')).toEqual([{ start: 8, end: 10 }]);
    });

    it('maps a file missing from the diff, such as an untracked file, to all lines', () => {
      mockSpawnSync.mockReturnValue(createGitResult({ stdout: createDiff('a.ts', '@@ -1 +1 @@') }));
      expect(readAddedLineRanges({ repoDir: '/repo', files: ['a.ts', 'new.ts'] }).byFile.get('new.ts')).toBe('all');
    });

    it('maps every file to all lines and reports the reason when git fails', () => {
      mockSpawnSync.mockReturnValue(createGitResult({ status: 128, stderr: 'fatal: bad revision HEAD' }));
      const { byFile, diffFailure } = readAddedLineRanges({ repoDir: '/repo', files: ['a.ts', 'b.ts'] });
      expect(byFile.get('a.ts')).toBe('all');
      expect(byFile.get('b.ts')).toBe('all');
      expect(diffFailure).toContain('fatal: bad revision HEAD');
    });

    it('reports a spawn error as a failure', () => {
      mockSpawnSync.mockReturnValue(createGitResult({ status: null, error: new Error('spawn git ENOENT') }));
      expect(readAddedLineRanges({ repoDir: '/repo', files: ['a.ts'] }).diffFailure).toContain('spawn git ENOENT');
    });

    it('runs one git diff for all files inside the repo directory', () => {
      mockSpawnSync.mockReturnValue(createGitResult());
      readAddedLineRanges({ repoDir: '/repo', files: ['a.ts', 'b.ts'] });
      expect(mockSpawnSync.mock.calls).toHaveLength(1);
      expect(mockSpawnSync.mock.calls[0][0]).toBe('git');
      expect(mockSpawnSync.mock.calls[0][1]).toEqual(
        ['-c', 'core.quotePath=false', 'diff', '-U0', 'HEAD', '--', 'a.ts', 'b.ts'],
      );
      expect(mockSpawnSync.mock.calls[0][2]).toMatchObject({ cwd: '/repo' });
    });

    it('strips the tab git appends to the header of a name containing a space', () => {
      const stdout = ['diff --git a/my file.ts b/my file.ts', '--- a/my file.ts', '+++ b/my file.ts\t', '@@ -1 +2 @@ context'].join('\n');
      mockSpawnSync.mockReturnValue(createGitResult({ stdout }));
      const { byFile } = readAddedLineRanges({ repoDir: '/repo', files: ['my file.ts'] });
      expect(byFile.get('my file.ts')).toEqual([{ start: 2, end: 2 }]);
      expect(mockSpawnSync.mock.calls).toHaveLength(1);
    });
  });

  describe('intersecting a finding with added lines', () => {
    const ranges = [{ start: 4, end: 5 }, { start: 12, end: 12 }];

    it.each([
      ['all', { start: 1, end: 1 }, true],
      [ranges, { start: 4, end: 4 }, true],
      [ranges, { start: 1, end: 4 }, true],
      [ranges, { start: 5, end: 20 }, true],
      [ranges, { start: 6, end: 11 }, false],
      [ranges, { start: 13, end: 13 }, false],
      [[], { start: 1, end: 100 }, false],
    ] as const)('for %j and range %j returns %s', (lines, range, expected) => {
      expect(intersectsAddedLines(lines as never, range)).toBe(expected);
    });
  });

  describe('counting added lines inside a range', () => {
    const ranges = [{ start: 4, end: 5 }, { start: 12, end: 12 }];

    it.each([
      ['all', { start: 3, end: 7 }, 5],
      [ranges, { start: 1, end: 20 }, 3],
      [ranges, { start: 5, end: 12 }, 2],
      [ranges, { start: 6, end: 11 }, 0],
      [[], { start: 1, end: 20 }, 0],
    ] as const)('for %j and range %j returns %s', (lines, range, expected) => {
      expect(countAddedLinesInRange(lines as never, range)).toBe(expected);
    });

    it.each([
      [[{ start: 4, end: 8 }], { start: 1, end: 20 }, 6, 4],
      ['all', { start: 3, end: 7 }, 5, 4],
    ] as const)('skips lines the predicate rejects for %j', (lines, range, skippedLine, expected) => {
      const isCounted = (lineNumber: number): boolean => lineNumber !== skippedLine;
      expect(countAddedLinesInRange(lines as never, range, isCounted)).toBe(expected);
    });
  });
});
