/**
 * Manual Test: issue:review leaves an issue's line alone when the issue carries no quote
 *
 * Run: nr test:manual review-issue-line-quote-absent-keeps-line.smoke
 *
 * Verifies:
 *   1. issue:review exits 0
 *   2. An issue with no quote keeps its original line
 *   3. The wf log has no review-stage.evidence_dropped entry
 */
import * as fs from 'node:fs';
import { cleanupReviewHarness, distMainPath } from './support/review-cli-harness';
import { readWfLogs, runQuoteReview, serviceFileName, setupQuoteHarness } from './support/issue-line-quote-harness';
import type { ReviewHarness } from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const issues = [{ severity: 'info', message: 'No quote issue', file: serviceFileName, line: 4 }];

function runChecks(harness: ReviewHarness): void {
  const { exitCode, output, issues: saved } = runQuoteReview(harness);
  const detail = `${JSON.stringify(saved)}\n${output}`;
  if (exitCode === 0) pass('issue:review exits 0');
  else fail('issue:review should exit 0', detail);
  if (saved[0]?.line === 4) pass('issue without a quote keeps line 4');
  else fail('issue without a quote should stay on line 4', detail);
  const logs = readWfLogs(harness);
  if (logs.includes('review-stage.evidence_dropped')) fail('log should not record evidence_dropped', logs);
  else pass('log has no evidence_dropped entry');
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist before running this smoke test', 'Run `yarn build` first.');
    process.exit(1);
  }
  const harness = setupQuoteHarness('wf-issue-line-noquote-', issues);
  try {
    runChecks(harness);
  } finally {
    cleanupReviewHarness(harness);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
