/**
 * Manual smoke test: "Resolve only high and medium issues" never reports an info issue as a failed fix.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-severity-history.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from plan --to review
 * --no-branch` driven through a PTY with a fake `claude` that records every spawn's prompt. Reviews 1 and 2 both
 * report the same error and the same info issue, "Resolve only high and medium issues" is selected both times, and the
 * third review is clean.
 *
 * Verify:
 *   1. The second resolution plan prompt carries the resolution history.
 *   2. The second resolution plan prompt lists the repeated error text.
 *   3. The second resolution plan prompt does not list the info issue text.
 *   4. The command exits 0.
 *
 * Wire up: support/review-resolution-harness.ts (temp git repo, fake `claude`, isolated HOME, PTY driver) with
 * `fromStage: 'plan'`. Requires `yarn build`. Teardown: the harness temp root is removed.
 */
import {
  buildImplementResponse,
  buildResolutionPlanResponse,
  buildReviewResponse,
  cleanupResolutionHarness,
  listSpawnPrompts,
  runIssueInPty,
  setupResolutionHarness,
} from './support/review-resolution-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const errorIssue = { severity: 'high', risk: 1, message: 'greet is not friendly enough', file: 'greeter.js', line: 1 };
const infoIssue = { severity: 'low', message: 'consider renaming the greeter helper', file: 'greeter.js', line: 3 };
const HISTORY_MARKER = 'Resolution history';
const ERRORS_WARNINGS_KEYS = '\u001B[B\r';

const steps = [
  { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' },
  { name: 'discuss', waitFor: 'discuss the plan', send: 'n\r' },
  { name: 'implementSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'pull', waitFor: 'Pull latest changes', send: 'n\r' },
  { name: 'reviewSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'resolve', waitFor: 'Resolve all the issues', send: ERRORS_WARNINGS_KEYS },
  { name: 'resolveAgain', waitFor: 'Resolve all the issues', send: ERRORS_WARNINGS_KEYS },
];

const setupHarness = () => setupResolutionHarness('wf-review-severity-history-', {
  review: [
    buildReviewResponse([errorIssue, infoIssue]), buildReviewResponse([errorIssue, infoIssue]),
    buildReviewResponse([]),
  ],
  plan: [buildResolutionPlanResponse(), buildResolutionPlanResponse(), buildResolutionPlanResponse()],
  implement: [buildImplementResponse(), buildImplementResponse(), buildImplementResponse()],
}, { fromStage: 'plan' });

const assertSecondPlanPrompt = (secondText: string): void => {
  assert('second resolution plan carries the resolution history', secondText.includes(HISTORY_MARKER),
    secondText.slice(-1500));
  assert('second resolution plan lists the repeated error', secondText.includes(errorIssue.message));
  assert('second resolution plan does not list the info issue', !secondText.includes(infoIssue.message));
};

const main = async (): Promise<void> => {
  console.log('\n review resolution severity history\n');
  const harness = setupHarness();
  try {
    const result = runIssueInPty(harness, steps);
    assert('command exits 0', result.exitCode === 0,
      `exit ${result.exitCode} ${result.failure ?? ''}\n${result.output.slice(-1500)}`);
    assertSecondPlanPrompt(listSpawnPrompts(harness).filter(prompt => prompt.role === 'plan')[2]?.text ?? '');
  } finally {
    cleanupResolutionHarness(harness);
  }
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
