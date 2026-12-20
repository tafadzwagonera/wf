/**
 * Manual Test: planStepVerification.enabled false turns off phase skipping and fidelity calls
 *
 * Run: nr test:manual implement-phase-skip-disabled-by-step-verification-off.smoke
 *
 * Verifies:
 *   1. issue:implement exits 0 on a three-phase plan whose first pass already edits phase Two's file
 *   2. The log has no implement.phase.skipped and no implement.phase.not-satisfied lines
 *   3. Implementer prompts exist for phases One, Two and Three
 *   4. No step-fidelity prompt was issued
 *   5. Output does not mention an already satisfied phase
 */
import * as fs from 'node:fs';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { cleanupHarness, distMainPath } from './support/implement-cli-harness';
import { phaseSteps, runPhaseSkipScenario, type PhaseSkipRun } from './support/phase-skip-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const assertScenario = ({ result, log, implementerPrompts, fidelityPrompts }: PhaseSkipRun): void => {
  const implementerText = implementerPrompts.join('\n---\n');
  assert('exits 0', result.exitCode === 0, result.output);
  assert('log has no phase skip line', !log.includes('implement.phase.skipped'), log);
  assert('log has no phase not-satisfied line', !log.includes('implement.phase.not-satisfied'), log);
  for (const [label, step] of Object.entries(phaseSteps)) {
    assert(`implementer prompts carry phase ${label} step`, implementerText.includes(step), implementerText);
  }
  assert('no fidelity prompt was issued', fidelityPrompts.length === 0, `${fidelityPrompts.length} fidelity prompts`);
  assert('output does not mention an already satisfied phase', !/already.satisfied/i.test(result.output), result.output);
};

const runScenario = (): void => {
  const run = runPhaseSkipScenario('phasesSatisfied', { enabled: false });
  try {
    assertScenario(run);
  } finally {
    cleanupHarness(run.harness);
  }
};

withEnv({ ANTHROPIC_API_KEY: undefined });
try {
  if (fs.existsSync(distMainPath)) {
    runScenario();
  } else {
    fail('compiled CLI exists', 'Run yarn build first.');
  }
} finally {
  restoreEnv();
}
summarise(counts);
