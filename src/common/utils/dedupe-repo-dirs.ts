import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DedupeRepoDirsOptions {
  anchorDir: string;
  repoDirs: string[];
}

const toRealPath = (target: string): string => {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
};

/**
 * Resolve repository directories to real paths, dropping repeats and the anchor repository.
 *
 * @param options - The anchor repository directory and the candidate context directories
 * @returns Unique real paths of the context directories, in first-seen order
 */
export const dedupeRepoDirs = ({ anchorDir, repoDirs }: DedupeRepoDirsOptions): string[] => {
  const seen = new Set<string>([toRealPath(anchorDir)]);
  const unique: string[] = [];
  for (const repoDir of repoDirs) {
    const realDir = toRealPath(repoDir);
    if (seen.has(realDir)) continue;
    seen.add(realDir);
    unique.push(realDir);
  }
  return unique;
};
