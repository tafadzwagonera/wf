import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTempDir } from '../../../common/testing/temp-dir';
import * as logFileWriter from '../../../common/logger/log-file-writer';
import { diffSnapshots, logFileChange, readHeadContent, snapshotChangedFiles } from './bash-file-changes';

const git = (cwd: string, args: string[]): void => {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
};

const createRepo = (files: Record<string, string>): string => {
  const repoDir = createTempDir('bash-file-changes');
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repoDir, file), content);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  return repoDir;
};

describe('diffSnapshots', () => {
  const readHead = (relativePath: string): string | null => (relativePath === 'tracked.ts' ? 'head\n' : null);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reports an updated file with its old and new text', () => {
    const before = new Map<string, string | null>([['a.ts', 'one\n']]);
    const after = new Map<string, string | null>([['a.ts', 'two\n']]);

    expect(diffSnapshots({ before, after, readHead })).toEqual([
      { relativePath: 'a.ts', action: 'updated', oldText: 'one\n', newText: 'two\n' },
    ]);
  });

  it('reports a file that appeared as created with empty old text', () => {
    const after = new Map<string, string | null>([['new.ts', 'x\n']]);

    expect(diffSnapshots({ before: new Map(), after, readHead })).toEqual([
      { relativePath: 'new.ts', action: 'created', oldText: '', newText: 'x\n' },
    ]);
  });

  it('reports a file that disappeared as deleted with empty new text', () => {
    const before = new Map<string, string | null>([['a.ts', 'one\n']]);
    const after = new Map<string, string | null>([['a.ts', null]]);

    expect(diffSnapshots({ before, after, readHead })).toEqual([
      { relativePath: 'a.ts', action: 'deleted', oldText: 'one\n', newText: '' },
    ]);
  });

  it('compares a file that was clean before against its committed content', () => {
    const after = new Map<string, string | null>([['tracked.ts', 'edited\n']]);

    expect(diffSnapshots({ before: new Map(), after, readHead })).toEqual([
      { relativePath: 'tracked.ts', action: 'updated', oldText: 'head\n', newText: 'edited\n' },
    ]);
  });

  it('compares a file that became clean against its committed content', () => {
    const before = new Map<string, string | null>([['tracked.ts', 'edited\n']]);

    expect(diffSnapshots({ before, after: new Map(), readHead })).toEqual([
      { relativePath: 'tracked.ts', action: 'updated', oldText: 'edited\n', newText: 'head\n' },
    ]);
  });

  it('skips files whose content did not change and sorts the rest by path', () => {
    const before = new Map<string, string | null>([['same.ts', 's'], ['b.ts', '1'], ['a.ts', '1']]);
    const after = new Map<string, string | null>([['same.ts', 's'], ['b.ts', '2'], ['a.ts', '2']]);

    expect(diffSnapshots({ before, after, readHead }).map(change => change.relativePath)).toEqual(['a.ts', 'b.ts']);
  });
});

describe('snapshotChangedFiles', () => {
  it('lists modified, untracked and deleted files with their current content', () => {
    const repoDir = createRepo({ 'kept.ts': 'kept\n', 'edited.ts': 'old\n', 'gone.ts': 'gone\n' });
    fs.writeFileSync(path.join(repoDir, 'edited.ts'), 'new\n');
    fs.writeFileSync(path.join(repoDir, 'fresh.ts'), 'fresh\n');
    fs.rmSync(path.join(repoDir, 'gone.ts'));

    const snapshot = snapshotChangedFiles(repoDir);

    expect(Object.fromEntries(snapshot)).toEqual({ 'edited.ts': 'new\n', 'fresh.ts': 'fresh\n', 'gone.ts': null });
  });

  it('skips files larger than the snapshot size limit', () => {
    const repoDir = createRepo({ 'base.ts': 'base\n' });
    fs.writeFileSync(path.join(repoDir, 'huge.txt'), 'x'.repeat(300 * 1024));

    expect(snapshotChangedFiles(repoDir).has('huge.txt')).toBe(false);
  });

  it('throws when the directory is not a git repository', () => {
    const notARepo = createTempDir('bash-file-changes-no-git');

    expect(() => snapshotChangedFiles(notARepo)).toThrow();
  });
});

describe('readHeadContent', () => {
  it('returns the committed content and null for a file that is not in HEAD', () => {
    const repoDir = createRepo({ 'a.ts': 'committed\n' });
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'edited\n');

    expect(readHeadContent(repoDir, 'a.ts')).toBe('committed\n');
    expect(readHeadContent(repoDir, 'missing.ts')).toBeNull();
  });
});

describe('logFileChange', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prints diff lines to the terminal but logs only the file-change line', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

    logFileChange({ relativePath: 'a.ts', action: 'updated', oldText: 'old line', newText: 'new line' }, 'x');

    const printed = logSpy.mock.calls.map(call => String(call[0]));
    expect(printed.some(line => line.includes('File updated: a.ts'))).toBe(true);
    expect(printed.some(line => line.includes('new line'))).toBe(true);
    const logged = appendSpy.mock.calls.map(call => String(call[1]));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('File updated: a.ts');
  });
});
