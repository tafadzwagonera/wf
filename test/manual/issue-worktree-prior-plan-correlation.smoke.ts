/**
 * Manual Test: wf issue --to plan run from a worktree reports and injects a prior plan of the source repo
 *
 * Run (after `yarn build`): nr test:manual issue-worktree-prior-plan-correlation.smoke
 *
 * Scenarios (plan stage on the claude CLI stub, worktree repo-feature cut from repo and sitting beside it in
 * WF_REPOS_DIR, `node dist/main.js issue --action fix --custom-plan source.md --no-branch --to plan`, no -r):
 *   A. a plan sharing keywords with the source text is seeded under ~/.wf/repo/jira/
 *   B. control: no plan is seeded anywhere
 *
 * Verify:
 *   A1. exit 0 and the output has "Correlated prior plans (repo-feature):"
 *   A2. the output lists the seeded plan filename on an overlap line
 *   A3. the plan-turn prompt contains "Prior plan correlation (repo-feature):"
 *   B1. exit 0 and the output has "No prior plans correlated (repo-feature)"
 *   B2. the plan-turn prompt has no "Prior plan correlation" section
 *
 * Wire up: support/plan-cli-harness.ts + support/plan-worktree-scenario.ts. Requires `yarn build`.
 * Teardown: the worktree is removed, then the harness temp root.
 */
import * as path from 'node:path';
import {
  cleanupPlanHarness, readPlanPrompt, setupPlanHarness, type PlanHarness, type PlanRunResult,
} from './support/plan-cli-harness';
import {
  addWorktreeBesideRepo, priorPlan, removeWorktreeBesideRepo, runIssueToPlanFromWorktree, seedSourceRepoPlan,
  sourceContent, WORKTREE_NAME,
} from './support/plan-worktree-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const generatedPlan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: [`Add a note to ${WORKTREE_NAME}/src/a.ts.`],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: `${WORKTREE_NAME}/src/a.ts`, status: 'found' }],
  affectedRepositories: [WORKTREE_NAME],
  risks: [],
};

const withWorktreeHarness = (check: (harness: PlanHarness) => void): void => {
  const harness = setupPlanHarness('wf-issue-worktree-corr-', generatedPlan, { 'source.md': sourceContent });
  try {
    addWorktreeBesideRepo(harness);
    check(harness);
    removeWorktreeBesideRepo(harness);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const checkSeededScenario = (harness: PlanHarness): void => {
  const seededFilename = path.basename(seedSourceRepoPlan(harness));
  const result: PlanRunResult = runIssueToPlanFromWorktree(harness);
  const tail = result.output.slice(-1200);
  assert('A: exits 0', result.exitCode === 0, tail);
  assert('A: output has the correlation header', result.output.includes(`Correlated prior plans (${WORKTREE_NAME}):`), tail);
  assert('A: output lists the seeded plan', result.output.includes(`- ${seededFilename} [fix] overlap`), tail);
  assert('A: prompt has the Prior plan correlation section',
    readPlanPrompt(harness, 1).includes(`Prior plan correlation (${WORKTREE_NAME}):`));
};

const checkControlScenario = (harness: PlanHarness): void => {
  const result = runIssueToPlanFromWorktree(harness);
  const tail = result.output.slice(-1200);
  assert('B: exits 0', result.exitCode === 0, tail);
  assert('B: output says no prior plans correlated',
    result.output.includes(`No prior plans correlated (${WORKTREE_NAME})`), tail);
  assert('B: prompt has no Prior plan correlation section',
    !readPlanPrompt(harness, 1).includes('Prior plan correlation'));
};

const main = (): void => {
  console.log('\n issue --to plan from a worktree: prior plan correlation\n');
  withWorktreeHarness(checkSeededScenario);
  withWorktreeHarness(checkControlScenario);
  summarise(counts);
};

main();
