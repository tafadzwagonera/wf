import { createHash } from 'node:crypto';
import * as path from 'node:path';

export interface DeriveRepoReviewScopeOptions {
  repoDir: string;
  siblingDirs: string[];
}

/** Length of the path-hash suffix in a repo review scope name. Unmeasured default: no reason was recorded for 8. */
const PATH_HASH_LENGTH = 8;

/**
 * Name the repo-scope suffix of a multi-repo review artifact (`<ticket>-<scope>-review.<ext>`).
 *
 * @param options - The repository directory and the other repositories reviewed in the same run
 * @returns The repository basename, or the basename plus a short path hash when a sibling shares the basename
 */
export const deriveRepoReviewScope = ({ repoDir, siblingDirs }: DeriveRepoReviewScopeOptions): string => {
  const repoName = path.basename(repoDir);
  if (!siblingDirs.some(dir => path.basename(dir) === repoName)) return repoName;
  const pathHash = createHash('sha1').update(path.resolve(repoDir)).digest('hex').slice(0, PATH_HASH_LENGTH);
  return `${repoName}-${pathHash}`;
};
