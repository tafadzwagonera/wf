/**
 * Manual Test: issue:implement skips a later phase that an earlier phase already satisfied
 *
 * Run: nr test:manual implement-phase-skip-already-satisfied.smoke
 *
 * Verifies:
 *   1. issue:implement exits 0 on a three-phase plan
 *   2. The agent log records implement.phase.skipped reason=already-satisfied for phase Two
 *   3. No skip is logged for the first phase (One) or the final phase (Three)
 *   4. Implementer prompts carry the steps of One and Three but not Two
 *   5. A step-fidelity prompt was issued for Two's step
 *   6. Output does not report an unfinished phase
 */
import * as fs from 'node:fs';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { cleanupHarness, distMainPath } from './support/implement-cli-harness';
import { phaseSteps, runPhaseSkipScenario, type PhaseSkipRun } from './support/phase-skip-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const skipLine = (label: string): string =>
  `[INFO] [implement-phase] implement.phase.skipped reason=already-satisfied label=${label}`;

const assertScenario = ({ result, log, implementerPrompts, fidelityPrompts }: PhaseSkipRun): void => {
  const implementerText = implementerPrompts.join('\n---\n');
  assert('exits 0', result.exitCode === 0, result.output);
  assert('log records the skip for phase Two', log.includes(skipLine('Two')), log);
  assert('log has no skip for phase One', !log.includes(skipLine('One')), log);
  assert('log has no skip for the final phase Three', !log.includes(skipLine('Three')), log);
  assert('implementer prompts carry phase One step', implementerText.includes(phaseSteps.One), implementerText);
  assert('implementer prompts carry phase Three step', implementerText.includes(phaseSteps.Three), implementerText);
  assert('implementer prompts do not carry phase Two step', !implementerText.includes(phaseSteps.Two), implementerText);
  assert('a fidelity prompt was issued for phase Two step', fidelityPrompts.some(prompt => prompt.includes(phaseSteps.Two)));
  assert('output reports no unfinished phase', !result.output.includes('did not finish'), result.output);
};

const runScenario = (): void => {
  const run = runPhaseSkipScenario('phasesSatisfied');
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
