/**
 * Manual smoke test: a codex approval reply with the wrong shape fails with an approval-specific parse error
 *
 * Run (after `nest build`): nr test:manual review-approval-codex-invalid-reply.smoke
 *
 * Scenario: same setup as review-approval-codex-reply-shape.smoke, but the fake `codex` replays
 * `{"wrong":"shape"}` for the approval call and for its retry.
 *
 * Verifies:
 *   1. The CLI exits non-zero
 *   2. Output contains "Failed to parse review approval from agent response"
 *   3. Output does not contain "Failed to parse code review"
 *   4. Output contains exactly one "schema miss — retrying" line
 *   5. The approval prompt is recorded once, followed by exactly one retry call
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import {
  cleanupReviewHarness, countReviewSpawns, readReviewPrompt, runReview, type ReviewHarness,
} from './support/review-cli-harness';
import { approvalPromptMarker, setupCodexApprovalHarness } from './support/review-codex-approval-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const approvalCallNumbers = (harness: ReviewHarness): number[] =>
  Array.from({ length: countReviewSpawns(harness) }, (_unused, index) => index + 1)
    .filter(callNumber => readReviewPrompt(harness, callNumber).includes(approvalPromptMarker));

function verifyRejectedReply(harness: ReviewHarness): void {
  const result = runReview(harness);
  assert('review exits non-zero', result.exitCode !== 0, `exit=${result.exitCode}`);
  assert('error names the approval step',
    result.output.includes('Failed to parse review approval from agent response'), result.output.slice(0, 1500));
  assert('error does not blame the code review', !result.output.includes('Failed to parse code review'));
  const retryLines = result.output.split('\n').filter(line => line.includes('schema miss — retrying'));
  assert('exactly one schema-miss retry line', retryLines.length === 1, `lines=${retryLines.length}`);
  const approvalCalls = approvalCallNumbers(harness);
  assert('approval prompt recorded once', approvalCalls.length === 1, `calls=${approvalCalls}`);
  assert('exactly one retry call follows the approval call',
    countReviewSpawns(harness) - (approvalCalls[0] ?? 0) === 1,
    `approval=${approvalCalls[0]} total=${countReviewSpawns(harness)}`);
}

function main(): void {
  console.log('\n review approval codex invalid reply\n');
  withEnv({ NO_COLOR: '1' });
  const wrongReply = JSON.stringify({ wrong: 'shape' });
  const harness = setupCodexApprovalHarness('wf-review-approval-codex-bad-', { approvalReplies: [wrongReply] });
  try {
    fs.symlinkSync(path.join(__dirname, '../../node_modules'), path.join(harness.repoDir, 'node_modules'));
    verifyRejectedReply(harness);
  } finally {
    cleanupReviewHarness(harness);
    restoreEnv();
  }
  summarise(counts);
}

main();
