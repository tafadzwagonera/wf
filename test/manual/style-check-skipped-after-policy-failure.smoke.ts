/**
 * Manual smoke test: with styleCheck.enabled true, a failing verification.policy.json step skips the style check
 * with a visible reason and no download
 *
 * Run: nr test:manual style-check-skipped-after-policy-failure.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install` on the claude CLI backend
 * with the style check turned on and one enforced verification step whose command is `false`. Every verification
 * pass must skip the style check, say why in the terminal and the log, and never start the ESLint install.
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli', styleCheck: { enabled: true } } }
 *   plan verification: one targeted enforced step running `false`
 *
 * Verify:
 *   1. Output contains "Style check skipped: a verification step failed".
 *   2. Output does not contain "Running style check".
 *   3. The wf log contains "style-check.skipped reason=policy-failed".
 *   4. <HOME>/.wf/tools/style-check does not exist after the run.
 *   5. The "Verification report:" block does not list "wf style check".
 *
 * Wire up: temp git repo plus fake `claude` on PATH (support/implement-cli-harness.ts); requires `yarn build`.
 * Teardown: the temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import {
  cleanupHarness, readWfLogs, runImplement, setupImplementHarness, styleCheckToolDir, type ImplementHarness,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const failingVerification = {
  targeted: [{ id: 'always-fails', run: 'false', policy: 'enforced', reason: 'forces a policy failure' }],
};

const readReportBlock = (output: string): string => output.slice(output.lastIndexOf('Verification report:'));

const checkSkipVisible = (output: string, harness: ImplementHarness): void => {
  check(
    'the terminal explains the skip',
    output.includes('Style check skipped: a verification step failed'),
    output.slice(-800),
  );
  check('the style check never runs', !output.includes('Running style check'));
  check('the log records the policy-failed skip', readWfLogs(harness).includes('style-check.skipped reason=policy-failed'));
  check('no tool folder was created', !fs.existsSync(styleCheckToolDir(harness)));
};

const checkReport = (output: string): void => {
  const report = readReportBlock(output);
  check('a verification report was printed', report.startsWith('Verification report:'), output.slice(-800));
  check('the report does not list the style check', !report.includes('wf style check'), report.slice(0, 400));
};

const runScenario = (): void => {
  const harness = setupImplementHarness('wf-style-policy-fail-', 'writeNestedTernary', ['src/a.ts'], {
    styleCheck: { enabled: true },
    verification: failingVerification,
  });
  try {
    const { output } = runImplement(harness, 120_000, { WF_HOME: undefined });
    checkSkipVisible(output, harness);
    checkReport(output);
  } finally {
    cleanupHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n issue:implement: a failed policy step skips the style check visibly\n'));
  runScenario();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
