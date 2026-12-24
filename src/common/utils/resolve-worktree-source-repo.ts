import * as fs from 'node:fs';
import * as path from 'node:path';

const GITDIR_LINE = /^gitdir: (.+)$/m;
const WORKTREES_DIR_NAME = 'worktrees';

/**
 * Find the folder name of the repository a git worktree was cut from.
 *
 * @param repoDir - Absolute path of the folder wf runs from
 * @returns The source repository folder name, or undefined when repoDir is not a linked worktree
 */
export const resolveWorktreeSourceRepoName = (repoDir: string): string | undefined => {
  const gitEntry = path.join(repoDir, '.git');
  if (!fs.existsSync(gitEntry) || fs.statSync(gitEntry).isDirectory()) return undefined;
  const gitDir = GITDIR_LINE.exec(fs.readFileSync(gitEntry, 'utf-8'))?.[1].trim();
  if (!gitDir) return undefined;
  const worktreesDir = path.dirname(path.resolve(repoDir, gitDir));
  if (path.basename(worktreesDir) !== WORKTREES_DIR_NAME) return undefined;
  return path.basename(path.dirname(path.dirname(worktreesDir)));
};
