/**
 * Manual smoke test: a failed tool result from the Claude CLI is logged in full
 *
 * Run: nr test:manual claude-cli-tool-failure-log.smoke
 *
 * Scenario: the terminal `Tool failed:` line is cut to 60 characters, which hides the property named in a
 * schema rejection. The full text must reach the wf agent log so the missing property can be read.
 *
 * Config under test:
 *   ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true }]
 *   stages: { review: { provider: 'anthropic', backend: 'cli' } }
 *
 * Verify:
 *   1. `issue:review` exits 0.
 *   2. The agent log under the isolated HOME holds a WARN line with the full failure text, including
 *      `approvalReason`, in the `tool-failure` context.
 *
 * Wire up: review-cli-harness with a fake `claude` that emits a failing tool_result before a valid review.
 * Teardown: remove the temp harness tree.
 */

import * as fs from 'node:fs';
import { createReporter, summarise } from './support/reporter';
import {
  cleanupReviewHarness, distMainPath, readWfLog, runReview, setupReviewHarness,
} from './support/review-cli-harness';

const { counts, pass, fail } = createReporter();

const failureText = `Output does not match required schema: root: must have required property 'approvalReason' ${'x'.repeat(80)}`;
const reviewWithToolFailure = {
  summary: 'Looks fine', issues: [], approved: true, suggestions: [], toolFailure: failureText,
};

const checkFailureLogged = (): void => {
  const harness = setupReviewHarness('wf-tool-failure-log-', reviewWithToolFailure);
  try {
    const { exitCode, output } = runReview(harness);
    if (exitCode === 0) pass('issue:review exits 0');
    else fail('issue:review should exit 0', output);
    const warnLine = readWfLog(harness).split('\n').find(line => line.includes('Tool failed:') && line.includes('WARN'));
    if (warnLine?.includes(failureText) && warnLine.includes('tool-failure')) pass('agent log holds the full WARN failure text');
    else fail('agent log should hold the full WARN failure text in the tool-failure context', warnLine ?? 'no WARN line found');
  } finally {
    cleanupReviewHarness(harness);
  }
};

const main = (): void => {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist before running this smoke test', 'Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n Claude CLI tool failures are logged in full\n');
  checkFailureLogged();
  summarise(counts);
};

main();
