import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveExistingRepoDir } from './repo-resolution';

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

/**
 * Drop repeated `-r/--repos` tokens that resolve to the same real directory.
 *
 * @param repos - Repository tokens from `-r/--repos`
 * @returns The raw token of each first occurrence, in input order
 */
export const dedupeRepoInputs = (repos: string[]): string[] => {
  const seen = new Set<string>();
  return repos.filter(repo => {
    const key = toRealPath(resolveExistingRepoDir(repo, process.cwd()) ?? repo);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Return command options with repeated `repos` entries removed.
 *
 * @param options - Command options that may carry `repos`
 * @returns The same options when there is nothing to dedupe, otherwise a copy with unique repos
 */
export const withDedupedRepos = <T extends { repos?: string[] }>(options?: T): T | undefined => {
  if (!options?.repos?.length) return options;
  return { ...options, repos: dedupeRepoInputs(options.repos) };
};
