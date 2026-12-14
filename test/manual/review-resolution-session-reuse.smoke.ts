/**
 * Manual smoke test: "Resolve all the issues" forks the review's provider session and skips skills
 * that thread already loaded.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-session-reuse.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from plan --to review
 * --no-branch` driven through a PTY with a fake `claude` that records every spawn's argv and prompt. Plan loads
 * `writing-plans`, implement resumes the plan session and loads `coding-style`, review resumes the implement session
 * and reports one error. "Resolve all the issues" is selected. Prompts are located by role (plan, implement, review)
 * rather than spawn number because the review stage spawns extra epilogue and commit-description calls.
 *
 * Verify:
 *   1. The original plan prompt carries the full `## Skill: writing-plans` section.
 *   2. The resolution plan (second plan-role prompt) forks the first review spawn's session and omits that section.
 *   3. The PTY output prints `Skill('writing-plans') already loaded in session, skipping` after the menu answer.
 *   4. The resolution plan prompt ends with the `Follow the loaded skill` reminder naming `writing-plans`.
 *   5. The spawn right after the resolution plan is the resolution implement; it forks the resolution plan's
 *      session and carries neither `## Skill: writing-plans` nor `## Skill: coding-style`.
 *   6. The PTY output prints `Skill('coding-style') already loaded in session, skipping`.
 *   7. The command exits 0.
 *
 * Wire up: support/review-resolution-harness.ts (temp git repo, fake `claude`, isolated HOME, PTY driver) with
 * `fromStage: 'plan'` so no plan artifact is seeded. Requires `yarn build`. Teardown: the harness temp root is removed.
 */
import {
  buildImplementResponse,
  buildResolutionPlanResponse,
  buildReviewResponse,
  cleanupResolutionHarness,
  listSpawnPrompts,
  runIssueInPty,
  setupResolutionHarness,
  type SpawnPrompt,
} from './support/review-resolution-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const errorIssue = { severity: 'error', risk: 1, message: 'greet is not friendly enough', file: 'greeter.js', line: 1 };
const PLAN_SKILL_SECTION = '## Skill: writing-plans';
const IMPLEMENT_SKILL_SECTION = '## Skill: coding-style';
const PLAN_SKIP_LINE = "Skill('writing-plans') already loaded in session, skipping";
const IMPLEMENT_SKIP_LINE = "Skill('coding-style') already loaded in session, skipping";

const steps = [
  { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' },
  { name: 'discuss', waitFor: 'discuss the plan', send: 'n\r' },
  { name: 'implementSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'pull', waitFor: 'Pull latest changes', send: 'n\r' },
  { name: 'reviewSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'resolve', waitFor: 'Resolve all the issues', send: '\r' },
];

const describe = (prompt: SpawnPrompt | undefined): string =>
  prompt ? `spawn ${prompt.spawn} (${prompt.role}) resumes ${prompt.resumes ?? 'nothing'}` : 'no prompt found';

const forksSessionOf = (prompt: SpawnPrompt | undefined, parentSpawn: number | undefined): boolean =>
  prompt?.resumes === `sess-${parentSpawn}` && /^--fork-session$/m.test(prompt.text);

const assertResolutionPlan = (prompts: SpawnPrompt[], outputAfterMenu: string): SpawnPrompt | undefined => {
  const [originalPlan, resolutionPlan] = prompts.filter(prompt => prompt.role === 'plan');
  const firstReview = prompts.find(prompt => prompt.role === 'review');
  assert('original plan loads writing-plans', originalPlan?.text.includes(PLAN_SKILL_SECTION) ?? false, describe(originalPlan));
  assert('resolution plan forks the review session', forksSessionOf(resolutionPlan, firstReview?.spawn),
    `${describe(resolutionPlan)}; first review ${describe(firstReview)}`);
  assert('resolution plan omits the writing-plans section', !resolutionPlan?.text.includes(PLAN_SKILL_SECTION));
  assert('resolution plan reminds the model to follow writing-plans',
    resolutionPlan?.text.includes('Follow the loaded skill: `writing-plans`.') ?? false, resolutionPlan?.text.slice(-300));
  assert('writing-plans skip line printed after the menu answer', outputAfterMenu.includes(PLAN_SKIP_LINE),
    outputAfterMenu.slice(0, 1500));
  return resolutionPlan;
};

const assertResolutionImplement = (
  prompts: SpawnPrompt[], resolutionPlan: SpawnPrompt | undefined, outputAfterMenu: string
): void => {
  const resolutionImplement = resolutionPlan && prompts.find(prompt => prompt.spawn === resolutionPlan.spawn + 1);
  assert('resolution implement forks the resolution plan session',
    resolutionImplement?.role === 'implement' && forksSessionOf(resolutionImplement, resolutionPlan?.spawn),
    describe(resolutionImplement));
  const implementText = resolutionImplement?.text ?? '';
  assert('resolution implement omits both skill sections',
    resolutionImplement !== undefined
    && !implementText.includes(PLAN_SKILL_SECTION)
    && !implementText.includes(IMPLEMENT_SKILL_SECTION));
  assert('coding-style skip line printed after the menu answer', outputAfterMenu.includes(IMPLEMENT_SKIP_LINE),
    outputAfterMenu.slice(0, 2500));
};

const setupHarness = () => setupResolutionHarness('wf-review-resolution-session-', {
  review: [buildReviewResponse([errorIssue]), buildReviewResponse([])],
  plan: [buildResolutionPlanResponse(), buildResolutionPlanResponse()],
  implement: [buildImplementResponse(), buildImplementResponse()],
}, { planSkills: ['writing-plans'], implementSkills: ['coding-style'], fromStage: 'plan' });

const runScenario = (harness: ReturnType<typeof setupHarness>): void => {
  const result = runIssueInPty(harness, steps);
  assert('command exits 0', result.exitCode === 0,
    `exit ${result.exitCode} ${result.failure ?? ''}\n${result.output.slice(-1500)}`);
  const prompts = listSpawnPrompts(harness);
  const [menuStart] = result.marks['resolve'] ?? [0];
  const outputAfterMenu = result.output.slice(menuStart);
  assertResolutionImplement(prompts, assertResolutionPlan(prompts, outputAfterMenu), outputAfterMenu);
};

const main = async (): Promise<void> => {
  console.log('\n review resolution session reuse\n');
  const harness = setupHarness();
  try {
    runScenario(harness);
  } finally {
    cleanupResolutionHarness(harness);
  }
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
