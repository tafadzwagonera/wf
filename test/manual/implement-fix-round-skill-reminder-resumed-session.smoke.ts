/**
 * Manual Test: after a plan stage that loaded a skill, the implement fix round reminds the model of every loaded skill
 *
 * Run (after `yarn build`): nr test:manual implement-fix-round-skill-reminder-resumed-session.smoke
 *
 * Verifies:
 *   1. `wf issue --from plan --to implement` exits 0
 *   2. The implement stage resumes the plan session
 *   3. The implement first prompt pastes coding-style but not test-driven-development (the plan session holds it)
 *   4. stdout reports that test-driven-development was skipped as already loaded
 *   5. The fix prompt ends with the reminder naming the implement skills and the plan-loaded skill
 *   6. The fix prompt carries no skill text
 *
 * Calls the compiled CLI against a fake `claude` that answers the plan stage and records every prompt.
 * Spends no API credits.
 */
import { colors } from './support/colors';
import {
  cleanupPlanImplementHarness, PLAN_SESSION_ID, readPrompts, runPlanThroughImplement, setupPlanImplementHarness,
  type PlanImplementHarness,
} from './support/plan-implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const FIX_MARKER = 'enforced verification commands failed';
const REMINDER = 'Follow the loaded skills: `coding-style`, `test-driven-development` and `writing-plans`.';
const SKIP_LINE = "Skill('test-driven-development') already loaded in session, skipping";

const plan = {
  action: 'fix',
  summary: 'Create the fixed.marker file in the repository root',
  steps: ['Create fixed.marker in the repository root of repo with the single line "fixed".'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/fixed.marker', status: 'to-create' }],
  affectedRepositories: ['repo'],
  risks: [],
  verification: {
    targeted: [{ id: 'marker', run: "bash -c 'test -f fixed.marker'", policy: 'enforced', reason: 'marker exists' }],
  },
};

const verifyPrompts = (prompts: string[], output: string): void => {
  const implementPrompts = prompts.filter(prompt => prompt.includes('Implement the changes described above'));
  const fixPrompt = prompts.find(prompt => prompt.includes(FIX_MARKER)) ?? '';
  const first = implementPrompts[0] ?? '';
  check('the implement stage resumes the plan session', first.includes(PLAN_SESSION_ID), first.slice(0, 300));
  check('the implement first prompt pastes coding-style', first.includes('## Skill: coding-style'));
  check('the implement first prompt omits test-driven-development', !first.includes('## Skill: test-driven-development'));
  check('stdout reports the skipped skill', output.includes(SKIP_LINE), output.slice(-600));
  check('the fix prompt ends with the skill reminder', fixPrompt.trimEnd().endsWith(REMINDER), fixPrompt.slice(-300));
  check('the fix prompt carries no skill text', !fixPrompt.includes('## Skill:'));
};

const runScenario = (): void => {
  const harness: PlanImplementHarness = setupPlanImplementHarness('wf-fix-reminder-resume-', {
    plan,
    planSkills: ['test-driven-development', 'writing-plans'],
    implementSkills: ['coding-style', 'test-driven-development'],
  });
  try {
    const { exitCode, output } = runPlanThroughImplement(harness);
    check('wf issue --from plan --to implement exits 0', exitCode === 0, output.slice(-1200));
    verifyPrompts(readPrompts(harness), output);
  } finally {
    cleanupPlanImplementHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n plan -> implement: fix round reminds the model of every loaded skill\n'));
  runScenario();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
