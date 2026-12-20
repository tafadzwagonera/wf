/**
 * Manual Test: issue:implement runs a later phase and logs why it was not satisfied
 *
 * Run: nr test:manual implement-phase-not-satisfied-reasons.smoke
 *
 * Verifies, for each of four scenarios (unchanged files, step findings, unchecked steps, fidelity failure):
 *   1. issue:implement exits 0
 *   2. The log carries implement.phase.not-satisfied for phase Two with the expected reason and checkedSteps
 *   3. The log has no already-satisfied skip for phase Two
 *   4. An implementer prompt carrying Two's step was issued, so the phase really ran
 *   5. For unchanged files, no fidelity prompt was issued for Two's step
 */
import * as fs from 'node:fs';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { cleanupHarness, distMainPath, type FakeClaudeMode } from './support/implement-cli-harness';
import { phaseSteps, runPhaseSkipScenario, type PhaseSkipRun } from './support/phase-skip-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

type Scenario = { name: string; mode: FakeClaudeMode; reason: string; checkedSteps: number };

const scenarios: Scenario[] = [
  { name: 'unchanged files', mode: 'phasesUnchanged', reason: 'unchanged-files', checkedSteps: 0 },
  { name: 'step findings', mode: 'phasesFinding', reason: 'step-findings', checkedSteps: 1 },
  { name: 'unchecked steps', mode: 'phasesUnchecked', reason: 'unchecked-steps', checkedSteps: 1 },
  { name: 'fidelity failure', mode: 'phasesMalformed', reason: 'fidelity-failures', checkedSteps: 1 },
];

const assertReasonLogged = ({ name, reason, checkedSteps }: Scenario, { result, log }: PhaseSkipRun): void => {
  const expected = `[INFO] [implement-phase] implement.phase.not-satisfied label=Two reason=${reason} checkedSteps=${checkedSteps}`;
  assert(`${name}: exits 0`, result.exitCode === 0, result.output);
  assert(`${name}: log carries ${reason}`, log.includes(expected), log);
  assert(`${name}: log has no skip for phase Two`, !log.includes('implement.phase.skipped reason=already-satisfied label=Two'), log);
};

const assertPhaseTwoRan = ({ name, reason }: Scenario, { implementerPrompts, fidelityPrompts }: PhaseSkipRun): void => {
  assert(
    `${name}: phase Two ran`,
    implementerPrompts.some(prompt => prompt.includes(phaseSteps.Two)),
    implementerPrompts.join('\n---\n'),
  );
  if (reason === 'unchanged-files') {
    assert(
      `${name}: no fidelity prompt for phase Two step`,
      !fidelityPrompts.some(prompt => prompt.includes(phaseSteps.Two)),
    );
  }
};

const assertScenario = (scenario: Scenario, run: PhaseSkipRun): void => {
  assertReasonLogged(scenario, run);
  assertPhaseTwoRan(scenario, run);
};

const runScenario = (scenario: Scenario): void => {
  const run = runPhaseSkipScenario(scenario.mode);
  try {
    assertScenario(scenario, run);
  } finally {
    cleanupHarness(run.harness);
  }
};

withEnv({ ANTHROPIC_API_KEY: undefined });
try {
  if (fs.existsSync(distMainPath)) {
    for (const scenario of scenarios) runScenario(scenario);
  } else {
    fail('compiled CLI exists', 'Run yarn build first.');
  }
} finally {
  restoreEnv();
}
summarise(counts);
