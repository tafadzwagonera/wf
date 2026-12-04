import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ReadFileLines } from '../../review/verify-review-evidence';

export interface MultiRepoFileReaderOptions {
  anchorDir: string;
  contextDirs: string[];
}

const readLinesWithin = (root: string, file: string): string[] | undefined => {
  const absolutePath = path.resolve(root, file);
  if (!absolutePath.startsWith(root + path.sep)) return undefined;
  try {
    return fs.readFileSync(absolutePath, 'utf-8').split('\n');
  } catch {
    return undefined;
  }
};

/**
 * Build a reader that returns a file's lines from inside one repository root.
 *
 * @param repoDir - Repository root; paths that escape it are not read
 * @returns Reader that yields undefined for unreadable or out-of-root files
 */
export const buildRepoFileReader = (repoDir: string): ReadFileLines => {
  const root = path.resolve(repoDir);
  return file => readLinesWithin(root, file);
};

/**
 * Build a reader over the anchor repository plus read-only context repositories.
 *
 * A file is read from the anchor first. Only when the anchor has no such file and the first path segment
 * equals the anchor's or a context repository's basename is the rest of the path read from that repository.
 *
 * @param options - Anchor repository directory and context repository directories
 * @returns Reader that yields undefined for unreadable or out-of-root files
 */
export const buildMultiRepoFileReader = ({ anchorDir, contextDirs }: MultiRepoFileReaderOptions): ReadFileLines => {
  const anchorRoot = path.resolve(anchorDir);
  const prefixedRoots = new Map(
    [...contextDirs, anchorDir].map(dir => [path.basename(path.resolve(dir)), path.resolve(dir)]),
  );
  return file => {
    const anchorLines = readLinesWithin(anchorRoot, file);
    if (anchorLines) return anchorLines;
    const [repoName, ...rest] = file.split('/');
    const prefixedRoot = prefixedRoots.get(repoName);
    return prefixedRoot && rest.length > 0 ? readLinesWithin(prefixedRoot, rest.join('/')) : undefined;
  };
};
