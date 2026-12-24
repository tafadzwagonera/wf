/**
 * Manual Test: from a git worktree, issue:plan --detect prior-plans lists plans stored under the source repo
 *
 * Run (after `yarn build`): nr test:manual detect-prior-plans-worktree-source-repo.smoke
 *
 * Verifies:
 *   1. from a linked worktree, --detect prior-plans -f json exits 0
 *   2. priorPlans.plans holds exactly the plan seeded under <wfHome>/repo-a/
 *   3. priorPlans.repoName stays the worktree folder name
 *   4. no file is written under <wfHome>/repo-a-feature/
 *   5. control: the main checkout lists the same plan
 */
import * as path from 'node:path';
import { createChecker, listFiles, runMain, type AnchoredReposDir } from './support/detect-cli-harness';
import {
  addWorktree, commitSourceRepo, createPlanHistoryReposDir, detectPriorPlans, parsePriorPlans, removeWorktree,
  seedSourceRepoPlan, SOURCE_REPO,
} from './support/prior-plans-detect-harness';
import { summarise } from './support/reporter';

const WORKTREE_NAME = 'repo-a-feature';

const { counts, check } = createChecker();

const checkWorktreeRun = (dirs: AnchoredReposDir, seededFilename: string): void => {
  const run = detectPriorPlans(dirs, dirs.repoRoot(WORKTREE_NAME));
  const priorPlans = parsePriorPlans(run);
  check(run.status === 0, 'worktree run exits 0', run.output);
  check(
    priorPlans?.plans?.length === 1 && priorPlans.plans[0].filename === seededFilename,
    'worktree lists the plan stored under the source repo', run.stdout,
  );
  check(priorPlans?.repoName === WORKTREE_NAME, 'repoName stays the worktree folder name', run.stdout);
};

const checkReadOnly = (dirs: AnchoredReposDir): void => {
  const files = listFiles(path.join(dirs.wfHome, WORKTREE_NAME));
  check(files.length === 0, 'nothing is written under the worktree wf folder', files.join(', '));
};

const checkMainCheckout = (dirs: AnchoredReposDir, seededFilename: string): void => {
  const priorPlans = parsePriorPlans(detectPriorPlans(dirs, dirs.repoRoot(SOURCE_REPO)));
  check(
    priorPlans?.plans?.[0]?.filename === seededFilename, 'main checkout lists the same plan', JSON.stringify(priorPlans),
  );
};

const seedWorktreeScenario = (dirs: AnchoredReposDir): string => {
  commitSourceRepo(dirs);
  const seededFilename = seedSourceRepoPlan(dirs);
  addWorktree(dirs, WORKTREE_NAME);
  return seededFilename;
};

const main = (): void => {
  console.log('\n prior plans from a worktree include the source repo\n');
  const dirs = createPlanHistoryReposDir([]);
  try {
    const seededFilename = seedWorktreeScenario(dirs);
    checkWorktreeRun(dirs, seededFilename);
    checkReadOnly(dirs);
    checkMainCheckout(dirs, seededFilename);
    removeWorktree(dirs, WORKTREE_NAME);
  } finally {
    dirs.cleanup();
  }
  summarise(counts);
};

runMain(main);
