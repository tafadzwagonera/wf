/**
 * Manual smoke test: an out-of-range `risk` in a plan is dropped without breaking the plan
 *
 * Run (after `nest build`): nr test:manual plan-risk-invalid-risk-dropped.smoke
 *
 * Scenario: a saved JSON plan has a risk `{ severity: 'high', risk: 1.5 }` (and, in a second run, `risk: "high"`).
 * issue:implement loads it. The bad probability must be dropped, the plan must still load, and the risk must count
 * as certain (high) rather than low.
 *
 * Verify:
 *   1. Both runs exit 0 (the plan loads).
 *   2. Neither agent log contains a `step-verify.skipped` line.
 *   3. The task brief lists the risk as `[high, 1] r` with no `1.5` or `high` risk value.
 *
 * Wire up: support/risk-plan-scenario.ts (temp git repo, fake `claude` that records its prompt, isolated HOME,
 * plan rewritten to drop estimatedComplexity). Requires `nest build`.
 * Teardown: the temp root is removed after each run, even on assertion failure.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import { distMainPath } from './support/implement-cli-harness';
import { runRiskScenario } from './support/risk-plan-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const invalidRiskValues: [string, unknown][] = [['number 1.5', 1.5], ['string "high"', 'high']];

const runCase = ([label, risk]: [string, unknown]): void => {
  const run = runRiskScenario('wf-risk-invalid-', {
    kind: 'json', risks: [{ description: 'r', severity: 'high', risk }],
  });
  assert(`[${label}] run exits 0`, run.result.exitCode === 0, run.result.output.slice(-600));
  assert(`[${label}] log records no step-verify.skipped line`, !run.log.includes('step-verify.skipped'), run.log.slice(-600));
  assert(`[${label}] task brief lists "[high, 1] r"`, run.brief.includes('[high, 1] r'), run.brief.slice(-600));
  assert(`[${label}] task brief has no risk value`, !/\[high, (?:1\.5|high)\]/.test(run.brief), run.brief.slice(-600));
};

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n  Invalid plan risk dropped — smoke test\n')));

  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `nest build` first.');
  } else {
    for (const invalidRisk of invalidRiskValues) runCase(invalidRisk);
  }

  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
