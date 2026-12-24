/**
 * Manual Test: an independent repo whose name starts with another repo's name does not inherit its plans
 *
 * Run (after `yarn build`): nr test:manual detect-prior-plans-worktree-sibling-repo-excluded.smoke
 *
 * Verifies:
 *   1. from repo-a-tools (a plain git repo), --detect prior-plans -f json exits 0
 *   2. priorPlans.plans is empty although <wfHome>/repo-a/ holds a plan
 *   3. priorPlans.repoName is repo-a-tools
 *   4. no file is written under <wfHome>/repo-a-tools/
 */
import * as path from 'node:path';
import { createChecker, listFiles, runMain, type AnchoredReposDir } from './support/detect-cli-harness';
import {
  createPlanHistoryReposDir, detectPriorPlans, parsePriorPlans, seedSourceRepoPlan,
} from './support/prior-plans-detect-harness';
import { summarise } from './support/reporter';

const SIBLING_NAME = 'repo-a-tools';

const { counts, check } = createChecker();

const checkSiblingRun = (dirs: AnchoredReposDir): void => {
  const run = detectPriorPlans(dirs, dirs.repoRoot(SIBLING_NAME));
  const priorPlans = parsePriorPlans(run);
  check(run.status === 0, 'sibling run exits 0', run.output);
  check(priorPlans?.plans?.length === 0, 'no plans are listed', run.stdout);
  check(priorPlans?.repoName === SIBLING_NAME, 'repoName is the sibling folder name', run.stdout);
};

const checkReadOnly = (dirs: AnchoredReposDir): void => {
  const files = listFiles(path.join(dirs.wfHome, SIBLING_NAME));
  check(files.length === 0, 'nothing is written under the sibling wf folder', files.join(', '));
};

const main = (): void => {
  console.log('\n prior plans ignore a same-prefix sibling repo\n');
  const dirs = createPlanHistoryReposDir([SIBLING_NAME]);
  try {
    seedSourceRepoPlan(dirs);
    checkSiblingRun(dirs);
    checkReadOnly(dirs);
  } finally {
    dirs.cleanup();
  }
  summarise(counts);
};

runMain(main);
