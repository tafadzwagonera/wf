import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { DIFF_LINE_CAP, formatEditDiffLines } from '../../../common/utils/edit-diff-lines';

const MAX_SNAPSHOT_FILE_BYTES = 256 * 1024;
const GIT_TIMEOUT_IN_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export type FileSnapshot = ReadonlyMap<string, string | null>;

export type FileChange = {
  relativePath: string;
  action: 'created' | 'updated' | 'deleted';
  oldText: string;
  newText: string;
};

const runGit = (repoDir: string, args: string[]): string =>
  execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf-8',
    timeout: GIT_TIMEOUT_IN_MS,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const listChangedPaths = (repoDir: string): string[] => {
  const tracked = runGit(repoDir, ['diff', '--name-only', '-z', 'HEAD']);
  const untracked = runGit(repoDir, ['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set(`${tracked}\0${untracked}`.split('\0').filter(Boolean))];
};

const readCurrentContent = (repoDir: string, relativePath: string): string | null | undefined => {
  const absolutePath = path.join(repoDir, relativePath);
  try {
    if (fs.statSync(absolutePath).size > MAX_SNAPSHOT_FILE_BYTES) return undefined;
    return fs.readFileSync(absolutePath, 'utf-8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
};

export const snapshotChangedFiles = (repoDir: string): FileSnapshot => {
  const snapshot = new Map<string, string | null>();
  for (const relativePath of listChangedPaths(repoDir)) {
    const content = readCurrentContent(repoDir, relativePath);
    if (content !== undefined) snapshot.set(relativePath, content);
  }
  return snapshot;
};

export const trySnapshotChangedFiles = (
  repoDir: string, label: string, presenter: CliPresenter = new CliPresenter(),
): FileSnapshot | null => {
  try {
    return snapshotChangedFiles(repoDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : 'unknown error';
    presenter.agentLine(label, `Diff for shell edits unavailable: ${reason}`, 'muted');
    return null;
  }
};

export const logFileChange = (
  { relativePath, action, oldText, newText }: FileChange, label: string, presenter: CliPresenter = new CliPresenter(),
): void => {
  presenter.agentLine(label, `File ${action}: ${relativePath}`, 'muted', { logToFile: true });
  const diff = {
    oldText, newText, startLine: 1, maxLines: DIFF_LINE_CAP, fileText: oldText, filePath: relativePath,
  };
  for (const line of formatEditDiffLines(diff)) presenter.printValue(line, { logToFile: false });
};

export const readHeadContent = (repoDir: string, relativePath: string): string | null => {
  try {
    return runGit(repoDir, ['show', `HEAD:${relativePath}`]);
  } catch {
    return null;
  }
};

const contentOf = (
  snapshot: FileSnapshot, relativePath: string, readHead: (relativePath: string) => string | null
): string | null => {
  const entry = snapshot.get(relativePath);
  return entry === undefined ? readHead(relativePath) : entry;
};

const resolveAction = (oldContent: string | null, newContent: string | null): FileChange['action'] => {
  if (oldContent === null) return 'created';
  return newContent === null ? 'deleted' : 'updated';
};

const buildChange = (relativePath: string, oldContent: string | null, newContent: string | null): FileChange => ({
  relativePath,
  action: resolveAction(oldContent, newContent),
  oldText: oldContent ?? '',
  newText: newContent ?? '',
});

export const diffSnapshots = (
  { before, after, readHead }: {
    before: FileSnapshot;
    after: FileSnapshot;
    readHead: (relativePath: string) => string | null;
  }
): FileChange[] =>
  [...new Set([...before.keys(), ...after.keys()])]
    .sort((left, right) => left.localeCompare(right))
    .flatMap(relativePath => {
      const oldContent = contentOf(before, relativePath, readHead);
      const newContent = contentOf(after, relativePath, readHead);
      return oldContent === newContent ? [] : [buildChange(relativePath, oldContent, newContent)];
    });
