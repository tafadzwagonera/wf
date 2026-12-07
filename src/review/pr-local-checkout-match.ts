import type { GitService } from '../integrations/git/git.service';
import { splitDiffByFile } from './summarise-diff';

export type PullRequestCheckoutInput = {
  repoDir: string | undefined;
  sourceBranch: string;
  destinationBranch: string;
  prDiff: string;
};

export type PullRequestCheckoutMatch = { matches: true } | { matches: false; reason: string };

const extractDiffFiles = (prDiff: string): Set<string> =>
  new Set(
    splitDiffByFile(prDiff).map(segment => {
      const renamedTo = /^rename to (.+)$/m.exec(segment.patch);
      return renamedTo ? renamedTo[1] : segment.file;
    })
  );

const describeFileSetMismatch = (localFiles: Set<string>, prFiles: Set<string>): string | undefined => {
  const onlyLocal = [...localFiles].filter(file => !prFiles.has(file)).sort((a, b) => a.localeCompare(b));
  const onlyPr = [...prFiles].filter(file => !localFiles.has(file)).sort((a, b) => a.localeCompare(b));
  if (onlyLocal.length === 0 && onlyPr.length === 0) return undefined;

  const parts = [
    onlyLocal.length > 0 ? `only local: ${onlyLocal.join(', ')}` : '',
    onlyPr.length > 0 ? `only PR: ${onlyPr.join(', ')}` : '',
  ].filter(Boolean);
  return `local changed files differ from the PR diff (${parts.join('; ')})`;
};

const mismatch = (reason: string): PullRequestCheckoutMatch => ({ matches: false, reason });

export const matchLocalCheckoutToPullRequest = async (
  { repoDir, sourceBranch, destinationBranch, prDiff }: PullRequestCheckoutInput,
  gitService: Pick<GitService, 'getBranchInfo' | 'getMergeBase' | 'getChangedFilesSince'>
): Promise<PullRequestCheckoutMatch> => {
  if (!repoDir) return mismatch('no local repository for this PR');

  try {
    const { current } = await gitService.getBranchInfo(repoDir);
    if (current !== sourceBranch) return mismatch(`local branch ${current} is not the PR branch ${sourceBranch}`);

    const mergeBase = await gitService.getMergeBase(destinationBranch, 'HEAD', repoDir);
    if (!mergeBase) return mismatch(`no merge-base between ${destinationBranch} and HEAD`);

    const localFiles = new Set(await gitService.getChangedFilesSince(mergeBase, repoDir));
    const fileSetMismatch = describeFileSetMismatch(localFiles, extractDiffFiles(prDiff));
    return fileSetMismatch ? mismatch(fileSetMismatch) : { matches: true };
  } catch (error) {
    return mismatch(error instanceof Error ? error.message : String(error));
  }
};
