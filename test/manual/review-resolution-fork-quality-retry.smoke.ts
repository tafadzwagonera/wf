/**
 * Manual smoke test: a plan-quality retry after a forked resolution plan never writes into the review session.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-fork-quality-retry.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from plan --to review
 * --no-branch` driven through a PTY with a fake `claude`. "Resolve all the issues" is selected. The first
 * resolution-plan spawn returns a plan that breaks the blocking rename-target rule, so wf retries with feedback.
 * Run A: the fork reports a new session id. Run B: the fork reports the parent (review) session id.
 *
 * Verify:
 *   1. The first resolution-plan spawn resumes the first review session with `--fork-session`.
 *   2. Run A: the retry resumes the fork's id without `--fork-session`.
 *   3. Run B: the retry resumes the review session again with `--fork-session`.
 *   4. Run B: no plan spawn after the first resolution plan resumes the review session without `--fork-session`.
 *   5. Both runs exit 0.
 *
 * Status: not yet verified green. The first run timed out at the plan menu because this file used the old
 * yes/no step; it now waits for the arrow-key menu and picks "Exit stage". That fix was never run to completion.
 * `review-resolution-session-reuse.smoke`, `review-resolution-plan-history.smoke` and
 * `review-resolution-severity-history.smoke` still carry the stale `discuss the plan` step and time out the same way.
 *
 * Wire up: support/review-resolution-harness.ts with `fromStage: 'plan'`. Requires `yarn build`.
 * Teardown: the harness temp root is removed.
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

const steps = [
  { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' },
  { name: 'discuss', waitFor: 'What would you like to do with the plan', send: '\u001B[B\r' },
  { name: 'implementSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'pull', waitFor: 'Pull latest changes', send: 'n\r' },
  { name: 'reviewSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'resolve', waitFor: 'Resolve all the issues', send: '\r' },
];

const violatingPlan = (forkReportsParentId: boolean) => buildResolutionPlanResponse(
  { steps: [{ description: 'Rename greet in repo/greeter.js.' }] },
  forkReportsParentId ? { sessionId: 'resumed' } : {}
);

const setupHarness = (forkReportsParentId: boolean) => setupResolutionHarness('wf-resolution-fork-retry-', {
  review: [buildReviewResponse([errorIssue]), buildReviewResponse([])],
  plan: [buildResolutionPlanResponse(), violatingPlan(forkReportsParentId), buildResolutionPlanResponse()],
  implement: [buildImplementResponse(), buildImplementResponse()],
}, { fromStage: 'plan' });

const hasForkFlag = (prompt: SpawnPrompt | undefined): boolean => /^--fork-session$/m.test(prompt?.text ?? '');

const describe = (prompt: SpawnPrompt | undefined): string => {
  if (!prompt) return 'no prompt found';
  return `spawn ${prompt.spawn} (${prompt.role}) resumes ${prompt.resumes ?? 'nothing'} fork=${hasForkFlag(prompt)}`;
};

const assertRun = (name: string, forkReportsParentId: boolean): void => {
  const harness = setupHarness(forkReportsParentId);
  try {
    const result = runIssueInPty(harness, steps);
    assert(`${name}: command exits 0`, result.exitCode === 0,
      `exit ${result.exitCode} ${result.failure ?? ''}\n${result.output.slice(-1500)}`);
    const prompts = listSpawnPrompts(harness);
    const firstReview = prompts.find(prompt => prompt.role === 'review');
    const [, firstResolutionPlan, retry] = prompts.filter(prompt => prompt.role === 'plan');
    assert(`${name}: first resolution plan forks the review session`,
      firstResolutionPlan?.resumes === `sess-${firstReview?.spawn}` && hasForkFlag(firstResolutionPlan),
      `${describe(firstResolutionPlan)}; review ${describe(firstReview)}`);
    assert(`${name}: a retry spawn exists`, retry !== undefined, prompts.map(describe).join('\n'));
    if (forkReportsParentId) assertParentRetry(name, retry, firstReview);
    else assertForkRetry(name, retry, firstResolutionPlan);
  } finally {
    cleanupResolutionHarness(harness);
  }
};

const assertForkRetry = (name: string, retry: SpawnPrompt | undefined, firstPlan: SpawnPrompt | undefined): void =>
  assert(`${name}: retry resumes the fork id without forking again`,
    retry?.resumes === `sess-${firstPlan?.spawn}` && !hasForkFlag(retry), describe(retry));

const assertParentRetry = (
  name: string, retry: SpawnPrompt | undefined, firstReview: SpawnPrompt | undefined
): void => {
  assert(`${name}: retry forks the review session again`,
    retry?.resumes === `sess-${firstReview?.spawn}` && hasForkFlag(retry), describe(retry));
  assert(`${name}: retry does not resume the review session in place`,
    !(retry?.resumes === `sess-${firstReview?.spawn}` && !hasForkFlag(retry)), describe(retry));
};

const main = async (): Promise<void> => {
  console.log('\n review resolution fork: plan-quality retry\n');
  assertRun('A (fork reports new id)', false);
  assertRun('B (fork reports parent id)', true);
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
