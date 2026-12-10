/**
 * Manual smoke test: a codex approval reply of the form {approved, approvalReason} is accepted without a retry
 *
 * Run (after `nest build`): nr test:manual review-approval-codex-reply-shape.smoke
 *
 * Scenario: a user reviews an uncommitted edit through the compiled CLI with stages.review and
 * stages.review.approval on openai/cli. A fake `codex` binary replays a full review for the review call and
 * `{"approved":true,"approvalReason":"No blocking issues."}` for the approval call.
 *
 * Verifies:
 *   1. The CLI exits 0
 *   2. Output and logs contain no "Failed to parse" text
 *   3. Output and logs contain no "schema miss" line
 *   4. The log has review-stage.approval_started naming the approval model
 *   5. Exactly one recorded codex call carries the approval prompt
 *   6. No retry follows the approval call: the approval call is the last recorded call
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import {
  cleanupReviewHarness, countReviewSpawns, readReviewPrompt, runReview, type ReviewHarness,
} from './support/review-cli-harness';
import { approvalModel, approvalPromptMarker, setupCodexApprovalHarness } from './support/review-codex-approval-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const readLogs = (harness: ReviewHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf-8')).join('\n');
};

const approvalCallNumbers = (harness: ReviewHarness): number[] =>
  Array.from({ length: countReviewSpawns(harness) }, (_unused, index) => index + 1)
    .filter(callNumber => readReviewPrompt(harness, callNumber).includes(approvalPromptMarker));

const logNamesApprovalModel = (logs: string): boolean =>
  logs.split('\n').some(line =>
    line.includes('review-stage.approval_started') && line.includes(`model=${approvalModel}`));

function verifyAcceptedReply(harness: ReviewHarness): void {
  const result = runReview(harness);
  const logs = readLogs(harness);
  const combined = `${result.output}\n${logs}`;
  assert('review exits 0', result.exitCode === 0, result.output.slice(0, 1500));
  assert('no parse failure in output or logs', !combined.includes('Failed to parse'), result.output.slice(0, 1500));
  assert('no schema-miss line in output or logs', !combined.includes('schema miss'));
  assert('log names the approval model', logNamesApprovalModel(logs));
  const approvalCalls = approvalCallNumbers(harness);
  assert('exactly one codex call carries the approval prompt', approvalCalls.length === 1, `calls=${approvalCalls}`);
  assert('the approval call is the last recorded call', approvalCalls[0] === countReviewSpawns(harness),
    `approval=${approvalCalls[0]} total=${countReviewSpawns(harness)}`);
}

function main(): void {
  console.log('\n review approval codex reply shape\n');
  withEnv({ NO_COLOR: '1' });
  const approvalReply = JSON.stringify({ approved: true, approvalReason: 'No blocking issues.' });
  const harness = setupCodexApprovalHarness('wf-review-approval-codex-ok-', { approvalReplies: [approvalReply] });
  try {
    fs.symlinkSync(path.join(__dirname, '../../node_modules'), path.join(harness.repoDir, 'node_modules'));
    verifyAcceptedReply(harness);
  } finally {
    cleanupReviewHarness(harness);
    restoreEnv();
  }
  summarise(counts);
}

main();
