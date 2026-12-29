/**
 * Manual smoke test: the post-review menu resolves review issues in place.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-menu.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from review --to review`
 * driven through a PTY with a fake `claude` that answers by role: review with one error then a clean review,
 * a resolution plan, and an implementer edit. "Resolve all the issues" is selected from the menu.
 *
 * Verify:
 *   1. The first menu offers all four options once: "Resolve all the issues", "Resolve only high and medium issues",
 *      "Discuss the review" and "Exit stage".
 *   2. "Overwriting existing review artifact:" is printed before the review's next "Saved to".
 *   3. The resolution plan `<date>-<hash of spec-review>-fix-plan.json` sits beside `spec-review.md`.
 *   4. No second menu appears after the clean re-review, and the command exits 0.
 *   5. An info-only review offers no "Resolve only high and medium issues" option.
 *
 * Wire up: support/review-resolution-harness.ts (temp git repo, fake `claude`, isolated HOME, PTY driver).
 * Requires `yarn build`. Teardown: the harness temp root is removed.
 */
import * as fs from 'node:fs';
import { hashPlanArtifactSources } from '../../src/common/utils/plan-artifact';
import {
  buildImplementResponse,
  buildResolutionPlanResponse,
  buildReviewResponse,
  cleanupResolutionHarness,
  runIssueInPty,
  setupResolutionHarness,
} from './support/review-resolution-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const MENU_MESSAGE = 'What would you like to do with the review?';
const errorIssue = { severity: 'high', risk: 1, message: 'greet is not friendly enough', file: 'greeter.js', line: 1 };

const confirmAnchor = { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' };
const newSession = { name: 'session', waitFor: 'Start a new session', send: '\r' };
const preamble = [confirmAnchor, newSession];

const menuOptions = [
  'Resolve all the issues', 'Resolve only high and medium issues', 'Discuss the review', 'Exit stage',
];

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const assertMenuOptions = (menuOutput: string): void => {
  for (const option of menuOptions) {
    assert(`menu offers "${option}" once`, countOccurrences(menuOutput, option) === 1, menuOutput.slice(-600));
  }
};

const assertResolveAllArtifacts = (
  harness: ReturnType<typeof setupResolutionHarness>, result: ReturnType<typeof runIssueInPty>,
  savedAfterOverwrite: number, resolutionPlanSuffix: string,
): void => {
  const files = fs.readdirSync(harness.artifactDir);
  assert('resolution plan sits beside spec-review.md',
    files.includes('spec-review.md') && files.some(name => name.endsWith(resolutionPlanSuffix)), files.join(', '));
  assert('no second menu after the clean re-review',
    countOccurrences(result.output.slice(Math.max(savedAfterOverwrite, 0)), MENU_MESSAGE) === 0);
  assert('command exits 0', result.exitCode === 0, `exit ${result.exitCode} ${result.failure ?? ''}`);
};

const assertResolveAllResult = (
  harness: ReturnType<typeof setupResolutionHarness>, result: ReturnType<typeof runIssueInPty>
): void => {
  const overwrite = result.output.indexOf('Overwriting existing review artifact:');
  const savedAfterOverwrite = result.output.indexOf('Saved to', overwrite);
  const resolutionPlanSuffix = `${hashPlanArtifactSources(['spec-review'])}-fix-plan.json`;
  const [menuStart] = result.marks['resolve'] ?? [0];
  const menuOutput = result.output.slice(0, menuStart);
  assertMenuOptions(menuOutput);
  assert('overwrite warning precedes the second Saved to', overwrite > 0 && savedAfterOverwrite > overwrite,
    result.output.slice(-800));
  assertResolveAllArtifacts(harness, result, savedAfterOverwrite, resolutionPlanSuffix);
};

const runResolveAll = (): void => {
  const harness = setupResolutionHarness('wf-review-resolution-', {
    review: [buildReviewResponse([errorIssue]), buildReviewResponse([])],
    plan: [buildResolutionPlanResponse()],
    implement: [buildImplementResponse()],
  });
  try {
    const steps = [...preamble, { name: 'resolve', waitFor: 'Resolve all the issues', send: '\r' }];
    assertResolveAllResult(harness, runIssueInPty(harness, steps));
  } finally {
    cleanupResolutionHarness(harness);
  }
};

const runInfoOnly = (): void => {
  const harness = setupResolutionHarness('wf-review-resolution-info-', {
    review: [buildReviewResponse([{ severity: 'low', message: 'minor nit' }])],
    plan: [buildResolutionPlanResponse()],
    implement: [buildImplementResponse()],
  });
  try {
    const result = runIssueInPty(harness, [...preamble, { name: 'exit', waitFor: 'Exit stage', send: '\u001b[B\u001b[B\r' }]);
    assert('info-only review offers Resolve all the issues', result.output.includes('Resolve all the issues'));
    assert('info-only review hides the errors and warnings option',
      !result.output.includes('Resolve only high and medium issues'));
  } finally {
    cleanupResolutionHarness(harness);
  }
};

const main = async (): Promise<void> => {
  console.log('\n review resolution menu\n');
  runResolveAll();
  runInfoOnly();
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
