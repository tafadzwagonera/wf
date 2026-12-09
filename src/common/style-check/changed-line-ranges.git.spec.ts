import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTempDir } from '../testing/temp-dir';
import { readAddedLineRanges } from './changed-line-ranges';

const runGit = (repoDir: string, args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repoDir, stdio: 'pipe' });
};

describe('added line ranges from real git', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('file names that git would quote by default', () => {
    it('keeps the real ranges for non-ASCII and space-containing names', () => {
      const repoDir = createTempDir('changed-ranges');
      const names = ['café.ts', 'my file.ts'];
      runGit(repoDir, ['init', '-q']);
      for (const name of names) fs.writeFileSync(path.join(repoDir, name), 'export const a = 1;\n');
      runGit(repoDir, ['add', '.']);
      runGit(repoDir, ['commit', '-q', '-m', 'seed']);
      for (const name of names) fs.appendFileSync(path.join(repoDir, name), 'export const b = 2;\n');

      const { byFile, diffFailure } = readAddedLineRanges({ repoDir, files: names });

      expect(byFile.get('café.ts')).toEqual([{ start: 2, end: 2 }]);
      expect(byFile.get('my file.ts')).toEqual([{ start: 2, end: 2 }]);
      expect(diffFailure).toBeUndefined();
    });
  });
});
