/**
 * Manual smoke test: a markdown plan artifact with `[high, risk 0.3]` risk lines loads cleanly
 *
 * Run (after `nest build`): nr test:manual plan-risk-markdown-risk-field.smoke
 *
 * Scenario: a saved markdown plan has a `## Risks` bullet `[high, risk 0.3] Shared module touched` (and, in a second
 * run, `[high,risk 0.3] ...` with no space). issue:implement parses it through the compiled CLI. If the prefix
 * pattern were wrong the line would become severity medium with the prefix left in the description, and the run
 * would not be low complexity. A control run with `[high] ...` stays high.
 *
 * Verify:
 *   1. All three runs exit 0.
 *   2. Both risk 0.3 runs log `step-verify.skipped reason=low-complexity`.
 *   3. The task brief lists `[high, risk 0.3] Shared module touched` with no duplicated prefix and no `[medium]`.
 *   4. The control run with `- [high] Shared module touched` logs no `step-verify.skipped` line.
 *
 * Wire up: support/risk-plan-scenario.ts (temp git repo, fake `claude` that records its prompt, isolated HOME,
 * markdown artifact plus manifest). Requires `nest build`.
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

const markdownRun = (prefix: string, riskLine: string): RiskScenarioRun =>
  runRiskScenario(prefix, { kind: 'markdown', riskLines: [riskLine] });

const assertSkipped = (label: string, run: RiskScenarioRun): void =>
  assert(
    `[${label}] log records step-verify.skipped reason=low-complexity`,
    run.log.includes('step-verify.skipped reason=low-complexity'),
    run.log.slice(-600),
  );

const assertBriefCarriesCleanRisk = (run: RiskScenarioRun): void => {
  assert(
    'task brief lists "[high, risk 0.3] Shared module touched"',
    run.brief.includes('[high, risk 0.3] Shared module touched'),
    run.brief.slice(-600),
  );
  assert('task brief has no duplicated prefix', !run.brief.includes('[high, risk 0.3] [high'), run.brief.slice(-600));
  assert('task brief has no [medium] fallback', !run.brief.includes('[medium]'), run.brief.slice(-600));
};

const runAllAndAssert = (): void => {
  const spaced = markdownRun('wf-risk-md-spaced-', '[high, risk 0.3] Shared module touched');
  const compact = markdownRun('wf-risk-md-compact-', '[high,risk 0.3] Shared module touched');
  const control = markdownRun('wf-risk-md-control-', '[high] Shared module touched');

  for (const [label, run] of [['spaced', spaced], ['compact', compact], ['control', control]] as const) {
    assert(`[${label}] run exits 0`, run.result.exitCode === 0, run.result.output.slice(-600));
  }
  assertSkipped('spaced', spaced);
  assertSkipped('compact', compact);
  assertBriefCarriesCleanRisk(spaced);
  assert('[control] log records no step-verify.skipped line', !control.log.includes('step-verify.skipped'), control.log.slice(-600));
};

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n  Markdown plan risk field — smoke test\n')));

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
