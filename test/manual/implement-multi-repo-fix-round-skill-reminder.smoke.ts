/**
 * Manual Test: a non-primary repo's verification fix round reminds the model of implement skills only
 *
 * Run (after `yarn build`): nr test:manual implement-multi-repo-fix-round-skill-reminder.smoke
 *
 * Verifies:
 *   1. `wf issue --from plan --to implement -r repoA repoB` exits 0
 *   2. repoB's first implement prompt pastes both implement skills in full and carries no resume argument
 *   3. repoB's fix prompt ends with a reminder naming the implement skills only
 *   4. repoB's fix prompt never mentions the plan-only skill
 *   5. repoA's fix prompt reminds the model of the implement skills and the plan-loaded skill
 *   6. No fix prompt carries skill text
 *
 * Calls the compiled CLI against a fake `claude` that answers the plan stage and records every prompt with its
 * working directory and arguments. Spends no API credits.
 *
 * Scope: exercises the adapter's programmatic fix passes. Plan-step and design-conformance fix rounds (the path that
 * `scopeSessionContextToRepo` clearing `loadedSkills` protects) are covered by the `issue.command.spec.ts` specs.
 */
import { colors } from './support/colors';
import {
  cleanupPlanImplementHarness, readPromptRuns, runPlanThroughImplement, setupPlanImplementHarness,
  type PlanImplementHarness, type PromptRun,
} from './support/plan-implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const FIX_MARKER = 'enforced verification commands failed';
const IMPLEMENT_MARKER = 'Implement the changes described above';
const PLAN_ONLY_SKILL = 'writing-plans';
const REMINDER_REPO_A = 'Follow the loaded skills: `coding-style`, `test-driven-development` and `writing-plans`.';
const REMINDER_REPO_B = 'Follow the loaded skills: `coding-style` and `test-driven-development`.';
const skillHeadings = ['## Skill: coding-style', '## Skill: test-driven-development'];

const plan = {
  action: 'fix',
  summary: 'Create the fixed.marker file in the root of both repositories',
  steps: ['Create fixed.marker in the repository root of repoA and repoB with the single line "fixed".'],
  estimatedComplexity: 'low',
  affectedFiles: [
    { filePath: 'repoA/fixed.marker', status: 'to-create' },
    { filePath: 'repoB/fixed.marker', status: 'to-create' },
  ],
  affectedRepositories: ['repoA', 'repoB'],
  risks: [],
  verification: {
    targeted: [{ id: 'marker', run: "bash -c 'test -f fixed.marker'", policy: 'enforced', reason: 'marker exists' }],
  },
};

const promptsForRepo = (runs: PromptRun[], repo: string): PromptRun[] =>
  runs.filter(run => run.cwd.endsWith(`/${repo}`));

const verifyRepoB = (runs: PromptRun[]): void => {
  const repoB = promptsForRepo(runs, 'repoB');
  const first = repoB.find(run => run.prompt.includes(IMPLEMENT_MARKER));
  const fix = repoB.find(run => run.prompt.includes(FIX_MARKER))?.prompt ?? '';
  check('repoB ran an implement pass', first !== undefined, `cwds: ${runs.map(run => run.cwd).join(', ')}`);
  check('repoB first prompt pastes every implement skill', skillHeadings.every(h => first?.prompt.includes(h)));
  check('repoB first prompt carries no resume argument', first?.args.includes('--resume') === false, String(first?.args));
  check('repoB ran a fix round', fix !== '', 'no repoB prompt contained the fix marker');
  check('repoB fix prompt ends with the implement-only reminder', fix.trimEnd().endsWith(REMINDER_REPO_B), fix.slice(-300));
  check('repoB fix prompt never mentions the plan-only skill', !fix.includes(PLAN_ONLY_SKILL), fix.slice(-300));
  check('repoB fix prompt carries no skill text', !fix.includes('## Skill:'));
};

const verifyRepoA = (runs: PromptRun[]): void => {
  const fix = promptsForRepo(runs, 'repoA').find(run => run.prompt.includes(FIX_MARKER))?.prompt ?? '';
  check('repoA ran a fix round', fix !== '', 'no repoA prompt contained the fix marker');
  check('repoA fix prompt ends with the full reminder', fix.trimEnd().endsWith(REMINDER_REPO_A), fix.slice(-300));
  check('repoA fix prompt carries no skill text', !fix.includes('## Skill:'));
};

const setupScenario = (): PlanImplementHarness =>
  setupPlanImplementHarness('wf-multi-repo-reminder-', {
    plan,
    planSkills: ['test-driven-development', PLAN_ONLY_SKILL],
    implementSkills: ['coding-style', 'test-driven-development'],
    repos: ['repoA', 'repoB'],
  });

const runScenario = (): void => {
  const harness = setupScenario();
  try {
    const { exitCode, output } = runPlanThroughImplement(harness);
    check('wf issue --from plan --to implement exits 0', exitCode === 0, output.slice(-1200));
    const runs = readPromptRuns(harness);
    verifyRepoB(runs);
    verifyRepoA(runs);
  } finally {
    cleanupPlanImplementHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n multi-repo implement: fix-round reminder per repo\n'));
  runScenario();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
