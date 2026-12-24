/**
 * Manual smoke test: a no-change run that reports plan problems is reported as a warning
 *
 * Run: nr test:manual issue-implement-no-change-plan-problems.smoke
 *
 * Verifies:
 *   1. issue:implement exits zero when the agent edits nothing and reports a plan problem
 *   2. the output warns that the implementation made no changes and names step 1 with its reason
 *   3. the agent log holds the implement-completion warning for the run
 *
 * Wire up: temp git repo plus fake `claude` on PATH (support/implement-cli-harness.ts); requires `yarn build`.
 * Teardown: the temp roots are removed.
 */
import * as fs from 'node:fs';
import {
  cleanupHarness, distMainPath, readWfLogs, runImplement, setupImplementHarness,
  type ImplementHarness, type RunResult,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const assertWarnedOnly = (harness: ImplementHarness, { exitCode, output }: RunResult): void => {
  assert('no-change run with plan problems exits zero', exitCode === 0, output);
  assert(
    'output names the no-change plan problem',
    output.includes('Implementation made no changes and reported plan problems') && output.includes('step 1: file is protected'),
    output,
  );
  assert('log holds the implement-completion warning', readWfLogs(harness).includes('[implement-completion]'));
};

const runScenario = (): void => {
  const harness = setupImplementHarness('wf-no-change-problems-', 'planProblemNoChange', ['src/a.ts'], {
    steps: ['Update src/a.ts'],
    estimatedComplexity: 'medium',
    stepVerification: { enabled: false },
  });
  try {
    assertWarnedOnly(harness, runImplement(harness, 120_000));
  } finally {
    cleanupHarness(harness);
  }
};

if (fs.existsSync(distMainPath)) {
  runScenario();
} else {
  fail('compiled CLI exists', 'Run yarn build first.');
}
summarise(counts);
