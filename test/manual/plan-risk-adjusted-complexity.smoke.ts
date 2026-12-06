/**
 * Manual smoke test: a plan risk's `risk` probability lowers the complexity that issue:implement acts on
 *
 * Run (after `nest build`): nr test:manual plan-risk-adjusted-complexity.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install` against a saved JSON
 * plan with 1 affected file, 1 step and no explicit estimatedComplexity, so wf computes it from plan size plus the
 * risk-adjusted tier of the plan risks. A high-impact risk at 0.3 (3 x 0.3 = 0.9) is low, so plan-step verification
 * is skipped as low complexity. A missing risk counts as 1 and a risk of 0.9 (2.7) stays high.
 *
 * Verify:
 *   1. All three runs exit 0.
 *   2. The risk 0.3 run's agent log contains `step-verify.skipped reason=low-complexity`.
 *   3. The run with no `risk` field logs no `step-verify.skipped` line.
 *   4. The risk 0.9 run logs no `step-verify.skipped` line.
 *   5. The saved plan still carries `risk: 0.3` after the run.
 *
 * Wire up: support/risk-plan-scenario.ts (temp git repo, fake `claude` on PATH, isolated HOME, plan rewritten to
 * drop estimatedComplexity). Requires `nest build`.
 * Teardown: the temp root is removed after each run, even on assertion failure.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import { distMainPath } from './support/implement-cli-harness';
import { runRiskScenario, type RiskScenarioRun } from './support/risk-plan-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const highRisk = (risk?: number): unknown[] => [{ description: 'r', severity: 'high', ...(risk === undefined ? {} : { risk }) }];

const assertExitsZero = (label: string, run: RiskScenarioRun): void =>
  assert(`[${label}] run exits 0`, run.result.exitCode === 0, run.result.output.slice(-600));

const assertSkipped = (label: string, run: RiskScenarioRun): void =>
  assert(
    `[${label}] log records step-verify.skipped reason=low-complexity`,
    run.log.includes('step-verify.skipped reason=low-complexity'),
    run.log.slice(-600),
  );

const assertNotSkipped = (label: string, run: RiskScenarioRun): void =>
  assert(`[${label}] log records no step-verify.skipped line`, !run.log.includes('step-verify.skipped'), run.log.slice(-600));

const runAllAndAssert = (): void => {
  const lowProbability = runRiskScenario('wf-risk-complexity-low-', { kind: 'json', risks: highRisk(0.3) });
  const missingRisk = runRiskScenario('wf-risk-complexity-none-', { kind: 'json', risks: highRisk() });
  const highProbability = runRiskScenario('wf-risk-complexity-high-', { kind: 'json', risks: highRisk(0.9) });

  assertExitsZero('risk 0.3', lowProbability);
  assertExitsZero('no risk', missingRisk);
  assertExitsZero('risk 0.9', highProbability);
  assertSkipped('risk 0.3', lowProbability);
  assertNotSkipped('no risk', missingRisk);
  assertNotSkipped('risk 0.9', highProbability);
  assert('[risk 0.3] saved plan keeps risk 0.3', JSON.parse(lowProbability.planText).risks[0].risk === 0.3, lowProbability.planText);
};

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n  Plan risk-adjusted complexity — smoke test\n')));

  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `nest build` first.');
  } else {
    runAllAndAssert();
  }

  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
