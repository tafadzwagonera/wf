/**
 * Manual smoke test: a push-mode reply with extra indices that omits an expected one is still rejected
 *
 * Run (after `yarn build`): nr test:manual step-verify-partial-overlap-reply-warns.smoke
 *
 * Scenario: `issue:implement` on a 10-step plan in push mode. The fake claude leaves 5, 6, 8, 9 not-done in round 1,
 *   then answers every later assessor call with [0,5,6]: an extra index (0) and expected indices 8 and 9 omitted.
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli', planStepVerification: { mode: 'push', stallWindow:
 *   2 } } }
 *
 * Verify:
 *   1. The log records attempt-failed with the returned and expected indices, at least twice.
 *   2. The log records step-verify.exhausted.
 *   3. The extra index is never accepted and dropped: no dropped-index=0 line.
 *   4. The warning names the rejected assessor reply.
 *   5. The implement run logs step-verify.unexpected as a WARN and the CLI exits 0 without hanging.
 *   6. No ERROR step-verify.error line is written.
 *   7. The completion guard logs Implementation unverified.
 *
 * Wire up: support/implement-cli-harness.ts (assessorPartialOverlap mode) and support/step-verify-scenario.ts; needs
 *   `yarn build`.
 * Teardown: the temp root is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import { cleanupHarness, distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';
import { countOccurrences, runStepVerifyScenario, type StepVerifyRun } from './support/step-verify-scenario';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const REJECTED_REPLY = 'Assessor returned indices [0,5,6] but expected [5,6,8,9]';

const verifyRun = (run: StepVerifyRun): void => {
  assert('attempt-failed names returned and expected indices', run.log.includes(REJECTED_REPLY), run.log.slice(-800));
  assert('attempt consumed twice', countOccurrences(run.log, 'step-verify.assess.attempt-failed') >= 2);
  assert('verification exhausted', run.log.includes('step-verify.exhausted'));
  assert('extra index 0 never accepted', run.log.includes('dropped-index=0') === false);
  assert('warning names the rejected reply', run.log.includes(`(assessor reply rejected: ${REJECTED_REPLY})`));
  assert('run continues past the assessor failure with a warning', run.log.includes('[WARN] [step-verification] step-verify.unexpected'), run.log.slice(-800));
  assert('no ERROR step-verify.error line for the exhausted assessment',
    run.log.includes('[ERROR] [step-verification] step-verify.error') === false, run.log.slice(-800));
  assert('final notice lists unverified steps',
    run.log.includes('[WARN] [implement-completion] Implementation unverified'), run.log.slice(-800));
  assert('CLI exits 0 without hanging', run.result.exitCode === 0, String(run.result.exitCode));
};

const verifyScenario = (): void => {
  const run = runStepVerifyScenario('assessorPartialOverlap', 10, { mode: 'push', stallWindow: 2 });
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
  console.log(colors.bold(colors.cyan('\n  Step-verify partial-overlap reply — live smoke test\n')));
  const run = fs.existsSync(distMainPath) ? verifyScenario : failMissingDist;
  run();
};

main();
