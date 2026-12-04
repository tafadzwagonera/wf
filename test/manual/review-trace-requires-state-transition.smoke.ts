/**
 * Manual smoke test: a best-effort review with an empty state transition is retried
 *
 * Run (after `yarn build`): nr test:manual review-trace-requires-state-transition.smoke
 *
 * Scenario: a user reviews an uncommitted edit through the compiled CLI. A fake `claude` first replays a
 * best-effort review whose state transition is empty, then a corrected review with a state-transition step.
 *
 * Verifies:
 *   1. The command exits 0 after the retry
 *   2. The fake claude was called at least twice (a review call, its retry and the session epilogue)
 *   3. The second call's prompt names stateTransition
 *   4. The printed review lists the retried frame under State Transition
 *   5. When both replies leave the state transition empty, the command exits 1 and names stateTransition
 *
 * Wire up: support/review-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Teardown: the harness temp root is removed via cleanupReviewHarness.
 */
import {
  cleanupReviewHarness, countReviewSpawns, readReviewPrompt, runReviewCli, setupReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const baseReview = {
  summary: 'Smoke review',
  issues: [],
  suggestions: [],
  approved: true,
  callStack: [{ frame: 'greet()' }],
};

const emptyTransition = { ...baseReview, traceProvenance: 'best-effort', stateTransition: {} };
const filledTransition = {
  ...baseReview,
  traceProvenance: 'best-effort',
  stateTransition: { from: 'before', to: 'after', steps: [{ frame: 'greet()' }] },
};

const reviewArgs = ['--skip-verification'];

function verifyRetrySucceeds(): void {
  const harness = setupReviewHarness('wf-trace-retry-', [emptyTransition, filledTransition]);
  try {
    const result = runReviewCli(harness, reviewArgs);
    assert('command exits 0 after the retry', result.exitCode === 0, result.output.slice(-600));
    assert('fake claude was called at least twice', countReviewSpawns(harness) >= 2, String(countReviewSpawns(harness)));
    assert('second prompt names stateTransition', readReviewPrompt(harness, 2).includes('stateTransition'));
    verifyTerminalOutput(result.output);
  } finally {
    cleanupReviewHarness(harness);
  }
}

function verifyTerminalOutput(output: string): void {
  const section = output.split('State Transition:')[1] ?? '';
  assert('output lists greet() under State Transition', section.includes('greet()'), output.slice(-600));
}

function verifyRetryExhausted(): void {
  const harness = setupReviewHarness('wf-trace-exhausted-', [emptyTransition, emptyTransition]);
  try {
    const result = runReviewCli(harness, reviewArgs);
    assert('command exits 1 when the state transition stays empty', result.exitCode === 1, String(result.exitCode));
    assert('output names stateTransition', result.output.includes('stateTransition'), result.output.slice(-600));
  } finally {
    cleanupReviewHarness(harness);
  }
}

console.log('\n review trace requires a state transition\n');
verifyRetrySucceeds();
verifyRetryExhausted();
summarise(counts);
