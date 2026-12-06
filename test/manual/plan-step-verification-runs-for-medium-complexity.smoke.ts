/**
 * Manual smoke test: plan-step verification skip decision is keyed on complexity
 * being "low", not on whether the commit policy allows a direct commit
 *
 * Run (after `nest build`): nr test:manual plan-step-verification-runs-for-medium-complexity.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install`
 * against the same repo and file change, once per estimatedComplexity tier
 * ("low", "medium", "high"). resolveCommitPolicy allows direct commits for both
 * "low" and "medium" (src/common/utils/implement-commit-policy.ts). A prior bug
 * would have had plan-step verification key off that allows-commit flag instead of
 * the complexity tier, so "medium" would wrongly skip verification the same way
 * "low" does. Only "low" should skip (reason "low-complexity"); "medium" and
 * "high" must both still run it.
 *
 * Verify:
 *   1. All three runs exit 0.
 *   2. The "low" run's agent log contains `step-verify.skipped reason=low-complexity`.
 *   3. The "medium" run's agent log contains no `step-verify.skipped` line.
 *   4. The "high" run's agent log contains no `step-verify.skipped` line.
 *   5. No run logs the retired skip reason `commit-policy-allows-direct-commit`
 *      (its reappearance would mean the decoupling regressed).
 *
 * Wire up: support/implement-cli-harness.ts (setupImplementHarness/runImplement),
 * called directly per complexity tier rather than through the estimatedComplexity:
 * 'medium'-hardcoded runStepVerifyScenario wrapper. Mode 'intentFidelity' edits
 * src/a.ts unconditionally on the first implementer call, producing a real
 * `hasChanges` without depending on step-verification's own pass/fail loop.
 * Teardown: cleanupHarness after each run, even on assertion failure.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupHarness, distMainPath, runImplement, setupImplementHarness,
  type ImplementHarness, type RunResult,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const PLANNED_FILES = ['src/a.ts'];

const readAgentLog = (harness: ImplementHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf-8')).join('\n');
};

type Tier = 'low' | 'medium' | 'high';

type TierRun = { tier: Tier; result: RunResult; log: string };

const runTier = (tier: Tier): TierRun => {
  const harness = setupImplementHarness(`wf-step-verify-tier-${tier}-`, 'intentFidelity', PLANNED_FILES, {
    estimatedComplexity: tier,
  });
  try {
    const result = runImplement(harness, 60_000);
    return { tier, result, log: readAgentLog(harness) };
  } finally {
    cleanupHarness(harness);
  }
};

const assertExitCode = (run: TierRun): void => {
  assert(`[${run.tier}] run exits 0`, run.result.exitCode === 0, run.result.output.slice(-600));
};

const assertNoRetiredSkipReason = (run: TierRun): void => {
  assert(
    `[${run.tier}] log never cites retired reason "commit-policy-allows-direct-commit"`,
    !run.log.includes('commit-policy-allows-direct-commit'),
    run.log.slice(-600),
  );
};

const assertLowSkipsVerification = (run: TierRun): void => {
  assert(
    '[low] log records step-verify.skipped reason=low-complexity',
    run.log.includes('step-verify.skipped reason=low-complexity'),
    run.log.slice(-600),
  );
};

const assertTierRunsVerification = (run: TierRun): void => {
  assert(
    `[${run.tier}] log records no step-verify.skipped line`,
    !run.log.includes('step-verify.skipped'),
    run.log.slice(-600),
  );
};

const runAllTiersAndAssert = (): void => {
  const low = runTier('low');
  const medium = runTier('medium');
  const high = runTier('high');

  for (const run of [low, medium, high]) {
    assertExitCode(run);
    assertNoRetiredSkipReason(run);
  }
  assertLowSkipsVerification(low);
  assertTierRunsVerification(medium);
  assertTierRunsVerification(high);
};

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n  Plan-step verification skip decision vs. commit policy — smoke test\n')));

  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `nest build` first.');
  } else {
    runAllTiersAndAssert();
  }

  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
