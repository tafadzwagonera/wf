/**
 * Manual smoke test: a push-mode assessor reply that covers every expected step plus extra already-settled steps is
 *   accepted without a retry
 *
 * Run (after `yarn build`): nr test:manual step-verify-superset-reply-tolerated.smoke
 *
 * Scenario: `issue:implement` on a 10-step plan in push mode. The fake claude edits src/a.ts on pass 1, round 1 leaves
 *   5, 6, 8, 9 not-done, and round 2 answers with [3,5,6,8,9], all done (3 is an extra, already-settled step).
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli', planStepVerification: { mode: 'push', stallWindow:
 *   2 } } }
 *
 * Verify:
 *   1. The log records step-verify.assess.partial dropped-index=3.
 *   2. No step-verify.assess.attempt-failed, step-verify.assess.invalid or step-verify.exhausted line is logged.
 *   3. Exactly two assessor rounds run.
 *   4. No step-verify.missed line is logged and no fix-pass prompt carries the 'Not assessed in this round' text.
 *   5. The CLI exits 0 without hanging.
 *
 * Wire up: support/implement-cli-harness.ts (assessorSuperset mode) and support/step-verify-scenario.ts; needs `yarn
 *   build`.
 * Teardown: the temp root is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import { cleanupHarness, distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';
import { runStepVerifyScenario, type StepVerifyRun } from './support/step-verify-scenario';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const verifyRun = (run: StepVerifyRun): void => {
  assert('extra index 3 dropped', run.log.includes('step-verify.assess.partial dropped-index=3'), run.log.slice(-800));
  assert('no attempt failed', run.log.includes('step-verify.assess.attempt-failed') === false);
  assert('round not reported invalid', run.log.includes('step-verify.assess.invalid') === false);
  assert('verification not exhausted', run.log.includes('step-verify.exhausted') === false);
  const roundTwoRan = run.log.includes('step-verify.round.start round=2');
  const roundThreeRan = run.log.includes('step-verify.round.start round=3');
  assert('two assessor rounds ran', roundTwoRan && roundThreeRan === false);
  assert('no step-verify.missed line', run.log.includes('step-verify.missed') === false);
  assert('no fabricated fallback in fix prompts',
    run.fixPrompts.every(prompt => prompt.includes('Not assessed in this round') === false));
  assert('CLI exits 0', run.result.exitCode === 0, String(run.result.exitCode));
};

const verifyScenario = (): void => {
  const run = runStepVerifyScenario('assessorSuperset', 10, { mode: 'push', stallWindow: 2 });
  try {
    verifyRun(run);
  } finally {
    cleanupHarness(run.harness);
  }
  summarise(counts);
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Step-verify superset reply — live smoke test\n')));
  const run = fs.existsSync(distMainPath) ? verifyScenario : failMissingDist;
  run();
};

main();
