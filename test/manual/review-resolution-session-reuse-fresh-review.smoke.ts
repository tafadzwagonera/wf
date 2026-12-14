/**
 * Manual smoke test: a review started without session state still hands its session to the resolution plan,
 * but every skill is loaded again because that thread holds none.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-session-reuse-fresh-review.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from review --to review
 * --no-branch` with `stages.plan.skills: ['writing-plans']`, driven through a PTY with a fake `claude` that records
 * every spawn's argv and prompt. The review reports one error and "Resolve all the issues" is selected. Prompts are
 * located by role because the review stage spawns extra epilogue and commit-description calls.
 *
 * Verify:
 *   1. The resolution plan (first plan-role prompt) resumes the first review spawn's session.
 *   2. The resolution plan carries the full `## Skill: writing-plans` section.
 *   3. The PTY output never prints `already loaded in session, skipping`.
 *   4. The spawn right after the resolution plan is the resolution implement; it resumes the resolution plan's
 *      session and omits `## Skill: writing-plans`.
 *   5. The command exits 0.
 *
 * Wire up: support/review-resolution-harness.ts (temp git repo, fake `claude`, isolated HOME, PTY driver).
 * Requires `yarn build`. Teardown: the harness temp root is removed.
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

const steps = [
  { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' },
  { name: 'session', waitFor: 'Start a new session', send: '\r' },
  { name: 'resolve', waitFor: 'Resolve all the issues', send: '\r' },
];

const describe = (prompt: SpawnPrompt | undefined): string =>
  prompt ? `spawn ${prompt.spawn} (${prompt.role}) resumes ${prompt.resumes ?? 'nothing'}` : 'no prompt found';

const forksSessionOf = (prompt: SpawnPrompt | undefined, parentSpawn: number | undefined): boolean =>
  prompt?.resumes === `sess-${parentSpawn}` && /^--fork-session$/m.test(prompt.text);

const assertPrompts = (prompts: SpawnPrompt[]): void => {
  const resolutionPlan = prompts.find(prompt => prompt.role === 'plan');
  const firstReview = prompts.find(prompt => prompt.role === 'review');
  const resolutionImplement = resolutionPlan && prompts.find(prompt => prompt.spawn === resolutionPlan.spawn + 1);
  assert('resolution plan forks the review session', forksSessionOf(resolutionPlan, firstReview?.spawn),
    `${describe(resolutionPlan)}; first review ${describe(firstReview)}`);
  assert('resolution plan loads writing-plans in full', resolutionPlan?.text.includes(PLAN_SKILL_SECTION) ?? false);
  assert('resolution implement forks the resolution plan session',
    resolutionImplement?.role === 'implement' && forksSessionOf(resolutionImplement, resolutionPlan?.spawn),
    describe(resolutionImplement));
  assert('resolution implement omits the writing-plans section',
    resolutionImplement !== undefined && !resolutionImplement.text.includes(PLAN_SKILL_SECTION));
};

const setupHarness = () => setupResolutionHarness('wf-review-resolution-fresh-', {
  review: [buildReviewResponse([errorIssue]), buildReviewResponse([])],
  plan: [buildResolutionPlanResponse()],
  implement: [buildImplementResponse()],
}, { planSkills: ['writing-plans'] });

const runScenario = (harness: ReturnType<typeof setupHarness>): void => {
  const result = runIssueInPty(harness, steps);
  assert('command exits 0', result.exitCode === 0,
    `exit ${result.exitCode} ${result.failure ?? ''}\n${result.output.slice(-1500)}`);
  assert('no skip line printed', !result.output.includes('already loaded in session, skipping'));
  assertPrompts(listSpawnPrompts(harness));
};

const main = async (): Promise<void> => {
  console.log('\n review resolution session reuse after a fresh review\n');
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
