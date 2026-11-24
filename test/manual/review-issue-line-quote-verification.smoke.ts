/**
 * Manual Test: issue:review corrects or drops an issue's line by checking its quote against the repo file
 *
 * Run: nr test:manual review-issue-line-quote-verification.smoke
 *
 * Verifies:
 *   1. issue:review exits 0
 *   2. An issue whose line points at the blank line above a comment is moved to the comment's real line
 *   3. An issue whose quote is not found near its line is reported without a line
 *   4. An issue with no quote keeps its original line
 *   5. The wf log records review-stage.evidence_dropped count=1
 */
import * as fs from 'node:fs';
import { cleanupReviewHarness, distMainPath } from './support/review-cli-harness';
import { readWfLogs, runQuoteReview, serviceFileName, setupQuoteHarness } from './support/issue-line-quote-harness';
import type { SavedIssue } from './support/issue-line-quote-harness';
import type { ReviewHarness } from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const issues = [
  { severity: 'warning', message: 'Comment issue', file: serviceFileName, line: 2, quote: '// The write uses a phone country' },
  { severity: 'warning', message: 'Bogus quote issue', file: serviceFileName, line: 4, quote: 'text that is nowhere in the file' },
  { severity: 'info', message: 'No quote issue', file: serviceFileName, line: 5 },
];

const findIssue = (saved: SavedIssue[], message: string): SavedIssue | undefined =>
  saved.find(issue => issue.message.includes(message));

const check = (condition: boolean, passMessage: string, failMessage: string, detail: string): void => {
  if (condition) pass(passMessage);
  else fail(failMessage, detail);
};

function runChecks(harness: ReviewHarness): void {
  const { exitCode, output, issues: saved } = runQuoteReview(harness);
  const detail = `${JSON.stringify(saved)}\n${output}`;
  const bogus = findIssue(saved, 'Bogus quote issue');
  check(exitCode === 0, 'issue:review exits 0', 'issue:review should exit 0', detail);
  check(findIssue(saved, 'Comment issue')?.line === 3, 'comment issue moved to its real line 3',
    'comment issue should be on line 3', detail);
  check(bogus !== undefined && bogus.line === undefined, 'unverifiable issue is kept without a line',
    'bogus-quote issue should be kept with no line', detail);
  check(findIssue(saved, 'No quote issue')?.line === 5, 'issue without a quote keeps line 5',
    'no-quote issue should stay on line 5', detail);
  check(readWfLogs(harness).includes('review-stage.evidence_dropped count=1'),
    'log records evidence_dropped count=1', 'log should record evidence_dropped count=1', readWfLogs(harness));
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist before running this smoke test', 'Run `yarn build` first.');
    process.exit(1);
  }
  const harness = setupQuoteHarness('wf-issue-line-quote-', issues);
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
